import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROTOCOL_VERSION = 'airlink-v1';
export const APP_VERSION = '1.7.0';
export const REPO_URL = 'https://github.com/hlp02140/AirLink';
export const DEFAULT_HTTP_PORT = 52384;
export const DISCOVERY_UDP_PORT = 52385;

function deterministicUuidFromSeed(seed) {
  const hash = crypto.createHash('sha256').update(String(seed)).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function stableWindowsDeviceId(customDataDir) {
  if (customDataDir) {
    return deterministicUuidFromSeed(`airlink-custom-${path.resolve(customDataDir).toLowerCase()}`);
  }
  let machineSeed = '';
  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'reg.exe',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { encoding: 'utf8', timeout: 2500, windowsHide: true }
      );
      const m = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(out);
      if (m) machineSeed = m[1].trim();
    } catch {
      // Fallback below
    }
  }
  if (!machineSeed) {
    const macs = Object.values(os.networkInterfaces())
      .flat()
      .filter((i) => i && !i.internal && i.mac && i.mac !== '00:00:00:00:00:00')
      .map((i) => i.mac)
      .sort();
    machineSeed = `${os.hostname()}-${macs[0] || process.platform}`;
  }
  return deterministicUuidFromSeed(`airlink-win-${machineSeed}`);
}

function peerIdentityKey(deviceName, platform) {
  return `${String(platform || '').trim().toLowerCase()}::${String(deviceName || '').trim().toLowerCase()}`;
}

function dedupeRecordMapByIdentity(mapObj, timeField = 'updatedAt') {
  const byIdentity = new Map();
  const entries = Object.entries(mapObj || {});
  entries.sort((a, b) => (Number(b[1]?.[timeField]) || 0) - (Number(a[1]?.[timeField]) || 0));
  const cleaned = {};
  for (const [key, val] of entries) {
    if (!val || !val.deviceId) continue;
    const idKey = peerIdentityKey(val.deviceName, val.platform);
    if (val.deviceName && byIdentity.has(idKey)) {
      continue; // Drop older stale duplicate of the exact same device name + platform
    }
    if (val.deviceName) byIdentity.set(idKey, key);
    cleaned[key] = val;
  }
  return cleaned;
}

function randomPin() {
  return String(crypto.randomInt(100000, 1000000));
}

function randomToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function listWindowsDrives() {
  const drives = [];
  if (process.platform !== 'win32') return drives;
  for (let code = 67; code <= 90; code++) {
    const letter = String.fromCharCode(code);
    const drivePath = `${letter}:\\`;
    try {
      if (fs.existsSync(drivePath)) {
        drives.push({
          id: `drive-${letter}`,
          name: `本地磁盘 (${letter}:)`,
          path: drivePath,
          kind: 'drive',
        });
      }
    } catch {
      // Skip inaccessible drive letters (e.g. empty card readers)
    }
  }
  return drives;
}

function defaultReceiveDir(dataDir, isCustomDataDir) {
  if (isCustomDataDir) {
    return path.join(dataDir, 'received');
  }
  const home = os.homedir();
  const dl = path.join(home, 'Downloads');
  if (fs.existsSync(dl)) {
    return path.join(dl, 'AirLink 轻传接收');
  }
  return path.join(dataDir, 'received');
}

function defaultSharedRoots(receiveDir) {
  const home = os.homedir();
  const candidates = [
    { id: 'receive', name: '轻传接收文件夹', path: receiveDir, kind: 'folder' },
    { id: 'desktop', name: '桌面', path: path.join(home, 'Desktop'), kind: 'folder' },
    { id: 'documents', name: '文档', path: path.join(home, 'Documents'), kind: 'folder' },
    { id: 'downloads', name: '下载', path: path.join(home, 'Downloads'), kind: 'folder' },
    { id: 'pictures', name: '图片', path: path.join(home, 'Pictures'), kind: 'folder' },
  ];
  return candidates.filter((item) => item.id === 'receive' || fs.existsSync(item.path));
}

export class PeerConfigStore {
  constructor(options = {}) {
    const baseDir = options.dataDir
      ? path.resolve(options.dataDir)
      : path.join(os.homedir(), '.airlink-transfer');
    this.dataDir = baseDir;
    this.configFile = path.join(baseDir, 'config.json');
    fs.mkdirSync(this.dataDir, { recursive: true });

    this.state = this._load(options);
    fs.mkdirSync(this.state.receiveDir, { recursive: true });

    // Ephemeral runtime pairing state
    this.localToken = randomToken();
    this.currentPin = randomPin();
    this.qrToken = randomToken();
    this.pendingRequests = new Map(); // requestId -> { requestId, deviceId, deviceName, platform, ip, requestedPermission, createdAt, status, token, permission }
  }

  _load(options) {
    let saved = {};
    try {
      if (fs.existsSync(this.configFile)) {
        saved = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      }
    } catch {
      saved = {};
    }

    let receiveDir = saved.receiveDir || defaultReceiveDir(this.dataDir, Boolean(options.dataDir));
    // Auto-recover if a previous build stored a GBK-garbled Chinese path containing U+FFFD
    if (receiveDir.includes('\uFFFD')) {
      receiveDir = defaultReceiveDir(this.dataDir, Boolean(options.dataDir));
    }
    const state = {
      deviceId: saved.deviceId || stableWindowsDeviceId(options.dataDir),
      deviceName: options.deviceName || saved.deviceName || os.hostname() || 'Windows PC',
      platform: process.platform === 'win32' ? 'windows' : process.platform,
      allowWrite: typeof saved.allowWrite === 'boolean' ? saved.allowWrite : true,
      syncDeleteTransfers: typeof saved.syncDeleteTransfers === 'boolean' ? saved.syncDeleteTransfers : false,
      mode: saved.mode === 'hotspot' ? 'hotspot' : 'lan',
      receiveDir,
      exposeAllDrives: typeof saved.exposeAllDrives === 'boolean' ? saved.exposeAllDrives : false,
      sharedRoots: Array.isArray(saved.sharedRoots) && saved.sharedRoots.length > 0
        ? saved.sharedRoots
        : defaultSharedRoots(receiveDir),
      hotspotSsid: saved.hotspotSsid || '',
      hotspotPassword: saved.hotspotPassword || '',
      // Devices we authorized to access US: token -> { token, deviceId, deviceName, platform, permission: 'read'|'write', createdAt, lastSeenAt }
      authorizedClients: saved.authorizedClients && typeof saved.authorizedClients === 'object'
        ? dedupeRecordMapByIdentity(saved.authorizedClients, 'lastSeenAt')
        : {},
      // Remote devices WE paired with: deviceId -> { deviceId, deviceName, platform, host, port, token, permission, updatedAt }
      trustedPeers: saved.trustedPeers && typeof saved.trustedPeers === 'object'
        ? dedupeRecordMapByIdentity(saved.trustedPeers, 'updatedAt')
        : {},
      // Recent transfers (max 200)
      transfers: Array.isArray(saved.transfers) ? saved.transfers.slice(0, 200) : [],
    };

    // Ensure receiveDir root always stays synced
    const recvRoot = state.sharedRoots.find((r) => r.id === 'receive');
    if (recvRoot) {
      recvRoot.path = state.receiveDir;
    } else {
      state.sharedRoots.unshift({
        id: 'receive',
        name: '轻传接收文件夹',
        path: state.receiveDir,
        kind: 'folder',
      });
    }

    this._writeRaw(state);
    return state;
  }

  _writeRaw(state) {
    const tmp = `${this.configFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, this.configFile);
  }

  save() {
    this._writeRaw(this.state);
  }

  rotatePin() {
    this.currentPin = randomPin();
    this.qrToken = randomToken();
    return { pin: this.currentPin, qrToken: this.qrToken };
  }

  getActiveRoots() {
    const seen = new Set();
    const result = [];
    for (const root of this.state.sharedRoots) {
      if (!root || !root.path) continue;
      const resolved = path.resolve(root.path);
      if (root.id === 'receive') {
        fs.mkdirSync(resolved, { recursive: true });
      }
      if (!fs.existsSync(resolved)) continue;
      if (seen.has(resolved.toLowerCase())) continue;
      seen.add(resolved.toLowerCase());
      result.push({
        id: root.id,
        name: root.name || path.basename(resolved) || resolved,
        path: resolved,
        kind: root.kind || 'folder',
        writable: this.state.allowWrite,
      });
    }

    if (this.state.exposeAllDrives) {
      for (const drive of listWindowsDrives()) {
        if (seen.has(drive.path.toLowerCase())) continue;
        seen.add(drive.path.toLowerCase());
        result.push({ ...drive, writable: this.state.allowWrite });
      }
    }
    return result;
  }

  findRoot(rootId) {
    return this.getActiveRoots().find((r) => r.id === rootId) || null;
  }

  addSharedFolder(folderPath, customName) {
    const resolved = path.resolve(folderPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error('所选路径不存在或不是文件夹');
    }
    const existing = this.state.sharedRoots.find(
      (r) => path.resolve(r.path).toLowerCase() === resolved.toLowerCase()
    );
    if (existing) return existing;
    const item = {
      id: `folder-${crypto.randomBytes(4).toString('hex')}`,
      name: customName || path.basename(resolved) || resolved,
      path: resolved,
      kind: 'folder',
    };
    this.state.sharedRoots.push(item);
    this.save();
    return item;
  }

  removeSharedFolder(rootId) {
    if (rootId === 'receive') {
      throw new Error('默认接收目录不可移除');
    }
    this.state.sharedRoots = this.state.sharedRoots.filter((r) => r.id !== rootId);
    this.save();
  }

  verifyClientToken(token) {
    if (!token) return null;
    const client = this.state.authorizedClients[token];
    if (!client) return null;
    client.lastSeenAt = Date.now();
    return client;
  }

  getClientEffectivePermission(client) {
    if (!client) return 'none';
    if (client.permission === 'write' && this.state.allowWrite) return 'write';
    return 'read';
  }

  authorizeClient({ deviceId, deviceName, platform, permission = 'write' }) {
    const granted = permission === 'read' ? 'read' : 'write';
    const idKey = deviceName ? peerIdentityKey(deviceName, platform) : '';
    // Match by deviceId first, or reuse same deviceName + platform entry to avoid duplicates on reinstall
    let existing = Object.values(this.state.authorizedClients).find((c) => c.deviceId === deviceId);
    if (!existing && idKey) {
      existing = Object.values(this.state.authorizedClients).find(
        (c) => peerIdentityKey(c.deviceName, c.platform) === idKey
      );
      if (existing && deviceId) existing.deviceId = deviceId;
    }
    if (existing) {
      existing.deviceName = deviceName || existing.deviceName;
      existing.platform = platform || existing.platform;
      existing.permission = granted;
      existing.lastSeenAt = Date.now();
      this.save();
      return existing;
    }
    const token = randomToken();
    const record = {
      token,
      deviceId: deviceId || `client-${crypto.randomBytes(6).toString('hex')}`,
      deviceName: deviceName || '未命名设备',
      platform: platform || 'web',
      permission: granted,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.state.authorizedClients[token] = record;
    this.save();
    return record;
  }

  createPairRequest({ deviceId, deviceName, platform, ip, requestedPermission = 'write' }) {
    this._prunePendingRequests();
    const requestId = crypto.randomUUID();
    const req = {
      requestId,
      deviceId: deviceId || `peer-${crypto.randomBytes(4).toString('hex')}`,
      deviceName: deviceName || '未知设备',
      platform: platform || 'web',
      ip: ip || '',
      requestedPermission: requestedPermission === 'read' ? 'read' : 'write',
      createdAt: Date.now(),
      status: 'pending',
      token: null,
      permission: null,
    };
    this.pendingRequests.set(requestId, req);
    return req;
  }

  respondPairRequest(requestId, action, permission) {
    this._prunePendingRequests();
    const req = this.pendingRequests.get(requestId);
    if (!req) {
      throw new Error('配对请求已过期或不存在');
    }
    if (action === 'approve') {
      const granted = permission === 'read' ? 'read' : 'write';
      const client = this.authorizeClient({
        deviceId: req.deviceId,
        deviceName: req.deviceName,
        platform: req.platform,
        permission: granted,
      });
      req.status = 'approved';
      req.token = client.token;
      req.permission = this.getClientEffectivePermission(client);
    } else {
      req.status = 'rejected';
    }
    return req;
  }

  getPairRequest(requestId) {
    this._prunePendingRequests();
    return this.pendingRequests.get(requestId) || null;
  }

  listPendingRequests() {
    this._prunePendingRequests();
    return [...this.pendingRequests.values()].filter((r) => r.status === 'pending');
  }

  _prunePendingRequests() {
    const now = Date.now();
    for (const [id, req] of this.pendingRequests.entries()) {
      // Keep completed requests 60s for polling, pending requests 120s
      const ttl = req.status === 'pending' ? 120_000 : 60_000;
      if (now - req.createdAt > ttl) {
        this.pendingRequests.delete(id);
      }
    }
  }

  updateAuthorizedClient(deviceId, { permission, revoke }) {
    const entry = Object.entries(this.state.authorizedClients).find(([, c]) => c.deviceId === deviceId);
    if (!entry) return false;
    const [token, client] = entry;
    if (revoke) {
      delete this.state.authorizedClients[token];
    } else if (permission === 'read' || permission === 'write') {
      client.permission = permission;
    }
    this.save();
    return true;
  }

  saveTrustedPeer(peer) {
    if (!peer || !peer.deviceId) throw new Error('缺少 deviceId');
    // Remove any stale duplicate entry with same deviceName + platform under an older deviceId
    const newKey = peerIdentityKey(peer.deviceName, peer.platform);
    for (const [oldId, existing] of Object.entries(this.state.trustedPeers)) {
      if (oldId !== peer.deviceId && peer.deviceName && peerIdentityKey(existing.deviceName, existing.platform) === newKey) {
        delete this.state.trustedPeers[oldId];
      }
    }
    this.state.trustedPeers[peer.deviceId] = {
      deviceId: peer.deviceId,
      deviceName: peer.deviceName || '已配对设备',
      platform: peer.platform || 'unknown',
      host: peer.host,
      port: Number(peer.port) || DEFAULT_HTTP_PORT,
      token: peer.token,
      permission: peer.permission || 'write',
      updatedAt: Date.now(),
    };
    this.save();
    return this.state.trustedPeers[peer.deviceId];
  }

  removeTrustedPeer(deviceId) {
    delete this.state.trustedPeers[deviceId];
    this.save();
  }

  unpairByDeviceId(deviceId) {
    if (!deviceId) return;
    delete this.state.trustedPeers[deviceId];
    for (const [tok, client] of Object.entries(this.state.authorizedClients)) {
      if (client.deviceId === deviceId) {
        delete this.state.authorizedClients[tok];
      }
    }
    this.save();
  }

  pruneOfflineTrustedPeers(onlineDeviceIds) {
    const onlineSet = new Set(onlineDeviceIds || []);
    let removed = 0;
    for (const id of Object.keys(this.state.trustedPeers)) {
      if (!onlineSet.has(id)) {
        delete this.state.trustedPeers[id];
        removed++;
      }
    }
    if (removed > 0) this.save();
    return removed;
  }

  recordTransfer(entry) {
    const item = {
      id: entry.id || crypto.randomUUID(),
      syncKey: entry.syncKey || '',
      peerTransferId: entry.peerTransferId || '',
      direction: entry.direction || 'received', // 'sent' | 'received'
      fileName: entry.fileName || 'unknown',
      relPath: entry.relPath || '',
      savedPath: entry.savedPath || '',
      rootId: entry.rootId || 'receive',
      mime: entry.mime || '',
      size: Number(entry.size) || 0,
      sha256: entry.sha256 || '',
      verified: Boolean(entry.verified),
      peerDeviceId: entry.peerDeviceId || '',
      peerName: entry.peerName || '',
      durationMs: Number(entry.durationMs) || 0,
      timestamp: Date.now(),
    };
    this.state.transfers.unshift(item);
    if (this.state.transfers.length > 200) {
      this.state.transfers.length = 200;
    }
    this.save();
    return item;
  }

  deleteTransfers(ids = [], deleteLocalFiles = false) {
    const idSet = new Set((Array.isArray(ids) ? ids : []).filter(Boolean));
    if (idSet.size === 0) return { deletedCount: 0, deletedFilesCount: 0, removedRecords: [] };
    let deletedCount = 0;
    let deletedFilesCount = 0;
    const removedRecords = [];
    const kept = [];
    for (const rec of this.state.transfers) {
      if (idSet.has(rec.id)) {
        deletedCount++;
        removedRecords.push(rec);
        if (deleteLocalFiles && rec.direction === 'received' && rec.savedPath) {
          try {
            if (fs.existsSync(rec.savedPath) && fs.statSync(rec.savedPath).isFile()) {
              fs.rmSync(rec.savedPath, { force: true });
              deletedFilesCount++;
            }
          } catch {
            // ignore locked or already deleted file
          }
        }
      } else {
        kept.push(rec);
      }
    }
    this.state.transfers = kept;
    if (deletedCount > 0) this.save();
    return { deletedCount, deletedFilesCount, removedRecords };
  }

  deleteTransfersBySyncMatch(callerDeviceId, { clearAll = false, items = [] } = {}) {
    let removed = 0;
    const kept = [];
    for (const rec of this.state.transfers) {
      if (clearAll) {
        if (callerDeviceId && rec.peerDeviceId === callerDeviceId) {
          removed++;
          continue;
        }
        kept.push(rec);
        continue;
      }
      if (callerDeviceId && rec.peerDeviceId && rec.peerDeviceId !== callerDeviceId) {
        kept.push(rec);
        continue;
      }
      const matched = (items || []).some((q) => {
        if (q.syncKey && rec.syncKey && q.syncKey === rec.syncKey) return true;
        if (q.peerTransferId && rec.id === q.peerTransferId) return true;
        if (q.transferId && rec.peerTransferId === q.transferId) return true;
        if (!q.syncKey && q.sha256 && rec.sha256 === q.sha256 && q.fileName && rec.fileName === q.fileName && Number(rec.size) === Number(q.size)) {
          return true;
        }
        return false;
      });
      if (matched) {
        removed++;
      } else {
        kept.push(rec);
      }
    }
    this.state.transfers = kept;
    if (removed > 0) this.save();
    return removed;
  }

  clearTransfers() {
    this.state.transfers = [];
    this.save();
  }

  updateSettings(patch = {}) {
    if (typeof patch.deviceName === 'string' && patch.deviceName.trim()) {
      this.state.deviceName = patch.deviceName.trim().slice(0, 48);
    }
    if (typeof patch.allowWrite === 'boolean') {
      this.state.allowWrite = patch.allowWrite;
    }
    if (typeof patch.syncDeleteTransfers === 'boolean') {
      this.state.syncDeleteTransfers = patch.syncDeleteTransfers;
    }
    if (patch.mode === 'lan' || patch.mode === 'hotspot') {
      this.state.mode = patch.mode;
    }
    if (typeof patch.exposeAllDrives === 'boolean') {
      this.state.exposeAllDrives = patch.exposeAllDrives;
    }
    if (typeof patch.receiveDir === 'string' && patch.receiveDir.trim()) {
      const resolved = path.resolve(patch.receiveDir.trim());
      fs.mkdirSync(resolved, { recursive: true });
      this.state.receiveDir = resolved;
      const recvRoot = this.state.sharedRoots.find((r) => r.id === 'receive');
      if (recvRoot) recvRoot.path = resolved;
    }
    if (typeof patch.hotspotSsid === 'string') {
      this.state.hotspotSsid = patch.hotspotSsid.trim().slice(0, 64);
    }
    if (typeof patch.hotspotPassword === 'string') {
      this.state.hotspotPassword = patch.hotspotPassword.slice(0, 64);
    }
    this.save();
    return this.state;
  }
}
