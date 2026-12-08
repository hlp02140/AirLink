import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.kt': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.heic': 'image/heic',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.apk': 'application/vnd.android.package-archive',
  '.exe': 'application/octet-stream',
};

export function guessMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function normalizeRelPath(relPath = '') {
  const raw = String(relPath || '').replace(/\\/g, '/').trim();
  if (raw.includes('\0')) throw new HttpError(400, '非法文件路径');
  const segments = raw
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.');
  for (const seg of segments) {
    if (seg === '..') throw new HttpError(403, '禁止越权访问上级目录');
    if (process.platform === 'win32' && RESERVED_WIN_NAMES.test(seg)) {
      throw new HttpError(400, `非法文件名: ${seg}`);
    }
    if (/[<>:"|?*]/.test(seg)) {
      throw new HttpError(400, `文件名包含非法字符: ${seg}`);
    }
  }
  return segments;
}

function isInsideRoot(rootResolved, targetResolved) {
  const isWin = process.platform === 'win32';
  const r = isWin ? rootResolved.toLowerCase() : rootResolved;
  const t = isWin ? targetResolved.toLowerCase() : targetResolved;
  if (t === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return t.startsWith(prefix);
}

export function resolveSafePath(rootDir, relPath = '') {
  const rootResolved = path.resolve(rootDir);
  const segments = normalizeRelPath(relPath);
  const targetResolved = segments.length > 0 ? path.resolve(rootResolved, ...segments) : rootResolved;
  if (!isInsideRoot(rootResolved, targetResolved)) {
    throw new HttpError(403, '路径超出授权根目录');
  }

  // Symlink escape defense for existing paths or existing ancestor
  let rootReal = rootResolved;
  try {
    rootReal = fs.realpathSync(rootResolved);
  } catch {
    // root may not exist yet
  }
  let checkPath = targetResolved;
  while (checkPath && !fs.existsSync(checkPath)) {
    const parent = path.dirname(checkPath);
    if (parent === checkPath) break;
    checkPath = parent;
  }
  if (checkPath && fs.existsSync(checkPath)) {
    try {
      const real = fs.realpathSync(checkPath);
      if (!isInsideRoot(rootReal, real)) {
        throw new HttpError(403, '符号链接指向授权目录之外');
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
    }
  }

  return {
    fullPath: targetResolved,
    relPath: segments.join('/'),
    segments,
  };
}

export async function listDirectory(root, relPath = '') {
  const resolved = resolveSafePath(root.path, relPath);
  let stat;
  try {
    stat = await fsp.stat(resolved.fullPath);
  } catch {
    throw new HttpError(404, '目录不存在');
  }
  if (!stat.isDirectory()) {
    throw new HttpError(400, '目标不是文件夹');
  }

  let entries;
  try {
    entries = await fsp.readdir(resolved.fullPath, { withFileTypes: true });
  } catch (err) {
    throw new HttpError(403, `无法读取目录: ${err.code || err.message}`);
  }

  const items = [];
  for (const dirent of entries) {
    // Skip transient upload temp files
    if (dirent.name.endsWith('.airlink.tmp')) continue;
    const childFull = path.join(resolved.fullPath, dirent.name);
    let childStat;
    try {
      childStat = await fsp.stat(childFull);
    } catch {
      // Skip locked Windows system junctions/files gracefully
      continue;
    }
    const isDir = childStat.isDirectory();
    const childRel = resolved.relPath ? `${resolved.relPath}/${dirent.name}` : dirent.name;
    items.push({
      name: dirent.name,
      path: childRel,
      isDir,
      size: isDir ? 0 : childStat.size,
      mtimeMs: Math.round(childStat.mtimeMs),
      ext: isDir ? '' : path.extname(dirent.name).toLowerCase(),
      mime: isDir ? 'inode/directory' : guessMime(dirent.name),
    });
  }

  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });
  });

  const parentPath = resolved.segments.length > 0
    ? resolved.segments.slice(0, -1).join('/')
    : null;

  return {
    root: { id: root.id, name: root.name, kind: root.kind },
    path: resolved.relPath,
    parentPath,
    items,
  };
}

export async function computeFileSha256(fullPath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 });
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

export async function statFile(root, relPath, includeHash = false) {
  const resolved = resolveSafePath(root.path, relPath);
  let stat;
  try {
    stat = await fsp.stat(resolved.fullPath);
  } catch {
    throw new HttpError(404, '文件或目录不存在');
  }
  const result = {
    name: path.basename(resolved.fullPath) || root.name,
    path: resolved.relPath,
    isDir: stat.isDirectory(),
    size: stat.isDirectory() ? 0 : stat.size,
    mtimeMs: Math.round(stat.mtimeMs),
    mime: stat.isDirectory() ? 'inode/directory' : guessMime(resolved.fullPath),
  };
  if (includeHash && !stat.isDirectory()) {
    result.sha256 = await computeFileSha256(resolved.fullPath);
  }
  return result;
}

export function buildContentDisposition(fileName, inline = false) {
  const safeAscii = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(/['()]/g, escape).replace(/\*/g, '%2A');
  const mode = inline ? 'inline' : 'attachment';
  return `${mode}; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

export async function streamDownload(req, res, fullPath, { forceDownload = false, headOnly = false } = {}) {
  let stat;
  try {
    stat = await fsp.stat(fullPath);
  } catch {
    throw new HttpError(404, '文件不存在');
  }
  if (stat.isDirectory()) {
    throw new HttpError(400, '不能直接下载文件夹');
  }

  const totalSize = stat.size;
  const fileName = path.basename(fullPath);
  const mime = forceDownload ? 'application/octet-stream' : guessMime(fullPath);
  const commonHeaders = {
    'Content-Type': mime,
    'Content-Encoding': 'identity',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-File-Size': String(totalSize),
    'X-File-Mtime': String(Math.round(stat.mtimeMs)),
    'Content-Disposition': buildContentDisposition(fileName, !forceDownload),
  };

  const rangeHeader = req.headers.range;
  if (rangeHeader && totalSize > 0) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
      res.end();
      return;
    }
    let start = match[1] === '' ? 0 : Number(match[1]);
    let end = match[2] === '' ? totalSize - 1 : Number(match[2]);
    if (match[1] === '' && match[2] !== '') {
      // Suffix range: bytes=-500
      const suffix = Number(match[2]);
      start = Math.max(0, totalSize - suffix);
      end = totalSize - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalSize) {
      res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
      res.end();
      return;
    }
    end = Math.min(end, totalSize - 1);
    const chunkLen = end - start + 1;
    res.writeHead(206, {
      ...commonHeaders,
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Content-Length': String(chunkLen),
    });
    if (headOnly) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(fullPath, { start, end, highWaterMark: 256 * 1024 });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    ...commonHeaders,
    'Content-Length': String(totalSize),
  });
  if (headOnly) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 });
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

function deduplicateFilePath(targetFullPath) {
  if (!fs.existsSync(targetFullPath)) return targetFullPath;
  const dir = path.dirname(targetFullPath);
  const ext = path.extname(targetFullPath);
  const base = ext ? path.basename(targetFullPath, ext) : path.basename(targetFullPath);
  for (let i = 1; i < 10_000; i++) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

export async function streamUploadToPath(req, rootDir, relPath, options = {}) {
  const {
    overwrite = true,
    expectedSha256 = '',
    mtimeMs = 0,
  } = options;

  const resolved = resolveSafePath(rootDir, relPath);
  if (resolved.segments.length === 0) {
    throw new HttpError(400, '必须指定目标文件名');
  }

  const parentDir = path.dirname(resolved.fullPath);
  await fsp.mkdir(parentDir, { recursive: true });

  const finalFullPath = overwrite ? resolved.fullPath : deduplicateFilePath(resolved.fullPath);
  const tmpPath = path.join(
    parentDir,
    `.${path.basename(finalFullPath)}.${crypto.randomBytes(4).toString('hex')}.airlink.tmp`
  );

  const hash = crypto.createHash('sha256');
  let bytesWritten = 0;
  const startedAt = Date.now();

  const hasher = new Transform({
    transform(chunk, _enc, cb) {
      bytesWritten += chunk.length;
      hash.update(chunk);
      cb(null, chunk);
    },
  });

  try {
    const writeStream = fs.createWriteStream(tmpPath, { highWaterMark: 256 * 1024 });
    await pipeline(req, hasher, writeStream);

    const actualSha256 = hash.digest('hex');
    const cleanExpected = String(expectedSha256 || '').trim().toLowerCase();
    let verified = false;
    if (cleanExpected) {
      if (cleanExpected !== actualSha256) {
        await fsp.unlink(tmpPath).catch(() => {});
        throw new HttpError(422, '无损校验失败：SHA-256 哈希与源文件不一致，已丢弃损坏数据');
      }
      verified = true;
    }

    // Check Content-Length truncation if provided
    const declaredLen = req.headers['content-length'] !== undefined
      ? Number(req.headers['content-length'])
      : null;
    if (declaredLen !== null && !Number.isNaN(declaredLen) && declaredLen !== bytesWritten) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw new HttpError(400, `传输中断：预期 ${declaredLen} 字节，实际接收 ${bytesWritten} 字节`);
    }

    await fsp.rename(tmpPath, finalFullPath);

    const parsedMtime = Number(mtimeMs);
    if (parsedMtime > 0 && Number.isFinite(parsedMtime)) {
      const date = new Date(parsedMtime);
      await fsp.utimes(finalFullPath, date, date).catch(() => {});
    }

    const finalStat = await fsp.stat(finalFullPath);
    const finalRel = path.relative(path.resolve(rootDir), finalFullPath).replace(/\\/g, '/');

    return {
      ok: true,
      name: path.basename(finalFullPath),
      path: finalRel,
      fullPath: finalFullPath,
      size: bytesWritten,
      sha256: actualSha256,
      verified,
      mtimeMs: Math.round(finalStat.mtimeMs),
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function makeDirectory(root, relPath) {
  const resolved = resolveSafePath(root.path, relPath);
  if (resolved.segments.length === 0) {
    throw new HttpError(400, '请输入文件夹名称');
  }
  await fsp.mkdir(resolved.fullPath, { recursive: true });
  return { ok: true, path: resolved.relPath, name: path.basename(resolved.fullPath) };
}

export async function moveEntry(root, fromRelPath, toRelPath) {
  const src = resolveSafePath(root.path, fromRelPath);
  const dst = resolveSafePath(root.path, toRelPath);
  if (src.segments.length === 0 || dst.segments.length === 0) {
    throw new HttpError(400, '不能移动或重命名根目录');
  }
  if (!fs.existsSync(src.fullPath)) {
    throw new HttpError(404, '源文件或目录不存在');
  }
  await fsp.mkdir(path.dirname(dst.fullPath), { recursive: true });
  try {
    await fsp.rename(src.fullPath, dst.fullPath);
  } catch (err) {
    if (err.code === 'EXDEV') {
      await fsp.cp(src.fullPath, dst.fullPath, { recursive: true, preserveTimestamps: true });
      await fsp.rm(src.fullPath, { recursive: true, force: true });
    } else {
      throw new HttpError(400, `移动或重命名失败: ${err.message}`);
    }
  }
  return { ok: true, fromPath: src.relPath, toPath: dst.relPath };
}

export async function copyEntry(root, fromRelPath, toRelPath) {
  const src = resolveSafePath(root.path, fromRelPath);
  const dst = resolveSafePath(root.path, toRelPath);
  if (src.segments.length === 0 || dst.segments.length === 0) {
    throw new HttpError(400, '路径无效');
  }
  if (!fs.existsSync(src.fullPath)) {
    throw new HttpError(404, '源文件或目录不存在');
  }
  await fsp.mkdir(path.dirname(dst.fullPath), { recursive: true });
  await fsp.cp(src.fullPath, dst.fullPath, { recursive: true, preserveTimestamps: true });
  return { ok: true, fromPath: src.relPath, toPath: dst.relPath };
}

export async function deleteEntry(root, relPath) {
  const resolved = resolveSafePath(root.path, relPath);
  if (resolved.segments.length === 0) {
    throw new HttpError(403, '禁止删除整个共享根目录');
  }
  if (!fs.existsSync(resolved.fullPath)) {
    throw new HttpError(404, '目标不存在');
  }
  await fsp.rm(resolved.fullPath, { recursive: true, force: true });
  return { ok: true, path: resolved.relPath };
}
