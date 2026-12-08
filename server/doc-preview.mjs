import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const MAX_OFFICE_BYTES = 25 * 1024 * 1024;

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

// Minimal ZIP central-directory reader using built-in node:zlib (zero dependencies)
function readZipEntries(buf) {
  // Locate End of Central Directory (0x06054b50)
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('无效的 Office 文档压缩格式');

  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  let ptr = cdOffset;

  for (let i = 0; i < totalEntries && ptr + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    entries.set(name, { method, compSize, localOffset });
    ptr += 46 + nameLen + extraLen + commentLen;
  }

  return {
    names: [...entries.keys()],
    readText(name) {
      const meta = entries.get(name);
      if (!meta) return null;
      const off = meta.localOffset;
      if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) return null;
      const lNameLen = buf.readUInt16LE(off + 26);
      const lExtraLen = buf.readUInt16LE(off + 28);
      const dataStart = off + 30 + lNameLen + lExtraLen;
      const slice = buf.subarray(dataStart, dataStart + meta.compSize);
      const raw = meta.method === 0 ? slice : meta.method === 8 ? zlib.inflateRawSync(slice) : null;
      return raw ? raw.toString('utf8') : null;
    },
  };
}

function extractTagText(xml, tagPattern) {
  const parts = [];
  const re = new RegExp(`<${tagPattern}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagPattern}>`, 'g');
  let m;
  while ((m = re.exec(xml)) !== null) {
    parts.push(decodeXmlEntities(m[1]));
  }
  return parts.join('');
}

function parseDocx(zip) {
  const docXml = zip.readText('word/document.xml');
  if (!docXml) throw new Error('未找到 Word 正文内容');
  const blocks = [];
  // Split sequentially into top-level tables and paragraphs
  const tokenRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
  let m;
  while ((m = tokenRe.exec(docXml)) !== null && blocks.length < 1500) {
    const chunk = m[0];
    if (chunk.startsWith('<w:tbl')) {
      const rows = [];
      const rowRe = /<w:tr\b[\s\S]*?<\/w:tr>/g;
      let rm;
      while ((rm = rowRe.exec(chunk)) !== null && rows.length < 200) {
        const cells = [];
        const cellRe = /<w:tc\b[\s\S]*?<\/w:tc>/g;
        let cm;
        while ((cm = cellRe.exec(rm[0])) !== null) {
          const pTexts = [];
          const pRe = /<w:p\b[\s\S]*?<\/w:p>/g;
          let pm;
          while ((pm = pRe.exec(cm[0])) !== null) {
            const t = extractTagText(pm[0], 'w:t').trim();
            if (t) pTexts.push(t);
          }
          cells.push(pTexts.join('\n'));
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) blocks.push({ type: 'table', rows });
    } else {
      const isHeading = /<w:pStyle\s+[^>]*w:val="(Heading|Title|\d)/i.test(chunk);
      const text = extractTagText(chunk, 'w:t').trim();
      if (text) blocks.push({ type: isHeading ? 'heading' : 'p', text });
    }
  }
  return { kind: 'docx', blocks };
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function parseXlsx(zip) {
  const sharedStrings = [];
  const ssXml = zip.readText('xl/sharedStrings.xml');
  if (ssXml) {
    const siRe = /<si\b[\s\S]*?<\/si>/g;
    let m;
    while ((m = siRe.exec(ssXml)) !== null) {
      sharedStrings.push(extractTagText(m[0], 't'));
    }
  }

  const sheetNames = [];
  const wbXml = zip.readText('xl/workbook.xml');
  if (wbXml) {
    const shRe = /<sheet\s+[^>]*name="([^"]+)"/g;
    let m;
    while ((m = shRe.exec(wbXml)) !== null) {
      sheetNames.push(decodeXmlEntities(m[1]));
    }
  }

  const sheetPaths = zip.names
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));

  const sheets = [];
  sheetPaths.slice(0, 12).forEach((sp, idx) => {
    const xml = zip.readText(sp);
    if (!xml) return;
    const rows = [];
    const rowRe = /<row\b[\s\S]*?<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(xml)) !== null && rows.length < 400) {
      const row = [];
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cm;
      while ((cm = cellRe.exec(rm[0])) !== null) {
        const attrs = cm[1];
        const inner = cm[2];
        const refMatch = /\br="([A-Z]+)\d+"/i.exec(attrs);
        const typeMatch = /\bt="([^"]+)"/.exec(attrs);
        const colIdx = refMatch ? colLettersToIndex(refMatch[1].toUpperCase()) : row.length;
        let val = '';
        const t = typeMatch ? typeMatch[1] : '';
        if (t === 's') {
          const vMatch = /<v>([\s\S]*?)<\/v>/.exec(inner);
          const si = vMatch ? Number(vMatch[1]) : -1;
          val = sharedStrings[si] ?? '';
        } else if (t === 'inlineStr') {
          val = extractTagText(inner, 't');
        } else {
          const vMatch = /<v>([\s\S]*?)<\/v>/.exec(inner);
          val = vMatch ? decodeXmlEntities(vMatch[1]) : '';
        }
        while (row.length < Math.min(colIdx, 60)) row.push('');
        if (colIdx < 60) row[colIdx] = val;
      }
      if (row.some((c) => c !== '')) rows.push(row);
    }
    sheets.push({
      name: sheetNames[idx] || `工作表 ${idx + 1}`,
      rows,
    });
  });

  return { kind: 'xlsx', sheets };
}

function parsePptx(zip) {
  const slidePaths = zip.names
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));

  const slides = [];
  slidePaths.slice(0, 100).forEach((sp, idx) => {
    const xml = zip.readText(sp);
    if (!xml) return;
    const lines = [];
    const pRe = /<a:p\b[\s\S]*?<\/a:p>/g;
    let m;
    while ((m = pRe.exec(xml)) !== null) {
      const txt = extractTagText(m[0], 'a:t').trim();
      if (txt) lines.push(txt);
    }
    slides.push({ index: idx + 1, lines });
  });
  return { kind: 'pptx', slides };
}

export async function buildOfflineDocumentPreview(fullPath) {
  const ext = path.extname(fullPath).toLowerCase();
  const stat = await fsp.stat(fullPath);
  if (stat.size > MAX_OFFICE_BYTES) {
    throw new Error('文档体积超过 25 MB，请直接无损下载后使用本地办公软件查看');
  }
  const buf = await fsp.readFile(fullPath);
  if (ext === '.docx') return parseDocx(readZipEntries(buf));
  if (ext === '.xlsx') return parseXlsx(readZipEntries(buf));
  if (ext === '.pptx') return parsePptx(readZipEntries(buf));
  if (ext === '.csv') {
    const text = buf.toString('utf8');
    const rows = text
      .split(/\r?\n/)
      .filter((l) => l.length > 0)
      .slice(0, 400)
      .map((line) => line.split(',').map((c) => c.replace(/^"|"$/g, '').trim()));
    return { kind: 'xlsx', sheets: [{ name: path.basename(fullPath), rows }] };
  }
  throw new Error(`暂不支持在线解析此文档格式 (${ext})`);
}
