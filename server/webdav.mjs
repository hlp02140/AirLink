import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  HttpError,
  copyEntry,
  deleteEntry,
  guessMime,
  makeDirectory,
  moveEntry,
  resolveSafePath,
  streamDownload,
  streamUploadToPath,
} from './fs-service.mjs';

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function encodeHrefPath(parts) {
  if (parts.length === 0) return '/';
  return '/' + parts.map((p) => encodeURIComponent(p)).join('/');
}

function buildPropResponse(href, displayName, { isDir, size = 0, mtimeMs = Date.now(), mime = 'application/octet-stream' }) {
  const dt = new Date(mtimeMs || Date.now());
  const lastMod = dt.toUTCString();
  const created = dt.toISOString();
  const etag = `"${Math.round(mtimeMs || 0)}-${size}"`;
  const resourceType = isDir ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>';
  const sizeProp = isDir
    ? '<D:getcontentlength>0</D:getcontentlength>'
    : `<D:getcontentlength>${size}</D:getcontentlength><D:getcontenttype>${escapeXml(mime)}</D:getcontenttype>`;
  return `<D:response>
  <D:href>${escapeXml(href)}</D:href>
  <D:propstat>
    <D:prop>
      <D:displayname>${escapeXml(displayName)}</D:displayname>
      ${resourceType}
      ${sizeProp}
      <D:creationdate>${escapeXml(created)}</D:creationdate>
      <D:getlastmodified>${escapeXml(lastMod)}</D:getlastmodified>
      <D:getetag>${escapeXml(etag)}</D:getetag>
      <D:supportedlock>
        <D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>
      </D:supportedlock>
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`;
}

export function sendDavOptions(res) {
  res.writeHead(200, {
    DAV: '1, 2',
    Allow: 'OPTIONS, PROPFIND, PROPPATCH, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, LOCK, UNLOCK',
    'MS-Author-Via': 'DAV',
    'Content-Length': '0',
  });
  res.end();
}

// Minimal 207 collection stub so Windows WebClient (mrxdav.sys) parent-path walk succeeds without leaking tokens
export function sendDavStubCollection(res, href, displayName = 'AirLink') {
  const xml = `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n${buildPropResponse(href, displayName, { isDir: true })}\n</D:multistatus>`;
  const buf = Buffer.from(xml, 'utf8');
  res.writeHead(207, {
    'Content-Type': 'application/xml; charset=utf-8',
    'Content-Length': String(buf.length),
  });
  res.end(buf);
}

function sendBrowserHintHtml(res, deviceName) {
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>轻传 AirLink · 网络磁盘接口</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#f6f6f4;color:#111827;display:grid;place-items:center;min-height:100vh;margin:0;padding:20px}.card{background:#fff;border:1px solid rgba(15,23,42,.08);border-radius:16px;padding:24px;max-width:440px;text-align:center;box-shadow:0 8px 28px rgba(15,23,42,.06)}a{display:inline-block;margin-top:14px;padding:10px 20px;border-radius:10px;background:#111827;color:#fff;text-decoration:none;font-weight:600}</style></head><body><div class="card"><h2 style="margin:0 0 8px">这是 WebDAV 网络磁盘挂载地址</h2><p style="margin:0;color:#5b6370;font-size:14px;line-height:1.6">当前路径用于 Windows「此电脑」或支持 WebDAV 的文件管理器挂载「${escapeXml(deviceName)}」。<br/>如需直接在浏览器中查看与互传文件，请打开轻传可视化网页端：</p><a href="/">打开轻传可视化文件管理</a></div></body></html>`;
  const buf = Buffer.from(html, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(buf.length),
  });
  res.end(buf);
}

function parseDavSubpath(pathname, baseSegments) {
  const rawSegments = pathname
    .split('/')
    .filter(Boolean)
    .map((s) => decodeURIComponent(s));
  const rest = rawSegments.slice(baseSegments.length);
  if (rest.length === 0) {
    return { rootId: null, relPath: '' };
  }
  return {
    rootId: rest[0],
    relPath: rest.slice(1).join('/'),
  };
}

export async function handleWebDav(req, res, { configStore, permission, baseSegments }) {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const method = req.method.toUpperCase();

  if (method === 'OPTIONS') {
    sendDavOptions(res);
    return;
  }

  const { rootId, relPath } = parseDavSubpath(url.pathname, baseSegments);
  const canWrite = permission === 'write' && configStore.state.allowWrite;

  // WebDAV Class-2 lock/unlock/proppatch stubs required by Windows Explorer (mrxdav.sys) for saving & editing files
  if (method === 'LOCK') {
    if (!canWrite) throw new HttpError(403, '目标设备当前为只读模式');
    for await (const _ of req) { /* drain */ }
    const lockToken = `opaquelocktoken:${crypto.randomUUID()}`;
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="DAV:">
  <D:lockdiscovery>
    <D:activelock>
      <D:locktype><D:write/></D:locktype>
      <D:lockscope><D:exclusive/></D:lockscope>
      <D:depth>infinity</D:depth>
      <D:timeout>Second-3600</D:timeout>
      <D:locktoken><D:href>${lockToken}</D:href></D:locktoken>
    </D:activelock>
  </D:lockdiscovery>
</D:prop>`;
    const buf = Buffer.from(xml, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Lock-Token': `<${lockToken}>`,
      'Content-Length': String(buf.length),
    });
    res.end(buf);
    return;
  }

  if (method === 'UNLOCK') {
    for await (const _ of req) { /* drain */ }
    res.writeHead(204, { 'Content-Length': '0' });
    res.end();
    return;
  }

  if (method === 'PROPPATCH') {
    if (!canWrite) throw new HttpError(403, '目标设备当前为只读模式');
    for await (const _ of req) { /* drain */ }
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>${escapeXml(url.pathname)}</D:href>
    <D:propstat>
      <D:prop/>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;
    const buf = Buffer.from(xml, 'utf8');
    res.writeHead(207, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Content-Length': String(buf.length),
    });
    res.end(buf);
    return;
  }

  // Virtual root listing of all shared roots
  if (!rootId) {
    if (method === 'GET' || method === 'HEAD') {
      if (method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': '0' });
        res.end();
      } else {
        sendBrowserHintHtml(res, configStore.state.deviceName);
      }
      return;
    }
    if (method === 'PROPFIND') {
      for await (const _ of req) { /* drain XML body cleanly */ }
      const depth = req.headers.depth ?? '1';
      const responses = [
        buildPropResponse(`${encodeHrefPath(baseSegments)}/`, configStore.state.deviceName, { isDir: true }),
      ];
      if (depth !== '0') {
        for (const root of configStore.getActiveRoots()) {
          responses.push(
            buildPropResponse(`${encodeHrefPath([...baseSegments, root.id])}/`, root.name, { isDir: true })
          );
        }
      }
      const xml = `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n${responses.join('\n')}\n</D:multistatus>`;
      const buf = Buffer.from(xml, 'utf8');
      res.writeHead(207, {
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Length': String(buf.length),
      });
      res.end(buf);
      return;
    }
    throw new HttpError(405, '不支持对虚拟根目录执行此操作');
  }

  const root = configStore.findRoot(rootId);
  if (!root) {
    throw new HttpError(404, '共享目录不存在');
  }

  const resolved = resolveSafePath(root.path, relPath);

  if (method === 'PROPFIND') {
    for await (const _ of req) { /* drain */ }
    const depth = req.headers.depth ?? '1';
    let stat;
    try {
      stat = await fsp.stat(resolved.fullPath);
    } catch {
      throw new HttpError(404, '目标不存在');
    }

    const baseHrefParts = [...baseSegments, root.id, ...resolved.segments];
    const selfHref = encodeHrefPath(baseHrefParts) + (stat.isDirectory() ? '/' : '');
    const selfName = resolved.segments.length === 0 ? root.name : path.basename(resolved.fullPath);
    const responses = [
      buildPropResponse(selfHref, selfName, {
        isDir: stat.isDirectory(),
        size: stat.isDirectory() ? 0 : stat.size,
        mtimeMs: stat.mtimeMs,
        mime: stat.isDirectory() ? 'inode/directory' : guessMime(resolved.fullPath),
      }),
    ];

    if (stat.isDirectory() && depth !== '0') {
      let entries = [];
      try {
        entries = await fsp.readdir(resolved.fullPath, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (entry.name.endsWith('.airlink.tmp')) continue;
        const childFull = path.join(resolved.fullPath, entry.name);
        let childStat;
        try {
          childStat = await fsp.stat(childFull);
        } catch {
          continue;
        }
        const isDir = childStat.isDirectory();
        const childHref = encodeHrefPath([...baseHrefParts, entry.name]) + (isDir ? '/' : '');
        responses.push(
          buildPropResponse(childHref, entry.name, {
            isDir,
            size: isDir ? 0 : childStat.size,
            mtimeMs: childStat.mtimeMs,
            mime: isDir ? 'inode/directory' : guessMime(entry.name),
          })
        );
      }
    }

    const xml = `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n${responses.join('\n')}\n</D:multistatus>`;
    const buf = Buffer.from(xml, 'utf8');
    res.writeHead(207, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Content-Length': String(buf.length),
    });
    res.end(buf);
    return;
  }

  if (method === 'GET' || method === 'HEAD') {
    if (fs.existsSync(resolved.fullPath) && fs.statSync(resolved.fullPath).isDirectory()) {
      if (method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': '0' });
        res.end();
      } else {
        sendBrowserHintHtml(res, configStore.state.deviceName);
      }
      return;
    }
    await streamDownload(req, res, resolved.fullPath, {
      forceDownload: false,
      headOnly: method === 'HEAD',
    });
    return;
  }

  if (!canWrite) {
    throw new HttpError(403, '目标设备当前为只读模式，禁止修改文件');
  }

  if (method === 'PUT') {
    const existed = fs.existsSync(resolved.fullPath);
    await streamUploadToPath(req, root.path, relPath, { overwrite: true });
    res.writeHead(existed ? 204 : 201, { 'Content-Length': '0' });
    res.end();
    return;
  }

  if (method === 'MKCOL') {
    if (fs.existsSync(resolved.fullPath)) {
      throw new HttpError(405, '目录已存在');
    }
    await makeDirectory(root, relPath);
    res.writeHead(201, { 'Content-Length': '0' });
    res.end();
    return;
  }

  if (method === 'DELETE') {
    await deleteEntry(root, relPath);
    res.writeHead(204, { 'Content-Length': '0' });
    res.end();
    return;
  }

  if (method === 'MOVE' || method === 'COPY') {
    const destHeader = req.headers.destination;
    if (!destHeader) throw new HttpError(400, '缺少 Destination 请求头');
    const destUrl = new URL(destHeader, `http://${req.headers.host || '127.0.0.1'}`);
    const dest = parseDavSubpath(destUrl.pathname, baseSegments);
    if (dest.rootId !== root.id) {
      throw new HttpError(403, '暂不支持跨共享根目录移动或复制');
    }
    if (method === 'MOVE') {
      await moveEntry(root, relPath, dest.relPath);
    } else {
      await copyEntry(root, relPath, dest.relPath);
    }
    res.writeHead(201, { 'Content-Length': '0' });
    res.end();
    return;
  }

  throw new HttpError(405, `不支持的 WebDAV 方法: ${method}`);
}
