import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { APP_VERSION, PROTOCOL_VERSION, REPO_URL } from './config.mjs';
import {
  ChatStore,
  deduplicateInDir,
  extractClipboardMediaWindows,
  inspectClipboardWindows,
} from './chat-store.mjs';
import { buildOfflineDocumentPreview } from './doc-preview.mjs';
import {
  HttpError,
  computeFileSha256,
  copyEntry,
  deleteEntry,
  guessMime,
  listDirectory,
  makeDirectory,
  moveEntry,
  resolveSafePath,
  statFile,
  streamDownload,
  streamUploadToPath,
} from './fs-service.mjs';
import { getNetworkInterfacesInfo, getPreferredAddress } from './network.mjs';
import { handleWebDav, sendDavOptions, sendDavStubCollection } from './webdav.mjs';

function isLoopbackIp(rawIp = '') {
  const ip = rawIp.replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1';
}

function cleanClientIp(rawIp = '') {
  return String(rawIp || '').replace(/^::ffff:/, '');
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, X-File-Mtime, X-File-Sha256, X-Pair-Pin, Depth, Destination, Lock-Token, Timeout, Overwrite'
  );
  res.setHeader('Access-Control-Expose-Headers', 'X-File-Size, X-File-Mtime, Content-Disposition');
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'JSON 格式无效');
  }
}

function extractAuth(req, url) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return { type: 'bearer', value: authHeader.slice(7).trim() };
  }
  if (authHeader.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx >= 0) {
        return { type: 'basic', user: decoded.slice(0, idx), value: decoded.slice(idx + 1) };
      }
    } catch {
      return null;
    }
  }
  const queryToken = url.searchParams.get('token');
  if (queryToken) {
    return { type: 'query', value: queryToken };
  }
  return null;
}

function pickFolderWindows() {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('仅 Windows 支持原生文件夹选择框'));
      return;
    }
    // Encode selected path as UTF-8 Base64 so Chinese characters are 100% immune to Windows GBK console codepage
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dlg.Description = "选择文件夹"',
      '$dlg.UseDescriptionForTitle = $true',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dlg.SelectedPath))) }',
    ].join('; ');
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { timeout: 60_000 }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      const b64 = stdout.trim();
      if (!b64) {
        resolve('');
        return;
      }
      resolve(Buffer.from(b64, 'base64').toString('utf8'));
    });
  });
}

function openExternalWindows(target) {
  if (process.platform !== 'win32') return false;
  try {
    const child = spawn('cmd.exe', ['/c', 'start', '', target], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function openExplorerPathWindows(targetPath, selectFile = false) {
  if (process.platform !== 'win32') return false;
  try {
    const resolved = path.resolve(targetPath);
    const exists = fs.existsSync(resolved);
    const isFile = exists && fs.statSync(resolved).isFile();
    const safeQuoted = (p) => `"${String(p).replace(/"/g, '')}"`;
    // explorer.exe requires /select,"<path>" verbatim — wrapping the whole "/select,..." breaks paths with spaces or "(1)" duplicates
    const args = selectFile && isFile
      ? [`/select,${safeQuoted(resolved)}`]
      : [safeQuoted(isFile ? path.dirname(resolved) : resolved)];
    const child = spawn('explorer.exe', args, {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function decodeWindowsConsole(buf) {
  if (!buf || buf.length === 0) return '';
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

function runExe(file, args, timeout = 15_000) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'buffer', timeout, windowsHide: true }, (err, stdout, stderr) => {
      const outText = decodeWindowsConsole(stdout);
      const errText = decodeWindowsConsole(stderr);
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: outText, stderr: errText, combined: `${outText}\n${errText}`.trim() });
    });
  });
}

async function mountWebDavWindows(host, port, token) {
  if (process.platform !== 'win32') {
    return { ok: false, message: '仅 Windows 支持一键映射网络磁盘' };
  }
  const unc = `\\\\${host}@${port}\\DavWWWRoot\\dav\\${token}`;
  const httpUrl = `http://${host}:${port}/dav/${token}/`;

  // Ensure Windows WebClient service is running (best-effort; succeeds when already running)
  await runExe('sc.exe', ['start', 'WebClient'], 4000);

  // Reuse already-mounted drive letter if this exact remote path is already connected
  const existing = await runExe('net.exe', ['use'], 5000);
  for (const line of existing.stdout.split(/\r?\n/)) {
    if (line.includes(`${host}@${port}`) || line.includes(`${host}:${port}`)) {
      const m = /\s([A-Z]:)\s/i.exec(` ${line} `);
      if (m) {
        const drive = m[1].toUpperCase();
        openExplorerPathWindows(`${drive}\\`, false);
        return { ok: true, drive, unc, message: `该设备已映射为磁盘 ${drive}，已为你打开资源管理器` };
      }
    }
  }

  // Direct net.exe invocation (zero PowerShell/cmd quote escaping!)
  let attempt = await runExe('net.exe', ['use', '*', unc], 15_000);
  if (attempt.code !== 0) {
    const httpAttempt = await runExe('net.exe', ['use', '*', httpUrl], 15_000);
    if (httpAttempt.code === 0) attempt = httpAttempt;
  }

  if (attempt.code === 0) {
    const driveMatch = /([A-Z]:)/i.exec(attempt.stdout);
    const drive = driveMatch ? driveMatch[1].toUpperCase() : '';
    if (drive) openExplorerPathWindows(`${drive}\\`, false);
    else openExplorerPathWindows(unc, false);
    return {
      ok: true,
      drive,
      unc,
      message: drive ? `已成功映射为本地磁盘 ${drive} 并打开资源管理器` : '已成功挂载网络磁盘并打开资源管理器',
    };
  }

  const hint = attempt.combined.replace(/\s+/g, ' ').trim();
  return {
    ok: false,
    unc,
    message: `挂载失败（${hint || '未知错误'}）。请确认手机端已更新到最新版且保持轻传在前台/后台运行，并位于同一局域网。`,
  };
}

async function collectFilesForPush(rootPath, relPaths) {
  const out = [];
  const walk = async (fullPath, relBase) => {
    const st = await fsp.stat(fullPath);
    if (st.isFile()) {
      out.push({ fullPath, relPath: relBase.replace(/\\/g, '/'), size: st.size, mtimeMs: Math.round(st.mtimeMs) });
    } else if (st.isDirectory()) {
      const entries = await fsp.readdir(fullPath, { withFileTypes: true });
      for (const e of entries) {
        if (e.name.endsWith('.airlink.tmp')) continue;
        await walk(path.join(fullPath, e.name), `${relBase}/${e.name}`);
      }
    }
  };
  for (const rp of relPaths) {
    const resolved = resolveSafePath(rootPath, rp);
    if (!fs.existsSync(resolved.fullPath)) continue;
    const baseName = path.basename(resolved.fullPath);
    await walk(resolved.fullPath, baseName);
  }
  return out;
}

function streamPushSingleFile({ fileItem, targetHost, targetPort, targetToken, senderName, syncKey = '' }) {
  return new Promise(async (resolve, reject) => {
    try {
      const startedAt = Date.now();
      const sha256 = await computeFileSha256(fileItem.fullPath);
      const qs = new URLSearchParams({
        name: path.basename(fileItem.fullPath),
        relPath: fileItem.relPath,
        mtime: String(fileItem.mtimeMs),
        sha256,
        senderName,
      });
      if (syncKey) qs.set('syncKey', syncKey);
      const req = http.request(
        {
          host: targetHost,
          port: Number(targetPort) || 52384,
          path: `/api/v1/transfer/send?${qs.toString()}`,
          method: 'POST',
          agent: false,
          headers: {
            Authorization: `Bearer ${targetToken}`,
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(fileItem.size),
            Connection: 'close',
          },
        },
        (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { raw += c; });
          res.on('end', () => {
            try {
              const data = JSON.parse(raw || '{}');
              if (res.statusCode >= 200 && res.statusCode < 300) {
                resolve({ ...data, sha256, durationMs: Math.max(1, Date.now() - startedAt) });
              } else {
                const err = new Error(data.error || `对方拒收 (${res.statusCode})`);
                err.status = res.statusCode;
                reject(err);
              }
            } catch {
              reject(new Error(`对方响应异常 (${res.statusCode})`));
            }
          });
        }
      );
      req.on('error', reject);
      const rs = fs.createReadStream(fileItem.fullPath, { highWaterMark: 256 * 1024 });
      rs.on('error', (err) => { req.destroy(err); reject(err); });
      rs.pipe(req);
    } catch (err) {
      reject(err);
    }
  });
}

function streamPullSingleFile({ sourceHost, sourcePort, sourceToken, rootId, relPath, receiveDir }) {
  return new Promise((resolve, reject) => {
    const qs = new URLSearchParams({ root: rootId, path: relPath, download: '1' });
    const req = http.get(
      {
        host: sourceHost,
        port: Number(sourcePort) || 52384,
        path: `/api/v1/fs/download?${qs.toString()}`,
        agent: false,
        headers: { Authorization: `Bearer ${sourceToken}`, Connection: 'close' },
      },
      async (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          const err = new Error(`下载失败 (${res.statusCode})`);
          err.status = res.statusCode;
          reject(err);
          return;
        }
        try {
          const mtimeMs = Number(res.headers['x-file-mtime'] || 0);
          const fileName = path.basename(relPath.replace(/\\/g, '/'));
          const result = await streamUploadToPath(res, receiveDir, fileName, {
            overwrite: false,
            mtimeMs,
          });
          resolve(result);
        } catch (err) {
          reject(err);
        }
      }
    );
    req.on('error', reject);
  });
}

function postJsonToPeer({ host, port, path: reqPath, token, payload }) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request(
      {
        host,
        port: Number(port) || 52384,
        path: reqPath,
        method: 'POST',
        agent: false,
        timeout: 10_000,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(body.length),
          Connection: 'close',
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let data = {};
          try { data = JSON.parse(raw || '{}'); } catch {}
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(data);
          } else {
            const err = new Error(data.error || `同步失败 (${res.statusCode})`);
            err.status = res.statusCode;
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(new Error('连接对方设备超时')); });
    req.on('error', reject);
    req.end(body);
  });
}

function streamPushChatFileToPeer({
  filePath,
  fileName,
  sha256,
  mtimeMs,
  chatId,
  chatName,
  messageId,
  senderDeviceId,
  senderName,
  targetHost,
  targetPort,
  targetToken,
}) {
  return new Promise((resolve, reject) => {
    try {
      const st = fs.statSync(filePath);
      const qs = new URLSearchParams({
        chatId,
        chatName,
        name: fileName,
        mtime: String(Math.round(mtimeMs || st.mtimeMs)),
        sha256: sha256 || '',
        messageId,
        senderDeviceId,
        senderName,
      });
      const req = http.request(
        {
          host: targetHost,
          port: Number(targetPort) || 52384,
          path: `/api/v1/chat/incoming/file?${qs.toString()}`,
          method: 'POST',
          agent: false,
          headers: {
            Authorization: `Bearer ${targetToken}`,
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(st.size),
            Connection: 'close',
          },
        },
        (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { raw += c; });
          res.on('end', () => {
            let data = {};
            try { data = JSON.parse(raw || '{}'); } catch {}
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(data);
            } else {
              const err = new Error(data.error || `对方拒收 (${res.statusCode})`);
              err.status = res.statusCode;
              reject(err);
            }
          });
        }
      );
      req.on('error', reject);
      const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
      rs.on('error', (err) => { req.destroy(err); reject(err); });
      rs.pipe(req);
    } catch (err) {
      reject(err);
    }
  });
}

async function collectFilesFromAbsolutePaths(absPaths) {
  const out = [];
  const walk = async (fullPath) => {
    const st = await fsp.stat(fullPath);
    if (st.isFile()) {
      if (!path.basename(fullPath).endsWith('.airlink.tmp')) {
        out.push({ fullPath, name: path.basename(fullPath), size: st.size, mtimeMs: Math.round(st.mtimeMs) });
      }
    } else if (st.isDirectory()) {
      const entries = await fsp.readdir(fullPath, { withFileTypes: true });
      for (const e of entries) {
        if (e.name.endsWith('.airlink.tmp')) continue;
        await walk(path.join(fullPath, e.name));
      }
    }
  };
  for (const p of absPaths) {
    if (fs.existsSync(p)) await walk(p);
  }
  return out;
}

export function createPeerHttpServer({ configStore, discovery, webDir, embeddedWebAssets = null, httpPort }) {
  const sseClients = new Set();
  const chatStore = new ChatStore(() => configStore.state.receiveDir);

  function emitEvent(eventName, data) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function resolveCallerPermission(req, url) {
    const auth = extractAuth(req, url);
    if (auth && auth.value) {
      if (isLoopbackIp(req.socket.remoteAddress) && auth.value === configStore.localToken) {
        return { isLocal: true, permission: 'write', client: null };
      }
      const client = configStore.verifyClientToken(auth.value);
      if (client) {
        return {
          isLocal: false,
          permission: configStore.getClientEffectivePermission(client),
          client,
        };
      }
      // Allow WebDAV BasicAuth using the live 6-digit PIN for quick Windows Explorer mapping
      if (auth.type === 'basic' && auth.value === configStore.currentPin) {
        return {
          isLocal: false,
          permission: configStore.state.allowWrite ? 'write' : 'read',
          client: { deviceName: 'WebDAV 挂载设备', permission: configStore.state.allowWrite ? 'write' : 'read' },
        };
      }
    }
    return { isLocal: false, permission: 'none', client: null };
  }

  function requireLocalHost(req) {
    if (!isLoopbackIp(req.socket.remoteAddress)) {
      throw new HttpError(403, '仅允许本机管理此设备');
    }
    const origin = req.headers.origin;
    if (
      origin &&
      origin !== `http://127.0.0.1:${httpPort}` &&
      origin !== `http://localhost:${httpPort}`
    ) {
      throw new HttpError(403, '禁止跨源访问本机管理接口');
    }
  }

  function buildLocalState() {
    const interfaces = getNetworkInterfacesInfo();
    const preferredIp = getPreferredAddress(configStore.state.mode);
    const hotspotIface = interfaces.find((i) => i.kind === 'hotspot-host' || i.kind === 'hotspot-client') || null;
    const baseUrl = `http://${preferredIp}:${httpPort}`;
    const pairUrl = `${baseUrl}/?pair=${encodeURIComponent(configStore.qrToken)}`;
    return {
      self: {
        deviceId: configStore.state.deviceId,
        deviceName: configStore.state.deviceName,
        platform: configStore.state.platform,
        version: APP_VERSION,
        repoUrl: REPO_URL,
        port: httpPort,
        localToken: configStore.localToken,
        allowWrite: configStore.state.allowWrite,
        syncDeleteTransfers: Boolean(configStore.state.syncDeleteTransfers),
        mode: configStore.state.mode,
        receiveDir: configStore.state.receiveDir,
        exposeAllDrives: configStore.state.exposeAllDrives,
        hotspotSsid: configStore.state.hotspotSsid,
        hotspotPassword: configStore.state.hotspotPassword,
      },
      network: {
        preferredIp,
        baseUrl,
        pairUrl,
        webdavUrl: `${baseUrl}/webdav/`,
        hotspotDetected: Boolean(hotspotIface),
        hotspotInfo: hotspotIface,
        interfaces,
      },
      pairing: {
        pin: configStore.currentPin,
        qrToken: configStore.qrToken,
        pendingRequests: configStore.listPendingRequests(),
      },
      roots: configStore.getActiveRoots(),
      discoveredPeers: discovery.listPeers(),
      trustedPeers: Object.values(configStore.state.trustedPeers),
      authorizedClients: Object.values(configStore.state.authorizedClients).map((c) => ({
        deviceId: c.deviceId,
        deviceName: c.deviceName,
        platform: c.platform,
        permission: c.permission,
        effectivePermission: configStore.getClientEffectivePermission(c),
        token: c.token,
        createdAt: c.createdAt,
        lastSeenAt: c.lastSeenAt,
      })),
      transfers: configStore.state.transfers,
    };
  }

  async function syncDeleteRecordsToPeers(removedRecords = [], clearAll = false) {
    const onlineMap = new Map((discovery.listPeers() || []).map((p) => [p.deviceId, p]));
    const trustedMap = configStore.state.trustedPeers || {};
    const targets = new Map(); // peerDeviceId -> { host, port, token, items[] }

    if (clearAll) {
      for (const [devId, tp] of Object.entries(trustedMap)) {
        if (!tp?.token) continue;
        const live = onlineMap.get(devId);
        const host = live?.host || tp.host;
        const port = live?.port || tp.port || 52384;
        if (host) targets.set(devId, { host, port, token: tp.token, clearAll: true, items: [] });
      }
    } else {
      for (const rec of removedRecords) {
        const devId = rec.peerDeviceId;
        if (!devId) continue;
        const tp = trustedMap[devId];
        if (!tp?.token) continue;
        const live = onlineMap.get(devId);
        const host = live?.host || tp.host;
        const port = live?.port || tp.port || 52384;
        if (!host) continue;
        if (!targets.has(devId)) targets.set(devId, { host, port, token: tp.token, clearAll: false, items: [] });
        targets.get(devId).items.push({
          syncKey: rec.syncKey || '',
          peerTransferId: rec.peerTransferId || '',
          transferId: rec.id || '',
          sha256: rec.sha256 || '',
          fileName: rec.fileName || '',
          size: Number(rec.size) || 0,
        });
      }
    }

    let syncedPeers = 0;
    await Promise.all(
      [...targets.values()].map(async (t) => {
        try {
          await postJsonToPeer({
            host: t.host,
            port: t.port,
            path: '/api/v1/transfer/sync-delete',
            token: t.token,
            payload: { clearAll: t.clearAll, items: t.items },
          });
          syncedPeers++;
        } catch {
          // Best-effort: offline peer does not block local deletion
        }
      })
    );
    return syncedPeers;
  }

  async function serveStatic(req, res, pathname) {
    const cleanPath = pathname === '/' ? '/index.html' : pathname;
    if (embeddedWebAssets) {
      const key = cleanPath.replace(/^\/+/, '');
      const buf = embeddedWebAssets.get(key) || embeddedWebAssets.get('index.html');
      if (!buf) throw new HttpError(404, '页面未找到');
      const mimePath = embeddedWebAssets.has(key) ? key : 'index.html';
      res.writeHead(200, {
        'Content-Type': guessMime(mimePath),
        'Cache-Control': 'no-cache',
        'Content-Length': String(buf.length),
      });
      res.end(req.method === 'HEAD' ? undefined : buf);
      return;
    }
    const resolved = resolveSafePath(webDir, cleanPath);
    if (!fs.existsSync(resolved.fullPath) || fs.statSync(resolved.fullPath).isDirectory()) {
      const indexFile = path.join(webDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        const content = await fsp.readFile(indexFile);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(content.length) });
        res.end(req.method === 'HEAD' ? undefined : content);
        return;
      }
      throw new HttpError(404, '页面未找到');
    }
    const content = await fsp.readFile(resolved.fullPath);
    res.writeHead(200, {
      'Content-Type': guessMime(resolved.fullPath),
      'Cache-Control': 'no-cache',
      'Content-Length': String(content.length),
    });
    res.end(req.method === 'HEAD' ? undefined : content);
  }

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(req, res);

    try {
      const url = new URL(req.url, `http://${req.headers.host || `127.0.0.1:${httpPort}`}`);
      const pathname = url.pathname;
      const method = req.method.toUpperCase();

      // Windows WebClient (mrxdav.sys) root OPTIONS and parent-path PROPFIND probes
      if (method === 'OPTIONS' && !pathname.startsWith('/api/')) {
        sendDavOptions(res);
        return;
      }
      if (method === 'PROPFIND' && (pathname === '/' || pathname === '/dav' || pathname === '/dav/')) {
        for await (const _ of req) { /* drain */ }
        sendDavStubCollection(res, pathname.endsWith('/') ? pathname : `${pathname}/`, configStore.state.deviceName);
        return;
      }

      // WebDAV routes: /webdav/... (Basic/Bearer auth) and /dav/<token>/... (token-in-path for Windows Explorer HTTP mount)
      if (pathname === '/webdav' || pathname.startsWith('/webdav/')) {
        if (method === 'OPTIONS') {
          sendDavOptions(res);
          return;
        }
        const caller = resolveCallerPermission(req, url);
        if (caller.permission === 'none') {
          // If opened directly in a normal web browser via GET, show friendly redirect hint instead of 401/error
          if (method === 'GET' && String(req.headers.accept || '').includes('text/html')) {
            await handleWebDav(req, res, { configStore, permission: 'read', baseSegments: ['webdav'] });
            return;
          }
          res.writeHead(401, {
            'WWW-Authenticate': 'Basic realm="AirLink WebDAV (Username: airlink, Password: PIN or Token)"',
            'Content-Length': '0',
          });
          res.end();
          return;
        }
        await handleWebDav(req, res, {
          configStore,
          permission: caller.permission,
          baseSegments: ['webdav'],
        });
        return;
      }

      if (pathname.startsWith('/dav/')) {
        const parts = pathname.split('/').filter(Boolean);
        const tokenSeg = parts[1] ? decodeURIComponent(parts[1]) : '';
        if (method === 'OPTIONS') {
          sendDavOptions(res);
          return;
        }
        const client = configStore.verifyClientToken(tokenSeg);
        const perm = client
          ? configStore.getClientEffectivePermission(client)
          : tokenSeg === configStore.currentPin
            ? (configStore.state.allowWrite ? 'write' : 'read')
            : 'none';
        if (perm === 'none') {
          throw new HttpError(401, 'WebDAV 访问令牌无效或已撤销');
        }
        await handleWebDav(req, res, {
          configStore,
          permission: perm,
          baseSegments: ['dav', tokenSeg],
        });
        return;
      }

      if (method === 'OPTIONS') {
        res.writeHead(204, { 'Content-Length': '0' });
        res.end();
        return;
      }

      // Public Peer Handshake
      if (pathname === '/api/v1/info' && method === 'GET') {
        const caller = resolveCallerPermission(req, url);
        const sameOriginLoopback =
          isLoopbackIp(req.socket.remoteAddress) &&
          (!req.headers.origin ||
            req.headers.origin === `http://127.0.0.1:${httpPort}` ||
            req.headers.origin === `http://localhost:${httpPort}`);
        sendJson(res, 200, {
          protocol: PROTOCOL_VERSION,
          deviceId: configStore.state.deviceId,
          deviceName: configStore.state.deviceName,
          platform: configStore.state.platform,
          version: APP_VERSION,
          repoUrl: REPO_URL,
          port: httpPort,
          allowWrite: configStore.state.allowWrite,
          mode: configStore.state.mode,
          requiresPair: true,
          isLocalHost: sameOriginLoopback,
          paired: caller.permission !== 'none',
          permission: caller.permission,
          timestamp: Date.now(),
        });
        return;
      }

      // Pairing request (by 6-digit PIN, QR token, or interactive approval)
      if (pathname === '/api/v1/pair/request' && method === 'POST') {
        const body = await readJsonBody(req);
        const pin = String(body.pin || '').trim();
        const qrToken = String(body.qrToken || '').trim();
        const requestedPermission = body.requestedPermission === 'read' ? 'read' : 'write';

        if ((pin && pin === configStore.currentPin) || (qrToken && qrToken === configStore.qrToken)) {
          const client = configStore.authorizeClient({
            deviceId: body.deviceId,
            deviceName: body.deviceName || `设备 (${cleanClientIp(req.socket.remoteAddress)})`,
            platform: body.platform || 'web',
            permission: requestedPermission,
          });
          emitEvent('state_changed', { reason: 'client_paired', deviceName: client.deviceName });
          sendJson(res, 200, {
            status: 'approved',
            token: client.token,
            permission: configStore.getClientEffectivePermission(client),
            deviceId: configStore.state.deviceId,
            deviceName: configStore.state.deviceName,
            platform: configStore.state.platform,
          });
          return;
        }

        if (pin || qrToken) {
          throw new HttpError(401, '配对码或二维码已失效，请检查目标设备上的 6 位配对码');
        }

        const pairReq = configStore.createPairRequest({
          deviceId: body.deviceId,
          deviceName: body.deviceName || `设备 (${cleanClientIp(req.socket.remoteAddress)})`,
          platform: body.platform || 'web',
          ip: cleanClientIp(req.socket.remoteAddress),
          requestedPermission,
        });
        emitEvent('pair_request', pairReq);
        sendJson(res, 202, {
          status: 'pending',
          requestId: pairReq.requestId,
        });
        return;
      }

      if (pathname === '/api/v1/pair/status' && method === 'GET') {
        const requestId = url.searchParams.get('requestId') || '';
        const pairReq = configStore.getPairRequest(requestId);
        if (!pairReq) {
          sendJson(res, 200, { status: 'expired' });
          return;
        }
        if (pairReq.status === 'approved') {
          sendJson(res, 200, {
            status: 'approved',
            token: pairReq.token,
            permission: pairReq.permission,
            deviceId: configStore.state.deviceId,
            deviceName: configStore.state.deviceName,
            platform: configStore.state.platform,
          });
          return;
        }
        sendJson(res, 200, { status: pairReq.status });
        return;
      }

      // Mutual hard-delete unpair: removes caller from BOTH authorizedClients and trustedPeers on this device
      if (pathname === '/api/v1/pair/unpair' && method === 'POST') {
        const caller = resolveCallerPermission(req, url);
        if (caller.permission === 'none' || !caller.client) {
          throw new HttpError(401, '未授权或凭证已失效');
        }
        const callerId = caller.client.deviceId;
        configStore.unpairByDeviceId(callerId);
        discovery.forgetPeer(callerId);
        emitEvent('state_changed', { reason: 'peer_unpaired', deviceId: callerId });
        sendJson(res, 200, { ok: true, unpaired: true });
        return;
      }

      // Local-only Admin Endpoints (127.0.0.1 / ::1 strictly)
      if (pathname.startsWith('/api/v1/local/')) {
        requireLocalHost(req);

        if (pathname === '/api/v1/local/events' && method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
          sseClients.add(res);
          const keepAlive = setInterval(() => {
            try {
              res.write(': ping\n\n');
            } catch {
              clearInterval(keepAlive);
              sseClients.delete(res);
            }
          }, 20_000);
          req.on('close', () => {
            clearInterval(keepAlive);
            sseClients.delete(res);
          });
          return;
        }

        if (pathname === '/api/v1/local/state' && method === 'GET') {
          sendJson(res, 200, buildLocalState());
          return;
        }

        if (pathname === '/api/v1/local/discover' && method === 'POST') {
          const peers = await discovery.triggerActiveDiscovery();
          sendJson(res, 200, { ok: true, peers });
          return;
        }

        if (pathname === '/api/v1/local/probe' && method === 'POST') {
          const body = await readJsonBody(req);
          const host = String(body.host || '').trim();
          const port = Number(body.port) || 52384;
          if (!host) throw new HttpError(400, '请输入对方设备的 IP 地址');
          const found = await discovery.probeSingle(host, port);
          if (!found) {
            throw new HttpError(404, `未能连接到 ${host}:${port}，请确认对方已启动轻传且在同一局域网或热点下`);
          }
          sendJson(res, 200, { ok: true, peer: found });
          return;
        }

        if (pathname === '/api/v1/local/settings' && method === 'POST') {
          const body = await readJsonBody(req);
          configStore.updateSettings(body);
          discovery.broadcast('announce');
          emitEvent('state_changed', { reason: 'settings_updated' });
          sendJson(res, 200, buildLocalState());
          return;
        }

        if (pathname === '/api/v1/local/roots/add' && method === 'POST') {
          const body = await readJsonBody(req);
          if (!body.path) throw new HttpError(400, '请提供文件夹路径');
          const root = configStore.addSharedFolder(body.path, body.name);
          emitEvent('state_changed', { reason: 'roots_updated' });
          sendJson(res, 200, { ok: true, root, roots: configStore.getActiveRoots() });
          return;
        }

        if (pathname === '/api/v1/local/roots/remove' && method === 'POST') {
          const body = await readJsonBody(req);
          configStore.removeSharedFolder(body.id);
          emitEvent('state_changed', { reason: 'roots_updated' });
          sendJson(res, 200, { ok: true, roots: configStore.getActiveRoots() });
          return;
        }

        if (pathname === '/api/v1/local/pin/refresh' && method === 'POST') {
          const rotated = configStore.rotatePin();
          emitEvent('state_changed', { reason: 'pin_rotated' });
          sendJson(res, 200, { ok: true, ...rotated });
          return;
        }

        if (pathname === '/api/v1/local/pair/respond' && method === 'POST') {
          const body = await readJsonBody(req);
          const updated = configStore.respondPairRequest(body.requestId, body.action, body.permission);
          emitEvent('state_changed', { reason: 'pair_responded' });
          sendJson(res, 200, { ok: true, request: updated });
          return;
        }

        if (pathname === '/api/v1/local/clients/update' && method === 'POST') {
          const body = await readJsonBody(req);
          const ok = configStore.updateAuthorizedClient(body.deviceId, {
            permission: body.permission,
            revoke: Boolean(body.revoke),
          });
          if (!ok) throw new HttpError(404, '未找到该已授权设备');
          emitEvent('state_changed', { reason: 'clients_updated' });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname === '/api/v1/local/trusted/save' && method === 'POST') {
          const body = await readJsonBody(req);
          if (body.remove) {
            configStore.removeTrustedPeer(body.deviceId);
            discovery.forgetPeer(body.deviceId);
          } else {
            configStore.saveTrustedPeer(body);
          }
          emitEvent('state_changed', { reason: 'trusted_updated' });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname === '/api/v1/local/peers/forget' && method === 'POST') {
          const body = await readJsonBody(req);
          const id = String(body.deviceId || '').trim();
          if (!id) throw new HttpError(400, '缺少 deviceId');
          configStore.removeTrustedPeer(id);
          discovery.forgetPeer(id);
          if (body.alsoRevokeClient) {
            configStore.updateAuthorizedClient(id, { revoke: true });
          }
          emitEvent('state_changed', { reason: 'peer_forgotten' });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname === '/api/v1/local/peers/prune-offline' && method === 'POST') {
          const onlineIds = discovery.listPeers().map((p) => p.deviceId);
          const removed = configStore.pruneOfflineTrustedPeers(onlineIds);
          emitEvent('state_changed', { reason: 'offline_pruned' });
          sendJson(res, 200, { ok: true, removed });
          return;
        }

        if (pathname === '/api/v1/local/transfer/log' && method === 'POST') {
          const body = await readJsonBody(req);
          const record = configStore.recordTransfer(body);
          emitEvent('state_changed', { reason: 'transfer_logged' });
          sendJson(res, 200, { ok: true, record });
          return;
        }

        if (pathname === '/api/v1/local/transfer/history' && method === 'DELETE') {
          const syncPeers = url.searchParams.get('syncPeers') === '1' || (url.searchParams.get('syncPeers') !== '0' && Boolean(configStore.state.syncDeleteTransfers));
          configStore.clearTransfers();
          let syncedPeers = 0;
          if (syncPeers) syncedPeers = await syncDeleteRecordsToPeers([], true);
          emitEvent('state_changed', { reason: 'transfers_cleared' });
          sendJson(res, 200, { ok: true, syncedPeers });
          return;
        }

        if (pathname === '/api/v1/local/transfer/delete' && method === 'POST') {
          const body = await readJsonBody(req);
          const ids = Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : [];
          if (ids.length === 0) throw new HttpError(400, '请选择至少一条要删除的传输记录');
          const syncToPeers = typeof body.syncToPeers === 'boolean' ? body.syncToPeers : Boolean(configStore.state.syncDeleteTransfers);
          const result = configStore.deleteTransfers(ids, Boolean(body.deleteLocalFiles));
          let syncedPeers = 0;
          if (syncToPeers && result.removedRecords.length > 0) {
            syncedPeers = await syncDeleteRecordsToPeers(result.removedRecords, false);
          }
          emitEvent('state_changed', { reason: 'transfers_deleted', deletedCount: result.deletedCount });
          sendJson(res, 200, { ok: true, deletedCount: result.deletedCount, deletedFilesCount: result.deletedFilesCount, syncedPeers });
          return;
        }

        if (pathname === '/api/v1/local/transfer/file' && (method === 'GET' || method === 'HEAD')) {
          const id = url.searchParams.get('id') || '';
          const rec = configStore.state.transfers.find((t) => t.id === id);
          if (!rec || !rec.savedPath || !fs.existsSync(rec.savedPath)) {
            throw new HttpError(404, '本地已接收文件不存在或已被移动');
          }
          const forceDownload = url.searchParams.get('download') === '1';
          await streamDownload(req, res, rec.savedPath, { forceDownload, headOnly: method === 'HEAD' });
          return;
        }

        if (pathname === '/api/v1/local/transfer/preview-doc' && method === 'GET') {
          const id = url.searchParams.get('id') || '';
          const rec = configStore.state.transfers.find((t) => t.id === id);
          if (!rec || !rec.savedPath || !fs.existsSync(rec.savedPath)) {
            throw new HttpError(404, '本地已接收文件不存在');
          }
          const preview = await buildOfflineDocumentPreview(rec.savedPath);
          sendJson(res, 200, { ok: true, ...preview });
          return;
        }

        if (pathname === '/api/v1/local/system/open-hotspot' && method === 'POST') {
          const ok = openExternalWindows('ms-settings:network-mobilehotspot');
          sendJson(res, 200, { ok, message: ok ? '已打开 Windows 移动热点设置' : '请在系统设置中开启移动热点' });
          return;
        }

        if (pathname === '/api/v1/local/system/open-url' && method === 'POST') {
          const body = await readJsonBody(req);
          const targetUrl = String(body.url || '').trim();
          if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/.test(targetUrl)) {
            throw new HttpError(400, '仅允许打开官方开源仓库链接');
          }
          const ok = openExternalWindows(targetUrl);
          sendJson(res, 200, { ok, url: targetUrl });
          return;
        }

        if (pathname === '/api/v1/local/system/open-folder' && method === 'POST') {
          const body = await readJsonBody(req);
          let target = body.path || '';
          let selectFile = Boolean(body.selectFile);
          if (!target && body.transferId) {
            const rec = configStore.state.transfers.find((t) => t.id === body.transferId);
            if (rec && rec.savedPath) {
              target = rec.savedPath;
              selectFile = true;
            }
          }
          if (!target && body.rootId) {
            const r = configStore.findRoot(body.rootId);
            if (r) {
              const resolved = resolveSafePath(r.path, body.relPath || '');
              target = resolved.fullPath;
              selectFile = Boolean(body.relPath);
            }
          }
          if (!target) target = configStore.state.receiveDir;
          if (!fs.existsSync(target)) {
            const parent = path.dirname(target);
            if (fs.existsSync(parent)) {
              target = parent;
              selectFile = false;
            } else {
              throw new HttpError(404, '目录或文件不存在');
            }
          }
          const ok = openExplorerPathWindows(target, selectFile);
          sendJson(res, 200, { ok, path: target });
          return;
        }

        if (pathname === '/api/v1/local/system/mount-webdav' && method === 'POST') {
          const body = await readJsonBody(req);
          const host = String(body.host || '').trim();
          const port = Number(body.port) || 52384;
          const token = String(body.token || '').trim();
          if (!host || !token) throw new HttpError(400, '缺少目标设备地址或配对令牌');
          const result = await mountWebDavWindows(host, port, token);
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/v1/local/system/pick-folder' && method === 'POST') {
          try {
            const chosen = await pickFolderWindows();
            sendJson(res, 200, { ok: Boolean(chosen), path: chosen || '' });
          } catch (err) {
            throw new HttpError(500, `打开目录选择器失败: ${err.message}`);
          }
          return;
        }

        if (pathname === '/api/v1/local/push-to-peer' && method === 'POST') {
          const body = await readJsonBody(req);
          const root = configStore.findRoot(body.rootId);
          if (!root) throw new HttpError(404, '本机共享目录不存在');
          const paths = Array.isArray(body.paths) ? body.paths : [];
          if (paths.length === 0) throw new HttpError(400, '请选择至少一个文件或文件夹');
          if (!body.targetHost || !body.targetToken) throw new HttpError(400, '请先选择已配对的目标设备');

          const files = await collectFilesForPush(root.path, paths);
          if (files.length === 0) throw new HttpError(400, '所选项目中没有可发送的文件');

          let sentCount = 0;
          const failed = [];
          for (const f of files) {
            try {
              const syncKey = crypto.randomUUID();
              const resp = await streamPushSingleFile({
                fileItem: f,
                targetHost: body.targetHost,
                targetPort: body.targetPort || 52384,
                targetToken: body.targetToken,
                senderName: configStore.state.deviceName,
                syncKey,
              });
              configStore.recordTransfer({
                syncKey,
                peerTransferId: resp.transferId || '',
                direction: 'sent',
                fileName: resp.fileName || path.basename(f.fullPath),
                relPath: resp.relPath || f.relPath,
                savedPath: f.fullPath,
                rootId: 'receive',
                mime: guessMime(f.fullPath),
                size: f.size,
                sha256: resp.sha256 || '',
                verified: Boolean(resp.verified),
                peerDeviceId: body.targetDeviceId || '',
                peerName: body.targetName || body.targetHost,
                durationMs: resp.durationMs || 1,
              });
              sentCount++;
            } catch (err) {
              if (err.status === 401) throw new HttpError(401, '与目标设备的配对凭证已失效，请重新配对');
              failed.push({ file: f.relPath, error: err.message });
            }
          }
          emitEvent('state_changed', { reason: 'push_completed', sentCount });
          sendJson(res, 200, { ok: true, sentCount, totalFiles: files.length, failed });
          return;
        }

        if (pathname === '/api/v1/local/pull-from-peer' && method === 'POST') {
          const body = await readJsonBody(req);
          const paths = Array.isArray(body.paths) ? body.paths : [];
          if (paths.length === 0) throw new HttpError(400, '请选择要下载的文件');
          if (!body.sourceHost || !body.sourceToken || !body.rootId) throw new HttpError(400, '缺少源设备信息');

          let receivedCount = 0;
          const failed = [];
          for (const rel of paths) {
            try {
              const resFile = await streamPullSingleFile({
                sourceHost: body.sourceHost,
                sourcePort: body.sourcePort || 52384,
                sourceToken: body.sourceToken,
                rootId: body.rootId,
                relPath: rel,
                receiveDir: configStore.state.receiveDir,
              });
              const record = configStore.recordTransfer({
                direction: 'received',
                fileName: resFile.name,
                relPath: resFile.path,
                savedPath: resFile.fullPath,
                rootId: 'receive',
                mime: guessMime(resFile.name),
                size: resFile.size,
                sha256: resFile.sha256,
                verified: true,
                peerDeviceId: body.sourceDeviceId || '',
                peerName: body.sourceName || body.sourceHost,
                durationMs: resFile.durationMs,
              });
              emitEvent('transfer_received', record);
              receivedCount++;
            } catch (err) {
              if (err.status === 401) throw new HttpError(401, '与目标设备的配对凭证已失效，请重新配对');
              failed.push({ file: rel, error: err.message });
            }
          }
          sendJson(res, 200, { ok: true, receivedCount, failed });
          return;
        }

        // ---------------- Chat Assistant (File Transfer Helper) Local APIs ----------------

        if (pathname === '/api/v1/local/chats' && method === 'GET') {
          sendJson(res, 200, { ok: true, ...chatStore.listDialogs() });
          return;
        }

        if (pathname === '/api/v1/local/chats/create' && method === 'POST') {
          const body = await readJsonBody(req);
          const dialog = chatStore.createDialog(body.name);
          emitEvent('chat_updated', { reason: 'created', chatId: dialog.id });
          sendJson(res, 200, { ok: true, dialog });
          return;
        }

        if (pathname === '/api/v1/local/chats/rename' && method === 'POST') {
          const body = await readJsonBody(req);
          const dialog = chatStore.renameDialog(body.chatId, body.name);
          emitEvent('chat_updated', { reason: 'renamed', chatId: dialog.id });
          sendJson(res, 200, { ok: true, dialog });
          return;
        }

        if (pathname === '/api/v1/local/chats/delete' && method === 'POST') {
          const body = await readJsonBody(req);
          const ids = Array.isArray(body.chatIds) ? body.chatIds : body.chatId ? [body.chatId] : [];
          const result = chatStore.deleteDialogs(ids);
          emitEvent('chat_updated', { reason: 'deleted', deletedCount: result.deletedCount });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (pathname === '/api/v1/local/chats/messages' && method === 'GET') {
          const chatId = url.searchParams.get('chatId') || '';
          const data = chatStore.getMessages(chatId);
          sendJson(res, 200, { ok: true, ...data });
          return;
        }

        if (pathname === '/api/v1/local/chats/send-text' && method === 'POST') {
          const body = await readJsonBody(req);
          const text = String(body.text || '').trim();
          if (!text) throw new HttpError(400, '消息内容不能为空');
          const dialog = chatStore.findDialog(body.chatId);
          if (!dialog) throw new HttpError(404, '未找到该对话框');
          const targetPeer = body.targetPeer || null;

          const { message } = chatStore.appendMessage(dialog.id, {
            kind: 'text',
            direction: 'sent',
            senderDeviceId: configStore.state.deviceId,
            senderName: configStore.state.deviceName,
            peerDeviceId: targetPeer?.deviceId || '',
            peerName: targetPeer?.deviceName || '',
            synced: false,
            text,
          });

          let synced = false;
          let syncError = '';
          let authExpired = false;
          if (targetPeer?.host && targetPeer?.token) {
            try {
              await postJsonToPeer({
                host: targetPeer.host,
                port: targetPeer.port || 52384,
                path: '/api/v1/chat/incoming/text',
                token: targetPeer.token,
                payload: {
                  chatId: dialog.id,
                  chatName: dialog.name,
                  messageId: message.id,
                  text,
                  senderDeviceId: configStore.state.deviceId,
                  senderName: configStore.state.deviceName,
                  timestamp: message.timestamp,
                },
              });
              synced = true;
              message.synced = true;
              chatStore.updateMessageSync(dialog.id, message.id, {
                synced: true,
                peerDeviceId: targetPeer.deviceId,
                peerName: targetPeer.deviceName,
              });
            } catch (err) {
              syncError = err.message;
              if (err.status === 401) authExpired = true;
            }
          }

          emitEvent('chat_updated', { reason: 'message_sent', chatId: dialog.id, messageId: message.id });
          sendJson(res, 200, { ok: true, message, synced, syncError, authExpired });
          return;
        }

        if (pathname === '/api/v1/local/chats/send-file' && (method === 'POST' || method === 'PUT')) {
          const chatId = url.searchParams.get('chatId') || '';
          const dialog = chatStore.findDialog(chatId);
          if (!dialog) throw new HttpError(404, '未找到该对话框');
          const rawName = url.searchParams.get('name') || 'unnamed.bin';
          const expectedSha256 = url.searchParams.get('sha256') || req.headers['x-file-sha256'] || '';
          const mtimeMs = Number(url.searchParams.get('mtime') || req.headers['x-file-mtime'] || 0);
          const targetHost = (url.searchParams.get('targetHost') || '').trim();
          const targetPort = Number(url.searchParams.get('targetPort') || 52384);
          const targetToken = (url.searchParams.get('targetToken') || '').trim();
          const targetDeviceId = url.searchParams.get('targetDeviceId') || '';
          const targetName = url.searchParams.get('targetName') || targetHost;

          fs.mkdirSync(dialog.folderPath, { recursive: true });
          const saved = await streamUploadToPath(req, dialog.folderPath, path.basename(rawName), {
            overwrite: false,
            expectedSha256,
            mtimeMs,
          });
          const { message } = chatStore.appendMessage(dialog.id, {
            kind: 'file',
            direction: 'sent',
            senderDeviceId: configStore.state.deviceId,
            senderName: configStore.state.deviceName,
            peerDeviceId: targetDeviceId,
            peerName: targetName,
            synced: false,
            fileName: saved.name,
            size: saved.size,
            mime: guessMime(saved.name),
            sha256: saved.sha256,
            verified: saved.verified || Boolean(saved.sha256),
          });

          let synced = false;
          let syncError = '';
          let authExpired = false;
          if (targetHost && targetToken) {
            try {
              await streamPushChatFileToPeer({
                filePath: saved.fullPath,
                fileName: saved.name,
                sha256: saved.sha256,
                mtimeMs: saved.mtimeMs,
                chatId: dialog.id,
                chatName: dialog.name,
                messageId: message.id,
                senderDeviceId: configStore.state.deviceId,
                senderName: configStore.state.deviceName,
                targetHost,
                targetPort,
                targetToken,
              });
              synced = true;
              message.synced = true;
              chatStore.updateMessageSync(dialog.id, message.id, {
                synced: true,
                peerDeviceId: targetDeviceId,
                peerName: targetName,
              });
            } catch (err) {
              syncError = err.message;
              if (err.status === 401) authExpired = true;
            }
          }

          emitEvent('chat_updated', { reason: 'file_sent', chatId: dialog.id, messageId: message.id });
          sendJson(res, 200, { ok: true, message, synced, syncError, authExpired });
          return;
        }

        if (pathname === '/api/v1/local/chats/sync-message' && method === 'POST') {
          const body = await readJsonBody(req);
          const { dialog, messages } = chatStore.getMessages(body.chatId);
          const msg = messages.find((m) => m.id === body.messageId);
          if (!msg) throw new HttpError(404, '未找到该条消息');
          const tp = body.targetPeer || {};
          if (!tp.host || !tp.token) throw new HttpError(400, '请先选择已配对的在线目标设备');

          if (msg.kind === 'text') {
            await postJsonToPeer({
              host: tp.host,
              port: tp.port || 52384,
              path: '/api/v1/chat/incoming/text',
              token: tp.token,
              payload: {
                chatId: dialog.id,
                chatName: dialog.name,
                messageId: msg.id,
                text: msg.text,
                senderDeviceId: configStore.state.deviceId,
                senderName: configStore.state.deviceName,
                timestamp: msg.timestamp,
              },
            });
          } else {
            const { fullPath } = chatStore.resolveDialogFile(dialog.id, msg.fileName);
            if (!fs.existsSync(fullPath)) throw new HttpError(404, '本地文件已被移动或删除');
            const sha = msg.sha256 || (await computeFileSha256(fullPath));
            await streamPushChatFileToPeer({
              filePath: fullPath,
              fileName: msg.fileName,
              sha256: sha,
              mtimeMs: fs.statSync(fullPath).mtimeMs,
              chatId: dialog.id,
              chatName: dialog.name,
              messageId: msg.id,
              senderDeviceId: configStore.state.deviceId,
              senderName: configStore.state.deviceName,
              targetHost: tp.host,
              targetPort: tp.port || 52384,
              targetToken: tp.token,
            });
          }
          chatStore.updateMessageSync(dialog.id, msg.id, {
            synced: true,
            peerDeviceId: tp.deviceId || '',
            peerName: tp.deviceName || tp.host,
          });
          emitEvent('chat_updated', { reason: 'message_synced', chatId: dialog.id, messageId: msg.id });
          sendJson(res, 200, { ok: true, synced: true });
          return;
        }

        if (pathname === '/api/v1/local/chats/delete-message' && method === 'POST') {
          const body = await readJsonBody(req);
          chatStore.deleteMessage(body.chatId, body.messageId);
          emitEvent('chat_updated', { reason: 'message_deleted', chatId: body.chatId });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname === '/api/v1/local/chats/open-folder' && method === 'POST') {
          const body = await readJsonBody(req);
          const dialog = chatStore.findDialog(body.chatId);
          if (!dialog) throw new HttpError(404, '未找到该对话框');
          fs.mkdirSync(dialog.folderPath, { recursive: true });
          let target = dialog.folderPath;
          let selectFile = false;
          if (body.fileName) {
            const { fullPath } = chatStore.resolveDialogFile(dialog.id, body.fileName);
            if (fs.existsSync(fullPath)) {
              target = fullPath;
              selectFile = true;
            }
          }
          const ok = openExplorerPathWindows(target, selectFile);
          sendJson(res, 200, { ok, path: target });
          return;
        }

        if (pathname === '/api/v1/local/chats/file' && (method === 'GET' || method === 'HEAD')) {
          const chatId = url.searchParams.get('chatId') || '';
          const fileName = url.searchParams.get('fileName') || '';
          const { fullPath } = chatStore.resolveDialogFile(chatId, fileName);
          await streamDownload(req, res, fullPath, { forceDownload: url.searchParams.get('download') === '1' });
          return;
        }

        if (pathname === '/api/v1/local/chats/thumb' && method === 'GET') {
          const chatId = url.searchParams.get('chatId') || '';
          const fileName = url.searchParams.get('fileName') || '';
          const { fullPath } = chatStore.resolveDialogFile(chatId, fileName);
          if (!fs.existsSync(fullPath)) throw new HttpError(404, '文件不存在');
          await streamDownload(req, res, fullPath, { forceDownload: false });
          return;
        }

        if (pathname === '/api/v1/local/chats/preview-doc' && method === 'GET') {
          const chatId = url.searchParams.get('chatId') || '';
          const fileName = url.searchParams.get('fileName') || '';
          const { fullPath } = chatStore.resolveDialogFile(chatId, fileName);
          const preview = await buildOfflineDocumentPreview(fullPath);
          sendJson(res, 200, preview);
          return;
        }

        if (pathname === '/api/v1/local/clipboard/inspect' && method === 'GET') {
          const info = await inspectClipboardWindows();
          sendJson(res, 200, { ok: true, ...info });
          return;
        }

        if (pathname === '/api/v1/local/chats/send-clipboard' && method === 'POST') {
          const body = await readJsonBody(req);
          const dialog = chatStore.findDialog(body.chatId);
          if (!dialog) throw new HttpError(404, '未找到该对话框');
          const tp = body.targetPeer || null;
          fs.mkdirSync(dialog.folderPath, { recursive: true });

          const clip = await extractClipboardMediaWindows(dialog.folderPath);
          if (clip.kind === 'empty') {
            throw new HttpError(400, '系统剪贴板为空，请先复制文字、图片、视频、音频或任意文件');
          }

          const createdMessages = [];
          let syncedCount = 0;
          const syncErrors = [];
          let authExpired = false;

          if (clip.kind === 'text') {
            const { message } = chatStore.appendMessage(dialog.id, {
              kind: 'text',
              direction: 'sent',
              senderDeviceId: configStore.state.deviceId,
              senderName: configStore.state.deviceName,
              peerDeviceId: tp?.deviceId || '',
              peerName: tp?.deviceName || '',
              synced: false,
              text: clip.text,
            });
            if (tp?.host && tp?.token) {
              try {
                await postJsonToPeer({
                  host: tp.host,
                  port: tp.port || 52384,
                  path: '/api/v1/chat/incoming/text',
                  token: tp.token,
                  payload: {
                    chatId: dialog.id,
                    chatName: dialog.name,
                    messageId: message.id,
                    text: clip.text,
                    senderDeviceId: configStore.state.deviceId,
                    senderName: configStore.state.deviceName,
                    timestamp: message.timestamp,
                  },
                });
                message.synced = true;
                syncedCount++;
                chatStore.updateMessageSync(dialog.id, message.id, { synced: true, peerDeviceId: tp.deviceId, peerName: tp.deviceName });
              } catch (err) {
                syncErrors.push(err.message);
                if (err.status === 401) authExpired = true;
              }
            }
            createdMessages.push(message);
          } else {
            const filesToRecord = [];
            if (clip.kind === 'files') {
              const expanded = await collectFilesFromAbsolutePaths(clip.paths || []);
              for (const src of expanded) {
                const dest = deduplicateInDir(dialog.folderPath, src.name);
                await fsp.copyFile(src.fullPath, dest.fullPath);
                if (src.mtimeMs > 0) {
                  const dt = new Date(src.mtimeMs);
                  await fsp.utimes(dest.fullPath, dt, dt).catch(() => {});
                }
                filesToRecord.push({ fileName: dest.fileName, fullPath: dest.fullPath, size: src.size, mtimeMs: src.mtimeMs });
              }
            } else if (clip.fullPath && fs.existsSync(clip.fullPath)) {
              const st = fs.statSync(clip.fullPath);
              filesToRecord.push({ fileName: clip.fileName, fullPath: clip.fullPath, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
            }

            if (filesToRecord.length === 0) {
              throw new HttpError(400, '剪贴板所选目录中没有可发送的文件');
            }

            for (const f of filesToRecord) {
              const sha256 = await computeFileSha256(f.fullPath);
              const { message } = chatStore.appendMessage(dialog.id, {
                kind: 'file',
                direction: 'sent',
                senderDeviceId: configStore.state.deviceId,
                senderName: configStore.state.deviceName,
                peerDeviceId: tp?.deviceId || '',
                peerName: tp?.deviceName || '',
                synced: false,
                fileName: f.fileName,
                size: f.size,
                mime: guessMime(f.fileName),
                sha256,
                verified: true,
              });
              if (tp?.host && tp?.token) {
                try {
                  await streamPushChatFileToPeer({
                    filePath: f.fullPath,
                    fileName: f.fileName,
                    sha256,
                    mtimeMs: f.mtimeMs,
                    chatId: dialog.id,
                    chatName: dialog.name,
                    messageId: message.id,
                    senderDeviceId: configStore.state.deviceId,
                    senderName: configStore.state.deviceName,
                    targetHost: tp.host,
                    targetPort: tp.port || 52384,
                    targetToken: tp.token,
                  });
                  message.synced = true;
                  syncedCount++;
                  chatStore.updateMessageSync(dialog.id, message.id, { synced: true, peerDeviceId: tp.deviceId, peerName: tp.deviceName });
                } catch (err) {
                  syncErrors.push(`${f.fileName}: ${err.message}`);
                  if (err.status === 401) authExpired = true;
                }
              }
              createdMessages.push(message);
            }
          }

          emitEvent('chat_updated', { reason: 'clipboard_sent', chatId: dialog.id, count: createdMessages.length });
          sendJson(res, 200, {
            ok: true,
            kind: clip.kind,
            count: createdMessages.length,
            messages: createdMessages,
            syncedCount,
            syncErrors,
            authExpired,
          });
          return;
        }

        // Installed apps & share inbox (Android-native features + PC remote pull from Android peer)
        if (pathname === '/api/v1/local/apps/list' && method === 'GET') {
          sendJson(res, 200, { ok: true, supported: false, apps: [] });
          return;
        }

        if (pathname === '/api/v1/local/share/pending' && method === 'GET') {
          sendJson(res, 200, { ok: true, pending: null });
          return;
        }

        if (pathname === '/api/v1/local/apps/pull-from-peer' && method === 'POST') {
          const body = await readJsonBody(req);
          const pkgs = Array.isArray(body.packages) ? body.packages.filter(Boolean) : [];
          if (pkgs.length === 0) throw new HttpError(400, '请选择至少一个手机应用');
          if (!body.sourceHost || !body.sourceToken) throw new HttpError(400, '缺少目标手机信息');
          const mode = body.mode === 'chat' ? 'chat' : 'receive';
          const chatDialog = mode === 'chat' ? chatStore.findDialog(body.chatId) : null;
          if (mode === 'chat' && !chatDialog) throw new HttpError(404, '未找到目标对话框');

          const destDir = mode === 'chat' ? chatDialog.folderPath : configStore.state.receiveDir;
          fs.mkdirSync(destDir, { recursive: true });

          let receivedCount = 0;
          const failed = [];
          for (const pkg of pkgs) {
            try {
              const resFile = await new Promise((resolve, reject) => {
                const qs = new URLSearchParams({ pkg });
                const r = http.get(
                  {
                    host: body.sourceHost,
                    port: Number(body.sourcePort) || 52384,
                    path: `/api/v1/apps/download?${qs.toString()}`,
                    agent: false,
                    headers: { Authorization: `Bearer ${body.sourceToken}`, Connection: 'close' },
                  },
                  async (resp) => {
                    if (resp.statusCode < 200 || resp.statusCode >= 300) {
                      resp.resume();
                      const err = new Error(`提取失败 (${resp.statusCode})`);
                      err.status = resp.statusCode;
                      reject(err);
                      return;
                    }
                    try {
                      let fileName = '';
                      const hdrName = resp.headers['x-file-name'];
                      if (hdrName) {
                        try { fileName = decodeURIComponent(String(hdrName)); } catch { fileName = String(hdrName); }
                      }
                      if (!fileName) fileName = `${pkg}.apk`;
                      const saved = await streamUploadToPath(resp, destDir, path.basename(fileName), { overwrite: false });
                      resolve(saved);
                    } catch (err) {
                      reject(err);
                    }
                  }
                );
                r.on('error', reject);
              });

              if (mode === 'chat') {
                chatStore.appendMessage(chatDialog.id, {
                  kind: 'file',
                  direction: 'received',
                  senderDeviceId: body.sourceDeviceId || '',
                  senderName: body.sourceName || body.sourceHost,
                  peerDeviceId: body.sourceDeviceId || '',
                  peerName: body.sourceName || body.sourceHost,
                  synced: true,
                  fileName: resFile.name,
                  size: resFile.size,
                  mime: guessMime(resFile.name),
                  sha256: resFile.sha256,
                  verified: true,
                });
              } else {
                const record = configStore.recordTransfer({
                  direction: 'received',
                  fileName: resFile.name,
                  relPath: resFile.path,
                  savedPath: resFile.fullPath,
                  rootId: 'receive',
                  mime: guessMime(resFile.name),
                  size: resFile.size,
                  sha256: resFile.sha256,
                  verified: true,
                  peerDeviceId: body.sourceDeviceId || '',
                  peerName: body.sourceName || body.sourceHost,
                  durationMs: resFile.durationMs,
                });
                emitEvent('transfer_received', record);
              }
              receivedCount++;
            } catch (err) {
              if (err.status === 401) throw new HttpError(401, '与目标手机的配对凭证已失效，请重新配对');
              failed.push({ pkg, error: err.message });
            }
          }
          if (mode === 'chat') {
            emitEvent('chat_updated', { reason: 'apps_pulled', chatId: chatDialog.id, count: receivedCount });
          }
          sendJson(res, 200, { ok: true, receivedCount, failed });
          return;
        }

        throw new HttpError(404, '未知的本机接口');
      }

      // Authorized Peer APIs (/api/v1/fs/*, /api/v1/transfer/*, and /api/v1/chat/*)
      if (pathname.startsWith('/api/v1/fs/') || pathname.startsWith('/api/v1/transfer/') || pathname.startsWith('/api/v1/chat/')) {
        const caller = resolveCallerPermission(req, url);
        if (caller.permission === 'none') {
          throw new HttpError(401, '未授权访问，请先与该设备完成配对');
        }
        const canWrite = caller.permission === 'write' && configStore.state.allowWrite;

        if (pathname === '/api/v1/chat/incoming/text' && method === 'POST') {
          const body = await readJsonBody(req);
          const text = String(body.text || '').trim();
          if (!text) throw new HttpError(400, '空消息');
          const dialog = chatStore.getOrCreateDialogForIncoming(body.chatId, body.chatName);
          const { message } = chatStore.appendMessage(dialog.id, {
            id: body.messageId,
            kind: 'text',
            direction: 'received',
            senderDeviceId: body.senderDeviceId || caller.client?.deviceId || '',
            senderName: body.senderName || caller.client?.deviceName || '已配对设备',
            peerDeviceId: body.senderDeviceId || caller.client?.deviceId || '',
            peerName: body.senderName || caller.client?.deviceName || '已配对设备',
            synced: true,
            timestamp: Number(body.timestamp) || Date.now(),
            text,
          });
          emitEvent('chat_updated', {
            reason: 'incoming_text',
            chatId: dialog.id,
            chatName: dialog.name,
            senderName: message.senderName,
            preview: text.slice(0, 48),
          });
          sendJson(res, 200, { ok: true, chatId: dialog.id, message });
          return;
        }

        if (pathname === '/api/v1/chat/incoming/file' && (method === 'POST' || method === 'PUT')) {
          const chatId = url.searchParams.get('chatId') || '';
          const chatName = url.searchParams.get('chatName') || '文件传输助手';
          const rawName = url.searchParams.get('name') || 'unnamed.bin';
          const expectedSha256 = url.searchParams.get('sha256') || req.headers['x-file-sha256'] || '';
          const mtimeMs = Number(url.searchParams.get('mtime') || req.headers['x-file-mtime'] || 0);
          const messageId = url.searchParams.get('messageId') || '';
          const senderDeviceId = url.searchParams.get('senderDeviceId') || caller.client?.deviceId || '';
          const senderName = url.searchParams.get('senderName') || caller.client?.deviceName || '已配对设备';

          const dialog = chatStore.getOrCreateDialogForIncoming(chatId, chatName);
          fs.mkdirSync(dialog.folderPath, { recursive: true });
          const saved = await streamUploadToPath(req, dialog.folderPath, path.basename(rawName), {
            overwrite: false,
            expectedSha256,
            mtimeMs,
          });
          const { message } = chatStore.appendMessage(dialog.id, {
            id: messageId,
            kind: 'file',
            direction: 'received',
            senderDeviceId,
            senderName,
            peerDeviceId: senderDeviceId,
            peerName: senderName,
            synced: true,
            fileName: saved.name,
            size: saved.size,
            mime: guessMime(saved.name),
            sha256: saved.sha256,
            verified: saved.verified,
          });
          emitEvent('chat_updated', {
            reason: 'incoming_file',
            chatId: dialog.id,
            chatName: dialog.name,
            senderName,
            preview: `[文件] ${saved.name}`,
          });
          sendJson(res, 200, { ok: true, chatId: dialog.id, message });
          return;
        }

        if (pathname === '/api/v1/fs/roots' && method === 'GET') {
          sendJson(res, 200, {
            allowWrite: canWrite,
            roots: configStore.getActiveRoots().map((r) => ({ ...r, writable: canWrite })),
          });
          return;
        }

        if (pathname === '/api/v1/fs/list' && method === 'GET') {
          const rootId = url.searchParams.get('root') || configStore.getActiveRoots()[0]?.id;
          const root = configStore.findRoot(rootId);
          if (!root) throw new HttpError(404, '共享目录不存在');
          const relPath = url.searchParams.get('path') || '';
          const listing = await listDirectory(root, relPath);
          sendJson(res, 200, { ...listing, allowWrite: canWrite });
          return;
        }

        if (pathname === '/api/v1/fs/stat' && method === 'GET') {
          const rootId = url.searchParams.get('root') || '';
          const root = configStore.findRoot(rootId);
          if (!root) throw new HttpError(404, '共享目录不存在');
          const relPath = url.searchParams.get('path') || '';
          const includeHash = url.searchParams.get('hash') === '1';
          const info = await statFile(root, relPath, includeHash);
          sendJson(res, 200, info);
          return;
        }

        if (pathname === '/api/v1/fs/download' && (method === 'GET' || method === 'HEAD')) {
          const rootId = url.searchParams.get('root') || '';
          const root = configStore.findRoot(rootId);
          if (!root) throw new HttpError(404, '共享目录不存在');
          const relPath = url.searchParams.get('path') || '';
          const resolved = resolveSafePath(root.path, relPath);
          const forceDownload = url.searchParams.get('download') === '1';
          await streamDownload(req, res, resolved.fullPath, {
            forceDownload,
            headOnly: method === 'HEAD',
          });
          return;
        }

        if (pathname === '/api/v1/fs/thumb' && method === 'GET') {
          const rootId = url.searchParams.get('root') || '';
          const root = configStore.findRoot(rootId);
          if (!root) throw new HttpError(404, '共享目录不存在');
          const relPath = url.searchParams.get('path') || '';
          const resolved = resolveSafePath(root.path, relPath);
          if (!fs.existsSync(resolved.fullPath) || fs.statSync(resolved.fullPath).isDirectory()) {
            throw new HttpError(404, '文件不存在');
          }
          const mime = guessMime(resolved.fullPath);
          if (mime.startsWith('image/')) {
            const stat = fs.statSync(resolved.fullPath);
            res.writeHead(200, {
              'Content-Type': mime,
              'Content-Length': String(stat.size),
              'Cache-Control': 'public, max-age=3600',
            });
            fs.createReadStream(resolved.fullPath).pipe(res);
            return;
          }
          // For Windows videos, return 204 so UI seamlessly displays native <video preload="metadata"> first-frame cover
          res.writeHead(204, { 'Content-Length': '0' });
          res.end();
          return;
        }

        if (pathname === '/api/v1/fs/preview-doc' && method === 'GET') {
          const rootId = url.searchParams.get('root') || '';
          const root = configStore.findRoot(rootId);
          if (!root) throw new HttpError(404, '共享目录不存在');
          const relPath = url.searchParams.get('path') || '';
          const resolved = resolveSafePath(root.path, relPath);
          if (!fs.existsSync(resolved.fullPath) || fs.statSync(resolved.fullPath).isDirectory()) {
            throw new HttpError(404, '文档不存在');
          }
          try {
            const preview = await buildOfflineDocumentPreview(resolved.fullPath);
            sendJson(res, 200, { ok: true, ...preview });
          } catch (err) {
            throw new HttpError(400, err.message);
          }
          return;
        }

        if (pathname === '/api/v1/fs/upload' && (method === 'PUT' || method === 'POST')) {
          if (!canWrite) throw new HttpError(403, '目标设备当前仅允许只读浏览，未开放写入权限');
          const rootId = url.searchParams.get('root') || '';
          const root = configStore.findRoot(rootId);
          if (!root) throw new HttpError(404, '共享目录不存在');
          const relPath = url.searchParams.get('path') || '';
          const overwrite = url.searchParams.get('overwrite') !== '0';
          const expectedSha256 = url.searchParams.get('sha256') || req.headers['x-file-sha256'] || '';
          const mtimeMs = url.searchParams.get('mtime') || req.headers['x-file-mtime'] || 0;
          const syncKey = url.searchParams.get('syncKey') || '';
          const result = await streamUploadToPath(req, root.path, relPath, {
            overwrite,
            expectedSha256,
            mtimeMs,
          });
          const record = configStore.recordTransfer({
            syncKey,
            direction: 'received',
            fileName: result.name,
            relPath: result.path,
            savedPath: result.fullPath,
            rootId: root.id,
            mime: guessMime(result.name),
            size: result.size,
            sha256: result.sha256,
            verified: result.verified,
            peerDeviceId: caller.client?.deviceId || '',
            peerName: caller.client?.deviceName || '已授权设备',
            durationMs: result.durationMs,
          });
          emitEvent('transfer_received', record);
          sendJson(res, 200, { ...result, fileName: result.name, relPath: result.path, transferId: record.id, syncKey });
          return;
        }

        if (pathname === '/api/v1/transfer/send' && (method === 'POST' || method === 'PUT')) {
          // Direct lossless inbox transfer to receiveDir (allowed for any paired device, even read-only file browsers)
          const rawName = url.searchParams.get('name') || 'unnamed.bin';
          const relPathParam = url.searchParams.get('relPath') || rawName;
          const expectedSha256 = url.searchParams.get('sha256') || req.headers['x-file-sha256'] || '';
          const mtimeMs = url.searchParams.get('mtime') || req.headers['x-file-mtime'] || 0;
          const senderName = url.searchParams.get('senderName') || caller.client?.deviceName || '已配对设备';
          const syncKey = url.searchParams.get('syncKey') || '';

          const result = await streamUploadToPath(req, configStore.state.receiveDir, relPathParam, {
            overwrite: false,
            expectedSha256,
            mtimeMs,
          });
          const record = configStore.recordTransfer({
            syncKey,
            direction: 'received',
            fileName: result.name,
            relPath: result.path,
            savedPath: result.fullPath,
            rootId: 'receive',
            mime: guessMime(result.name),
            size: result.size,
            sha256: result.sha256,
            verified: result.verified,
            peerDeviceId: caller.client?.deviceId || '',
            peerName: senderName,
            durationMs: result.durationMs,
          });
          emitEvent('transfer_received', record);
          sendJson(res, 200, {
            ok: true,
            fileName: result.name,
            savedPath: result.fullPath,
            relPath: result.path,
            size: result.size,
            sha256: result.sha256,
            verified: result.verified,
            mtimeMs: result.mtimeMs,
            durationMs: result.durationMs,
            transferId: record.id,
            syncKey,
          });
          return;
        }

        if (pathname === '/api/v1/transfer/sync-delete' && method === 'POST') {
          const body = await readJsonBody(req);
          const removed = configStore.deleteTransfersBySyncMatch(caller.client?.deviceId || '', {
            clearAll: Boolean(body.clearAll),
            items: Array.isArray(body.items) ? body.items : [],
          });
          if (removed > 0) {
            emitEvent('state_changed', { reason: 'transfers_sync_deleted', removed });
          }
          sendJson(res, 200, { ok: true, removed });
          return;
        }

        if (pathname === '/api/v1/fs/mkdir' && method === 'POST') {
          if (!canWrite) throw new HttpError(403, '目标设备当前为只读模式');
          const body = await readJsonBody(req);
          const root = configStore.findRoot(body.root);
          if (!root) throw new HttpError(404, '共享目录不存在');
          const result = await makeDirectory(root, body.path);
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/v1/fs/move' && method === 'POST') {
          if (!canWrite) throw new HttpError(403, '目标设备当前为只读模式');
          const body = await readJsonBody(req);
          const root = configStore.findRoot(body.root);
          if (!root) throw new HttpError(404, '共享目录不存在');
          const result = await moveEntry(root, body.fromPath, body.toPath);
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/v1/fs/copy' && method === 'POST') {
          if (!canWrite) throw new HttpError(403, '目标设备当前为只读模式');
          const body = await readJsonBody(req);
          const root = configStore.findRoot(body.root);
          if (!root) throw new HttpError(404, '共享目录不存在');
          const result = await copyEntry(root, body.fromPath, body.toPath);
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/v1/fs/delete' && method === 'DELETE') {
          if (!canWrite) throw new HttpError(403, '目标设备当前为只读模式');
          const rootId = url.searchParams.get('root') || '';
          const root = configStore.findRoot(rootId);
          if (!root) throw new HttpError(404, '共享目录不存在');
          const relPath = url.searchParams.get('path') || '';
          const result = await deleteEntry(root, relPath);
          sendJson(res, 200, result);
          return;
        }

        throw new HttpError(404, '未知的 API 路径');
      }

      // Static frontend UI
      if (method === 'GET' || method === 'HEAD') {
        await serveStatic(req, res, pathname);
        return;
      }

      throw new HttpError(404, '未找到请求资源');
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      const message = err instanceof Error ? err.message : '服务器内部错误';
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: message });
      } else {
        res.destroy();
      }
    }
  });

  // Allow long-running streaming transfers for multi-GB videos
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  return { server, emitEvent };
}
