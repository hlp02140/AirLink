import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError, guessMime, resolveSafePath } from './fs-service.mjs';

const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const MESSAGES_FILE = 'messages.json';
const TRANSCRIPT_FILE = '聊天记录.txt';

function sanitizeFolderName(raw = '') {
  let clean = String(raw || '')
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')
    .replace(/[\s.]+$/g, '')
    .trim();
  if (!clean) clean = '未命名对话';
  if (RESERVED_WIN_NAMES.test(clean)) clean = `_${clean}`;
  if (clean.length > 60) clean = clean.slice(0, 60).replace(/[\s.]+$/g, '') || '未命名对话';
  return clean;
}

function formatTranscriptTime(ms) {
  const d = new Date(ms || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function formatHumanBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[u]}`;
}

function timestampSlug() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function deduplicateInDir(dirPath, desiredName) {
  const safeName = sanitizeFolderName(path.basename(desiredName || 'file.bin'));
  const candidate = path.join(dirPath, safeName);
  if (!fs.existsSync(candidate)) return { fileName: safeName, fullPath: candidate };
  const ext = path.extname(safeName);
  const base = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let i = 1; i < 10000; i++) {
    const nextName = `${base} (${i})${ext}`;
    const nextPath = path.join(dirPath, nextName);
    if (!fs.existsSync(nextPath)) return { fileName: nextName, fullPath: nextPath };
  }
  const fallback = `${base}-${Date.now()}${ext}`;
  return { fileName: fallback, fullPath: path.join(dirPath, fallback) };
}

export class ChatStore {
  constructor(getReceiveDir) {
    this.getReceiveDir = getReceiveDir;
  }

  getBaseDir() {
    const base = path.join(this.getReceiveDir(), '传输助手');
    fs.mkdirSync(base, { recursive: true });
    return base;
  }

  _getRegistryPath() {
    return path.join(this.getBaseDir(), '.airlink-chats.json');
  }

  _writeJsonAtomic(filePath, obj) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.airlink.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  _pickUniqueFolderName(desiredName, excludeChatId = '', existingDialogs = []) {
    const base = sanitizeFolderName(desiredName);
    const baseDir = this.getBaseDir();
    const used = new Set(
      existingDialogs
        .filter((d) => d.id !== excludeChatId)
        .map((d) => String(d.folderName || '').toLowerCase())
    );
    const isFree = (cand) => !used.has(cand.toLowerCase()) && !fs.existsSync(path.join(baseDir, cand));
    if (isFree(base)) return base;
    for (let i = 1; i < 1000; i++) {
      const cand = `${base} (${i})`;
      if (isFree(cand)) return cand;
    }
    return `${base}-${Date.now()}`;
  }

  _loadRegistry() {
    const regPath = this._getRegistryPath();
    if (!fs.existsSync(regPath)) {
      const now = Date.now();
      const folderName = this._pickUniqueFolderName('文件传输助手', '', []);
      const defaultDialog = {
        id: 'default',
        name: '文件传输助手',
        folderName,
        createdAt: now,
        updatedAt: now,
        messageCount: 0,
        lastPreview: '像微信文件传输助手一样，自由发送文字、图片、视频与任意文件',
      };
      const dialogDir = path.join(this.getBaseDir(), folderName);
      fs.mkdirSync(dialogDir, { recursive: true });
      this._writeJsonAtomic(path.join(dialogDir, MESSAGES_FILE), []);
      this._writeTranscript(dialogDir, defaultDialog.name, []);
      const reg = { initialized: true, dialogs: [defaultDialog] };
      this._writeJsonAtomic(regPath, reg);
      return reg;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      const dialogs = Array.isArray(parsed.dialogs) ? parsed.dialogs : [];
      return { initialized: true, dialogs };
    } catch {
      return { initialized: true, dialogs: [] };
    }
  }

  _saveRegistry(reg) {
    this._writeJsonAtomic(this._getRegistryPath(), reg);
  }

  _dialogDir(dialog) {
    return path.join(this.getBaseDir(), dialog.folderName);
  }

  _readMessagesRaw(dialog) {
    const dir = this._dialogDir(dialog);
    const file = path.join(dir, MESSAGES_FILE);
    if (!fs.existsSync(file)) return [];
    try {
      const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  _writeTranscript(dialogDir, dialogName, messages) {
    const lines = [
      `=== 轻传 AirLink · ${dialogName} ===`,
      `独立目录：${dialogDir}`,
      `共 ${messages.length} 条记录`,
      '',
    ];
    for (const m of messages) {
      const dirTag = m.direction === 'received' ? '接收' : '发送';
      const who = m.senderName || (m.direction === 'received' ? '对方设备' : '本机');
      const timeStr = formatTranscriptTime(m.timestamp);
      if (m.kind === 'file') {
        lines.push(`[${timeStr}] [${dirTag}] ${who}：[文件] ${m.fileName} (${formatHumanBytes(m.size)})${m.sha256 ? ` SHA-256:${m.sha256.slice(0, 12)}` : ''}`);
      } else {
        lines.push(`[${timeStr}] [${dirTag}] ${who}：${String(m.text || '').replace(/\r?\n/g, '\n    ')}`);
      }
    }
    fs.writeFileSync(path.join(dialogDir, TRANSCRIPT_FILE), lines.join('\r\n'), 'utf8');
  }

  _buildPreview(msg) {
    if (!msg) return '暂无消息';
    if (msg.kind === 'file') return `[文件] ${msg.fileName || ''}`;
    const single = String(msg.text || '').replace(/\s+/g, ' ').trim();
    return single.length > 64 ? `${single.slice(0, 64)}…` : single || '空消息';
  }

  listDialogs() {
    const reg = this._loadRegistry();
    const baseDir = this.getBaseDir();
    const dialogs = reg.dialogs
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map((d) => ({
        ...d,
        folderPath: path.join(baseDir, d.folderName),
      }));
    return { baseDir, dialogs };
  }

  findDialog(chatId) {
    const reg = this._loadRegistry();
    const d = reg.dialogs.find((x) => x.id === chatId);
    if (!d) return null;
    return { ...d, folderPath: this._dialogDir(d) };
  }

  createDialog(rawName, preferredId = '') {
    const name = String(rawName || '').trim();
    if (!name) throw new HttpError(400, '请输入对话框名称');
    const reg = this._loadRegistry();
    const now = Date.now();
    const id = preferredId && !reg.dialogs.some((d) => d.id === preferredId) ? preferredId : crypto.randomUUID();
    const folderName = this._pickUniqueFolderName(name, '', reg.dialogs);
    const dialog = {
      id,
      name,
      folderName,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      lastPreview: '新建对话，可发送文字、图片、视频、音频及任意文件',
    };
    const dir = this._dialogDir(dialog);
    fs.mkdirSync(dir, { recursive: true });
    this._writeJsonAtomic(path.join(dir, MESSAGES_FILE), []);
    this._writeTranscript(dir, dialog.name, []);
    reg.dialogs.unshift(dialog);
    this._saveRegistry(reg);
    return { ...dialog, folderPath: dir };
  }

  renameDialog(chatId, rawNewName) {
    const newName = String(rawNewName || '').trim();
    if (!newName) throw new HttpError(400, '对话框名称不能为空');
    const reg = this._loadRegistry();
    const dialog = reg.dialogs.find((d) => d.id === chatId);
    if (!dialog) throw new HttpError(404, '未找到该对话框');

    const oldDir = this._dialogDir(dialog);
    const desiredFolder = sanitizeFolderName(newName);
    let nextFolderName = dialog.folderName;
    if (desiredFolder.toLowerCase() !== dialog.folderName.toLowerCase()) {
      nextFolderName = this._pickUniqueFolderName(newName, dialog.id, reg.dialogs);
      const newDir = path.join(this.getBaseDir(), nextFolderName);
      if (fs.existsSync(oldDir)) {
        try {
          fs.renameSync(oldDir, newDir);
        } catch {
          fs.cpSync(oldDir, newDir, { recursive: true });
          fs.rmSync(oldDir, { recursive: true, force: true });
        }
      } else {
        fs.mkdirSync(newDir, { recursive: true });
      }
    }

    dialog.name = newName;
    dialog.folderName = nextFolderName;
    dialog.updatedAt = Date.now();
    const newDir = this._dialogDir(dialog);
    const msgs = this._readMessagesRaw(dialog);
    let touched = false;
    for (const m of msgs) {
      if (m.kind === 'file' && m.fileName) {
        m.savedPath = path.join(newDir, m.fileName);
        touched = true;
      }
    }
    if (touched) this._writeJsonAtomic(path.join(newDir, MESSAGES_FILE), msgs);
    this._writeTranscript(newDir, dialog.name, msgs);
    this._saveRegistry(reg);
    return { ...dialog, folderPath: newDir };
  }

  deleteDialogs(chatIds = []) {
    const idSet = new Set((Array.isArray(chatIds) ? chatIds : []).filter(Boolean));
    if (idSet.size === 0) throw new HttpError(400, '请选择至少一个要删除的对话框');
    const reg = this._loadRegistry();
    let deletedCount = 0;
    const remaining = [];
    for (const d of reg.dialogs) {
      if (idSet.has(d.id)) {
        const dir = this._dialogDir(d);
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort recursive removal
        }
        deletedCount++;
      } else {
        remaining.push(d);
      }
    }
    reg.dialogs = remaining;
    this._saveRegistry(reg);
    return { deletedCount };
  }

  getOrCreateDialogForIncoming(chatId, chatName) {
    const reg = this._loadRegistry();
    const cleanName = String(chatName || '').trim() || '文件传输助手';
    let found = chatId ? reg.dialogs.find((d) => d.id === chatId) : null;
    if (!found) {
      found = reg.dialogs.find((d) => d.name === cleanName);
    }
    if (found) {
      const dir = this._dialogDir(found);
      fs.mkdirSync(dir, { recursive: true });
      return { ...found, folderPath: dir };
    }
    return this.createDialog(cleanName, chatId || '');
  }

  getMessages(chatId) {
    const dialog = this.findDialog(chatId);
    if (!dialog) throw new HttpError(404, '未找到该对话框');
    fs.mkdirSync(dialog.folderPath, { recursive: true });
    const messages = this._readMessagesRaw(dialog);
    return { dialog, folderPath: dialog.folderPath, messages };
  }

  appendMessage(chatId, rawMsg) {
    const reg = this._loadRegistry();
    const dialog = reg.dialogs.find((d) => d.id === chatId);
    if (!dialog) throw new HttpError(404, '未找到该对话框');
    const dir = this._dialogDir(dialog);
    fs.mkdirSync(dir, { recursive: true });

    const msgs = this._readMessagesRaw(dialog);
    const id = rawMsg.id || crypto.randomUUID();
    const existing = msgs.find((m) => m.id === id);
    if (existing) return { dialog: { ...dialog, folderPath: dir }, message: existing };

    const message = {
      id,
      kind: rawMsg.kind === 'file' ? 'file' : 'text',
      direction: rawMsg.direction === 'received' ? 'received' : 'sent',
      senderDeviceId: rawMsg.senderDeviceId || '',
      senderName: rawMsg.senderName || '本机',
      peerDeviceId: rawMsg.peerDeviceId || '',
      peerName: rawMsg.peerName || '',
      synced: Boolean(rawMsg.synced),
      timestamp: Number(rawMsg.timestamp) || Date.now(),
      text: rawMsg.kind === 'file' ? '' : String(rawMsg.text || ''),
      fileName: rawMsg.kind === 'file' ? String(rawMsg.fileName || '') : '',
      savedPath: rawMsg.kind === 'file' && rawMsg.fileName ? path.join(dir, rawMsg.fileName) : '',
      size: rawMsg.kind === 'file' ? Number(rawMsg.size) || 0 : 0,
      mime: rawMsg.kind === 'file' ? rawMsg.mime || guessMime(rawMsg.fileName || '') : 'text/plain',
      sha256: rawMsg.sha256 || '',
      verified: Boolean(rawMsg.verified),
    };

    msgs.push(message);
    this._writeJsonAtomic(path.join(dir, MESSAGES_FILE), msgs);
    this._writeTranscript(dir, dialog.name, msgs);

    dialog.updatedAt = message.timestamp;
    dialog.messageCount = msgs.length;
    dialog.lastPreview = this._buildPreview(message);
    this._saveRegistry(reg);
    return { dialog: { ...dialog, folderPath: dir }, message };
  }

  updateMessageSync(chatId, messageId, { synced, peerDeviceId, peerName }) {
    const reg = this._loadRegistry();
    const dialog = reg.dialogs.find((d) => d.id === chatId);
    if (!dialog) return;
    const dir = this._dialogDir(dialog);
    const msgs = this._readMessagesRaw(dialog);
    const msg = msgs.find((m) => m.id === messageId);
    if (!msg) return;
    msg.synced = Boolean(synced);
    if (peerDeviceId) msg.peerDeviceId = peerDeviceId;
    if (peerName) msg.peerName = peerName;
    this._writeJsonAtomic(path.join(dir, MESSAGES_FILE), msgs);
  }

  deleteMessage(chatId, messageId) {
    const reg = this._loadRegistry();
    const dialog = reg.dialogs.find((d) => d.id === chatId);
    if (!dialog) throw new HttpError(404, '未找到该对话框');
    const dir = this._dialogDir(dialog);
    const msgs = this._readMessagesRaw(dialog);
    const idx = msgs.findIndex((m) => m.id === messageId);
    if (idx < 0) throw new HttpError(404, '未找到该条消息');

    const [removed] = msgs.splice(idx, 1);
    if (removed.kind === 'file' && removed.fileName) {
      try {
        const { fullPath } = resolveSafePath(dir, removed.fileName);
        if (fs.existsSync(fullPath)) fs.rmSync(fullPath, { force: true });
      } catch {
        // ignore if already gone
      }
    }

    this._writeJsonAtomic(path.join(dir, MESSAGES_FILE), msgs);
    this._writeTranscript(dir, dialog.name, msgs);
    dialog.messageCount = msgs.length;
    dialog.lastPreview = msgs.length > 0 ? this._buildPreview(msgs[msgs.length - 1]) : '暂无消息';
    dialog.updatedAt = Date.now();
    this._saveRegistry(reg);
    return { ok: true };
  }

  resolveDialogFile(chatId, fileName) {
    const dialog = this.findDialog(chatId);
    if (!dialog) throw new HttpError(404, '未找到该对话框');
    if (!fileName) throw new HttpError(400, '缺少文件名');
    const { fullPath } = resolveSafePath(dialog.folderPath, fileName);
    return { dialog, fullPath };
  }
}

// ---------------- Windows Native OS Clipboard Reader (Files / Images / Video / Audio / Text) ----------------

function runPowerShellClipboard(scriptLines) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      resolve({ kind: 'empty' });
      return;
    }
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', scriptLines.join('; ')],
      { timeout: 15_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) {
          reject(new Error(`读取系统剪贴板失败: ${err.message}`));
          return;
        }
        const b64 = String(stdout || '').trim();
        if (!b64) {
          resolve({ kind: 'empty' });
          return;
        }
        try {
          resolve(JSON.parse(Buffer.from(b64, 'base64').toString('utf8')));
        } catch {
          resolve({ kind: 'empty' });
        }
      }
    );
  });
}

export async function inspectClipboardWindows() {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$res = @{ kind = "empty" }',
    'if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {',
    '  $files = [System.Windows.Forms.Clipboard]::GetFileDropList()',
    '  $arr = @()',
    '  foreach ($f in $files) { if ($f) { $arr += [string]$f } }',
    '  $res = @{ kind = "files"; paths = $arr }',
    '} elseif ([System.Windows.Forms.Clipboard]::ContainsImage()) {',
    '  $img = [System.Windows.Forms.Clipboard]::GetImage()',
    '  $res = @{ kind = "image"; width = $img.Width; height = $img.Height }',
    '  $img.Dispose()',
    '} elseif ([System.Windows.Forms.Clipboard]::ContainsAudio()) {',
    '  $res = @{ kind = "audio" }',
    '} elseif ([System.Windows.Forms.Clipboard]::ContainsText()) {',
    '  $txt = [System.Windows.Forms.Clipboard]::GetText()',
    '  if ($txt) { $res = @{ kind = "text"; text = $txt } }',
    '}',
    '$json = $res | ConvertTo-Json -Compress -Depth 4',
    'Write-Output ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))',
  ];
  const raw = await runPowerShellClipboard(script);
  if (raw.kind === 'files') {
    const paths = Array.isArray(raw.paths) ? raw.paths : raw.paths ? [raw.paths] : [];
    const items = [];
    for (const p of paths) {
      try {
        const st = fs.statSync(p);
        items.push({
          name: path.basename(p),
          path: p,
          isDir: st.isDirectory(),
          size: st.isDirectory() ? 0 : st.size,
          mime: st.isDirectory() ? 'inode/directory' : guessMime(p),
        });
      } catch {
        // skip inaccessible path
      }
    }
    if (items.length === 0) return { kind: 'empty' };
    return { kind: 'files', items };
  }
  if (raw.kind === 'image') {
    return {
      kind: 'image',
      width: Number(raw.width) || 0,
      height: Number(raw.height) || 0,
      items: [{ name: `剪贴板图片_${timestampSlug()}.png`, size: 0, mime: 'image/png', isDir: false }],
    };
  }
  if (raw.kind === 'audio') {
    return {
      kind: 'audio',
      items: [{ name: `剪贴板音频_${timestampSlug()}.wav`, size: 0, mime: 'audio/wav', isDir: false }],
    };
  }
  if (raw.kind === 'text' && raw.text) {
    return { kind: 'text', text: String(raw.text) };
  }
  return { kind: 'empty' };
}

export async function extractClipboardMediaWindows(destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const slug = timestampSlug();
  const imgOut = deduplicateInDir(destDir, `剪贴板图片_${slug}.png`);
  const audOut = deduplicateInDir(destDir, `剪贴板音频_${slug}.wav`);
  const imgPathB64 = Buffer.from(imgOut.fullPath, 'utf8').toString('base64');
  const audPathB64 = Buffer.from(audOut.fullPath, 'utf8').toString('base64');

  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    `$imgPath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${imgPathB64}"))`,
    `$audPath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${audPathB64}"))`,
    '$res = @{ kind = "empty" }',
    'if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {',
    '  $files = [System.Windows.Forms.Clipboard]::GetFileDropList()',
    '  $arr = @()',
    '  foreach ($f in $files) { if ($f) { $arr += [string]$f } }',
    '  $res = @{ kind = "files"; paths = $arr }',
    '} elseif ([System.Windows.Forms.Clipboard]::ContainsImage()) {',
    '  $img = [System.Windows.Forms.Clipboard]::GetImage()',
    '  $img.Save($imgPath, [System.Drawing.Imaging.ImageFormat]::Png)',
    '  $img.Dispose()',
    '  $res = @{ kind = "image"; savedPath = $imgPath }',
    '} elseif ([System.Windows.Forms.Clipboard]::ContainsAudio()) {',
    '  $st = [System.Windows.Forms.Clipboard]::GetAudioStream()',
    '  $fs = [System.IO.File]::Create($audPath)',
    '  $st.CopyTo($fs)',
    '  $fs.Close()',
    '  $st.Close()',
    '  $res = @{ kind = "audio"; savedPath = $audPath }',
    '} elseif ([System.Windows.Forms.Clipboard]::ContainsText()) {',
    '  $txt = [System.Windows.Forms.Clipboard]::GetText()',
    '  if ($txt) { $res = @{ kind = "text"; text = $txt } }',
    '}',
    '$json = $res | ConvertTo-Json -Compress -Depth 4',
    'Write-Output ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))',
  ];
  const raw = await runPowerShellClipboard(script);
  if (raw.kind === 'files') {
    const paths = Array.isArray(raw.paths) ? raw.paths : raw.paths ? [raw.paths] : [];
    return { kind: 'files', paths: paths.filter((p) => fs.existsSync(p)) };
  }
  if (raw.kind === 'image' && raw.savedPath && fs.existsSync(raw.savedPath)) {
    return { kind: 'image', fileName: path.basename(raw.savedPath), fullPath: raw.savedPath };
  }
  if (raw.kind === 'audio' && raw.savedPath && fs.existsSync(raw.savedPath)) {
    return { kind: 'audio', fileName: path.basename(raw.savedPath), fullPath: raw.savedPath };
  }
  if (raw.kind === 'text' && raw.text) {
    return { kind: 'text', text: String(raw.text) };
  }
  return { kind: 'empty' };
}
