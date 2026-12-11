import { renderQrSvg } from './qr.js';
import { sha256File } from './sha256.js';

const STORAGE_THEME = 'airlink_theme';
const STORAGE_REMOTE_AUTH = 'airlink_remote_auth_v1';
const DEFAULT_REPO_URL = 'https://github.com/hlp02140/AirLink';
const PREHASH_LIMIT_BYTES = 128 * 1024 * 1024;
const OFFICE_EXTS = new Set(['.docx', '.xlsx', '.pptx', '.csv']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.svg', '.heic', '.avif']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.3gp']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.flac', '.m4a', '.aac', '.ogg']);

// In-memory cache of files sent in this session so sent items show instant cover & preview
const sessionSentCache = new Map(); // key(transferId or q.id) -> { blobUrl, file, mime }

const appState = {
  isLocalHost: true,
  local: null,
  remoteHostInfo: null,
  remoteAuth: null,
  activeTab: 'transfer', // transfer | chat | files | history | connect | settings
  selectedPeerKey: null,
  selectedQrIp: '',
  hotspotSubTab: 'host', // host | client
  queueTab: 'sent', // sent | received
  queueSelectMode: false,
  historyFilter: 'received', // received | sent | all
  historySelectMode: false,
  selectedTransferIds: new Set(),
  uploadQueue: [],
  chat: {
    baseDir: '',
    dialogs: [],
    activeChatId: '',
    activeFolderPath: '',
    messages: [],
    loading: false,
    sending: false,
    search: '',
    manageMode: false,
    selectedDialogIds: new Set(),
    syncTargetId: '__auto__', // '__auto__' | '__local__' | deviceId
    mobileShowThread: false,
    stagedClipboard: null,
    draftByChat: {},
  },
  fm: {
    roots: [],
    rootId: '',
    path: '',
    parentPath: null,
    items: [],
    allowWrite: false,
    loading: false,
    error: '',
    search: '',
    viewMode: 'list', // list | grid
    sortBy: 'mtime', // mtime | name | size
    hideDotFiles: true,
    highlightPath: '',
    selectMode: false,
    selectedPaths: new Set(),
    pushTargetId: '',
  },
  pickerMode: 'transfer',
  lightbox: null, // { list, index, zoomed }
  navDepth: 0,
  isRestoringHistory: false,
};

let eventSource = null;

// ---------------- Helpers ----------------

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getExt(name = '') {
  const idx = String(name).lastIndexOf('.');
  return idx >= 0 ? String(name).slice(idx).toLowerCase() : '';
}

function guessClientMime(name = '', fallback = '') {
  if (fallback) return fallback;
  const ext = getExt(name);
  if (IMAGE_EXTS.has(ext)) return ext === '.svg' ? 'image/svg+xml' : ext === '.png' ? 'image/png' : 'image/jpeg';
  if (VIDEO_EXTS.has(ext)) return 'video/mp4';
  if (AUDIO_EXTS.has(ext)) return 'audio/mpeg';
  if (ext === '.pdf') return 'application/pdf';
  if (['.txt', '.md', '.log', '.json', '.xml', '.yaml', '.yml', '.js', '.ts', '.py', '.kt', '.java', '.css', '.html'].includes(ext)) {
    return 'text/plain';
  }
  return 'application/octet-stream';
}

function isImageFile(name, mime) {
  return String(mime || '').startsWith('image/') || IMAGE_EXTS.has(getExt(name));
}

function isVideoFile(name, mime) {
  return String(mime || '').startsWith('video/') || VIDEO_EXTS.has(getExt(name));
}

function isAudioFile(name, mime) {
  return String(mime || '').startsWith('audio/') || AUDIO_EXTS.has(getExt(name));
}

function isOfficeDoc(name) {
  return OFFICE_EXTS.has(getExt(name));
}

function isTextEditable(name, mime, size = 0) {
  if (size > 2 * 1024 * 1024) return false;
  const m = String(mime || '');
  const ext = getExt(name);
  if (ext === '.csv') return false; // CSV opens in Office table viewer with raw switch
  return (
    m.startsWith('text/') ||
    m.includes('json') ||
    m.includes('javascript') ||
    m.includes('xml') ||
    m.includes('yaml') ||
    ['.txt', '.md', '.log', '.json', '.xml', '.yaml', '.yml', '.ini', '.conf', '.js', '.ts', '.py', '.kt', '.java', '.c', '.cpp', '.go', '.rs', '.html', '.css'].includes(ext)
  );
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = n / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[u]}`;
}

function formatTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function platformIcon(platform, size = 18) {
  const p = String(platform || '').toLowerCase();
  if (p === 'android' || p === 'ios' || p === 'mobile') {
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2.5"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>`;
  }
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>`;
}

function fileIconSvg(name, mime, isDir = false) {
  if (isDir) {
    return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
  }
  if (isImageFile(name, mime)) {
    return `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`;
  }
  if (isVideoFile(name, mime)) {
    return `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>`;
  }
  if (isAudioFile(name, mime)) {
    return `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
  }
  if (isOfficeDoc(name) || getExt(name) === '.pdf') {
    return `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="14" y2="17"/></svg>`;
  }
  return `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
}

function playBadgeHtml() {
  return `<span class="thumb-play-badge"><svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg></span>`;
}

// Render image or video cover thumbnail with graceful fallback to native first-frame video cover
function renderMediaThumbHtml({ name, mime, isDir = false, thumbUrl = '', videoUrl = '', isAndroidPeer = false }) {
  if (isDir) return fileIconSvg(name, mime, true);
  if (isImageFile(name, mime) && thumbUrl) {
    return `<img class="thumb-media" src="${escapeHtml(thumbUrl)}" loading="lazy" alt="" onerror="this.style.display='none'" />`;
  }
  if (isVideoFile(name, mime)) {
    if (isAndroidPeer && thumbUrl) {
      // Android peer generates real hardware JPEG video thumbnails at /fs/thumb
      return `<img class="thumb-media" src="${escapeHtml(thumbUrl)}" loading="lazy" alt="" onerror="this.style.display='none'" />${playBadgeHtml()}`;
    }
    if (videoUrl) {
      return `<video class="thumb-media" src="${escapeHtml(videoUrl)}#t=0.5" preload="metadata" muted playsinline></video>${playBadgeHtml()}`;
    }
  }
  return fileIconSvg(name, mime, false);
}

function renderNetworkTrafficGuide() {
  return `
    <div class="info-grid">
      <div class="info-box">
        <div class="info-box-title">
          <span class="pill pill-success">0 流量消耗</span>
          <span>局域网模式（同 Wi-Fi / 网线）</span>
        </div>
        <div class="info-box-desc">
          两台设备连接同一个路由器 Wi-Fi 或局域网时，数据<strong>仅在路由器内网点对点直传</strong>，不经过任何外网服务器，<strong>完全不消耗手机流量，也不占用外网宽带额度</strong>。传输速率取决于路由器规格（Wi-Fi 5/6 通常可达 30–100 MB/s）。
        </div>
      </div>
      <div class="info-box">
        <div class="info-box-title">
          <span class="pill pill-accent">0 蜂窝流量</span>
          <span>无网热点直连模式（手机/电脑开热点）</span>
        </div>
        <div class="info-box-desc">
          在户外、车厢或无 Wi-Fi 环境下，由手机或电脑开启个人热点即可组成私密局域网。<strong>即使关闭手机移动数据仅开启热点，双方仍可满速无损互传与无线访问文件，绝不消耗手机卡流量</strong>。
        </div>
      </div>
    </div>`;
}

function showToast(message, type = 'info') {
  const stack = document.getElementById('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

async function copyText(text, label = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label, 'success');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(label, 'success');
  }
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      ...(options.body && typeof options.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const err = new Error(data?.error || `请求失败 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function getTheme() {
  return document.documentElement.getAttribute('data-theme') || 'light';
}

function applyTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
  localStorage.setItem(STORAGE_THEME, t);
  const label = document.getElementById('themeLabel');
  if (label) label.textContent = t === 'dark' ? '浅色模式' : '深色模式';
}

// ---------------- History Navigation (Windows Mouse Side Buttons + Android Back) ----------------

function currentNavSnapshot() {
  return {
    tab: appState.activeTab,
    selectedPeerKey: appState.selectedPeerKey,
    fmRootId: appState.fm.rootId,
    fmPath: appState.fm.path,
    historyFilter: appState.historyFilter,
    queueTab: appState.queueTab,
    depth: appState.navDepth,
  };
}

function pushNavState() {
  if (appState.isRestoringHistory) return;
  appState.navDepth += 1;
  try {
    history.pushState(currentNavSnapshot(), '');
  } catch {
    // ignore
  }
}

function initHistoryNavigation() {
  try {
    history.replaceState(currentNavSnapshot(), '');
  } catch {
    // ignore
  }

  window.addEventListener('popstate', async (ev) => {
    // Close fullscreen lightbox or modal first if open
    if (appState.lightbox) {
      closeLightbox();
      return;
    }
    if (document.getElementById('modalRoot')?.innerHTML) {
      closeModal();
      return;
    }
    const st = ev.state;
    if (!st) return;
    appState.isRestoringHistory = true;
    appState.navDepth = Math.max(0, Number(st.depth) || 0);
    appState.activeTab = st.tab || 'transfer';
    appState.selectedPeerKey = st.selectedPeerKey ?? appState.selectedPeerKey;
    appState.historyFilter = st.historyFilter || appState.historyFilter;
    appState.queueTab = st.queueTab || appState.queueTab;

    syncActiveTabButtons();
    renderDeviceList();

    if (appState.activeTab === 'files') {
      appState.fm.rootId = st.fmRootId || '';
      appState.fm.path = st.fmPath || '';
      await loadRemoteFileRoots(true);
    } else {
      renderCurrentView();
    }
    appState.isRestoringHistory = false;
  });

  // Android native back-button bridge called by MainActivity.kt
  window.__airlinkHandleBack = () => {
    if (appState.lightbox) {
      closeLightbox();
      return 'handled';
    }
    if (document.getElementById('modalRoot')?.innerHTML) {
      closeModal();
      return 'handled';
    }
    if (document.getElementById('sidebar')?.classList.contains('mobile-open')) {
      closeMobileDrawer();
      return 'handled';
    }
    if (appState.navDepth > 0) {
      history.back();
      return 'handled';
    }
    if (appState.activeTab === 'chat' && appState.chat.mobileShowThread && window.innerWidth <= 860) {
      appState.chat.mobileShowThread = false;
      renderCurrentView();
      return 'handled';
    }
    if (appState.activeTab === 'files' && appState.fm.path) {
      appState.fm.path = appState.fm.parentPath || '';
      loadRemoteFileList();
      return 'handled';
    }
    if (appState.activeTab !== 'transfer') {
      switchTab('transfer', false);
      return 'handled';
    }
    return 'exit';
  };

  // Keyboard Escape / Arrow keys for Lightbox
  window.addEventListener('keydown', (e) => {
    if (!appState.lightbox) return;
    if (e.key === 'Escape') closeLightbox();
    if (e.key === 'ArrowLeft') stepLightbox(-1);
    if (e.key === 'ArrowRight') stepLightbox(1);
  });
}

// ---------------- Peer Resolution ----------------

function getMergedPeers() {
  if (!appState.isLocalHost) {
    if (!appState.remoteHostInfo) return [];
    return [{
      deviceId: appState.remoteHostInfo.deviceId,
      deviceName: appState.remoteHostInfo.deviceName,
      platform: appState.remoteHostInfo.platform,
      host: location.hostname,
      port: Number(location.port) || 80,
      baseUrl: location.origin,
      online: true,
      paired: Boolean(appState.remoteAuth?.token),
      token: appState.remoteAuth?.token || '',
      permission: appState.remoteAuth?.permission || 'none',
      allowWrite: appState.remoteHostInfo.allowWrite,
    }];
  }

  const map = new Map();
  const discovered = appState.local?.discoveredPeers || [];
  const trusted = appState.local?.trustedPeers || [];

  for (const tp of trusted) {
    map.set(tp.deviceId, {
      deviceId: tp.deviceId,
      deviceName: tp.deviceName,
      platform: tp.platform,
      host: tp.host,
      port: tp.port,
      baseUrl: `http://${tp.host}:${tp.port}`,
      online: false,
      paired: true,
      token: tp.token,
      permission: tp.permission || 'write',
      allowWrite: true,
      via: 'trusted',
    });
  }

  for (const dp of discovered) {
    const exactTrusted = map.get(dp.deviceId);
    // Suppress any stale offline duplicate with the same deviceName + platform under an old deviceId,
    // WITHOUT grafting its dead token onto the newly discovered deviceId (prevents fake "已配对" + 401!).
    if (!exactTrusted && dp.deviceName) {
      const targetKey = `${String(dp.platform || '').toLowerCase()}::${String(dp.deviceName).trim().toLowerCase()}`;
      for (const [oldId, val] of map.entries()) {
        if (
          !val.online &&
          `${String(val.platform || '').toLowerCase()}::${String(val.deviceName || '').trim().toLowerCase()}` === targetKey
        ) {
          map.delete(oldId);
        }
      }
    }
    map.set(dp.deviceId, {
      deviceId: dp.deviceId,
      deviceName: dp.deviceName,
      platform: dp.platform,
      host: dp.host,
      port: dp.port,
      baseUrl: `http://${dp.host}:${dp.port}`,
      online: true,
      paired: Boolean(exactTrusted?.token),
      token: exactTrusted?.token || '',
      permission: exactTrusted?.permission || 'none',
      allowWrite: dp.allowWrite,
      mode: dp.mode,
      via: dp.via,
    });
  }

  return [...map.values()].sort((a, b) => Number(b.online) - Number(a.online) || Number(b.paired) - Number(a.paired));
}

function getSelfAsTarget() {
  if (!appState.local) return null;
  const s = appState.local.self;
  return {
    isSelf: true,
    deviceId: s.deviceId,
    deviceName: `${s.deviceName} (本机)`,
    platform: s.platform,
    host: '127.0.0.1',
    port: s.port,
    baseUrl: location.origin,
    online: true,
    paired: true,
    token: s.localToken,
    permission: 'write',
    allowWrite: true,
  };
}

function getActiveTarget() {
  if (!appState.isLocalHost) {
    return getMergedPeers()[0] || null;
  }
  if (appState.selectedPeerKey === '__self__' && appState.local) {
    return getSelfAsTarget();
  }
  const peers = getMergedPeers();
  if (appState.selectedPeerKey) {
    const found = peers.find((p) => p.deviceId === appState.selectedPeerKey);
    if (found) return found;
  }
  return peers.find((p) => p.online && p.paired) || peers.find((p) => p.online) || peers[0] || null;
}

// ---------------- Initialization ----------------

async function loadLocalState() {
  const data = await apiJson('/api/v1/local/state');
  appState.local = data;
  if (!appState.selectedQrIp) {
    appState.selectedQrIp = data.network.preferredIp;
  }
  if (!appState.selectedPeerKey) {
    const peers = getMergedPeers();
    const first = peers.find((p) => p.online && p.paired) || peers.find((p) => p.online) || peers[0];
    if (first) appState.selectedPeerKey = first.deviceId;
  }
  renderChrome();
  renderPairAlerts();
  renderCurrentView();
}

function connectSse() {
  if (eventSource) eventSource.close();
  eventSource = new EventSource('/api/v1/local/events');
  eventSource.addEventListener('peers_updated', () => {
    loadLocalState().catch(() => {});
  });
  eventSource.addEventListener('pair_request', (e) => {
    try {
      const req = JSON.parse(e.data);
      showToast(`${req.deviceName} 请求配对连接`, 'info');
    } catch {
      // ignore
    }
    loadLocalState().catch(() => {});
  });
  eventSource.addEventListener('transfer_received', (e) => {
    try {
      const rec = JSON.parse(e.data);
      showToast(`已无损接收：${rec.fileName} (${formatBytes(rec.size)})`, 'success');
    } catch {
      // ignore
    }
    loadLocalState().catch(() => {});
  });
  eventSource.addEventListener('state_changed', () => {
    loadLocalState().catch(() => {});
  });
  eventSource.addEventListener('chat_updated', (e) => {
    let info = {};
    try {
      info = JSON.parse(e.data || '{}');
    } catch {
      // ignore
    }
    if (info.reason === 'incoming_text' || info.reason === 'incoming_file') {
      showToast(`「${info.chatName || '传输助手'}」收到 ${info.senderName || '对方'}：${info.preview || ''}`, 'success');
    }
    if (appState.activeTab === 'chat') {
      loadChatDialogs(true, true).catch(() => {});
    }
  });
  eventSource.addEventListener('share_received', () => {
    checkAndOpenPendingShareModal().catch(() => {});
  });
  eventSource.onerror = () => {
    try { eventSource.close(); } catch {}
    eventSource = null;
    setTimeout(() => {
      if (appState.isLocalHost) {
        connectSse();
        loadLocalState().catch(() => {});
      }
    }, 2500);
  };
}

async function initRemoteBrowserMode(info) {
  appState.isLocalHost = false;
  appState.remoteHostInfo = info;

  try {
    const savedMap = JSON.parse(localStorage.getItem(STORAGE_REMOTE_AUTH) || '{}');
    if (savedMap[info.deviceId]) {
      appState.remoteAuth = savedMap[info.deviceId];
    }
  } catch {
    appState.remoteAuth = null;
  }

  const params = new URLSearchParams(location.search);
  const qrToken = params.get('pair');
  if (qrToken) {
    history.replaceState({}, '', location.pathname);
    try {
      const paired = await apiJson('/api/v1/pair/request', {
        method: 'POST',
        body: JSON.stringify({
          deviceId: getOrCreateBrowserDeviceId(),
          deviceName: guessBrowserDeviceName(),
          platform: /android/i.test(navigator.userAgent) ? 'android' : 'web',
          qrToken,
          requestedPermission: 'write',
        }),
      });
      if (paired.status === 'approved') {
        saveRemoteBrowserAuth(info.deviceId, paired);
        showToast(`已通过二维码成功配对 ${info.deviceName}`, 'success');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  if (appState.remoteAuth?.token) {
    try {
      const check = await apiJson('/api/v1/info', {
        headers: { Authorization: `Bearer ${appState.remoteAuth.token}` },
      });
      if (!check.paired) {
        appState.remoteAuth = null;
      } else {
        appState.remoteAuth.permission = check.permission;
      }
    } catch {
      appState.remoteAuth = null;
    }
  }

  appState.selectedPeerKey = info.deviceId;
  renderChrome();
  renderCurrentView();
}

function getOrCreateBrowserDeviceId() {
  let id = localStorage.getItem('airlink_browser_device_id');
  if (!id) {
    id = 'web-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem('airlink_browser_device_id', id);
  }
  return id;
}

function guessBrowserDeviceName() {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return 'Android 手机浏览器';
  if (/iPhone|iPad/i.test(ua)) return 'iPhone / iPad 浏览器';
  if (/Windows/i.test(ua)) return 'Windows 浏览器';
  if (/Mac/i.test(ua)) return 'Mac 浏览器';
  return '局域网浏览器';
}

function saveRemoteBrowserAuth(hostDeviceId, auth) {
  appState.remoteAuth = {
    token: auth.token,
    deviceId: hostDeviceId,
    deviceName: auth.deviceName,
    platform: auth.platform,
    permission: auth.permission,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_REMOTE_AUTH) || '{}');
    saved[hostDeviceId] = appState.remoteAuth;
    localStorage.setItem(STORAGE_REMOTE_AUTH, JSON.stringify(saved));
  } catch {
    // ignore
  }
}

async function bootstrap() {
  applyTheme(localStorage.getItem(STORAGE_THEME) || 'light');
  bindStaticListeners();
  initHistoryNavigation();

  try {
    const info = await apiJson('/api/v1/info');
    if (info.isLocalHost) {
      appState.isLocalHost = true;
      await loadLocalState();
      connectSse();
      apiJson('/api/v1/local/discover', { method: 'POST' }).catch(() => {});
      window.__airlinkOnShareReceived = () => {
        checkAndOpenPendingShareModal().catch(() => {});
      };
      checkAndOpenPendingShareModal().catch(() => {});
    } else {
      await initRemoteBrowserMode(info);
    }
  } catch (err) {
    document.getElementById('viewRoot').innerHTML = `
      <div class="card">
        <h3 class="card-title">无法连接到轻传服务</h3>
        <p class="card-subtitle">${escapeHtml(err.message)}</p>
      </div>`;
  }
}

// ---------------- Static Listeners ----------------

function bindStaticListeners() {
  document.getElementById('btnThemeToggle').addEventListener('click', () => {
    applyTheme(getTheme() === 'dark' ? 'light' : 'dark');
  });

  document.getElementById('btnOpenSettings').addEventListener('click', () => {
    switchTab('settings');
    closeMobileDrawer();
  });

  document.getElementById('topPinChip').addEventListener('click', () => {
    switchTab('connect');
  });

  document.getElementById('btnScanPeers').addEventListener('click', async () => {
    if (!appState.isLocalHost) return;
    showToast('正在扫描局域网与热点设备...');
    try {
      const res = await apiJson('/api/v1/local/discover', { method: 'POST' });
      await loadLocalState();
      showToast(`扫描完成，发现 ${res.peers.length} 台在线设备`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnAddManualPeer').addEventListener('click', () => {
    openManualConnectModal();
  });

  document.getElementById('btnManageDevices')?.addEventListener('click', () => {
    openDeviceManagerModal();
  });

  document.querySelectorAll('#modeSwitch .mode-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!appState.isLocalHost) return;
      const mode = btn.dataset.mode;
      try {
        await apiJson('/api/v1/local/settings', {
          method: 'POST',
          body: JSON.stringify({ mode }),
        });
        appState.selectedQrIp = '';
        await loadLocalState();
        if (mode === 'hotspot') {
          showToast('已切换为热点直连模式，正在探测热点主机...');
          apiJson('/api/v1/local/discover', { method: 'POST' }).catch(() => {});
          switchTab('connect');
        } else {
          showToast('已切换为同局域网模式（0 流量消耗）');
        }
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab(btn.dataset.tab);
    });
  });

  const btnMenu = document.getElementById('btnMobileMenu');
  const closeDrawer = document.getElementById('closeDrawerBtn');
  const sidebarEl = document.getElementById('sidebar');
  const backdropEl = document.getElementById('drawerBackdrop');

  btnMenu.addEventListener('click', openMobileDrawer);
  closeDrawer.addEventListener('click', closeMobileDrawer);
  backdropEl?.addEventListener('click', closeMobileDrawer);

  // Smooth touch swipe-left gesture to close mobile sidebar drawer + left-edge swipe-right to open
  let drawerSwipe = null;
  sidebarEl?.addEventListener('touchstart', (e) => {
    if (window.innerWidth > 860 || !sidebarEl.classList.contains('mobile-open') || e.touches.length !== 1) return;
    const t = e.touches[0];
    drawerSwipe = { startX: t.clientX, startY: t.clientY, startTime: Date.now(), locked: false, dx: 0 };
  }, { passive: true });

  sidebarEl?.addEventListener('touchmove', (e) => {
    if (!drawerSwipe || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - drawerSwipe.startX;
    const dy = t.clientY - drawerSwipe.startY;
    if (!drawerSwipe.locked) {
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 10) {
        drawerSwipe = null;
        return;
      }
      if (dx < -10) drawerSwipe.locked = true;
    }
    if (drawerSwipe.locked) {
      const clamped = Math.min(0, dx);
      drawerSwipe.dx = clamped;
      sidebarEl.style.transition = 'none';
      sidebarEl.style.transform = `translateX(${clamped}px)`;
    }
  }, { passive: true });

  const finishDrawerSwipe = () => {
    if (!drawerSwipe) return;
    const { dx, startTime, locked } = drawerSwipe;
    drawerSwipe = null;
    sidebarEl.style.transition = '';
    sidebarEl.style.transform = '';
    if (!locked) return;
    const elapsed = Math.max(1, Date.now() - startTime);
    const velocity = Math.abs(dx) / elapsed;
    if (dx < -55 || (dx < -25 && velocity > 0.35)) {
      closeMobileDrawer();
    }
  };
  sidebarEl?.addEventListener('touchend', finishDrawerSwipe, { passive: true });
  sidebarEl?.addEventListener('touchcancel', finishDrawerSwipe, { passive: true });

  // Also allow swipe-left on backdrop OR left-edge swipe-right on page to open drawer
  let edgeSwipe = null;
  document.addEventListener('touchstart', (e) => {
    if (window.innerWidth > 860 || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (sidebarEl?.classList.contains('mobile-open')) {
      if (e.target === backdropEl) edgeSwipe = { mode: 'close', startX: t.clientX, startY: t.clientY };
      return;
    }
    if (t.clientX <= 24 && !appState.lightbox && !document.getElementById('modalRoot')?.innerHTML) {
      edgeSwipe = { mode: 'open', startX: t.clientX, startY: t.clientY };
    }
  }, { passive: true });

  document.addEventListener('touchend', (e) => {
    if (!edgeSwipe || e.changedTouches.length !== 1) { edgeSwipe = null; return; }
    const t = e.changedTouches[0];
    const dx = t.clientX - edgeSwipe.startX;
    const dy = t.clientY - edgeSwipe.startY;
    const mode = edgeSwipe.mode;
    edgeSwipe = null;
    if (Math.abs(dy) > Math.abs(dx)) return;
    if (mode === 'close' && dx < -40) closeMobileDrawer();
    if (mode === 'open' && dx > 55) openMobileDrawer();
  }, { passive: true });

  document.getElementById('hiddenFileInput').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []).map((file) => ({ file, relPath: file.name }));
    e.target.value = '';
    if (files.length === 0) return;
    if (appState.pickerMode === 'chat-file') {
      sendChatFiles(appState.chat.activeChatId, files.map((f) => f.file));
    } else if (appState.pickerMode === 'fm-upload') {
      uploadItemsToCurrentFolder(files);
    } else {
      enqueueTransferItems(files);
    }
  });

  document.getElementById('hiddenChatMediaInput')?.addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    sendChatFiles(appState.chat.activeChatId, files);
  });

  document.getElementById('hiddenFolderInput').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []).map((file) => ({
      file,
      relPath: file.webkitRelativePath || file.name,
    }));
    e.target.value = '';
    if (files.length === 0) return;
    if (appState.pickerMode === 'fm-upload') {
      uploadItemsToCurrentFolder(files);
    } else {
      enqueueTransferItems(files);
    }
  });

  const updateResponsiveControls = () => {
    const mobile = window.innerWidth <= 860;
    document.getElementById('btnMobileMenu').style.display = mobile ? 'inline-flex' : 'none';
    document.getElementById('mobileTopTitle').style.display = mobile ? 'block' : 'none';
    if (!mobile) closeMobileDrawer();
    syncMobileChatViewportMode();
  };
  window.addEventListener('resize', updateResponsiveControls);
  if (window.visualViewport) {
    const onVisualViewportChange = () => {
      const vv = window.visualViewport;
      document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
      const kbOpen = window.innerWidth <= 860 && (window.innerHeight - vv.height > 120);
      document.body.classList.toggle('keyboard-open', kbOpen);
      if (kbOpen && appState.activeTab === 'chat') scrollChatToBottom();
    };
    window.visualViewport.addEventListener('resize', onVisualViewportChange);
    window.visualViewport.addEventListener('scroll', onVisualViewportChange);
    onVisualViewportChange();
  }
  updateResponsiveControls();

  // Auto-sync live queue, transfer history & permissions whenever app returns to foreground
  const refreshOnResume = () => {
    if (!appState.isLocalHost) return;
    loadLocalState().catch(() => {});
    if (appState.activeTab === 'files') {
      loadRemoteFileList().catch(() => {});
    } else if (appState.activeTab === 'chat') {
      loadChatDialogs(true, true).catch(() => {});
    }
    if (typeof window.__airlinkOnAppListPermResult === 'function') {
      window.__airlinkOnAppListPermResult();
    }
  };
  window.__airlinkOnResume = refreshOnResume;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshOnResume();
  });
}

function openMobileDrawer() {
  const sb = document.getElementById('sidebar');
  if (sb) {
    sb.style.transform = '';
    sb.classList.add('mobile-open');
  }
  document.getElementById('drawerBackdrop')?.classList.add('open');
  const closeBtn = document.getElementById('closeDrawerBtn');
  if (closeBtn) closeBtn.style.display = 'inline-flex';
}

function closeMobileDrawer() {
  const sb = document.getElementById('sidebar');
  if (sb) {
    sb.style.transform = '';
    sb.classList.remove('mobile-open');
  }
  document.getElementById('drawerBackdrop')?.classList.remove('open');
  const closeBtn = document.getElementById('closeDrawerBtn');
  if (closeBtn) closeBtn.style.display = 'none';
}

function syncMobileChatViewportMode() {
  const inThread =
    window.innerWidth <= 860 &&
    appState.activeTab === 'chat' &&
    Boolean(appState.chat.mobileShowThread) &&
    Boolean(appState.chat.activeChatId);
  document.body.classList.toggle('mobile-chat-thread', inThread);
  if (!inThread) document.body.classList.remove('keyboard-open');
}

function syncActiveTabButtons() {
  document.querySelectorAll('#desktopNav .nav-tab').forEach((el) => {
    el.classList.toggle('active', el.dataset.tab === appState.activeTab);
  });
  document.querySelectorAll('#mobileNav .mobile-nav-btn').forEach((el) => {
    el.classList.toggle('active', el.dataset.tab === appState.activeTab);
  });
}

function switchTab(tab, recordHistory = true) {
  if (!appState.isLocalHost && (tab === 'connect' || tab === 'settings' || tab === 'history' || tab === 'chat')) {
    tab = tab === 'files' ? 'files' : 'transfer';
  }
  const changed = appState.activeTab !== tab;
  appState.activeTab = tab;
  syncActiveTabButtons();
  if (changed && recordHistory) pushNavState();
  if (tab === 'files') {
    loadRemoteFileRoots();
  } else if (tab === 'chat') {
    loadChatDialogs(true);
  } else {
    renderCurrentView();
    if (appState.isLocalHost && (tab === 'transfer' || tab === 'history')) {
      loadLocalState().catch(() => {});
    }
  }
}

// ---------------- Chrome & Sidebar ----------------

function renderChrome() {
  const modeSwitch = document.getElementById('modeSwitch');
  const pinChip = document.getElementById('topPinChip');
  const desktopNav = document.getElementById('desktopNav');

  if (!appState.isLocalHost) {
    modeSwitch.style.display = 'none';
    pinChip.style.display = 'none';
    document.getElementById('btnOpenSettings').style.display = 'none';
    document.getElementById('btnScanPeers').style.display = 'none';
    document.getElementById('btnAddManualPeer').style.display = 'none';
    const btnMgr = document.getElementById('btnManageDevices');
    if (btnMgr) btnMgr.style.display = 'none';
    desktopNav.querySelectorAll('.nav-tab').forEach((t) => {
      if (t.dataset.tab === 'connect' || t.dataset.tab === 'history' || t.dataset.tab === 'chat') t.style.display = 'none';
    });
    document.getElementById('selfNameDisplay').textContent = '网页直连访问模式';
    document.getElementById('selfIpDisplay').textContent = location.host;
    document.getElementById('selfPermBadge').textContent = appState.remoteAuth?.permission === 'write' ? '读写' : appState.remoteAuth ? '只读' : '未配对';
  } else if (appState.local) {
    const { self, network, pairing } = appState.local;
    modeSwitch.querySelectorAll('.mode-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === self.mode);
    });
    document.getElementById('topPinCode').textContent = pairing.pin;
    document.getElementById('selfNameDisplay').textContent = self.deviceName;
    document.getElementById('selfIpDisplay').textContent = `${network.preferredIp}:${self.port}`;
    const brandSub = document.getElementById('brandSub');
    if (brandSub) brandSub.textContent = `原样无损 · v${self.version || '1.7.0'}`;
    const badge = document.getElementById('selfPermBadge');
    badge.textContent = self.allowWrite ? '允许修改' : '仅只读';
    badge.className = `pill ${self.allowWrite ? 'pill-success' : 'pill-warning'}`;
  }

  renderDeviceList();
}

function renderDeviceList() {
  const listEl = document.getElementById('deviceList');
  const peers = getMergedPeers();
  const active = getActiveTarget();

  let html = '';
  if (peers.length === 0) {
    html += `
      <div style="padding:18px 10px;text-align:center;color:var(--text-muted);font-size:12.5px">
        暂未发现其他设备<br/>
        <span style="font-size:11.5px">请在同一局域网或热点下打开轻传，或点右上角 + 手动输入 IP</span>
      </div>`;
  } else {
    for (const p of peers) {
      const selected = active && !active.isSelf && active.deviceId === p.deviceId;
      const badge = p.paired
        ? `<span class="pill pill-success" style="font-size:10.5px;padding:1px 6px">已配对</span>`
        : `<span class="pill pill-neutral" style="font-size:10.5px;padding:1px 6px">需配对</span>`;
      const showQuickDel = appState.isLocalHost && (!p.online || p.paired);
      html += `
        <div class="device-item-wrap">
          <button class="device-item ${selected ? 'selected' : ''}" data-peer-id="${escapeHtml(p.deviceId)}" type="button" style="${showQuickDel ? 'padding-right:32px' : ''}">
            <div class="device-avatar">
              ${platformIcon(p.platform, 18)}
              <span class="online-dot ${p.online ? '' : 'offline'}"></span>
            </div>
            <div class="device-meta">
              <div class="device-name">${escapeHtml(p.deviceName)}</div>
              <div class="device-sub">
                <span>${escapeHtml(p.host)}</span>
                ${badge}
              </div>
            </div>
          </button>
          ${showQuickDel ? `<button class="device-item-del" data-quick-del-peer="${escapeHtml(p.deviceId)}" data-quick-del-name="${escapeHtml(p.deviceName)}" title="删除该设备记录" type="button">✕</button>` : ''}
        </div>`;
    }
  }

  if (appState.isLocalHost && appState.local) {
    const selfSelected = active?.isSelf;
    html += `
      <div style="margin-top:8px;padding:6px 6px 2px;font-size:11px;color:var(--text-muted);font-weight:600">本机共享预览</div>
      <button class="device-item ${selfSelected ? 'selected' : ''}" data-peer-id="__self__" type="button">
        <div class="device-avatar">${platformIcon(appState.local.self.platform, 18)}</div>
        <div class="device-meta">
          <div class="device-name">${escapeHtml(appState.local.self.deviceName)} (本机)</div>
          <div class="device-sub"><span>管理本机共享目录</span></div>
        </div>
      </button>`;
  }

  listEl.innerHTML = html;
  listEl.querySelectorAll('[data-peer-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.peerId;
      appState.selectedPeerKey = key;
      appState.fm.roots = [];
      appState.fm.items = [];
      appState.fm.rootId = '';
      appState.fm.path = '';
      appState.fm.error = '';
      appState.fm.highlightPath = '';
      pushNavState();
      closeMobileDrawer();
      renderDeviceList();
      if (appState.activeTab === 'files') {
        loadRemoteFileRoots();
      } else {
        renderCurrentView();
      }
    });
  });

  listEl.querySelectorAll('[data-quick-del-peer]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const peer = getMergedPeers().find((p) => p.deviceId === btn.dataset.quickDelPeer);
      confirmHardDeletePeer(peer || { deviceId: btn.dataset.quickDelPeer, deviceName: btn.dataset.quickDelName });
    });
  });
}

async function invalidateDeadPeerToken(target) {
  if (!target || target.isSelf) return;
  if (appState.isLocalHost) {
    try {
      await apiJson('/api/v1/local/trusted/save', {
        method: 'POST',
        body: JSON.stringify({ deviceId: target.deviceId, remove: true }),
      });
      await loadLocalState();
    } catch {
      // ignore
    }
  } else {
    appState.remoteAuth = null;
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_REMOTE_AUTH) || '{}');
      delete saved[target.deviceId];
      localStorage.setItem(STORAGE_REMOTE_AUTH, JSON.stringify(saved));
    } catch {
      // ignore
    }
    renderChrome();
    renderCurrentView();
  }
}

function confirmHardDeletePeer(peer, afterDone = null) {
  if (!peer || !peer.deviceId) return;
  openConfirmModal({
    title: '彻底删除并解除双向配对？',
    message: `确认彻底删除「${peer.deviceName}」吗？系统将同时清除本机与对方设备上的互信凭证；下次即使连接同一台设备，也必须重新输入配对码或弹窗确认配对。`,
    confirmText: '彻底删除并解除配对',
    danger: true,
    onConfirm: async () => {
      if (peer.baseUrl && peer.token) {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 2500);
          await fetch(`${peer.baseUrl}/api/v1/pair/unpair`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${peer.token}` },
            signal: ctrl.signal,
          });
          clearTimeout(timer);
        } catch {
          // Peer offline or token already invalid — local wipe still proceeds
        }
      }
      await apiJson('/api/v1/local/peers/forget', {
        method: 'POST',
        body: JSON.stringify({ deviceId: peer.deviceId, alsoRevokeClient: true }),
      });
      if (appState.selectedPeerKey === peer.deviceId) {
        appState.selectedPeerKey = null;
        appState.fm.roots = [];
        appState.fm.items = [];
        appState.fm.rootId = '';
        appState.fm.path = '';
      }
      await loadLocalState();
      showToast(`已彻底删除「${peer.deviceName}」并解除双方配对`, 'success');
      if (afterDone) afterDone();
    },
  });
}

function openDeviceManagerModal() {
  const peers = getMergedPeers();
  const offlineCount = peers.filter((p) => !p.online).length;
  openModal(`
    <div class="modal-head">
      <div>
        <div class="card-title">配对设备管理</div>
        <div class="card-subtitle">常规连接下同一设备会自动复用配对；选择「彻底删除」将同步解除双方互信，下次连接须重新配对</div>
      </div>
      <button class="icon-btn" data-close-modal>✕</button>
    </div>
    <div class="modal-body">
      ${peers.length === 0
        ? `<div class="empty-state">暂无附近或历史设备记录</div>`
        : `<div class="queue-list">
            ${peers
              .map(
                (p) => `
                <div class="transfer-row" style="flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap">
                  <div style="display:flex;align-items:center;gap:10px;min-width:0">
                    <div class="device-avatar">
                      ${platformIcon(p.platform, 18)}
                      <span class="online-dot ${p.online ? '' : 'offline'}"></span>
                    </div>
                    <div style="min-width:0">
                      <div style="font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                        <span>${escapeHtml(p.deviceName)}</span>
                        <span class="pill ${p.online ? 'pill-success' : 'pill-neutral'}" style="font-size:10.5px;padding:1px 6px">${p.online ? '在线' : '离线'}</span>
                        ${p.paired ? `<span class="pill pill-accent" style="font-size:10.5px;padding:1px 6px">已配对</span>` : `<span class="pill pill-warning" style="font-size:10.5px;padding:1px 6px">未配对</span>`}
                      </div>
                      <div style="font-size:12px;color:var(--text-muted);font-family:var(--font-mono)">${escapeHtml(p.host)}:${p.port}</div>
                    </div>
                  </div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    <button class="btn btn-secondary btn-sm" data-dm-select="${escapeHtml(p.deviceId)}">切换连接</button>
                    <button class="btn btn-danger btn-sm" data-dm-hard-del="${escapeHtml(p.deviceId)}">彻底删除</button>
                  </div>
                </div>`
              )
              .join('')}
          </div>`}
    </div>
    <div class="modal-foot" style="justify-content:space-between;flex-wrap:wrap">
      <div>
        ${offlineCount > 0 ? `<button class="btn btn-secondary btn-sm" id="btnDmPruneOffline">清理离线设备 (${offlineCount})</button>` : ''}
      </div>
      <button class="btn btn-primary btn-sm" data-close-modal>完成</button>
    </div>`, true);

  const mr = document.getElementById('modalRoot');
  mr.querySelectorAll('[data-dm-select]').forEach((b) => {
    b.addEventListener('click', () => {
      appState.selectedPeerKey = b.dataset.dmSelect;
      appState.fm.roots = [];
      appState.fm.items = [];
      closeModal();
      renderDeviceList();
      if (appState.activeTab === 'files') loadRemoteFileRoots();
      else renderCurrentView();
    });
  });
  mr.querySelectorAll('[data-dm-hard-del]').forEach((b) => {
    b.addEventListener('click', () => {
      const targetPeer = peers.find((x) => x.deviceId === b.dataset.dmHardDel);
      if (targetPeer) confirmHardDeletePeer(targetPeer);
    });
  });
  document.getElementById('btnDmPruneOffline')?.addEventListener('click', async () => {
    const res = await apiJson('/api/v1/local/peers/prune-offline', { method: 'POST' });
    await loadLocalState();
    showToast(`已清理 ${res.removed || 0} 台离线设备`, 'success');
    openDeviceManagerModal();
  });
}

// ---------------- Incoming Pair Request Popups ----------------

function renderPairAlerts() {
  const stack = document.getElementById('pairAlertStack');
  const pending = appState.local?.pairing?.pendingRequests || [];
  if (!appState.isLocalHost || pending.length === 0) {
    stack.innerHTML = '';
    return;
  }
  stack.innerHTML = pending
    .map(
      (req) => `
      <div class="pair-alert" data-req-id="${escapeHtml(req.requestId)}">
        <div style="display:flex;align-items:center;gap:10px">
          <div class="device-avatar">${platformIcon(req.platform, 18)}</div>
          <div style="min-width:0;flex:1">
            <div style="font-weight:650;font-size:14px">${escapeHtml(req.deviceName)} 请求配对</div>
            <div style="font-size:12px;color:var(--text-secondary)">来源 IP：${escapeHtml(req.ip || '局域网')}</div>
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button class="btn btn-accent btn-sm" data-act="approve-write" data-id="${escapeHtml(req.requestId)}">允许读写</button>
          <button class="btn btn-secondary btn-sm" data-act="approve-read" data-id="${escapeHtml(req.requestId)}">仅允许只读</button>
          <button class="btn btn-danger btn-sm" data-act="reject" data-id="${escapeHtml(req.requestId)}">拒绝</button>
        </div>
      </div>`
    )
    .join('');

  stack.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const requestId = btn.dataset.id;
      const act = btn.dataset.act;
      const action = act === 'reject' ? 'reject' : 'approve';
      const permission = act === 'approve-read' ? 'read' : 'write';
      try {
        await apiJson('/api/v1/local/pair/respond', {
          method: 'POST',
          body: JSON.stringify({ requestId, action, permission }),
        });
        showToast(action === 'approve' ? '已授权该设备连接' : '已拒绝连接请求', action === 'approve' ? 'success' : 'info');
        await loadLocalState();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

// ---------------- Open Location Helpers ----------------

async function openLocalReceiveInApp(highlightRelPath = '') {
  if (!appState.isLocalHost) return;
  closeModal();
  closeLightbox();
  appState.selectedPeerKey = '__self__';
  appState.fm.rootId = 'receive';
  const parts = String(highlightRelPath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  appState.fm.path = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
  appState.fm.highlightPath = parts.join('/');
  appState.activeTab = 'files';
  syncActiveTabButtons();
  renderDeviceList();
  pushNavState();
  await loadRemoteFileRoots(true);
}

async function openLocationForItem({ isLocal = false, transferId = '', savedPath = '', target = null, rootId = 'receive', relPath = '' }) {
  if (isLocal && appState.isLocalHost) {
    try {
      const res = await apiJson('/api/v1/local/system/open-folder', {
        method: 'POST',
        body: JSON.stringify({ path: savedPath, transferId, rootId, relPath, selectFile: true }),
      });
      if (res.ok) {
        const isWin = appState.local?.self?.platform === 'windows';
        showToast(isWin ? '已在资源管理器中定位该文件' : `已打开系统文件管理：${res.path || ''}`, 'success');
        return;
      }
      showToast(`未能调起系统文件管理器，文件位于：${res.path || savedPath || appState.local?.self?.receiveDir}`, 'info');
      return;
    } catch (err) {
      showToast(err.message, 'error');
      return;
    }
  }

  // Remote peer file -> jump straight to that folder in 无线文件 & highlight the row
  if (target) {
    closeModal();
    closeLightbox();
    appState.selectedPeerKey = target.isSelf ? '__self__' : target.deviceId;
    appState.fm.rootId = rootId || 'receive';
    const parts = String(relPath || '').replace(/\\/g, '/').split('/').filter(Boolean);
    appState.fm.path = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
    appState.fm.highlightPath = parts.join('/');
    appState.activeTab = 'files';
    syncActiveTabButtons();
    renderDeviceList();
    pushNavState();
    await loadRemoteFileRoots(true);
    showToast(`已定位到 ${target.deviceName} 中的文件所在目录`, 'success');
  }
}

async function openSystemFolder(folderPath = '') {
  if (!appState.isLocalHost) return;
  try {
    const res = await apiJson('/api/v1/local/system/open-folder', {
      method: 'POST',
      body: JSON.stringify({ path: folderPath || appState.local.self.receiveDir, selectFile: false }),
    });
    if (res.ok) {
      if (appState.local?.self?.platform === 'android') {
        showToast(`已打开系统文件管理：${res.path || ''}`, 'success');
      }
      return;
    }
    showToast(`未能调起系统文件管理器，目录路径：${res.path || folderPath}`, 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function getPairedPushTargets() {
  return getMergedPeers().filter((p) => p.paired && !p.isSelf);
}

function getSelectedPushTarget() {
  const paired = getPairedPushTargets();
  if (paired.length === 0) return null;
  if (appState.fm.pushTargetId) {
    const found = paired.find((p) => p.deviceId === appState.fm.pushTargetId);
    if (found) return found;
  }
  return paired.find((p) => p.online) || paired[0];
}

async function pushLocalPathsToPeer(rootId, relPaths, targetPeer = null) {
  const dest = targetPeer || getSelectedPushTarget();
  if (!dest) {
    showToast('暂无已配对的目标设备，请先与电脑或另一台手机完成配对', 'error');
    return;
  }
  const cleanPaths = (relPaths || []).filter(Boolean);
  if (cleanPaths.length === 0) {
    showToast('请先勾选至少一个文件或文件夹', 'error');
    return;
  }
  showToast(`正在无损发送 ${cleanPaths.length} 项到「${dest.deviceName}」...`, 'info');
  try {
    const res = await apiJson('/api/v1/local/push-to-peer', {
      method: 'POST',
      body: JSON.stringify({
        rootId,
        paths: cleanPaths,
        targetHost: dest.host,
        targetPort: dest.port,
        targetToken: dest.token,
        targetDeviceId: dest.deviceId,
        targetName: dest.deviceName,
      }),
    });
    appState.fm.selectedPaths.clear();
    appState.fm.selectMode = false;
    await loadLocalState();
    const failCount = (res.failed || []).length;
    showToast(
      failCount > 0
        ? `已发送 ${res.sentCount} 个文件到「${dest.deviceName}」，${failCount} 个失败`
        : `已无损发送 ${res.sentCount} 个文件到「${dest.deviceName}」（SHA-256 校验通过）`,
      failCount > 0 ? 'info' : 'success'
    );
  } catch (err) {
    if (err.status === 401) {
      await invalidateDeadPeerToken(dest);
      showToast(`与「${dest.deviceName}」的配对凭证已失效，请重新配对`, 'error');
    } else {
      showToast(err.message, 'error');
    }
  }
}

async function pullRemotePathsToLocal(target, rootId, relPaths) {
  const cleanPaths = (relPaths || []).filter(Boolean);
  if (cleanPaths.length === 0) return;
  if (!appState.isLocalHost) {
    // Guest browser fallback: trigger individual file downloads
    for (const p of cleanPaths) {
      const qs = new URLSearchParams({ root: rootId, path: p, download: '1', token: target.token });
      const a = document.createElement('a');
      a.href = `${target.baseUrl}/api/v1/fs/download?${qs.toString()}`;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    return;
  }
  showToast(`正在无损下载 ${cleanPaths.length} 个文件到本机接收目录...`, 'info');
  try {
    const res = await apiJson('/api/v1/local/pull-from-peer', {
      method: 'POST',
      body: JSON.stringify({
        rootId,
        paths: cleanPaths,
        sourceHost: target.host,
        sourcePort: target.port,
        sourceToken: target.token,
        sourceDeviceId: target.deviceId,
        sourceName: target.deviceName,
      }),
    });
    appState.fm.selectedPaths.clear();
    appState.fm.selectMode = false;
    await loadLocalState();
    showToast(`已无损保存 ${res.receivedCount} 个文件到本机接收目录`, 'success');
  } catch (err) {
    if (err.status === 401) {
      await invalidateDeadPeerToken(target);
      showToast(`与「${target.deviceName}」的配对凭证已失效，请重新配对`, 'error');
    } else {
      showToast(err.message, 'error');
    }
  }
}

function renderAndroidStoragePermWarning() {
  if (!appState.isLocalHost) return '';
  const self = appState.local?.self;
  if (self?.platform !== 'android' || self?.hasAllFilesPermission !== false) return '';
  return `
    <div class="perm-warn-banner">
      <div>
        <strong>未授予「所有文件访问权限」</strong>：Android 系统可能会隐藏 Word、PDF、压缩包等文档文件，仅显示图片/视频。
      </div>
      <button class="btn btn-primary btn-sm" id="btnReqAllFilesPerm">立即开启权限</button>
    </div>`;
}

function bindAndroidPermBannerEvent() {
  document.getElementById('btnReqAllFilesPerm')?.addEventListener('click', () => {
    apiJson('/api/v1/local/system/request-storage-perm', { method: 'POST' }).catch(() => {});
  });
}

// Unified single source of truth for BOTH Live Transfer Queue AND 收发文件 History (prevents desync!)
function getUnifiedSentLists() {
  const persistedSent = (appState.local?.transfers || []).filter((t) => t.direction === 'sent');
  const persistedIds = new Set(persistedSent.map((t) => t.id));
  // Show in-progress / error / unlogged queue items at top, without duplicating records already saved in persistedSent
  const activeQueue = appState.uploadQueue.filter((q) => !q.loggedTransferId || !persistedIds.has(q.loggedTransferId));
  return { activeQueue, persistedSent, totalCount: activeQueue.length + persistedSent.length };
}

function getUnifiedReceivedList() {
  return (appState.local?.transfers || []).filter((t) => t.direction !== 'sent');
}

// ---------------- Target Banner ----------------

function renderTargetBanner(target, contextLabel) {
  if (!target) {
    return `
      <div class="target-banner">
        <div class="target-banner-left">
          <div class="device-avatar">${platformIcon('android', 18)}</div>
          <div>
            <div style="font-weight:650">尚未选择目标设备</div>
            <div style="font-size:12.5px;color:var(--text-secondary)">从左侧选择局域网/热点中的设备，或点击连接与热点扫码直连</div>
          </div>
        </div>
        <div class="target-banner-actions">
          <button class="btn btn-secondary btn-sm" id="bannerScanBtn">扫描附近设备</button>
          <button class="btn btn-primary btn-sm" id="bannerConnectBtn">扫码 / 热点连接</button>
        </div>
      </div>`;
  }

  const permBadge = target.isSelf
    ? `<span class="pill pill-accent">本机目录</span>`
    : !target.paired
      ? `<span class="pill pill-warning">未配对</span>`
      : target.permission === 'write'
        ? `<span class="pill pill-success">已配对 · 可读写修改</span>`
        : `<span class="pill pill-neutral">已配对 · 仅只读</span>`;

  return `
    <div class="target-banner">
      <div class="target-banner-left">
        <div class="device-avatar">${platformIcon(target.platform, 19)}</div>
        <div style="min-width:0">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span style="font-size:12px;color:var(--text-muted)">${escapeHtml(contextLabel)}</span>
            <strong style="font-size:15px">${escapeHtml(target.deviceName)}</strong>
            ${permBadge}
          </div>
          <div style="font-size:12px;color:var(--text-secondary);font-family:var(--font-mono)">${escapeHtml(target.host)}:${target.port}</div>
        </div>
      </div>
      <div class="target-banner-actions">
        ${!target.paired ? `<button class="btn btn-accent btn-sm" id="bannerPairBtn">立即配对连接</button>` : ''}
        ${target.paired && !target.isSelf ? `<button class="btn btn-secondary btn-sm" id="bannerSwitchTabBtn">${appState.activeTab === 'files' ? '去传文件' : '浏览对方文件'}</button>` : ''}
      </div>
    </div>`;
}

function bindTargetBannerEvents(target) {
  document.getElementById('bannerScanBtn')?.addEventListener('click', () => document.getElementById('btnScanPeers').click());
  document.getElementById('bannerConnectBtn')?.addEventListener('click', () => switchTab('connect'));
  document.getElementById('bannerPairBtn')?.addEventListener('click', () => openPairingModal(target));
  document.getElementById('bannerSwitchTabBtn')?.addEventListener('click', () => {
    switchTab(appState.activeTab === 'files' ? 'transfer' : 'files');
  });
}

// ---------------- View Dispatcher ----------------

function renderCurrentView() {
  syncMobileChatViewportMode();
  const root = document.getElementById('viewRoot');
  if (!appState.isLocalHost && !appState.remoteAuth?.token) {
    renderRemoteGuestGate(root);
    return;
  }

  switch (appState.activeTab) {
    case 'transfer':
      renderTransferView(root);
      break;
    case 'chat':
      renderChatView(root);
      break;
    case 'files':
      renderFilesView(root);
      break;
    case 'history':
      renderHistoryView(root);
      break;
    case 'connect':
      renderConnectView(root);
      break;
    case 'settings':
      renderSettingsView(root);
      break;
    default:
      renderTransferView(root);
  }
}

// ---------------- Remote Guest Gate ----------------

function renderRemoteGuestGate(root) {
  const info = appState.remoteHostInfo;
  root.innerHTML = `
    <div class="card" style="max-width:460px;margin:28px auto;text-align:center">
      <div class="dropzone-icon" style="margin:0 auto 12px">${platformIcon(info?.platform, 24)}</div>
      <h2 style="margin:0 0 6px;font-size:19px">连接到 ${escapeHtml(info?.deviceName || '设备')}</h2>
      <p style="margin:0 0 18px;font-size:13px;color:var(--text-secondary)">
        首次访问需要完成安全配对。你可以输入对方屏幕显示的 6 位配对码，或直接发送弹窗授权请求。
      </p>
      <div style="display:flex;gap:8px;margin-bottom:12px">
        <input id="guestPinInput" class="input" maxlength="6" placeholder="输入 6 位配对码" style="text-align:center;font-family:var(--font-mono);font-size:16px;letter-spacing:0.2em" />
        <button id="guestPinSubmit" class="btn btn-primary">配对</button>
      </div>
      <div style="font-size:12px;color:var(--text-muted);margin:10px 0">或者</div>
      <button id="guestPopupBtn" class="btn btn-secondary" style="width:100%">向对方屏幕发送授权请求</button>
      <div id="guestPairStatus" style="margin-top:12px;font-size:12.5px;color:var(--text-secondary)"></div>
    </div>`;

  const doPairWithPin = async () => {
    const pin = document.getElementById('guestPinInput').value.trim();
    if (!pin) return showToast('请输入 6 位配对码', 'error');
    try {
      const res = await apiJson('/api/v1/pair/request', {
        method: 'POST',
        body: JSON.stringify({
          deviceId: getOrCreateBrowserDeviceId(),
          deviceName: guessBrowserDeviceName(),
          platform: /android/i.test(navigator.userAgent) ? 'android' : 'web',
          pin,
          requestedPermission: 'write',
        }),
      });
      if (res.status === 'approved') {
        saveRemoteBrowserAuth(info.deviceId, res);
        showToast('配对成功！', 'success');
        renderChrome();
        renderCurrentView();
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  document.getElementById('guestPinSubmit').addEventListener('click', doPairWithPin);
  document.getElementById('guestPinInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doPairWithPin();
  });

  document.getElementById('guestPopupBtn').addEventListener('click', async () => {
    const statusEl = document.getElementById('guestPairStatus');
    statusEl.textContent = '已发送请求，请在对方设备上点击“允许”...';
    try {
      const req = await apiJson('/api/v1/pair/request', {
        method: 'POST',
        body: JSON.stringify({
          deviceId: getOrCreateBrowserDeviceId(),
          deviceName: guessBrowserDeviceName(),
          platform: /android/i.test(navigator.userAgent) ? 'android' : 'web',
          requestedPermission: 'write',
        }),
      });
      if (req.status === 'pending') {
        await pollPairRequest(location.origin, req.requestId, (result) => {
          if (result.status === 'approved') {
            saveRemoteBrowserAuth(info.deviceId, result);
            showToast('对方已同意连接！', 'success');
            renderChrome();
            renderCurrentView();
          } else {
            statusEl.textContent = result.status === 'rejected' ? '对方拒绝了连接请求' : '请求已过期，请重试';
          }
        });
      }
    } catch (err) {
      statusEl.textContent = err.message;
    }
  });
}

// ---------------- View 1: Lossless Transfer (with Split Sent / Received Queue) ----------------

function renderTransferView(root) {
  const target = getActiveTarget();
  const canSend = target && target.paired && !target.isSelf;
  const receivedRecords = getUnifiedReceivedList();
  const { activeQueue, persistedSent, totalCount: sentQueueCount } = getUnifiedSentLists();
  const recvQueueCount = receivedRecords.length;

  const visiblePersistedQueue = appState.queueTab === 'sent'
    ? (appState.queueSelectMode ? persistedSent : persistedSent.slice(0, 50))
    : (appState.queueSelectMode ? receivedRecords : receivedRecords.slice(0, 50));
  const visibleIdSet = new Set(visiblePersistedQueue.map((t) => t.id));
  for (const sid of [...appState.selectedTransferIds]) {
    if (!visibleIdSet.has(sid)) appState.selectedTransferIds.delete(sid);
  }
  const selCount = appState.selectedTransferIds.size;
  const selectMode = appState.queueSelectMode && visiblePersistedQueue.length > 0;
  const renderQCard = (t) => renderTransferRecordCard(t, { selectable: selectMode, checked: appState.selectedTransferIds.has(t.id) });

  const queueBatchBarHtml = selectMode
    ? `
      <div class="batch-bar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:13px">已选 ${selCount} / ${visiblePersistedQueue.length} 条</strong>
          <button class="btn btn-secondary btn-sm" id="qSelAllBtn">全选</button>
          <button class="btn btn-secondary btn-sm" id="qInvSelBtn">反选</button>
          <button class="btn btn-secondary btn-sm" id="qClearSelBtn">清空</button>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <button class="btn btn-danger btn-sm" id="qBatchDelBtn" ${selCount === 0 ? 'disabled' : ''}>删除所选 (${selCount})</button>
          <button class="btn btn-secondary btn-sm" id="qExitSelBtn">完成</button>
        </div>
      </div>`
    : '';

  let queueBodyHtml = '';
  if (appState.queueTab === 'sent') {
    if (sentQueueCount === 0) {
      queueBodyHtml = `<div class="empty-state" style="padding:22px 12px">暂无已发送文件，拖拽或选择文件即可开始无损发送</div>`;
    } else {
      queueBodyHtml = `<div class="queue-list" id="transferQueueList">
        ${activeQueue.map(renderSentQueueItem).join('')}
        ${visiblePersistedQueue.map(renderQCard).join('')}
      </div>`;
    }
  } else {
    if (recvQueueCount === 0) {
      queueBodyHtml = `<div class="empty-state" style="padding:22px 12px">暂无已接收文件，对方发送文件后将实时显示在这里</div>`;
    } else {
      queueBodyHtml = `<div class="queue-list" id="receivedQueueList">${visiblePersistedQueue.map(renderQCard).join('')}</div>`;
    }
  }

  root.innerHTML = `
    ${renderTargetBanner(target, '发送到')}
    <div id="transferDropzone" class="dropzone">
      <div class="dropzone-icon">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
          <polyline points="17 8 12 3 7 8"/>
          <line x1="12" y1="3" x2="12" y2="15"/>
        </svg>
      </div>
      <h2>拖拽文件或整个文件夹到这里，立即无损互传</h2>
      <p>
        原始字节流直传，绝不压缩画质或音频；自动保留修改时间并执行 <strong>SHA-256 逐比特校验</strong>，局域网与热点均 <strong>0 流量消耗</strong>。
      </p>
      <div class="dropzone-actions">
        <button class="btn btn-primary" id="btnPickFiles" ${canSend ? '' : 'disabled'}>选择文件发送</button>
        <button class="btn btn-secondary" id="btnPickFolder" ${canSend ? '' : 'disabled'}>选择整个文件夹</button>
        ${appState.isLocalHost && appState.local?.self?.platform === 'android'
          ? `<button class="btn btn-accent" id="btnPickInstalledApps" ${canSend ? '' : 'disabled'}>传输已安装应用</button>`
          : ''}
        ${appState.isLocalHost && appState.local?.self?.platform !== 'android' && canSend && target?.platform === 'android'
          ? `<button class="btn btn-accent" id="btnPullAndroidApps">提取手机已安装应用</button>`
          : ''}
      </div>
      ${!canSend && target?.isSelf ? `<div class="pill pill-neutral">当前选中的是本机预览，请在左侧选择另一台设备进行互传</div>` : ''}
      ${!canSend && target && !target.paired ? `<div class="pill pill-warning">请先点击上方“立即配对连接”完成首次安全配对</div>` : ''}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">实时传输队列</h3>
          <p class="card-subtitle">发送与接收分开展示，支持预览封面、定位原文件及批量管理记录</p>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <div class="seg-pills">
            <button class="seg-pill ${appState.queueTab === 'sent' ? 'active' : ''}" data-qtab="sent" type="button">已发送 (${sentQueueCount})</button>
            <button class="seg-pill ${appState.queueTab === 'received' ? 'active' : ''}" data-qtab="received" type="button">已接收 (${recvQueueCount})</button>
          </div>
          ${appState.isLocalHost && visiblePersistedQueue.length > 0 ? `<button class="btn ${appState.queueSelectMode ? 'btn-accent' : 'btn-secondary'} btn-sm" id="btnQueueManageToggle">${appState.queueSelectMode ? '退出批量' : '批量管理'}</button>` : ''}
          ${appState.queueTab === 'sent' && activeQueue.some((q) => !['hashing', 'uploading', 'verifying'].includes(q.status)) ? `<button class="btn btn-secondary btn-sm" id="btnClearFinishedQueue">清除已完成</button>` : ''}
          ${appState.isLocalHost ? `<button class="btn btn-secondary btn-sm" id="btnGoAllHistory">全部收发文件</button>` : ''}
        </div>
      </div>
      ${queueBatchBarHtml}
      ${queueBodyHtml}
    </div>`;

  bindTargetBannerEvents(target);
  bindQueueAndRecordEvents(root);

  document.getElementById('btnPickFiles')?.addEventListener('click', () => {
    appState.pickerMode = 'transfer';
    document.getElementById('hiddenFileInput').click();
  });
  document.getElementById('btnPickFolder')?.addEventListener('click', () => {
    appState.pickerMode = 'transfer';
    document.getElementById('hiddenFolderInput').click();
  });
  document.getElementById('btnPickInstalledApps')?.addEventListener('click', () => {
    if (canSend) openInstalledAppsModal({ mode: 'transfer', targetPeer: target });
  });
  document.getElementById('btnPullAndroidApps')?.addEventListener('click', () => {
    if (canSend) openInstalledAppsModal({ mode: 'pull-receive', targetPeer: target });
  });
  document.getElementById('btnQueueManageToggle')?.addEventListener('click', () => {
    appState.queueSelectMode = !appState.queueSelectMode;
    if (!appState.queueSelectMode) appState.selectedTransferIds.clear();
    renderCurrentView();
  });
  document.getElementById('qExitSelBtn')?.addEventListener('click', () => {
    appState.queueSelectMode = false;
    appState.selectedTransferIds.clear();
    renderCurrentView();
  });
  document.getElementById('qSelAllBtn')?.addEventListener('click', () => {
    for (const t of visiblePersistedQueue) appState.selectedTransferIds.add(t.id);
    renderCurrentView();
  });
  document.getElementById('qInvSelBtn')?.addEventListener('click', () => {
    for (const t of visiblePersistedQueue) {
      if (appState.selectedTransferIds.has(t.id)) appState.selectedTransferIds.delete(t.id);
      else appState.selectedTransferIds.add(t.id);
    }
    renderCurrentView();
  });
  document.getElementById('qClearSelBtn')?.addEventListener('click', () => {
    appState.selectedTransferIds.clear();
    renderCurrentView();
  });
  document.getElementById('qBatchDelBtn')?.addEventListener('click', () => {
    confirmDeleteTransfers([...appState.selectedTransferIds]);
  });
  document.getElementById('btnClearFinishedQueue')?.addEventListener('click', () => {
    appState.uploadQueue = appState.uploadQueue.filter((q) => ['hashing', 'uploading', 'verifying'].includes(q.status));
    renderCurrentView();
  });
  document.getElementById('btnGoAllHistory')?.addEventListener('click', () => switchTab('history'));
  root.querySelectorAll('[data-qtab]').forEach((b) => {
    b.addEventListener('click', () => {
      appState.queueTab = b.dataset.qtab;
      appState.selectedTransferIds.clear();
      renderCurrentView();
    });
  });

  const dz = document.getElementById('transferDropzone');
  dz.addEventListener('dragover', (e) => {
    e.preventDefault();
    dz.classList.add('drag-over');
  });
  dz.addEventListener('dragleave', () => dz.classList.remove('drag-over'));
  dz.addEventListener('drop', async (e) => {
    e.preventDefault();
    dz.classList.remove('drag-over');
    if (!canSend) {
      showToast('请先选择并配对一台目标设备', 'error');
      return;
    }
    const items = await extractDroppedFiles(e.dataTransfer);
    if (items.length > 0) {
      appState.queueTab = 'sent';
      enqueueTransferItems(items);
    }
  });
}

function renderSentQueueItem(q) {
  const pct = Math.min(100, Math.round(q.progress * 100));
  const fillClass = q.status === 'done' ? 'done' : q.status === 'error' || q.status === 'cancelled' ? 'error' : '';
  const statusPill =
    q.status === 'done'
      ? `<span class="pill pill-success">${q.verified ? 'SHA-256 无损校验通过' : '已完成'}</span>`
      : q.status === 'error'
        ? `<span class="pill pill-danger">失败</span>`
        : q.status === 'cancelled'
          ? `<span class="pill pill-neutral">已取消</span>`
          : `<span class="pill pill-accent">${escapeHtml(q.statusText || `${pct}%`)}</span>`;

  const cached = sessionSentCache.get(q.id);
  const mime = guessClientMime(q.file?.name || q.relPath, q.file?.type);
  const thumbHtml = renderMediaThumbHtml({
    name: q.file?.name || q.relPath,
    mime,
    thumbUrl: isImageFile(q.relPath, mime) ? cached?.blobUrl || '' : '',
    videoUrl: isVideoFile(q.relPath, mime) ? cached?.blobUrl || '' : '',
    isAndroidPeer: false,
  });

  return `
    <div class="record-card">
      <div class="record-thumb" data-preview-qid="${escapeHtml(q.id)}" title="点击预览">${thumbHtml}</div>
      <div class="record-body">
        <div class="transfer-name" title="${escapeHtml(q.relPath)}">${escapeHtml(q.relPath)}</div>
        <div class="progress-track"><div class="progress-fill ${fillClass}" style="width:${pct}%"></div></div>
        <div class="transfer-meta">
          ${statusPill}
          <span>发往：${escapeHtml(q.targetName)}</span>
          <span>${formatBytes(q.size)}</span>
          ${q.speedBps ? `<span>${formatBytes(q.speedBps)}/s</span>` : ''}
          ${q.error ? `<span style="color:var(--danger)">${escapeHtml(q.error)}</span>` : ''}
        </div>
        <div class="record-actions">
          ${q.status === 'uploading' ? `<button class="btn btn-secondary btn-sm" data-cancel-qid="${escapeHtml(q.id)}">取消传输</button>` : ''}
          <button class="btn btn-secondary btn-sm" data-preview-qid="${escapeHtml(q.id)}">预览查看</button>
          ${q.status === 'done' ? `<button class="btn btn-secondary btn-sm" data-locate-qid="${escapeHtml(q.id)}">打开所在位置</button>` : ''}
          ${q.status !== 'uploading' ? `<button class="btn btn-danger btn-sm" data-remove-qid="${escapeHtml(q.id)}">移除</button>` : ''}
        </div>
      </div>
    </div>`;
}

function renderTransferRecordCard(t, opts = {}) {
  const { selectable = false, checked = false } = opts || {};
  const isRecv = t.direction !== 'sent';
  const mime = guessClientMime(t.fileName, t.mime);
  const cached = sessionSentCache.get(t.id);
  const isLocalAndroid = appState.local?.self?.platform === 'android';

  let thumbUrl = '';
  let videoUrl = '';
  let isAndroidThumbSource = false;

  if (isRecv && appState.isLocalHost) {
    const fileUrl = `/api/v1/local/transfer/file?id=${encodeURIComponent(t.id)}`;
    if (isImageFile(t.fileName, mime)) {
      thumbUrl = isLocalAndroid ? `/api/v1/local/transfer/thumb?id=${encodeURIComponent(t.id)}` : fileUrl;
    } else if (isVideoFile(t.fileName, mime)) {
      if (isLocalAndroid) {
        thumbUrl = `/api/v1/local/transfer/thumb?id=${encodeURIComponent(t.id)}`;
        isAndroidThumbSource = true;
      } else {
        videoUrl = fileUrl;
      }
    }
  } else if (cached?.blobUrl) {
    if (isImageFile(t.fileName, mime)) thumbUrl = cached.blobUrl;
    else if (isVideoFile(t.fileName, mime)) videoUrl = cached.blobUrl;
  } else if (!isRecv && t.peerDeviceId) {
    const peer = getMergedPeers().find((p) => p.deviceId === t.peerDeviceId && p.paired);
    if (peer) {
      const qs = new URLSearchParams({ root: t.rootId || 'receive', path: t.relPath || t.fileName, token: peer.token });
      if (isImageFile(t.fileName, mime)) {
        thumbUrl = `${peer.baseUrl}/api/v1/fs/thumb?${qs.toString()}`;
      } else if (isVideoFile(t.fileName, mime)) {
        if (peer.platform === 'android') {
          thumbUrl = `${peer.baseUrl}/api/v1/fs/thumb?${qs.toString()}`;
          isAndroidThumbSource = true;
        } else {
          videoUrl = `${peer.baseUrl}/api/v1/fs/download?${qs.toString()}`;
        }
      }
    }
  }

  const thumbHtml = renderMediaThumbHtml({
    name: t.fileName,
    mime,
    thumbUrl,
    videoUrl,
    isAndroidPeer: isAndroidThumbSource,
  });

  return `
    <div class="record-card ${checked ? 'selected-card' : ''}" ${selectable ? `data-toggle-card-tid="${escapeHtml(t.id)}" style="cursor:pointer"` : ''}>
      ${selectable ? `<input type="checkbox" class="file-check" data-chk-tid="${escapeHtml(t.id)}" ${checked ? 'checked' : ''} style="margin-top:4px;flex-shrink:0" />` : ''}
      <div class="record-thumb" data-preview-tid="${escapeHtml(t.id)}" title="点击预览">${thumbHtml}</div>
      <div class="record-body">
        <div class="transfer-name" title="${escapeHtml(t.fileName)}">${escapeHtml(t.fileName)}</div>
        <div class="transfer-meta">
          <span class="pill ${isRecv ? 'pill-success' : 'pill-accent'}" style="padding:2px 7px;font-size:11px">${isRecv ? '已接收' : '已发送'}</span>
          <span class="pill ${t.verified ? 'pill-success' : 'pill-neutral'}" style="padding:2px 7px;font-size:11px">${t.verified ? 'SHA-256 已校验' : '无损完成'}</span>
          <span>${isRecv ? '来自' : '发往'}：${escapeHtml(t.peerName || '-')}</span>
          <span>${formatBytes(t.size)}</span>
          <span>${formatTime(t.timestamp)}</span>
          ${t.sha256 ? `<button class="crumb-btn" style="font-family:var(--font-mono);font-size:11px;padding:1px 6px" data-copy-sha="${escapeHtml(t.sha256)}" title="复制完整 SHA-256">SHA-256: ${t.sha256.slice(0, 10)}…</button>` : ''}
        </div>
        <div class="record-actions">
          <button class="btn btn-secondary btn-sm" data-preview-tid="${escapeHtml(t.id)}">预览查看</button>
          <button class="btn btn-secondary btn-sm" data-locate-tid="${escapeHtml(t.id)}">打开文件所在位置</button>
          ${appState.isLocalHost ? `<button class="btn btn-danger btn-sm" data-del-tid="${escapeHtml(t.id)}">删除</button>` : ''}
        </div>
      </div>
    </div>`;
}

function bindQueueAndRecordEvents(root) {
  root.querySelectorAll('[data-cancel-qid]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = appState.uploadQueue.find((q) => q.id === btn.dataset.cancelQid);
      if (item?.xhr) {
        item.xhr.abort();
        item.status = 'cancelled';
        item.statusText = '已取消';
        renderCurrentView();
      }
    });
  });

  root.querySelectorAll('[data-preview-qid]').forEach((el) => {
    el.addEventListener('click', () => {
      const q = appState.uploadQueue.find((item) => item.id === el.dataset.previewQid);
      if (q) previewQueueItem(q);
    });
  });

  root.querySelectorAll('[data-locate-qid]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const q = appState.uploadQueue.find((item) => item.id === btn.dataset.locateQid);
      if (!q) return;
      const peer = getMergedPeers().find((p) => p.deviceId === q.targetDeviceId && p.paired);
      if (peer) {
        openLocationForItem({ target: peer, rootId: q.targetRootId || 'receive', relPath: q.remoteRelPath || q.relPath });
      } else {
        showToast('目标设备当前未在线或未配对', 'error');
      }
    });
  });

  root.querySelectorAll('[data-preview-tid]').forEach((el) => {
    el.addEventListener('click', () => {
      const rec = (appState.local?.transfers || []).find((t) => t.id === el.dataset.previewTid);
      if (rec) previewTransferRecord(rec);
    });
  });

  root.querySelectorAll('[data-locate-tid]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rec = (appState.local?.transfers || []).find((t) => t.id === btn.dataset.locateTid);
      if (!rec) return;
      if (rec.direction === 'received' || (rec.savedPath && appState.isLocalHost)) {
        openLocationForItem({
          isLocal: true,
          transferId: rec.id,
          savedPath: rec.savedPath,
          rootId: rec.rootId || 'receive',
          relPath: rec.relPath || rec.fileName,
        });
      } else {
        const peer = getMergedPeers().find((p) => p.deviceId === rec.peerDeviceId && p.paired);
        if (peer) {
          openLocationForItem({ target: peer, rootId: rec.rootId || 'receive', relPath: rec.relPath || rec.fileName });
        } else {
          showToast('该文件已发送到对方设备，请先确保对方设备在线后查看对方目录', 'info');
        }
      }
    });
  });

  root.querySelectorAll('[data-copy-sha]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      copyText(btn.dataset.copySha, '已复制完整 SHA-256 校验值');
    });
  });

  root.querySelectorAll('[data-remove-qid]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const qid = btn.dataset.removeQid;
      appState.uploadQueue = appState.uploadQueue.filter((q) => q.id !== qid);
      renderCurrentView();
      showToast('已从实时队列中移除');
    });
  });

  root.querySelectorAll('[data-del-tid]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      confirmDeleteTransfers([btn.dataset.delTid]);
    });
  });

  root.querySelectorAll('[data-chk-tid]').forEach((chk) => {
    chk.addEventListener('click', (e) => e.stopPropagation());
    chk.addEventListener('change', (e) => {
      const id = chk.dataset.chkTid;
      if (e.target.checked) appState.selectedTransferIds.add(id);
      else appState.selectedTransferIds.delete(id);
      renderCurrentView();
    });
  });

  root.querySelectorAll('[data-toggle-card-tid]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('button') || e.target.closest('input') || e.target.closest('[data-preview-tid]')) return;
      const id = card.dataset.toggleCardTid;
      if (appState.selectedTransferIds.has(id)) appState.selectedTransferIds.delete(id);
      else appState.selectedTransferIds.add(id);
      renderCurrentView();
    });
  });
}

function confirmDeleteTransfers(ids) {
  const cleanIds = (ids || []).filter(Boolean);
  if (cleanIds.length === 0) return;
  const all = appState.local?.transfers || [];
  const matched = cleanIds.map((id) => all.find((t) => t.id === id)).filter(Boolean);
  const hasLocalRecvFiles = matched.some((t) => t.direction === 'received' && t.savedPath);
  const defaultSyncDel = Boolean(appState.local?.self?.syncDeleteTransfers);
  const title = cleanIds.length === 1
    ? `删除传输记录「${matched[0]?.fileName || ''}」？`
    : `确认批量删除 ${cleanIds.length} 条传输记录？`;

  openModal(`
    <div class="modal-head">
      <div class="card-title">${escapeHtml(title)}</div>
      <button class="icon-btn" data-close-modal>✕</button>
    </div>
    <div class="modal-body">
      <p style="margin:0;color:var(--text-secondary)">默认仅删除界面中的传输历史记录，不会影响你手机或电脑里已经保存的文件。</p>
      <label style="display:flex;align-items:flex-start;gap:8px;margin-top:8px;padding:10px 12px;border-radius:10px;background:var(--surface-subtle);border:1px solid var(--border);cursor:pointer;font-size:13px">
        <input type="checkbox" id="chkSyncDeletePeers" class="file-check" style="margin-top:2px" ${defaultSyncDel ? 'checked' : ''} />
        <span><strong>双端同步删除记录</strong>：同时通知对方在线设备删除对应的传输记录（仅删记录，不删对方本地文件；可在「设置与权限」更改默认开关）</span>
      </label>
      ${hasLocalRecvFiles
        ? `<label style="display:flex;align-items:flex-start;gap:8px;margin-top:6px;padding:10px 12px;border-radius:10px;background:var(--surface-subtle);border:1px solid var(--border);cursor:pointer;font-size:13px">
            <input type="checkbox" id="chkDelTransferFiles" class="file-check" style="margin-top:2px" />
            <span>同时彻底删除所选「已接收」记录对应的本机磁盘文件（不可恢复）</span>
          </label>`
        : ''}
    </div>
    <div class="modal-foot">
      <button class="btn btn-secondary" data-close-modal>取消</button>
      <button class="btn btn-danger" id="btnConfirmDelTransfers">确认删除 (${cleanIds.length})</button>
    </div>`);

  document.getElementById('btnConfirmDelTransfers')?.addEventListener('click', async () => {
    const deleteLocalFiles = Boolean(document.getElementById('chkDelTransferFiles')?.checked);
    const syncToPeers = Boolean(document.getElementById('chkSyncDeletePeers')?.checked);
    try {
      const res = await apiJson('/api/v1/local/transfer/delete', {
        method: 'POST',
        body: JSON.stringify({ ids: cleanIds, deleteLocalFiles, syncToPeers }),
      });
      for (const id of cleanIds) appState.selectedTransferIds.delete(id);
      if (appState.selectedTransferIds.size === 0 && cleanIds.length > 1) {
        appState.historySelectMode = false;
        appState.queueSelectMode = false;
      }
      closeModal();
      await loadLocalState();
      const parts = [`已删除 ${res.deletedCount} 条传输记录`];
      if (res.deletedFilesCount > 0) parts.push(`同步删除 ${res.deletedFilesCount} 个本机文件`);
      if (res.syncedPeers > 0) parts.push(`已通知对方设备同步删除`);
      showToast(parts.join(' · '), 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

async function previewQueueItem(q) {
  const cached = sessionSentCache.get(q.id);
  const name = q.file?.name || q.relPath;
  const mime = guessClientMime(name, q.file?.type);
  const peer = getMergedPeers().find((p) => p.deviceId === q.targetDeviceId && p.paired);

  if (cached?.blobUrl) {
    openUnifiedPreviewModal({
      name,
      mime,
      size: q.size,
      subtitle: `发往 ${q.targetName}`,
      fileUrl: cached.blobUrl,
      dlUrl: cached.blobUrl,
      docPreviewUrl: peer && q.status === 'done'
        ? `${peer.baseUrl}/api/v1/fs/preview-doc?root=${encodeURIComponent(q.targetRootId || 'receive')}&path=${encodeURIComponent(q.remoteRelPath || q.relPath)}&token=${encodeURIComponent(peer.token)}`
        : '',
      localFileObj: q.file,
      onLocate: peer && q.status === 'done'
        ? () => openLocationForItem({ target: peer, rootId: q.targetRootId || 'receive', relPath: q.remoteRelPath || q.relPath })
        : null,
    });
    return;
  }
  if (peer && q.status === 'done') {
    openPreviewAndEditModal(peer, q.targetRootId || 'receive', {
      name,
      path: q.remoteRelPath || q.relPath,
      size: q.size,
      mime,
      mtimeMs: Date.now(),
    }, false);
    return;
  }
  showToast('无法预览此传输项', 'error');
}

async function previewTransferRecord(rec) {
  const mime = guessClientMime(rec.fileName, rec.mime);
  if (rec.direction === 'received' && appState.isLocalHost) {
    const fileUrl = `/api/v1/local/transfer/file?id=${encodeURIComponent(rec.id)}`;
    const pushDest = getSelectedPushTarget();
    openUnifiedPreviewModal({
      name: rec.fileName,
      mime,
      size: rec.size,
      subtitle: `已接收 · 来自 ${rec.peerName || '对端设备'}`,
      fileUrl,
      dlUrl: '',
      docPreviewUrl: `/api/v1/local/transfer/preview-doc?id=${encodeURIComponent(rec.id)}`,
      isLocalAndroid: appState.local?.self?.platform === 'android',
      transferId: rec.id,
      savedPath: rec.savedPath,
      pushDest,
      onPushToPeer: () => pushLocalPathsToPeer(rec.rootId || 'receive', [rec.relPath || rec.fileName], pushDest),
      onLocate: () =>
        openLocationForItem({
          isLocal: true,
          transferId: rec.id,
          savedPath: rec.savedPath,
          rootId: rec.rootId || 'receive',
          relPath: rec.relPath || rec.fileName,
        }),
    });
    return;
  }

  // Sent record: use session blob if available, or fetch from receiving peer
  const cached = sessionSentCache.get(rec.id);
  const peer = getMergedPeers().find((p) => p.deviceId === rec.peerDeviceId && p.paired);
  const sentLocateFn =
    rec.savedPath && appState.isLocalHost
      ? () => openLocationForItem({ isLocal: true, transferId: rec.id, savedPath: rec.savedPath })
      : peer
        ? () => openLocationForItem({ target: peer, rootId: rec.rootId || 'receive', relPath: rec.relPath || rec.fileName })
        : null;
  if (peer) {
    const qs = new URLSearchParams({ root: rec.rootId || 'receive', path: rec.relPath || rec.fileName, token: peer.token });
    openUnifiedPreviewModal({
      name: rec.fileName,
      mime,
      size: rec.size,
      subtitle: `已发送 · 目标 ${rec.peerName || peer.deviceName}`,
      fileUrl: cached?.blobUrl || `${peer.baseUrl}/api/v1/fs/download?${qs.toString()}`,
      dlUrl: rec.savedPath && appState.isLocalHost ? '' : `${peer.baseUrl}/api/v1/fs/download?${qs.toString()}&download=1`,
      docPreviewUrl: `${peer.baseUrl}/api/v1/fs/preview-doc?${qs.toString()}`,
      localFileObj: cached?.file || null,
      isLocalAndroid: Boolean(rec.savedPath && appState.isLocalHost && appState.local?.self?.platform === 'android'),
      transferId: rec.savedPath ? rec.id : '',
      savedPath: rec.savedPath || '',
      onLocate: sentLocateFn,
    });
    return;
  }
  if (cached?.blobUrl) {
    openUnifiedPreviewModal({
      name: rec.fileName,
      mime,
      size: rec.size,
      subtitle: `已发送 · 目标 ${rec.peerName || '-'}`,
      fileUrl: cached.blobUrl,
      dlUrl: '',
      localFileObj: cached.file,
      onLocate: sentLocateFn,
    });
    return;
  }
  showToast('对方设备当前未在线，无法远程拉取该已发送文件的预览', 'info');
}

async function extractDroppedFiles(dataTransfer) {
  const results = [];
  const entries = [];
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (const item of dataTransfer.items) {
      if (item.webkitGetAsEntry) {
        const entry = item.webkitGetAsEntry();
        if (entry) entries.push(entry);
      }
    }
  }
  if (entries.length > 0) {
    const walk = async (entry, prefix = '') => {
      if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        results.push({ file, relPath: prefix ? `${prefix}/${file.name}` : file.name });
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const readBatch = () => new Promise((res, rej) => reader.readEntries(res, rej));
        let batch = await readBatch();
        while (batch.length > 0) {
          for (const child of batch) {
            await walk(child, prefix ? `${prefix}/${entry.name}` : entry.name);
          }
          batch = await readBatch();
        }
      }
    };
    for (const entry of entries) await walk(entry);
    return results;
  }
  for (const file of Array.from(dataTransfer.files || [])) {
    results.push({ file, relPath: file.name });
  }
  return results;
}

async function enqueueTransferItems(items, customUploadTarget = null) {
  const target = getActiveTarget();
  if (!target || !target.paired) {
    showToast('请先选择并配对目标设备', 'error');
    return;
  }

  for (const { file, relPath } of items) {
    const qid = Math.random().toString(36).slice(2);
    const blobUrl = URL.createObjectURL(file);
    sessionSentCache.set(qid, { blobUrl, file, mime: guessClientMime(file.name, file.type) });

    const q = {
      id: qid,
      file,
      relPath,
      remoteRelPath: relPath,
      size: file.size,
      targetDeviceId: target.deviceId,
      targetName: target.deviceName,
      targetRootId: customUploadTarget ? customUploadTarget.rootId : 'receive',
      status: 'hashing',
      statusText: '准备校验...',
      progress: 0,
      speedBps: 0,
      sha256: '',
      verified: false,
      error: '',
      xhr: null,
    };
    appState.uploadQueue.unshift(q);
    if (appState.activeTab === 'transfer') renderCurrentView();

    await runSingleLosslessUpload(target, q, customUploadTarget);
  }
}

async function runSingleLosslessUpload(target, q, customUploadTarget) {
  const startedAt = Date.now();
  try {
    let preHash = '';
    if (q.file.size <= PREHASH_LIMIT_BYTES) {
      q.status = 'hashing';
      q.statusText = '计算 SHA-256...';
      updateQueueDom();
      preHash = await sha256File(q.file);
      q.sha256 = preHash;
    }

    q.status = 'uploading';
    q.statusText = '0%';
    updateQueueDom();

    const senderName = appState.isLocalHost ? appState.local?.self?.deviceName || '轻传设备' : guessBrowserDeviceName();
    const syncKey = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    let endpoint;
    let method;
    if (customUploadTarget) {
      const targetPath = customUploadTarget.basePath
        ? `${customUploadTarget.basePath}/${q.relPath}`
        : q.relPath;
      const qs = new URLSearchParams({
        root: customUploadTarget.rootId,
        path: targetPath,
        mtime: String(q.file.lastModified || Date.now()),
        overwrite: '0',
        syncKey,
      });
      if (preHash) qs.set('sha256', preHash);
      endpoint = `${target.baseUrl}/api/v1/fs/upload?${qs.toString()}`;
      method = 'PUT';
    } else {
      const qs = new URLSearchParams({
        name: q.file.name,
        relPath: q.relPath,
        mtime: String(q.file.lastModified || Date.now()),
        senderName,
        syncKey,
      });
      if (preHash) qs.set('sha256', preHash);
      endpoint = `${target.baseUrl}/api/v1/transfer/send?${qs.toString()}`;
      method = 'POST';
    }

    const resp = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      q.xhr = xhr;
      let lastLoaded = 0;
      let lastTime = Date.now();

      xhr.open(method, endpoint, true);
      xhr.setRequestHeader('Authorization', `Bearer ${target.token}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');

      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable) return;
        const now = Date.now();
        const dt = Math.max(50, now - lastTime);
        if (dt >= 180) {
          q.speedBps = ((ev.loaded - lastLoaded) / dt) * 1000;
          lastLoaded = ev.loaded;
          lastTime = now;
        }
        q.progress = ev.loaded / Math.max(1, ev.total);
        q.statusText = `${Math.round(q.progress * 100)}%`;
        updateQueueDom();
      };

      xhr.onload = () => {
        q.xhr = null;
        try {
          const data = JSON.parse(xhr.responseText || '{}');
          if (xhr.status >= 200 && xhr.status < 300) resolve(data);
          else {
            const err = new Error(data.error || `传输失败 (${xhr.status})`);
            err.status = xhr.status;
            reject(err);
          }
        } catch {
          const err = new Error(`传输响应异常 (${xhr.status})`);
          err.status = xhr.status;
          reject(err);
        }
      };
      xhr.onerror = () => {
        q.xhr = null;
        reject(new Error('网络连接中断，请检查局域网或热点连接'));
      };
      xhr.onabort = () => {
        q.xhr = null;
        reject(new Error('__CANCELLED__'));
      };
      xhr.send(q.file);
    });

    let verified = Boolean(resp.verified);
    if (!preHash && resp.sha256) {
      q.status = 'verifying';
      q.statusText = '核验无损哈希...';
      updateQueueDom();
      const localHash = await sha256File(q.file);
      q.sha256 = localHash;
      if (localHash !== resp.sha256) {
        throw new Error('大文件无损校验不一致，请重新发送');
      }
      verified = true;
    }

    q.progress = 1;
    q.status = 'done';
    q.verified = verified;
    q.sha256 = resp.sha256 || preHash;
    q.remoteRelPath = resp.relPath || resp.path || q.relPath;
    const elapsed = Math.max(1, Date.now() - startedAt);
    q.speedBps = (q.size / elapsed) * 1000;
    updateQueueDom();

    if (appState.isLocalHost && !target.isSelf) {
      const logRes = await apiJson('/api/v1/local/transfer/log', {
        method: 'POST',
        body: JSON.stringify({
          syncKey,
          peerTransferId: resp.transferId || '',
          direction: 'sent',
          fileName: resp.fileName || resp.name || q.file.name,
          relPath: q.remoteRelPath,
          rootId: q.targetRootId,
          mime: guessClientMime(q.file.name, q.file.type),
          size: q.size,
          sha256: q.sha256,
          verified,
          peerDeviceId: target.deviceId,
          peerName: target.deviceName,
          durationMs: elapsed,
        }),
      }).catch(() => null);
      if (logRes?.record?.id) {
        q.loggedTransferId = logRes.record.id;
        const cached = sessionSentCache.get(q.id);
        if (cached) sessionSentCache.set(logRes.record.id, cached);
        await loadLocalState();
      }
    }

    if (customUploadTarget) {
      showToast(`已无损上传：${q.file.name}`, 'success');
      await loadRemoteFileList();
    }
  } catch (err) {
    if (err.message === '__CANCELLED__') return;
    q.status = 'error';
    q.error = err.message;
    updateQueueDom();
    if (err.status === 401) {
      await invalidateDeadPeerToken(target);
      showToast(`与「${target.deviceName}」的配对凭证已失效，请重新配对`, 'error');
    } else {
      showToast(`${q.file.name}：${err.message}`, 'error');
    }
  }
}

function updateQueueDom() {
  const listEl = document.getElementById('transferQueueList');
  if (listEl && appState.queueTab === 'sent') {
    const { activeQueue, persistedSent } = getUnifiedSentLists();
    listEl.innerHTML =
      activeQueue.map(renderSentQueueItem).join('') +
      persistedSent.slice(0, 12).map((t) => renderTransferRecordCard(t)).join('');
    bindQueueAndRecordEvents(listEl);
  } else if (appState.activeTab === 'transfer') {
    renderCurrentView();
  }
}

// ---------------- View 2: Wireless File Manager (Covers, Sorting, Hidden Filter, Mount) ----------------

async function loadRemoteFileRoots(preservePath = false) {
  const target = getActiveTarget();
  appState.fm.error = '';
  appState.fm.roots = [];
  appState.fm.items = [];
  if (!preservePath) {
    appState.fm.rootId = '';
    appState.fm.path = '';
  }
  if (!target || !target.paired) {
    appState.fm.loading = false;
    renderCurrentView();
    return;
  }
  appState.fm.loading = true;
  renderCurrentView();
  try {
    const data = await apiJson(`${target.baseUrl}/api/v1/fs/roots`, {
      headers: { Authorization: `Bearer ${target.token}` },
    });
    appState.fm.roots = data.roots || [];
    appState.fm.allowWrite = Boolean(data.allowWrite);
    if (!appState.fm.rootId || !appState.fm.roots.some((r) => r.id === appState.fm.rootId)) {
      appState.fm.rootId = appState.fm.roots[0]?.id || '';
      if (!preservePath) appState.fm.path = '';
    }
    await loadRemoteFileList();
  } catch (err) {
    appState.fm.loading = false;
    appState.fm.roots = [];
    appState.fm.items = [];
    if (err.status === 401) {
      await invalidateDeadPeerToken(target);
      showToast(`与「${target.deviceName}」的配对凭证已失效，请重新配对`, 'error');
      return;
    }
    appState.fm.error = err.message;
    renderCurrentView();
  }
}

async function loadRemoteFileList() {
  const target = getActiveTarget();
  if (!target || !target.paired || !appState.fm.rootId) {
    appState.fm.loading = false;
    renderCurrentView();
    return;
  }
  appState.fm.loading = true;
  appState.fm.error = '';
  renderCurrentView();
  try {
    const qs = new URLSearchParams({ root: appState.fm.rootId, path: appState.fm.path });
    const data = await apiJson(`${target.baseUrl}/api/v1/fs/list?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${target.token}` },
    });
    appState.fm.items = data.items || [];
    appState.fm.parentPath = data.parentPath;
    appState.fm.allowWrite = Boolean(data.allowWrite);
    appState.fm.loading = false;
  } catch (err) {
    appState.fm.loading = false;
    appState.fm.items = [];
    if (err.status === 401) {
      await invalidateDeadPeerToken(target);
      showToast(`与「${target.deviceName}」的配对凭证已失效，请重新配对`, 'error');
      return;
    }
    appState.fm.error = err.message;
  }
  renderCurrentView();
}

function getSortedFilteredFmItems() {
  const fm = appState.fm;
  let items = fm.items.slice();
  if (fm.hideDotFiles) {
    items = items.filter((i) => !i.name.startsWith('.'));
  }
  if (fm.search) {
    const q = fm.search.toLowerCase();
    items = items.filter((i) => i.name.toLowerCase().includes(q));
  }
  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (fm.sortBy === 'mtime') return (b.mtimeMs || 0) - (a.mtimeMs || 0);
    if (fm.sortBy === 'size') return (b.size || 0) - (a.size || 0);
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });
  });
  return items;
}

function buildItemThumbHtml(target, rootId, item) {
  if (item.isDir) return fileIconSvg(item.name, item.mime, true);
  const qs = new URLSearchParams({ root: rootId, path: item.path, token: target.token });
  const thumbUrl = `${target.baseUrl}/api/v1/fs/thumb?${qs.toString()}`;
  const dlUrl = `${target.baseUrl}/api/v1/fs/download?${qs.toString()}`;
  return renderMediaThumbHtml({
    name: item.name,
    mime: item.mime,
    thumbUrl,
    videoUrl: dlUrl,
    isAndroidPeer: target.platform === 'android',
  });
}

function renderFilesView(root) {
  const target = getActiveTarget();
  const fm = appState.fm;

  if (!target || !target.paired) {
    root.innerHTML = `
      ${renderTargetBanner(target, '无线访问')}
      <div class="card empty-state">
        <div class="dropzone-icon">${platformIcon(target?.platform || 'android', 24)}</div>
        <div style="font-size:15px;font-weight:600;color:var(--text)">${target ? `请先与「${escapeHtml(target.deviceName)}」完成安全配对` : '配对后即可像无线网盘一样管理对方文件'}</div>
        <div style="font-size:13px">支持图片/视频封面展示、全屏沉浸查看、Office/PDF 离线预览、文本在线编辑、上传与管理</div>
        ${target ? `<button class="btn btn-accent" id="fmEmptyPairBtn" style="margin-top:6px">立即配对「${escapeHtml(target.deviceName)}」</button>` : ''}
      </div>`;
    bindTargetBannerEvents(target);
    document.getElementById('fmEmptyPairBtn')?.addEventListener('click', () => openPairingModal(target));
    return;
  }

  const isSelf = Boolean(target.isSelf);
  const pairedTargets = getPairedPushTargets();
  const pushDest = getSelectedPushTarget();
  const filtered = getSortedFilteredFmItems();
  const visiblePathSet = new Set(filtered.map((i) => i.path));
  // Drop stale selections not in current visible list
  for (const sp of [...fm.selectedPaths]) {
    if (!visiblePathSet.has(sp)) fm.selectedPaths.delete(sp);
  }
  const selectedCount = fm.selectedPaths.size;

  const crumbs = fm.path ? fm.path.split('/').filter(Boolean) : [];
  const activeRootObj = fm.roots.find((r) => r.id === fm.rootId);
  const pushSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`;
  const dlSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;

  const batchBarHtml = fm.selectMode
    ? `
    <div class="batch-bar">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <strong style="font-size:13px">已选 ${selectedCount} / ${filtered.length} 项</strong>
        <button class="btn btn-secondary btn-sm" id="fmSelectAllBtn">全选</button>
        <button class="btn btn-secondary btn-sm" id="fmInvertSelBtn">反选</button>
        <button class="btn btn-secondary btn-sm" id="fmClearSelBtn">清空</button>
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        ${isSelf
          ? `${pairedTargets.length > 1
              ? `<select id="fmPushTargetSelect" class="select" style="width:auto;padding:5px 8px;font-size:12.5px">
                  ${pairedTargets
                    .map((p) => `<option value="${escapeHtml(p.deviceId)}" ${pushDest?.deviceId === p.deviceId ? 'selected' : ''}>发送到：${escapeHtml(p.deviceName)}</option>`)
                    .join('')}
                </select>`
              : ''}
            <button class="btn btn-accent btn-sm" id="fmBatchPushBtn" ${selectedCount === 0 || !pushDest ? 'disabled' : ''}>
              ${pushDest ? `上传发送到「${escapeHtml(pushDest.deviceName)}」(${selectedCount})` : '请先配对一台目标设备'}
            </button>`
          : `<button class="btn btn-accent btn-sm" id="fmBatchPullBtn" ${selectedCount === 0 ? 'disabled' : ''}>无损下载所选 (${selectedCount})</button>`}
        ${fm.allowWrite ? `<button class="btn btn-danger btn-sm" id="fmBatchDelBtn" ${selectedCount === 0 ? 'disabled' : ''}>批量删除 (${selectedCount})</button>` : ''}
        <button class="btn btn-secondary btn-sm" id="fmExitSelectBtn">完成</button>
      </div>
    </div>`
    : '';

  let bodyHtml = '';
  if (fm.loading) {
    bodyHtml = `<div class="empty-state">正在加载目录...</div>`;
  } else if (fm.error) {
    bodyHtml = `<div class="empty-state" style="color:var(--danger)">${escapeHtml(fm.error)}</div>`;
  } else if (filtered.length === 0) {
    bodyHtml = `
      <div class="empty-state">
        <div style="font-weight:550;color:var(--text-secondary)">${fm.search ? '没有匹配的文件' : '当前文件夹为空'}</div>
        ${!isSelf && fm.allowWrite ? `<div style="font-size:12.5px">你可以直接将文件拖拽到此区域上传</div>` : ''}
      </div>`;
  } else if (fm.viewMode === 'grid') {
    bodyHtml = `
      <div class="file-grid">
        ${filtered
          .map((item) => {
            const checked = fm.selectedPaths.has(item.path);
            const hl = fm.highlightPath === item.path ? 'file-row-highlight' : '';
            const primaryActionBtn = isSelf
              ? `<button class="icon-btn" title="${pushDest ? `发送到 ${escapeHtml(pushDest.deviceName)}` : '请先配对目标设备'}" data-push-path="${escapeHtml(item.path)}" style="width:26px;height:26px;color:var(--accent)">${pushSvg}</button>`
              : !item.isDir
                ? `<button class="icon-btn" title="无损下载" data-dl-path="${escapeHtml(item.path)}" style="width:26px;height:26px">${dlSvg}</button>`
                : '';
            return `
            <div class="file-card ${hl} ${checked ? 'selected-card' : ''}" data-open-path="${escapeHtml(item.path)}" data-is-dir="${item.isDir ? '1' : '0'}">
              <div class="grid-cover ${item.isDir ? 'dir' : ''}">
                ${buildItemThumbHtml(target, fm.rootId, item)}
                ${fm.selectMode ? `<input type="checkbox" class="file-check" data-chk-path="${escapeHtml(item.path)}" ${checked ? 'checked' : ''} style="position:absolute;left:8px;top:8px" />` : ''}
              </div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
                <div class="file-name-text" style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
                <div style="display:flex;gap:2px">
                  ${primaryActionBtn}
                  ${fm.allowWrite ? `<button class="icon-btn" title="删除" data-del-path="${escapeHtml(item.path)}" data-del-name="${escapeHtml(item.name)}" style="width:26px;height:26px;color:var(--danger)"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg></button>` : ''}
                </div>
              </div>
              <div style="font-size:11.5px;color:var(--text-muted)">${item.isDir ? '文件夹' : formatBytes(item.size)} · ${formatTime(item.mtimeMs).slice(5)}</div>
            </div>`;
          })
          .join('')}
      </div>`;
  } else {
    bodyHtml = `
      <table class="file-table">
        <thead>
          <tr>
            ${fm.selectMode ? `<th style="width:36px"><input type="checkbox" class="file-check" id="fmHeaderCheckAll" ${filtered.length > 0 && selectedCount === filtered.length ? 'checked' : ''} title="全选/取消全选" /></th>` : ''}
            <th>名称</th>
            <th class="hide-mobile" style="width:105px">大小</th>
            <th class="hide-mobile" style="width:148px">修改时间</th>
            <th style="width:142px;text-align:right">操作</th>
          </tr>
        </thead>
        <tbody>
          ${fm.parentPath !== null
            ? `<tr>
                <td colspan="${fm.selectMode ? 5 : 4}">
                  <div class="file-name-cell" id="fmGoUpRow">
                    <div class="file-icon dir"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg></div>
                    <span class="file-name-text">返回上一级</span>
                  </div>
                </td>
              </tr>`
            : ''}
          ${filtered
            .map((item) => {
              const checked = fm.selectedPaths.has(item.path);
              const hl = fm.highlightPath === item.path ? 'file-row-highlight' : '';
              const primaryActionBtn = isSelf
                ? `<button class="icon-btn" title="${pushDest ? `上传发送到 ${escapeHtml(pushDest.deviceName)}` : '请先配对目标设备'}" data-push-path="${escapeHtml(item.path)}" style="color:var(--accent)">${pushSvg}</button>`
                : !item.isDir
                  ? `<button class="icon-btn" title="无损下载" data-dl-path="${escapeHtml(item.path)}">${dlSvg}</button>`
                  : '';
              return `
              <tr class="${hl}" style="${checked ? 'background:var(--accent-soft)' : ''}">
                ${fm.selectMode ? `<td><input type="checkbox" class="file-check" data-chk-path="${escapeHtml(item.path)}" ${checked ? 'checked' : ''} /></td>` : ''}
                <td>
                  <div class="file-name-cell" data-open-path="${escapeHtml(item.path)}" data-is-dir="${item.isDir ? '1' : '0'}">
                    <div class="file-icon ${item.isDir ? 'dir' : ''}">${buildItemThumbHtml(target, fm.rootId, item)}</div>
                    <span class="file-name-text">${escapeHtml(item.name)}</span>
                  </div>
                </td>
                <td class="hide-mobile" style="color:var(--text-secondary);font-size:12.5px">${item.isDir ? '-' : formatBytes(item.size)}</td>
                <td class="hide-mobile" style="color:var(--text-muted);font-size:12px">${formatTime(item.mtimeMs)}</td>
                <td>
                  <div class="file-actions">
                    ${primaryActionBtn}
                    ${fm.allowWrite ? `<button class="icon-btn" title="重命名" data-ren-path="${escapeHtml(item.path)}" data-ren-name="${escapeHtml(item.name)}"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg></button>` : ''}
                    ${fm.allowWrite ? `<button class="icon-btn" title="删除" data-del-path="${escapeHtml(item.path)}" data-del-name="${escapeHtml(item.name)}" style="color:var(--danger)"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg></button>` : ''}
                  </div>
                </td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>`;
  }

  root.innerHTML = `
    ${renderTargetBanner(target, isSelf ? '本机文件' : '无线访问')}
    ${isSelf ? renderAndroidStoragePermWarning() : ''}
    <div class="card">
      <div class="root-pills">
        ${fm.roots
          .map(
            (r) => `<button class="root-pill ${r.id === fm.rootId ? 'active' : ''}" data-root-id="${escapeHtml(r.id)}" type="button">${escapeHtml(r.name)}</button>`
          )
          .join('')}
      </div>

      <div class="fm-toolbar">
        <div class="breadcrumbs">
          <button class="crumb-btn ${crumbs.length === 0 ? 'current' : ''}" data-crumb-path="" type="button">${escapeHtml(activeRootObj?.name || '根目录')}</button>
          ${crumbs
            .map((seg, idx) => {
              const p = crumbs.slice(0, idx + 1).join('/');
              const isLast = idx === crumbs.length - 1;
              return `<span style="color:var(--text-muted)">/</span><button class="crumb-btn ${isLast ? 'current' : ''}" data-crumb-path="${escapeHtml(p)}" type="button">${escapeHtml(seg)}</button>`;
            })
            .join('')}
        </div>

        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <input id="fmSearchInput" class="input" placeholder="筛选当前目录..." value="${escapeHtml(fm.search)}" style="width:134px;padding:6px 10px;font-size:12.5px" />
          <select id="fmSortSelect" class="select" style="width:auto;padding:6px 8px;font-size:12.5px">
            <option value="mtime" ${fm.sortBy === 'mtime' ? 'selected' : ''}>最新修改</option>
            <option value="name" ${fm.sortBy === 'name' ? 'selected' : ''}>按名称</option>
            <option value="size" ${fm.sortBy === 'size' ? 'selected' : ''}>按大小</option>
          </select>
          <button class="btn ${fm.selectMode ? 'btn-accent' : 'btn-secondary'} btn-sm" id="fmToggleSelectBtn">${fm.selectMode ? '退出多选' : '多选'}</button>
          ${!isSelf && fm.allowWrite ? `<button class="btn btn-primary btn-sm" id="fmUploadFileBtn">上传文件</button>` : ''}
          ${!isSelf && appState.isLocalHost && target.platform === 'android' ? `<button class="btn btn-accent btn-sm" id="fmPullAppsBtn">提取已安装应用</button>` : ''}
          ${isSelf ? `<button class="btn btn-secondary btn-sm" id="fmOpenSysCurFolderBtn">系统文件管理打开</button>` : ''}
          ${fm.allowWrite ? `<button class="btn btn-secondary btn-sm" id="fmMkdirBtn">新建文件夹</button>` : ''}
          ${!isSelf ? `<button class="btn btn-secondary btn-sm" id="fmWebdavBtn">挂载为网络磁盘</button>` : ''}
          <button class="btn btn-secondary btn-sm" id="fmViewToggleBtn">${fm.viewMode === 'list' ? '封面网格' : '列表'}</button>
          <button class="btn btn-secondary btn-sm" id="fmHideDotBtn" title="切换显示 .cache 等隐藏系统文件">${fm.hideDotFiles ? '显示隐藏项' : '隐藏系统项'}</button>
          <button class="icon-btn" id="fmRefreshBtn" title="刷新"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg></button>
        </div>
      </div>

      ${batchBarHtml}

      <div id="fmDropSurface" class="fm-drop-surface">
        ${bodyHtml}
      </div>
    </div>`;

  bindTargetBannerEvents(target);
  bindAndroidPermBannerEvent();
  if (fm.highlightPath) {
    requestAnimationFrame(() => {
      document.querySelector('.file-row-highlight')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    setTimeout(() => { appState.fm.highlightPath = ''; }, 2800);
  }

  root.querySelectorAll('[data-root-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.fm.rootId = btn.dataset.rootId;
      appState.fm.path = '';
      appState.fm.search = '';
      appState.fm.selectedPaths.clear();
      pushNavState();
      loadRemoteFileList();
    });
  });

  root.querySelectorAll('[data-crumb-path]').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.fm.path = btn.dataset.crumbPath;
      appState.fm.search = '';
      appState.fm.selectedPaths.clear();
      pushNavState();
      loadRemoteFileList();
    });
  });

  document.getElementById('fmGoUpRow')?.addEventListener('click', () => {
    appState.fm.path = fm.parentPath || '';
    appState.fm.search = '';
    appState.fm.selectedPaths.clear();
    pushNavState();
    loadRemoteFileList();
  });

  document.getElementById('fmSearchInput')?.addEventListener('input', (e) => {
    appState.fm.search = e.target.value;
    renderCurrentView();
    const inp = document.getElementById('fmSearchInput');
    if (inp) {
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    }
  });

  document.getElementById('fmSortSelect')?.addEventListener('change', (e) => {
    appState.fm.sortBy = e.target.value;
    renderCurrentView();
  });

  document.getElementById('fmToggleSelectBtn')?.addEventListener('click', () => {
    appState.fm.selectMode = !appState.fm.selectMode;
    if (!appState.fm.selectMode) appState.fm.selectedPaths.clear();
    renderCurrentView();
  });

  document.getElementById('fmExitSelectBtn')?.addEventListener('click', () => {
    appState.fm.selectMode = false;
    appState.fm.selectedPaths.clear();
    renderCurrentView();
  });

  document.getElementById('fmSelectAllBtn')?.addEventListener('click', () => {
    for (const item of filtered) appState.fm.selectedPaths.add(item.path);
    renderCurrentView();
  });

  document.getElementById('fmInvertSelBtn')?.addEventListener('click', () => {
    for (const item of filtered) {
      if (appState.fm.selectedPaths.has(item.path)) appState.fm.selectedPaths.delete(item.path);
      else appState.fm.selectedPaths.add(item.path);
    }
    renderCurrentView();
  });

  document.getElementById('fmClearSelBtn')?.addEventListener('click', () => {
    appState.fm.selectedPaths.clear();
    renderCurrentView();
  });

  document.getElementById('fmHeaderCheckAll')?.addEventListener('change', (e) => {
    if (e.target.checked) {
      for (const item of filtered) appState.fm.selectedPaths.add(item.path);
    } else {
      appState.fm.selectedPaths.clear();
    }
    renderCurrentView();
  });

  document.getElementById('fmPushTargetSelect')?.addEventListener('change', (e) => {
    appState.fm.pushTargetId = e.target.value;
    renderCurrentView();
  });

  document.getElementById('fmBatchPushBtn')?.addEventListener('click', () => {
    pushLocalPathsToPeer(fm.rootId, [...fm.selectedPaths], getSelectedPushTarget());
  });

  document.getElementById('fmBatchPullBtn')?.addEventListener('click', () => {
    const fileOnlyPaths = [...fm.selectedPaths].filter((p) => {
      const it = filtered.find((x) => x.path === p);
      return it && !it.isDir;
    });
    if (fileOnlyPaths.length === 0) {
      showToast('请勾选文件进行批量下载（文件夹请进入后全选）', 'info');
      return;
    }
    pullRemotePathsToLocal(target, fm.rootId, fileOnlyPaths);
  });

  document.getElementById('fmBatchDelBtn')?.addEventListener('click', () => {
    const toDelete = [...fm.selectedPaths];
    if (toDelete.length === 0) return;
    openConfirmModal({
      title: `确认批量删除 ${toDelete.length} 项？`,
      message: `将从「${target.deviceName}」永久删除所选的 ${toDelete.length} 个文件或文件夹，此操作不可撤销。`,
      confirmText: `确认删除 (${toDelete.length})`,
      danger: true,
      onConfirm: async () => {
        for (const delPath of toDelete) {
          const qs = new URLSearchParams({ root: fm.rootId, path: delPath });
          await apiJson(`${target.baseUrl}/api/v1/fs/delete?${qs.toString()}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${target.token}` },
          });
        }
        appState.fm.selectedPaths.clear();
        showToast(`已删除 ${toDelete.length} 项`, 'success');
        await loadRemoteFileList();
      },
    });
  });

  root.querySelectorAll('[data-chk-path]').forEach((chk) => {
    chk.addEventListener('click', (e) => e.stopPropagation());
    chk.addEventListener('change', (e) => {
      const p = chk.dataset.chkPath;
      if (e.target.checked) appState.fm.selectedPaths.add(p);
      else appState.fm.selectedPaths.delete(p);
      renderCurrentView();
    });
  });

  document.getElementById('fmOpenSysCurFolderBtn')?.addEventListener('click', () => {
    openLocationForItem({ isLocal: true, rootId: fm.rootId, relPath: fm.path });
  });

  document.getElementById('fmHideDotBtn')?.addEventListener('click', () => {
    appState.fm.hideDotFiles = !appState.fm.hideDotFiles;
    renderCurrentView();
  });

  document.getElementById('fmUploadFileBtn')?.addEventListener('click', () => {
    appState.pickerMode = 'fm-upload';
    document.getElementById('hiddenFileInput').click();
  });
  document.getElementById('fmPullAppsBtn')?.addEventListener('click', () => {
    openInstalledAppsModal({ mode: 'pull-receive', targetPeer: target });
  });

  document.getElementById('fmMkdirBtn')?.addEventListener('click', () => {
    openInputModal({
      title: '新建文件夹',
      subtitle: `将在 ${target.deviceName} 的当前目录下创建`,
      placeholder: '请输入新文件夹名称',
      confirmText: '创建',
      onConfirm: async (name) => {
        const clean = name.trim();
        if (!clean) return;
        const nextPath = fm.path ? `${fm.path}/${clean}` : clean;
        await apiJson(`${target.baseUrl}/api/v1/fs/mkdir`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${target.token}` },
          body: JSON.stringify({ root: fm.rootId, path: nextPath }),
        });
        showToast(`已创建文件夹：${clean}`, 'success');
        await loadRemoteFileList();
      },
    });
  });

  document.getElementById('fmWebdavBtn')?.addEventListener('click', () => openWebDavModal(target));
  document.getElementById('fmRefreshBtn')?.addEventListener('click', () => loadRemoteFileList());
  document.getElementById('fmViewToggleBtn')?.addEventListener('click', () => {
    appState.fm.viewMode = fm.viewMode === 'list' ? 'grid' : 'list';
    renderCurrentView();
  });

  root.querySelectorAll('[data-open-path]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('button') || e.target.closest('input')) return;
      const itemPath = el.dataset.openPath;
      const isDir = el.dataset.isDir === '1';
      if (fm.selectMode) {
        if (appState.fm.selectedPaths.has(itemPath)) appState.fm.selectedPaths.delete(itemPath);
        else appState.fm.selectedPaths.add(itemPath);
        renderCurrentView();
        return;
      }
      if (isDir) {
        appState.fm.path = itemPath;
        appState.fm.search = '';
        appState.fm.selectedPaths.clear();
        pushNavState();
        loadRemoteFileList();
      } else {
        const item = fm.items.find((i) => i.path === itemPath);
        if (item) openPreviewAndEditModal(target, fm.rootId, item, fm.allowWrite, filtered);
      }
    });
  });

  root.querySelectorAll('[data-push-path]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      pushLocalPathsToPeer(fm.rootId, [btn.dataset.pushPath], getSelectedPushTarget());
    });
  });

  root.querySelectorAll('[data-dl-path]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const qs = new URLSearchParams({
        root: fm.rootId,
        path: btn.dataset.dlPath,
        download: '1',
        token: target.token,
      });
      const a = document.createElement('a');
      a.href = `${target.baseUrl}/api/v1/fs/download?${qs.toString()}`;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
  });

  root.querySelectorAll('[data-ren-path]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const fromPath = btn.dataset.renPath;
      const oldName = btn.dataset.renName;
      openInputModal({
        title: '重命名',
        subtitle: `修改 ${target.deviceName} 上的文件名`,
        initialValue: oldName,
        placeholder: '输入新名称',
        confirmText: '保存名称',
        onConfirm: async (newName) => {
          const clean = newName.trim();
          if (!clean || clean === oldName) return;
          const parts = fromPath.split('/');
          parts[parts.length - 1] = clean;
          const toPath = parts.join('/');
          await apiJson(`${target.baseUrl}/api/v1/fs/move`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${target.token}` },
            body: JSON.stringify({ root: fm.rootId, fromPath, toPath }),
          });
          showToast('重命名成功', 'success');
          await loadRemoteFileList();
        },
      });
    });
  });

  root.querySelectorAll('[data-del-path]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const delPath = btn.dataset.delPath;
      const delName = btn.dataset.delName;
      openConfirmModal({
        title: '确认永久删除？',
        message: `你即将从「${target.deviceName}」删除「${delName}」。此操作不可撤销，请确认。`,
        confirmText: '确认删除',
        danger: true,
        onConfirm: async () => {
          const qs = new URLSearchParams({ root: fm.rootId, path: delPath });
          await apiJson(`${target.baseUrl}/api/v1/fs/delete?${qs.toString()}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${target.token}` },
          });
          showToast(`已删除：${delName}`, 'success');
          await loadRemoteFileList();
        },
      });
    });
  });

  const surf = document.getElementById('fmDropSurface');
  if (!isSelf && fm.allowWrite && surf) {
    surf.addEventListener('dragover', (e) => {
      e.preventDefault();
      surf.classList.add('drag-over');
    });
    surf.addEventListener('dragleave', () => surf.classList.remove('drag-over'));
    surf.addEventListener('drop', async (e) => {
      e.preventDefault();
      surf.classList.remove('drag-over');
      const items = await extractDroppedFiles(e.dataTransfer);
      if (items.length > 0) uploadItemsToCurrentFolder(items);
    });
  }
}

async function uploadItemsToCurrentFolder(items) {
  await enqueueTransferItems(items, {
    rootId: appState.fm.rootId,
    basePath: appState.fm.path,
  });
}

// ---------------- View 3: Independent Receive / Send Files Window ----------------

function renderHistoryView(root) {
  const recvList = getUnifiedReceivedList();
  const { activeQueue, persistedSent, totalCount: sentCount } = getUnifiedSentLists();
  const totalAll = recvList.length + sentCount;
  const recvDir = appState.local?.self?.receiveDir || '';

  const visiblePersisted =
    appState.historyFilter === 'received'
      ? recvList
      : appState.historyFilter === 'sent'
        ? persistedSent
        : (appState.local?.transfers || []);
  const visibleIdSet = new Set(visiblePersisted.map((t) => t.id));
  for (const sid of [...appState.selectedTransferIds]) {
    if (!visibleIdSet.has(sid)) appState.selectedTransferIds.delete(sid);
  }
  const selCount = appState.selectedTransferIds.size;
  const selectMode = appState.historySelectMode && visiblePersisted.length > 0;
  const renderCard = (t) => renderTransferRecordCard(t, { selectable: selectMode, checked: appState.selectedTransferIds.has(t.id) });

  const batchBarHtml = selectMode
    ? `
      <div class="batch-bar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:13px">已选 ${selCount} / ${visiblePersisted.length} 条</strong>
          <button class="btn btn-secondary btn-sm" id="histSelAllBtn">全选</button>
          <button class="btn btn-secondary btn-sm" id="histInvSelBtn">反选</button>
          <button class="btn btn-secondary btn-sm" id="histClearSelBtn">清空</button>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <button class="btn btn-danger btn-sm" id="histBatchDelBtn" ${selCount === 0 ? 'disabled' : ''}>删除所选 (${selCount})</button>
          <button class="btn btn-secondary btn-sm" id="histExitSelBtn">完成</button>
        </div>
      </div>`
    : '';

  let listHtml = '';
  if (appState.historyFilter === 'received') {
    listHtml = recvList.length === 0
      ? `<div class="empty-state">暂无已接收文件记录</div>`
      : `<div class="queue-list">${recvList.map(renderCard).join('')}</div>`;
  } else if (appState.historyFilter === 'sent') {
    listHtml = sentCount === 0
      ? `<div class="empty-state">暂无已发送文件记录</div>`
      : `<div class="queue-list">${activeQueue.map(renderSentQueueItem).join('')}${persistedSent.map(renderCard).join('')}</div>`;
  } else {
    const allPersisted = appState.local?.transfers || [];
    listHtml = totalAll === 0
      ? `<div class="empty-state">暂无收发文件记录</div>`
      : `<div class="queue-list">${activeQueue.map(renderSentQueueItem).join('')}${allPersisted.map(renderCard).join('')}</div>`;
  }

  root.innerHTML = `
    ${renderAndroidStoragePermWarning()}
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">轻传收发文件</h3>
          <p class="card-subtitle">接收保存位置：<span style="font-family:var(--font-mono)">${escapeHtml(recvDir)}</span></p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <button class="btn btn-primary btn-sm" id="btnOpenRecvDir">系统文件管理打开</button>
          ${visiblePersisted.length > 0 ? `<button class="btn ${appState.historySelectMode ? 'btn-accent' : 'btn-secondary'} btn-sm" id="btnHistoryManageToggle">${appState.historySelectMode ? '退出批量' : '批量管理'}</button>` : ''}
          ${totalAll > 0 ? `<button class="btn btn-secondary btn-sm" id="btnClearHistory">清空全部</button>` : ''}
        </div>
      </div>

      <div style="margin-bottom:14px">
        <div class="seg-pills">
          <button class="seg-pill ${appState.historyFilter === 'received' ? 'active' : ''}" data-hfilter="received" type="button">已接收 (${recvList.length})</button>
          <button class="seg-pill ${appState.historyFilter === 'sent' ? 'active' : ''}" data-hfilter="sent" type="button">已发送 (${sentCount})</button>
          <button class="seg-pill ${appState.historyFilter === 'all' ? 'active' : ''}" data-hfilter="all" type="button">全部 (${totalAll})</button>
        </div>
      </div>

      ${batchBarHtml}
      ${listHtml}
    </div>`;

  bindQueueAndRecordEvents(root);
  bindAndroidPermBannerEvent();

  root.querySelectorAll('[data-hfilter]').forEach((b) => {
    b.addEventListener('click', () => {
      appState.historyFilter = b.dataset.hfilter;
      appState.selectedTransferIds.clear();
      pushNavState();
      renderHistoryView(root);
    });
  });

  document.getElementById('btnHistoryManageToggle')?.addEventListener('click', () => {
    appState.historySelectMode = !appState.historySelectMode;
    if (!appState.historySelectMode) appState.selectedTransferIds.clear();
    renderHistoryView(root);
  });
  document.getElementById('histExitSelBtn')?.addEventListener('click', () => {
    appState.historySelectMode = false;
    appState.selectedTransferIds.clear();
    renderHistoryView(root);
  });
  document.getElementById('histSelAllBtn')?.addEventListener('click', () => {
    for (const t of visiblePersisted) appState.selectedTransferIds.add(t.id);
    renderHistoryView(root);
  });
  document.getElementById('histInvSelBtn')?.addEventListener('click', () => {
    for (const t of visiblePersisted) {
      if (appState.selectedTransferIds.has(t.id)) appState.selectedTransferIds.delete(t.id);
      else appState.selectedTransferIds.add(t.id);
    }
    renderHistoryView(root);
  });
  document.getElementById('histClearSelBtn')?.addEventListener('click', () => {
    appState.selectedTransferIds.clear();
    renderHistoryView(root);
  });
  document.getElementById('histBatchDelBtn')?.addEventListener('click', () => {
    confirmDeleteTransfers([...appState.selectedTransferIds]);
  });

  document.getElementById('btnOpenRecvDir')?.addEventListener('click', () => openSystemFolder(recvDir));
  document.getElementById('btnClearHistory')?.addEventListener('click', () => {
    const defaultSyncDel = Boolean(appState.local?.self?.syncDeleteTransfers);
    openModal(`
      <div class="modal-head">
        <div class="card-title">清空全部收发记录？</div>
        <button class="icon-btn" data-close-modal>✕</button>
      </div>
      <div class="modal-body">
        <p style="margin:0;color:var(--text-secondary)">仅清空界面中的全部历史记录条目，不会删除本地已经保存的文件。</p>
        <label style="display:flex;align-items:flex-start;gap:8px;margin-top:8px;padding:10px 12px;border-radius:10px;background:var(--surface-subtle);border:1px solid var(--border);cursor:pointer;font-size:13px">
          <input type="checkbox" id="chkClearSyncPeers" class="file-check" style="margin-top:2px" ${defaultSyncDel ? 'checked' : ''} />
          <span><strong>双端同步清空</strong>：同时清除已配对在线设备上与本机往来的传输记录（不删对方本地文件）</span>
        </label>
      </div>
      <div class="modal-foot">
        <button class="btn btn-secondary" data-close-modal>取消</button>
        <button class="btn btn-danger" id="btnConfirmClearHistory">清空全部</button>
      </div>`);
    document.getElementById('btnConfirmClearHistory')?.addEventListener('click', async () => {
      const syncPeers = document.getElementById('chkClearSyncPeers')?.checked ? '1' : '0';
      try {
        const res = await apiJson(`/api/v1/local/transfer/history?syncPeers=${syncPeers}`, { method: 'DELETE' });
        appState.selectedTransferIds.clear();
        appState.historySelectMode = false;
        appState.queueSelectMode = false;
        closeModal();
        await loadLocalState();
        showToast(res.syncedPeers > 0 ? '已清空记录并同步清理对方记录' : '已清空记录列表', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

// ---------------- View 3B: Chat Assistant (WeChat-style File Transfer Helper) ----------------

function formatChatShortTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  const pad = (x) => String(x).padStart(2, '0');
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function linkifyChatText(raw) {
  const escaped = escapeHtml(raw || '');
  return escaped.replace(/(https?:\/\/[^\s<>"']+)/gi, (m) => `<a href="${m}" target="_blank" rel="noopener" data-chat-ext-url="${m}">${m}</a>`);
}

function getChatExtLabel(name = '') {
  const ext = getExt(name).replace(/^\./, '').toUpperCase();
  return ext ? ext.slice(0, 5) : 'FILE';
}

function getChatSyncPeer() {
  const paired = getPairedPushTargets();
  const sel = appState.chat.syncTargetId;
  if (sel === '__local__') return null;
  if (sel && sel !== '__auto__') {
    return paired.find((p) => p.deviceId === sel) || null;
  }
  const active = getActiveTarget();
  if (active && !active.isSelf && active.paired && active.online) return active;
  return paired.find((p) => p.online) || null;
}

function buildChatPeerPayload(peer) {
  if (!peer || !peer.host || !peer.token) return null;
  return {
    deviceId: peer.deviceId,
    deviceName: peer.deviceName,
    host: peer.host,
    port: peer.port,
    token: peer.token,
  };
}

async function loadChatDialogs(keepActive = true, silent = false) {
  if (!appState.isLocalHost) return;
  if (!silent) {
    appState.chat.loading = true;
    renderCurrentView();
  }
  try {
    const res = await apiJson('/api/v1/local/chats');
    appState.chat.baseDir = res.baseDir || '';
    appState.chat.dialogs = res.dialogs || [];
    const ids = new Set(appState.chat.dialogs.map((d) => d.id));
    for (const selId of [...appState.chat.selectedDialogIds]) {
      if (!ids.has(selId)) appState.chat.selectedDialogIds.delete(selId);
    }
    if (!keepActive || !ids.has(appState.chat.activeChatId)) {
      appState.chat.activeChatId = appState.chat.dialogs[0]?.id || '';
      appState.chat.messages = [];
      appState.chat.activeFolderPath = appState.chat.dialogs[0]?.folderPath || '';
    }
    if (appState.chat.activeChatId) {
      await loadChatMessages(appState.chat.activeChatId, !silent);
    } else {
      appState.chat.loading = false;
      renderCurrentView();
    }
  } catch (err) {
    appState.chat.loading = false;
    if (!silent) showToast(err.message, 'error');
    renderCurrentView();
  }
}

async function loadChatMessages(chatId, scrollToBottom = false) {
  if (!chatId) {
    appState.chat.messages = [];
    appState.chat.loading = false;
    renderCurrentView();
    return;
  }
  const activeEl = document.activeElement;
  const hadComposerFocus = activeEl?.id === 'chatComposerInput';
  const selStart = hadComposerFocus ? activeEl.selectionStart : 0;
  const selEnd = hadComposerFocus ? activeEl.selectionEnd : 0;
  try {
    const res = await apiJson(`/api/v1/local/chats/messages?chatId=${encodeURIComponent(chatId)}`);
    if (appState.chat.activeChatId !== chatId) return;
    appState.chat.messages = res.messages || [];
    appState.chat.activeFolderPath = res.folderPath || res.dialog?.folderPath || '';
    appState.chat.loading = false;
    renderCurrentView();
    if (hadComposerFocus) {
      const nextTa = document.getElementById('chatComposerInput');
      if (nextTa) {
        nextTa.focus();
        nextTa.setSelectionRange(selStart, selEnd);
      }
    }
    if (scrollToBottom) scrollChatToBottom();
  } catch (err) {
    appState.chat.loading = false;
    showToast(err.message, 'error');
    renderCurrentView();
  }
}

function scrollChatToBottom() {
  requestAnimationFrame(() => {
    const el = document.getElementById('chatMessagesScroll');
    if (el) el.scrollTop = el.scrollHeight;
  });
}

async function sendChatText(chatId, rawText) {
  const text = String(rawText || '').trim();
  if (!chatId || !text || appState.chat.sending) return;
  const syncPeer = getChatSyncPeer();
  appState.chat.sending = true;
  try {
    const res = await apiJson('/api/v1/local/chats/send-text', {
      method: 'POST',
      body: JSON.stringify({
        chatId,
        text,
        targetPeer: buildChatPeerPayload(syncPeer),
      }),
    });
    appState.chat.draftByChat[chatId] = '';
    if (res.authExpired && syncPeer) {
      await invalidateDeadPeerToken(syncPeer);
      showToast(`已保存至本机对话，但与「${syncPeer.deviceName}」配对凭证已失效，请重新配对`, 'error');
    } else if (syncPeer && !res.synced && res.syncError) {
      showToast(`已保存至本机，同步到「${syncPeer.deviceName}」失败：${res.syncError}`, 'info');
    }
    await loadChatDialogs(true, true);
    scrollChatToBottom();
    const ta = document.getElementById('chatComposerInput');
    if (ta) ta.focus();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    appState.chat.sending = false;
  }
}

async function sendChatFiles(chatId, files) {
  const list = Array.from(files || []).filter(Boolean);
  if (!chatId || list.length === 0) return;
  const syncPeer = getChatSyncPeer();
  appState.chat.sending = true;
  showToast(`正在无损发送 ${list.length} 个文件至当前对话...`, 'info');
  let okCount = 0;
  let syncedCount = 0;
  let lastErr = '';

  try {
    for (const file of list) {
      try {
        let sha = '';
        if (file.size <= PREHASH_LIMIT_BYTES) {
          sha = await sha256File(file);
        }
        const qs = new URLSearchParams({
          chatId,
          name: file.name || `粘贴文件_${Date.now()}.bin`,
          mtime: String(file.lastModified || Date.now()),
        });
        if (sha) qs.set('sha256', sha);
        if (syncPeer?.host && syncPeer?.token) {
          qs.set('targetHost', syncPeer.host);
          qs.set('targetPort', String(syncPeer.port || 52384));
          qs.set('targetToken', syncPeer.token);
          qs.set('targetDeviceId', syncPeer.deviceId || '');
          qs.set('targetName', syncPeer.deviceName || syncPeer.host);
        }
        const resp = await fetch(`/api/v1/local/chats/send-file?${qs.toString()}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file,
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(data.error || `发送失败 (${resp.status})`);
        okCount++;
        if (data.synced) syncedCount++;
        if (data.authExpired && syncPeer) {
          await invalidateDeadPeerToken(syncPeer);
          lastErr = `与「${syncPeer.deviceName}」配对凭证已失效，请重新配对`;
        } else if (syncPeer && !data.synced && data.syncError) {
          lastErr = data.syncError;
        }
      } catch (err) {
        lastErr = `${file.name}: ${err.message}`;
      }
    }
    await loadChatDialogs(true, true);
    scrollChatToBottom();
    if (okCount > 0) {
      if (syncPeer && syncedCount === okCount) {
        showToast(`已无损发送 ${okCount} 个文件并同步至「${syncPeer.deviceName}」`, 'success');
      } else if (lastErr) {
        showToast(`已保存 ${okCount} 个文件到对话文件夹（同步提示：${lastErr}）`, 'info');
      } else {
        showToast(`已无损保存 ${okCount} 个文件到对话文件夹`, 'success');
      }
    } else if (lastErr) {
      showToast(lastErr, 'error');
    }
  } finally {
    appState.chat.sending = false;
  }
}

async function inspectClipboardForChat() {
  const chatId = appState.chat.activeChatId;
  if (!chatId) {
    showToast('请先新建或选择一个对话框', 'info');
    return;
  }
  try {
    const info = await apiJson('/api/v1/local/clipboard/inspect');
    if (info.kind === 'text' && info.text) {
      const existing = appState.chat.draftByChat[chatId] || '';
      appState.chat.draftByChat[chatId] = existing ? `${existing}\n${info.text}` : info.text;
      appState.chat.stagedClipboard = null;
      renderCurrentView();
      const ta = document.getElementById('chatComposerInput');
      if (ta) {
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
      showToast('已读取剪贴板文字，可编辑或按 Enter 发送', 'success');
      return;
    }
    if (info.kind === 'files' || info.kind === 'image' || info.kind === 'audio') {
      appState.chat.stagedClipboard = info;
      renderCurrentView();
      const label = info.kind === 'image'
        ? '已读取剪贴板图片，点击下方“立即发送到对话”即可无损发送'
        : info.kind === 'audio'
          ? '已读取剪贴板音频，点击下方“立即发送到对话”即可无损发送'
          : `已读取剪贴板中的 ${(info.items || []).length} 个文件，点击“立即发送到对话”即可无损发送`;
      showToast(label, 'success');
      return;
    }
    // Fallback to browser clipboard API if native returned empty
    if (navigator.clipboard?.readText) {
      const txt = (await navigator.clipboard.readText().catch(() => '')) || '';
      if (txt.trim()) {
        appState.chat.draftByChat[chatId] = txt;
        renderCurrentView();
        showToast('已读取剪贴板文字，点击发送即可', 'success');
        return;
      }
    }
    showToast('当前系统剪贴板为空，请先复制文字、图片、视频、音频或任意文件', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function sendClipboardToChat(chatId) {
  if (!chatId || appState.chat.sending) return;
  const syncPeer = getChatSyncPeer();
  appState.chat.sending = true;
  showToast('正在从系统剪贴板无损读取并发送...', 'info');
  try {
    const res = await apiJson('/api/v1/local/chats/send-clipboard', {
      method: 'POST',
      body: JSON.stringify({
        chatId,
        targetPeer: buildChatPeerPayload(syncPeer),
      }),
    });
    appState.chat.stagedClipboard = null;
    if (res.authExpired && syncPeer) {
      await invalidateDeadPeerToken(syncPeer);
    }
    await loadChatDialogs(true, true);
    scrollChatToBottom();
    if (syncPeer && res.syncedCount > 0) {
      showToast(`已发送 ${res.count} 项剪贴板内容并同步至「${syncPeer.deviceName}」`, 'success');
    } else if (res.syncErrors && res.syncErrors.length > 0) {
      showToast(`已保存 ${res.count} 项至对话文件夹（同步失败：${res.syncErrors[0]}）`, 'info');
    } else {
      showToast(`已保存 ${res.count} 项剪贴板内容至对话文件夹`, 'success');
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    appState.chat.sending = false;
    renderCurrentView();
  }
}

async function openChatFolder(chatId, fileName = '', openFile = false) {
  if (!chatId) return;
  try {
    const res = await apiJson('/api/v1/local/chats/open-folder', {
      method: 'POST',
      body: JSON.stringify({ chatId, fileName, openFile }),
    });
    if (res.ok) {
      const isWin = appState.local?.self?.platform === 'windows';
      showToast(
        openFile
          ? '已调用系统应用打开文件'
          : isWin
            ? (fileName ? '已在资源管理器中定位该文件' : '已在资源管理器中打开对话文件夹')
            : `已打开系统文件管理：${res.path || ''}`,
        'success'
      );
    } else {
      showToast(`未能调起系统文件管理器，路径：${res.path || ''}`, 'info');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function previewChatFileMessage(chatId, msg) {
  const fileUrl = `/api/v1/local/chats/file?chatId=${encodeURIComponent(chatId)}&fileName=${encodeURIComponent(msg.fileName)}`;
  const docPreviewUrl = `/api/v1/local/chats/preview-doc?chatId=${encodeURIComponent(chatId)}&fileName=${encodeURIComponent(msg.fileName)}`;
  const mime = guessClientMime(msg.fileName, msg.mime);

  const mediaGallery = (appState.chat.messages || [])
    .filter((m) => m.kind === 'file' && (isImageFile(m.fileName, m.mime) || isVideoFile(m.fileName, m.mime)))
    .map((m) => ({
      name: m.fileName,
      mime: guessClientMime(m.fileName, m.mime),
      fileUrl: `/api/v1/local/chats/file?chatId=${encodeURIComponent(chatId)}&fileName=${encodeURIComponent(m.fileName)}`,
      dlUrl: '',
      onLocate: () => openChatFolder(chatId, m.fileName, false),
    }));
  const startIdx = Math.max(0, mediaGallery.findIndex((x) => x.fileUrl === fileUrl));

  openUnifiedPreviewModal({
    name: msg.fileName,
    mime,
    size: msg.size,
    subtitle: `${formatBytes(msg.size)} · ${msg.senderName || '本机'} · ${formatTime(msg.timestamp)}`,
    fileUrl,
    dlUrl: '',
    docPreviewUrl,
    mediaGallery: mediaGallery.length > 0 ? mediaGallery : null,
    mediaStartIdx: startIdx,
    isLocalAndroid: appState.local?.self?.platform === 'android',
    savedPath: msg.savedPath || '',
    onLocate: () => openChatFolder(chatId, msg.fileName, false),
  });
}

function openCreateChatModal() {
  openInputModal({
    title: '新建对话空间',
    subtitle: '每个对话框都会在「传输助手」目录下创建专属独立文件夹，用于存放全部聊天记录与文件',
    placeholder: '例如：工作资料、临时相册、剪贴板中转',
    confirmText: '创建对话',
    onConfirm: async (name) => {
      const clean = name.trim();
      if (!clean) throw new Error('请输入对话框名称');
      const res = await apiJson('/api/v1/local/chats/create', {
        method: 'POST',
        body: JSON.stringify({ name: clean }),
      });
      appState.chat.activeChatId = res.dialog.id;
      appState.chat.mobileShowThread = true;
      await loadChatDialogs(true);
      showToast(`已新建对话框「${res.dialog.name}」`, 'success');
    },
  });
}

function openRenameChatModal(dialog) {
  if (!dialog) return;
  openInputModal({
    title: '重命名对话框',
    subtitle: '将同步重命名其对应的独立本地文件夹',
    initialValue: dialog.name,
    placeholder: '请输入新的对话框名称',
    confirmText: '保存名称',
    onConfirm: async (name) => {
      const clean = name.trim();
      if (!clean) throw new Error('名称不能为空');
      await apiJson('/api/v1/local/chats/rename', {
        method: 'POST',
        body: JSON.stringify({ chatId: dialog.id, name: clean }),
      });
      await loadChatDialogs(true);
      showToast(`已重命名为「${clean}」`, 'success');
    },
  });
}

function confirmDeleteChats(chatIds) {
  const ids = (chatIds || []).filter(Boolean);
  if (ids.length === 0) return;
  const names = ids
    .map((id) => appState.chat.dialogs.find((d) => d.id === id)?.name)
    .filter(Boolean);
  const title = ids.length === 1 ? `彻底删除对话框「${names[0] || ''}」？` : `批量彻底删除 ${ids.length} 个对话框？`;
  openConfirmModal({
    title,
    message: `此操作将永久删除所选对话框的独立文件夹及其中保存的全部图片、视频、音频、压缩包、安装包与聊天记录，不可恢复！`,
    confirmText: `彻底删除 (${ids.length})`,
    danger: true,
    onConfirm: async () => {
      await apiJson('/api/v1/local/chats/delete', {
        method: 'POST',
        body: JSON.stringify({ chatIds: ids }),
      });
      for (const id of ids) {
        appState.chat.selectedDialogIds.delete(id);
        delete appState.chat.draftByChat[id];
      }
      if (ids.includes(appState.chat.activeChatId)) {
        appState.chat.activeChatId = '';
        appState.chat.mobileShowThread = false;
      }
      appState.chat.manageMode = false;
      await loadChatDialogs(true);
      showToast(`已彻底删除 ${ids.length} 个对话框及其全部文件`, 'success');
    },
  });
}

function renderChatBubbleHtml(chatId, msg, syncPeer) {
  const isSent = msg.direction !== 'received';
  const isAndroid = appState.local?.self?.platform === 'android';
  const syncBadge = isSent
    ? msg.synced
      ? `<span style="color:var(--success)">✓ 已同步${msg.peerName ? ` · ${escapeHtml(msg.peerName)}` : ''}</span>`
      : `<span>仅存本机</span>`
    : `<span>来自 ${escapeHtml(msg.senderName || '对方设备')}</span>`;

  let bodyHtml = '';
  let actionsHtml = '';

  if (msg.kind === 'file') {
    const fileUrl = `/api/v1/local/chats/file?chatId=${encodeURIComponent(chatId)}&fileName=${encodeURIComponent(msg.fileName)}`;
    const thumbUrl = `/api/v1/local/chats/thumb?chatId=${encodeURIComponent(chatId)}&fileName=${encodeURIComponent(msg.fileName)}`;
    const mime = guessClientMime(msg.fileName, msg.mime);

    if (isImageFile(msg.fileName, mime)) {
      bodyHtml = `
        <div class="chat-media-box" data-chat-preview-msg="${escapeHtml(msg.id)}" title="点击全屏查看">
          <img src="${escapeHtml(isAndroid ? thumbUrl : fileUrl)}" loading="lazy" alt="${escapeHtml(msg.fileName)}" />
        </div>
        <div style="font-size:12px;color:var(--text-secondary);display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span style="font-weight:550;color:var(--text)">${escapeHtml(msg.fileName)}</span>
          <span>${formatBytes(msg.size)}</span>
          ${msg.verified ? `<span class="pill pill-success" style="padding:1px 6px;font-size:10.5px">无损校验</span>` : ''}
        </div>`;
    } else if (isVideoFile(msg.fileName, mime)) {
      bodyHtml = `
        <div class="chat-media-box" data-chat-preview-msg="${escapeHtml(msg.id)}" title="点击全屏播放">
          ${isAndroid
            ? `<img src="${escapeHtml(thumbUrl)}" loading="lazy" alt="${escapeHtml(msg.fileName)}" />`
            : `<video src="${escapeHtml(fileUrl)}#t=0.5" preload="metadata" muted playsinline></video>`}
          <span class="thumb-play-badge" style="width:32px;height:32px;right:50%;bottom:50%;transform:translate(50%,50%)">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
          </span>
        </div>
        <div style="font-size:12px;color:var(--text-secondary);display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span style="font-weight:550;color:var(--text)">${escapeHtml(msg.fileName)}</span>
          <span>${formatBytes(msg.size)}</span>
        </div>`;
    } else if (isAudioFile(msg.fileName, mime)) {
      bodyHtml = `
        <div style="min-width:220px;max-width:340px;display:flex;flex-direction:column;gap:6px">
          <div style="display:flex;align-items:center;gap:8px">
            <div class="chat-ext-badge" style="width:34px;height:34px">${escapeHtml(getChatExtLabel(msg.fileName))}</div>
            <div style="min-width:0;flex:1">
              <div style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(msg.fileName)}</div>
              <div style="font-size:11.5px;color:var(--text-muted)">${formatBytes(msg.size)}</div>
            </div>
          </div>
          <audio src="${escapeHtml(fileUrl)}" controls preload="metadata" style="width:100%;height:34px"></audio>
        </div>`;
    } else {
      bodyHtml = `
        <div class="chat-file-card" data-chat-preview-msg="${escapeHtml(msg.id)}" title="点击预览或查看详情">
          <div class="chat-ext-badge">${escapeHtml(getChatExtLabel(msg.fileName))}</div>
          <div style="min-width:0;flex:1">
            <div style="font-weight:600;font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(msg.fileName)}</div>
            <div style="font-size:11.5px;color:var(--text-secondary);margin-top:2px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span>${formatBytes(msg.size)}</span>
              ${msg.verified ? `<span class="pill pill-success" style="padding:1px 6px;font-size:10px">SHA-256 无损</span>` : ''}
            </div>
          </div>
        </div>`;
    }

    actionsHtml = `
      <button class="chat-mini-btn" data-chat-preview-msg="${escapeHtml(msg.id)}">预览查看</button>
      <button class="chat-mini-btn" data-chat-locate-file="${escapeHtml(msg.fileName)}">打开所在位置</button>
      ${isAndroid ? `<button class="chat-mini-btn" data-chat-sysopen-file="${escapeHtml(msg.fileName)}">系统应用打开</button>` : ''}
      ${isSent && !msg.synced && syncPeer ? `<button class="chat-mini-btn" data-chat-sync-msg="${escapeHtml(msg.id)}">同步至 ${escapeHtml(syncPeer.deviceName)}</button>` : ''}
      <button class="chat-mini-btn danger" data-chat-del-msg="${escapeHtml(msg.id)}">删除</button>`;
  } else {
    bodyHtml = `<div class="chat-text-content">${linkifyChatText(msg.text)}</div>`;
    actionsHtml = `
      <button class="chat-mini-btn" data-chat-copy-msg="${escapeHtml(msg.id)}">复制</button>
      ${isSent && !msg.synced && syncPeer ? `<button class="chat-mini-btn" data-chat-sync-msg="${escapeHtml(msg.id)}">同步至 ${escapeHtml(syncPeer.deviceName)}</button>` : ''}
      <button class="chat-mini-btn danger" data-chat-del-msg="${escapeHtml(msg.id)}">删除</button>`;
  }

  return `
    <div class="chat-msg-row ${isSent ? 'sent' : 'received'}">
      <div class="chat-msg-meta">
        <span>${formatChatShortTime(msg.timestamp)}</span>
        ${syncBadge}
      </div>
      <div class="chat-bubble">
        ${bodyHtml}
        <div class="chat-bubble-actions">${actionsHtml}</div>
      </div>
    </div>`;
}

function renderChatView(root) {
  const ch = appState.chat;
  const pairedPeers = getPairedPushTargets();
  const syncPeer = getChatSyncPeer();
  const filteredDialogs = ch.search
    ? ch.dialogs.filter((d) => d.name.toLowerCase().includes(ch.search.toLowerCase()))
    : ch.dialogs;
  const activeDialog = ch.dialogs.find((d) => d.id === ch.activeChatId) || null;
  const selCount = ch.selectedDialogIds.size;
  const draft = activeDialog ? (ch.draftByChat[activeDialog.id] || '') : '';

  const batchStripHtml = ch.manageMode
    ? `
      <div class="chat-batch-strip">
        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
          <strong style="font-size:12px">已选 ${selCount}/${filteredDialogs.length}</strong>
          <button class="btn btn-secondary btn-sm" style="padding:3px 7px;font-size:11.5px" id="chatSelAllBtn">全选</button>
          <button class="btn btn-secondary btn-sm" style="padding:3px 7px;font-size:11.5px" id="chatInvSelBtn">反选</button>
        </div>
        <div style="display:flex;align-items:center;gap:5px">
          <button class="btn btn-danger btn-sm" style="padding:3px 8px;font-size:11.5px" id="chatBatchDelBtn" ${selCount === 0 ? 'disabled' : ''}>彻底删除(${selCount})</button>
          <button class="btn btn-secondary btn-sm" style="padding:3px 7px;font-size:11.5px" id="chatExitManageBtn">完成</button>
        </div>
      </div>`
    : '';

  const dialogListHtml =
    filteredDialogs.length === 0
      ? `<div class="empty-state" style="padding:28px 12px">
          <div style="font-size:13px;font-weight:600;color:var(--text-secondary)">${ch.search ? '无匹配对话框' : '暂无对话框'}</div>
          <button class="btn btn-primary btn-sm" id="chatEmptyCreateBtn">+ 新建对话</button>
        </div>`
      : filteredDialogs
          .map((d) => {
            const isActive = d.id === ch.activeChatId;
            const isChecked = ch.selectedDialogIds.has(d.id);
            const initial = Array.from(d.name || '传')[0] || '传';
            return `
            <div class="chat-dialog-item ${isActive && !ch.manageMode ? 'active' : ''} ${isChecked ? 'selected' : ''}" data-chat-select-id="${escapeHtml(d.id)}">
              ${ch.manageMode ? `<input type="checkbox" class="file-check" data-chat-chk-id="${escapeHtml(d.id)}" ${isChecked ? 'checked' : ''} />` : `<div class="chat-avatar">${escapeHtml(initial)}</div>`}
              <div class="chat-dialog-meta">
                <div class="chat-dialog-row1">
                  <div class="chat-dialog-name" title="${escapeHtml(d.name)}">${escapeHtml(d.name)}</div>
                  <div class="chat-dialog-time">${formatChatShortTime(d.updatedAt)}</div>
                </div>
                <div class="chat-dialog-preview">${escapeHtml(d.lastPreview || '暂无消息')}</div>
              </div>
            </div>`;
          })
          .join('');

  let mainHtml = '';
  if (!activeDialog) {
    mainHtml = `
      <div class="empty-state" style="margin:auto">
        <div class="dropzone-icon">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        </div>
        <div style="font-size:15px;font-weight:650;color:var(--text)">新建或选择一个传输助手对话框</div>
        <div style="font-size:13px;max-width:360px">每个对话框均拥有独立文件夹，支持像聊天一样互发文字、图片、视频、音频、压缩包、安装包，并可直接读取剪贴板发送</div>
        <button class="btn btn-primary" id="chatMainCreateBtn" style="margin-top:6px">+ 新建对话框</button>
      </div>`;
  } else {
    const clip = ch.stagedClipboard;
    const clipItems = clip?.items || [];
    const clipSummary = clip
      ? clip.kind === 'image'
        ? `剪贴板图片 (${clip.width || '?'}×${clip.height || '?'})`
        : clip.kind === 'audio'
          ? '剪贴板音频片段'
          : `${clipItems.slice(0, 2).map((x) => `${x.name}${x.isDir ? ' (文件夹)' : x.size ? ` (${formatBytes(x.size)})` : ''}`).join('、')}${clipItems.length > 2 ? ` 等 ${clipItems.length} 项` : ''}`
      : '';

    mainHtml = `
      <div class="chat-head">
        <div class="chat-head-left">
          <button class="icon-btn chat-mobile-back" id="chatMobileBackBtn" title="返回对话列表">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg>
          </button>
          <div style="min-width:0;flex:1">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <strong style="font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(activeDialog.name)}</strong>
              <span class="pill pill-neutral" style="font-size:11px;padding:1px 7px">${ch.messages.length} 条记录</span>
            </div>
            <div class="chat-head-folder-line" style="font-size:11.5px;color:var(--text-muted);font-family:var(--font-mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(ch.activeFolderPath || activeDialog.folderPath || '')}">
              独立文件夹：${escapeHtml(ch.activeFolderPath || activeDialog.folderPath || '')}
            </div>
          </div>
        </div>
        <div class="chat-head-actions">
          <select id="chatSyncTargetSelect" class="select" style="width:auto;max-width:190px;padding:5px 8px;font-size:12px" title="选择同步发送目标设备">
            <option value="__auto__" ${ch.syncTargetId === '__auto__' ? 'selected' : ''}>
              ${syncPeer && ch.syncTargetId === '__auto__' ? `自动同步：${escapeHtml(syncPeer.deviceName)}` : '自动同步（无在线设备则存本机）'}
            </option>
            <option value="__local__" ${ch.syncTargetId === '__local__' ? 'selected' : ''}>仅保存在本机对话目录</option>
            ${pairedPeers
              .map(
                (p) => `<option value="${escapeHtml(p.deviceId)}" ${ch.syncTargetId === p.deviceId ? 'selected' : ''}>同步至：${escapeHtml(p.deviceName)}${p.online ? ' (在线)' : ' (离线)'}</option>`
              )
              .join('')}
          </select>
          <button class="btn btn-primary btn-sm" id="chatOpenFolderBtn" title="在系统文件管理中打开该对话框独立文件夹">打开文件夹</button>
          <button class="btn btn-secondary btn-sm" id="chatRenameBtn">重命名</button>
          <button class="btn btn-danger btn-sm" id="chatDeleteCurBtn">彻底删除</button>
        </div>
      </div>

      <div class="chat-messages" id="chatMessagesScroll">
        ${ch.loading
          ? `<div class="empty-state">正在加载对话记录...</div>`
          : ch.messages.length === 0
            ? `<div class="empty-state" style="margin:auto">
                <div style="font-weight:600;color:var(--text-secondary)">「${escapeHtml(activeDialog.name)}」已就绪</div>
                <div style="font-size:12.5px;max-width:360px">像微信文件传输助手一样打字发消息、拖拽文件、Ctrl+V 粘贴截图/文件，或点击下方「读取剪贴板」直接发送系统剪贴板里的文字、图片、视频、音频和任意文件</div>
              </div>`
            : ch.messages.map((m) => renderChatBubbleHtml(activeDialog.id, m, syncPeer)).join('')}
      </div>

      ${clip
        ? `<div class="chat-clip-banner">
            <div style="min-width:0;flex:1">
              <strong>已读取系统剪贴板：</strong>${escapeHtml(clipSummary)}
            </div>
            <div style="display:flex;gap:6px;flex-shrink:0">
              <button class="btn btn-accent btn-sm" id="chatSendClipNowBtn">立即发送到对话</button>
              <button class="btn btn-secondary btn-sm" id="chatCancelClipBtn">取消</button>
            </div>
          </div>`
        : ''}

      <div class="chat-composer">
        <div class="chat-composer-tools">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <button class="btn btn-secondary btn-sm" id="chatPickFileBtn" title="发送任意文件（文档/压缩包/安装包/视频/图片/音频）">发送文件</button>
            <button class="btn btn-secondary btn-sm" id="chatPickMediaBtn" title="快捷选择图片、视频或音频">图片/视频/音频</button>
            ${appState.local?.self?.platform === 'android'
              ? `<button class="btn btn-secondary btn-sm" id="chatPickAppsBtn" title="直接选择手机已安装应用发送到此对话">发送应用</button>`
              : (() => {
                  const androidPeer = (syncPeer?.platform === 'android' ? syncPeer : null) || pairedPeers.find((p) => p.platform === 'android' && p.online);
                  return androidPeer ? `<button class="btn btn-secondary btn-sm" id="chatPullAppsBtn" title="从已配对手机提取已安装应用到此对话">提取手机应用</button>` : '';
                })()}
            <button class="btn btn-accent btn-sm" id="chatReadClipBtn" title="直接读取系统剪贴板中复制的文字、截图、视频、音频或任意文件">读取剪贴板</button>
          </div>
          <span class="hide-mobile" style="font-size:11.5px;color:var(--text-muted)">支持 Ctrl+V 粘贴截图/文件 · 拖拽文件至此 · Enter 发送</span>
        </div>
        <div class="chat-composer-row">
          <textarea id="chatComposerInput" class="chat-textarea" rows="1" placeholder="输入文字消息，或直接 Ctrl+V 粘贴截图/文件...">${escapeHtml(draft)}</textarea>
          <button class="btn btn-primary" id="chatSendTextBtn" style="height:44px;padding:0 18px">发送</button>
        </div>
      </div>`;
  }

  root.innerHTML = `
    ${renderAndroidStoragePermWarning()}
    <div class="chat-shell ${ch.mobileShowThread && activeDialog ? 'mobile-thread' : ''}">
      <aside class="chat-sidebar">
        <div class="chat-sidebar-head">
          <div class="chat-sidebar-top">
            <strong style="font-size:14.5px">传输助手 (${ch.dialogs.length})</strong>
            <div style="display:flex;gap:5px">
              <button class="btn btn-primary btn-sm" style="padding:4px 9px;font-size:12px" id="chatCreateBtn">+ 新建</button>
              <button class="btn ${ch.manageMode ? 'btn-accent' : 'btn-secondary'} btn-sm" style="padding:4px 9px;font-size:12px" id="chatToggleManageBtn">${ch.manageMode ? '退出' : '管理'}</button>
            </div>
          </div>
          <input id="chatSearchInput" class="input" placeholder="筛选对话框..." value="${escapeHtml(ch.search)}" style="padding:6px 10px;font-size:12.5px" />
        </div>
        ${batchStripHtml}
        <div class="chat-dialog-list">${dialogListHtml}</div>
      </aside>

      <section class="chat-main" id="chatMainDropArea">
        ${mainHtml}
      </section>
    </div>`;

  bindAndroidPermBannerEvent();

  document.getElementById('chatCreateBtn')?.addEventListener('click', openCreateChatModal);
  document.getElementById('chatEmptyCreateBtn')?.addEventListener('click', openCreateChatModal);
  document.getElementById('chatMainCreateBtn')?.addEventListener('click', openCreateChatModal);

  document.getElementById('chatToggleManageBtn')?.addEventListener('click', () => {
    appState.chat.manageMode = !appState.chat.manageMode;
    if (!appState.chat.manageMode) appState.chat.selectedDialogIds.clear();
    renderCurrentView();
  });
  document.getElementById('chatExitManageBtn')?.addEventListener('click', () => {
    appState.chat.manageMode = false;
    appState.chat.selectedDialogIds.clear();
    renderCurrentView();
  });
  document.getElementById('chatSelAllBtn')?.addEventListener('click', () => {
    for (const d of filteredDialogs) appState.chat.selectedDialogIds.add(d.id);
    renderCurrentView();
  });
  document.getElementById('chatInvSelBtn')?.addEventListener('click', () => {
    for (const d of filteredDialogs) {
      if (appState.chat.selectedDialogIds.has(d.id)) appState.chat.selectedDialogIds.delete(d.id);
      else appState.chat.selectedDialogIds.add(d.id);
    }
    renderCurrentView();
  });
  document.getElementById('chatBatchDelBtn')?.addEventListener('click', () => {
    confirmDeleteChats([...appState.chat.selectedDialogIds]);
  });

  document.getElementById('chatSearchInput')?.addEventListener('input', (e) => {
    appState.chat.search = e.target.value;
    renderCurrentView();
    const inp = document.getElementById('chatSearchInput');
    if (inp) {
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    }
  });

  root.querySelectorAll('[data-chat-chk-id]').forEach((chk) => {
    chk.addEventListener('click', (e) => e.stopPropagation());
    chk.addEventListener('change', (e) => {
      const id = chk.dataset.chatChkId;
      if (e.target.checked) appState.chat.selectedDialogIds.add(id);
      else appState.chat.selectedDialogIds.delete(id);
      renderCurrentView();
    });
  });

  root.querySelectorAll('[data-chat-select-id]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.chatSelectId;
      if (appState.chat.manageMode) {
        if (appState.chat.selectedDialogIds.has(id)) appState.chat.selectedDialogIds.delete(id);
        else appState.chat.selectedDialogIds.add(id);
        renderCurrentView();
        return;
      }
      appState.chat.activeChatId = id;
      appState.chat.mobileShowThread = true;
      appState.chat.stagedClipboard = null;
      loadChatMessages(id, true);
    });
  });

  if (!activeDialog) return;

  document.getElementById('chatMobileBackBtn')?.addEventListener('click', () => {
    appState.chat.mobileShowThread = false;
    renderCurrentView();
  });

  document.getElementById('chatSyncTargetSelect')?.addEventListener('change', (e) => {
    appState.chat.syncTargetId = e.target.value;
    renderCurrentView();
  });

  document.getElementById('chatOpenFolderBtn')?.addEventListener('click', () => openChatFolder(activeDialog.id));
  document.getElementById('chatRenameBtn')?.addEventListener('click', () => openRenameChatModal(activeDialog));
  document.getElementById('chatDeleteCurBtn')?.addEventListener('click', () => confirmDeleteChats([activeDialog.id]));

  document.getElementById('chatPickFileBtn')?.addEventListener('click', () => {
    appState.pickerMode = 'chat-file';
    document.getElementById('hiddenFileInput').click();
  });
  document.getElementById('chatPickMediaBtn')?.addEventListener('click', () => {
    document.getElementById('hiddenChatMediaInput')?.click();
  });
  document.getElementById('chatPickAppsBtn')?.addEventListener('click', () => {
    openInstalledAppsModal({ mode: 'chat', chatId: activeDialog.id, targetPeer: syncPeer });
  });
  document.getElementById('chatPullAppsBtn')?.addEventListener('click', () => {
    const androidPeer = (syncPeer?.platform === 'android' ? syncPeer : null) || pairedPeers.find((p) => p.platform === 'android' && p.online);
    if (androidPeer) openInstalledAppsModal({ mode: 'pull-chat', chatId: activeDialog.id, targetPeer: androidPeer });
  });
  document.getElementById('chatReadClipBtn')?.addEventListener('click', () => inspectClipboardForChat());
  document.getElementById('chatSendClipNowBtn')?.addEventListener('click', () => sendClipboardToChat(activeDialog.id));
  document.getElementById('chatCancelClipBtn')?.addEventListener('click', () => {
    appState.chat.stagedClipboard = null;
    renderCurrentView();
  });

  const ta = document.getElementById('chatComposerInput');
  const sendNow = () => {
    if (!ta) return;
    const val = ta.value;
    if (!val.trim()) {
      if (appState.chat.stagedClipboard) {
        sendClipboardToChat(activeDialog.id);
      }
      return;
    }
    sendChatText(activeDialog.id, val);
  };

  if (ta) {
    const autoResize = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(150, Math.max(44, ta.scrollHeight))}px`;
    };
    autoResize();
    ta.addEventListener('focus', () => {
      if (window.innerWidth <= 860) {
        document.body.classList.add('keyboard-open');
        setTimeout(() => {
          scrollChatToBottom();
          ta.scrollIntoView({ block: 'nearest' });
        }, 260);
      }
    });
    ta.addEventListener('blur', () => {
      setTimeout(() => {
        if (document.activeElement?.id !== 'chatComposerInput') {
          document.body.classList.remove('keyboard-open');
        }
      }, 150);
    });
    ta.addEventListener('input', () => {
      appState.chat.draftByChat[activeDialog.id] = ta.value;
      autoResize();
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendNow();
      }
    });
    ta.addEventListener('paste', (e) => {
      const cd = e.clipboardData;
      if (!cd) return;
      const pastedFiles = [];
      if (cd.files && cd.files.length > 0) {
        for (const f of cd.files) pastedFiles.push(f);
      } else if (cd.items && cd.items.length > 0) {
        for (const it of cd.items) {
          if (it.kind === 'file') {
            const f = it.getAsFile();
            if (f) pastedFiles.push(f);
          }
        }
      }
      if (pastedFiles.length > 0) {
        e.preventDefault();
        sendChatFiles(activeDialog.id, pastedFiles);
      }
    });
  }
  document.getElementById('chatSendTextBtn')?.addEventListener('click', sendNow);

  // Drag & drop files directly into chat conversation
  const dropArea = document.getElementById('chatMainDropArea');
  if (dropArea) {
    dropArea.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropArea.classList.add('drag-over');
    });
    dropArea.addEventListener('dragleave', () => dropArea.classList.remove('drag-over'));
    dropArea.addEventListener('drop', async (e) => {
      e.preventDefault();
      dropArea.classList.remove('drag-over');
      const items = await extractDroppedFiles(e.dataTransfer);
      if (items.length > 0) {
        sendChatFiles(activeDialog.id, items.map((x) => x.file));
      }
    });
  }

  // Message bubble action bindings
  root.querySelectorAll('[data-chat-ext-url]').forEach((a) => {
    a.addEventListener('click', (e) => {
      if (appState.local?.self?.platform === 'windows') {
        e.preventDefault();
        apiJson('/api/v1/local/system/open-url', { method: 'POST', body: JSON.stringify({ url: a.dataset.chatExtUrl }) }).catch(() => {});
      }
    });
  });

  root.querySelectorAll('[data-chat-copy-msg]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = appState.chat.messages.find((x) => x.id === btn.dataset.chatCopyMsg);
      if (m?.text) copyText(m.text, '已复制消息内容');
    });
  });

  root.querySelectorAll('[data-chat-preview-msg]').forEach((el) => {
    el.addEventListener('click', () => {
      const m = appState.chat.messages.find((x) => x.id === el.dataset.chatPreviewMsg);
      if (m && m.kind === 'file') previewChatFileMessage(activeDialog.id, m);
    });
  });

  root.querySelectorAll('[data-chat-locate-file]').forEach((btn) => {
    btn.addEventListener('click', () => openChatFolder(activeDialog.id, btn.dataset.chatLocateFile, false));
  });

  root.querySelectorAll('[data-chat-sysopen-file]').forEach((btn) => {
    btn.addEventListener('click', () => openChatFolder(activeDialog.id, btn.dataset.chatLocateFile || btn.dataset.chatSysopenFile, true));
  });

  root.querySelectorAll('[data-chat-sync-msg]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tp = getChatSyncPeer();
      if (!tp) return showToast('当前没有在线的已配对设备', 'info');
      try {
        await apiJson('/api/v1/local/chats/sync-message', {
          method: 'POST',
          body: JSON.stringify({ chatId: activeDialog.id, messageId: btn.dataset.chatSyncMsg, targetPeer: buildChatPeerPayload(tp) }),
        });
        await loadChatDialogs(true, true);
        showToast(`已同步发送至「${tp.deviceName}」`, 'success');
      } catch (err) {
        if (err.status === 401) await invalidateDeadPeerToken(tp);
        showToast(err.message, 'error');
      }
    });
  });

  root.querySelectorAll('[data-chat-del-msg]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const m = appState.chat.messages.find((x) => x.id === btn.dataset.chatDelMsg);
      if (!m) return;
      if (m.kind === 'file') {
        openConfirmModal({
          title: `删除文件消息「${m.fileName}」？`,
          message: '将同时从该对话框的独立文件夹中永久删除此文件。',
          confirmText: '彻底删除',
          danger: true,
          onConfirm: async () => {
            await apiJson('/api/v1/local/chats/delete-message', {
              method: 'POST',
              body: JSON.stringify({ chatId: activeDialog.id, messageId: m.id }),
            });
            await loadChatDialogs(true, true);
            showToast('已删除该条消息及对应文件');
          },
        });
      } else {
        await apiJson('/api/v1/local/chats/delete-message', {
          method: 'POST',
          body: JSON.stringify({ chatId: activeDialog.id, messageId: m.id }),
        });
        await loadChatDialogs(true, true);
        showToast('已删除该条消息');
      }
    });
  });
}

// ---------------- View 4: Connect & Offline Hotspot ----------------

function renderConnectView(root) {
  if (!appState.local) return;
  const { self, network, pairing } = appState.local;
  const interfaces = network.interfaces || [];
  const chosenIp =
    appState.selectedQrIp && interfaces.some((i) => i.address === appState.selectedQrIp)
      ? appState.selectedQrIp
      : network.preferredIp;
  const connectUrl = `http://${chosenIp}:${self.port}`;
  const pairUrl = `${connectUrl}/?pair=${encodeURIComponent(pairing.qrToken)}`;
  const qrSvg = renderQrSvg(pairUrl);

  const hasWifiCreds = Boolean(self.hotspotSsid);
  const wifiPayload = hasWifiCreds
    ? `WIFI:T:${self.hotspotPassword ? 'WPA' : 'nopass'};S:${self.hotspotSsid.replace(/([\\;,:"])/g, '\\$1')};P:${self.hotspotPassword.replace(/([\\;,:"])/g, '\\$1')};;`
    : '';
  const wifiQrSvg = hasWifiCreds ? renderQrSvg(wifiPayload) : '';

  root.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">本机连接二维码与配对码</h3>
            <p class="card-subtitle">另一台手机或电脑扫码即可直接配对，免手动输 IP</p>
          </div>
          <span class="pill ${self.mode === 'hotspot' ? 'pill-accent' : 'pill-success'}">${self.mode === 'hotspot' ? '热点模式' : '局域网模式'}</span>
        </div>

        <div style="display:flex;gap:18px;align-items:center;flex-wrap:wrap">
          <div class="qr-box">${qrSvg}</div>
          <div style="flex:1;min-width:190px;display:flex;flex-direction:column;gap:10px">
            <div>
              <div style="font-size:12px;color:var(--text-muted);margin-bottom:3px">6 位一次性配对码</div>
              <div style="display:flex;align-items:center;gap:8px">
                <span style="font-family:var(--font-mono);font-size:26px;font-weight:750;letter-spacing:0.14em">${pairing.pin}</span>
                <button class="btn btn-secondary btn-sm" id="btnRefreshPin">刷新</button>
              </div>
            </div>

            <div>
              <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px">选择网卡地址（支持多网卡/热点切换）</div>
              <select id="qrIfaceSelect" class="select" style="padding:7px 10px;font-size:12.5px">
                ${interfaces.length > 0
                  ? interfaces
                      .map(
                        (i) => `<option value="${escapeHtml(i.address)}" ${i.address === chosenIp ? 'selected' : ''}>${escapeHtml(i.address)} · ${escapeHtml(i.label)}</option>`
                      )
                      .join('')
                  : `<option value="${escapeHtml(chosenIp)}">${escapeHtml(chosenIp)}</option>`}
              </select>
            </div>

            <div class="code-block" style="font-size:12px">${escapeHtml(connectUrl)}</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn btn-primary btn-sm" id="btnCopyConnectUrl">复制局域网地址</button>
              <button class="btn btn-secondary btn-sm" id="btnCopyPairUrl">复制免密扫码链接</button>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">无网热点直连助手</h3>
            <p class="card-subtitle">没有路由器/Wi-Fi 时，开手机或电脑热点组成私密局域网</p>
          </div>
          ${network.hotspotDetected ? `<span class="pill pill-success">已检测到热点网卡</span>` : `<span class="pill pill-neutral">未检测到热点</span>`}
        </div>

        <div class="mode-switch" style="margin-bottom:14px">
          <button class="mode-btn ${appState.hotspotSubTab === 'host' ? 'active' : ''}" data-hs-tab="host" type="button">我开热点给对方连</button>
          <button class="mode-btn ${appState.hotspotSubTab === 'client' ? 'active' : ''}" data-hs-tab="client" type="button">我连对方的热点</button>
        </div>

        ${appState.hotspotSubTab === 'host'
          ? `
          <ol class="step-list" style="margin-bottom:14px">
            <li>点击下方按钮开启${self.platform === 'android' ? '手机便携式热点' : 'Windows 移动热点'}（可关闭移动数据，不消耗任何手机流量）。</li>
            <li>可选填热点名称与密码，生成 Wi-Fi 扫码卡片，让对方扫码直连热点。</li>
            <li>对方连上热点后自动发现彼此，或扫描左侧二维码立即无损互传。</li>
          </ol>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">
            <button class="btn btn-accent btn-sm" id="btnOpenSystemHotspot">一键打开系统热点设置</button>
            <button class="btn btn-secondary btn-sm" id="btnRefreshIface">刷新网卡识别热点 IP</button>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr auto;gap:8px;margin-bottom:12px">
            <input id="hsSsidInput" class="input" placeholder="热点名称 (SSID)" value="${escapeHtml(self.hotspotSsid)}" style="padding:7px 10px;font-size:12.5px" />
            <input id="hsPassInput" class="input" placeholder="热点密码" value="${escapeHtml(self.hotspotPassword)}" style="padding:7px 10px;font-size:12.5px" />
            <button class="btn btn-secondary btn-sm" id="btnSaveHotspotQr">生成 Wi-Fi 码</button>
          </div>
          ${hasWifiCreds
            ? `<div style="display:flex;align-items:center;gap:14px;background:var(--surface-subtle);padding:12px;border-radius:12px">
                <div class="qr-box" style="width:118px;height:118px;padding:6px">${wifiQrSvg}</div>
                <div style="font-size:12.5px;color:var(--text-secondary)">
                  <div style="font-weight:600;color:var(--text);margin-bottom:4px">Wi-Fi 热点快捷码</div>
                  <div>名称：<strong>${escapeHtml(self.hotspotSsid)}</strong></div>
                  <div>手机相机扫码即可加入热点，随后再扫左侧二维码完成互传。</div>
                </div>
              </div>`
            : ''}`
          : `
          <ol class="step-list" style="margin-bottom:14px">
            <li>先在系统 Wi-Fi 列表中连接到对方手机或电脑开启的热点。</li>
            <li>点击下方“自动探测热点主机”，将同时执行 UDP 广播与热点网关（如 192.168.43.1 / 192.168.137.1）秒连探测。</li>
            <li>若对方热点禁用广播，可直接输入对方界面显示的 IP 地址连接。</li>
          </ol>
          <div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap">
            <button class="btn btn-accent" id="btnProbeHotspotHost">自动探测热点主机与设备</button>
          </div>
          <div style="display:flex;gap:8px">
            <input id="directConnectInput" class="input" placeholder="输入对方 IP，例如 192.168.43.1 或 192.168.137.1:52384" />
            <button class="btn btn-primary" id="btnDirectConnect">直连</button>
          </div>`}
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">网络模式与流量说明</h3>
          <p class="card-subtitle">完全局域网点对点直连，隐私不上传云端，两种模式均不耗外网流量</p>
        </div>
      </div>
      ${renderNetworkTrafficGuide()}
    </div>`;

  document.getElementById('qrIfaceSelect')?.addEventListener('change', (e) => {
    appState.selectedQrIp = e.target.value;
    renderConnectView(root);
  });
  document.getElementById('btnRefreshPin')?.addEventListener('click', async () => {
    await apiJson('/api/v1/local/pin/refresh', { method: 'POST' });
    await loadLocalState();
    showToast('已刷新 6 位配对码与二维码', 'success');
  });
  document.getElementById('btnCopyConnectUrl')?.addEventListener('click', () => copyText(connectUrl, '已复制设备地址'));
  document.getElementById('btnCopyPairUrl')?.addEventListener('click', () => copyText(pairUrl, '已复制免密连接链接'));

  root.querySelectorAll('[data-hs-tab]').forEach((b) => {
    b.addEventListener('click', () => {
      appState.hotspotSubTab = b.dataset.hsTab;
      renderConnectView(root);
    });
  });

  document.getElementById('btnOpenSystemHotspot')?.addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/v1/local/system/open-hotspot', { method: 'POST' });
      showToast(res.message || '已打开系统热点设置', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnRefreshIface')?.addEventListener('click', async () => {
    appState.selectedQrIp = '';
    await loadLocalState();
    showToast('已刷新网卡列表');
  });

  document.getElementById('btnSaveHotspotQr')?.addEventListener('click', async () => {
    const hotspotSsid = document.getElementById('hsSsidInput').value.trim();
    const hotspotPassword = document.getElementById('hsPassInput').value;
    await apiJson('/api/v1/local/settings', {
      method: 'POST',
      body: JSON.stringify({ hotspotSsid, hotspotPassword }),
    });
    await loadLocalState();
    showToast(hotspotSsid ? '已生成 Wi-Fi 热点二维码' : '已清除热点信息', 'success');
  });

  document.getElementById('btnProbeHotspotHost')?.addEventListener('click', async () => {
    showToast('正在探测热点网关与局域网设备...');
    const res = await apiJson('/api/v1/local/discover', { method: 'POST' });
    await loadLocalState();
    showToast(`探测完成，发现 ${res.peers.length} 台设备`, res.peers.length > 0 ? 'success' : 'info');
  });

  document.getElementById('btnDirectConnect')?.addEventListener('click', async () => {
    const raw = document.getElementById('directConnectInput').value.trim();
    if (!raw) return showToast('请输入对方 IP 地址', 'error');
    await probeAndSelectHost(raw);
  });
}

// ---------------- View 5: Settings & Permissions (with Open File Button + Traffic Guide) ----------------

function renderSettingsView(root) {
  if (!appState.local) return;
  const { self, roots, authorizedClients } = appState.local;
  const isWin = self.platform === 'windows';

  root.innerHTML = `
    ${renderAndroidStoragePermWarning()}
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">设备与权限控制</h3>
          <p class="card-subtitle">掌控对外开放的文件夹和远程写入权限，保障本机文件安全</p>
        </div>
      </div>

      <div class="toggle-row">
        <div style="flex:1;min-width:160px">
          <div style="font-weight:600">设备显示名称</div>
          <div style="font-size:12.5px;color:var(--text-secondary)">在局域网和热点中向其他设备展示的名称</div>
        </div>
        <div style="display:flex;gap:8px;width:280px;max-width:58%">
          <input id="setDeviceName" class="input" value="${escapeHtml(self.deviceName)}" style="padding:7px 10px" />
          <button class="btn btn-primary btn-sm" id="btnSaveDeviceName">保存</button>
        </div>
      </div>

      <div class="toggle-row">
        <div>
          <div style="font-weight:600">允许已授权设备修改和删除本机文件</div>
          <div style="font-size:12.5px;color:var(--text-secondary)">关闭后，所有外部设备将降级为只读浏览（仍可无损发送文件到接收目录）</div>
        </div>
        <label class="switch">
          <input type="checkbox" id="chkAllowWrite" ${self.allowWrite ? 'checked' : ''} />
          <span class="switch-slider"></span>
        </label>
      </div>

      <div class="toggle-row">
        <div>
          <div style="font-weight:600">删除传输记录时双端同步删除</div>
          <div style="font-size:12.5px;color:var(--text-secondary)">开启后，在任意一端删除或清空传输记录将同步通知对方删除对应记录（仅删记录不删对方文件）；关闭则仅删除本机记录</div>
        </div>
        <label class="switch">
          <input type="checkbox" id="chkSyncDeleteTransfers" ${self.syncDeleteTransfers ? 'checked' : ''} />
          <span class="switch-slider"></span>
        </label>
      </div>

      ${isWin
        ? `<div class="toggle-row">
            <div>
              <div style="font-weight:600">开放全部本地磁盘驱动器 (C: / D: / E: ...)</div>
              <div style="font-size:12.5px;color:var(--text-secondary)">开启后，已配对手机可像无线网盘一样浏览整个电脑磁盘；默认仅共享下方目录</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="chkExposeDrives" ${self.exposeAllDrives ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>`
        : ''}

      <div class="toggle-row" style="flex-wrap:wrap">
        <div style="min-width:0;flex:1 1 220px">
          <div style="font-weight:600">无损文件默认接收目录</div>
          <div style="font-size:12px;color:var(--text-secondary);font-family:var(--font-mono);overflow-wrap:anywhere">${escapeHtml(self.receiveDir)}</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${isWin ? `<button class="btn btn-secondary btn-sm" id="btnPickReceiveDir">更改目录</button>` : ''}
          <button class="btn btn-primary btn-sm" id="btnOpenReceiveDirSet">打开文件夹</button>
          <button class="btn btn-secondary btn-sm" id="btnBrowseRecvInApp">管理收发文件</button>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">局域网与热点模式介绍</h3>
          <p class="card-subtitle">了解两种连接模式的流量消耗与适用场景</p>
        </div>
      </div>
      ${renderNetworkTrafficGuide()}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">对外共享目录</h3>
          <p class="card-subtitle">已配对的远程设备在“无线文件”中可见的目录列表</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${isWin ? `<button class="btn btn-primary btn-sm" id="btnPickSharedFolder">+ 选择文件夹</button>` : ''}
          <button class="btn btn-secondary btn-sm" id="btnAddSharedPathManual">+ 手动输入路径</button>
        </div>
      </div>
      <div class="queue-list">
        ${roots
          .map(
            (r) => `
            <div class="transfer-row" style="flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap">
              <div style="min-width:0;flex:1 1 200px">
                <div style="font-weight:600;display:flex;align-items:center;gap:8px">
                  <span>${escapeHtml(r.name)}</span>
                  <span class="pill pill-neutral">${r.kind === 'drive' ? '本地磁盘' : '文件夹'}</span>
                </div>
                <div style="font-size:12px;color:var(--text-muted);font-family:var(--font-mono);overflow-wrap:anywhere">${escapeHtml(r.path)}</div>
              </div>
              <div style="display:flex;gap:6px;align-items:center">
                <button class="btn btn-secondary btn-sm" data-open-root-path="${escapeHtml(r.path)}">打开</button>
                ${r.id !== 'receive' && r.kind !== 'drive'
                  ? `<button class="btn btn-danger btn-sm" data-rm-root="${escapeHtml(r.id)}">移除</button>`
                  : `<span class="pill pill-neutral">${r.id === 'receive' ? '默认' : '随全盘开关'}</span>`}
              </div>
            </div>`
          )
          .join('')}
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">设备管理（我连接过的设备）</h3>
          <p class="card-subtitle">同一设备下次上线会自动匹配并直接连接，不会重复新增；可随时自主删除不需要的设备记录</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-secondary btn-sm" id="btnSettingsPruneOffline">清理离线设备</button>
        </div>
      </div>
      ${(() => {
        const merged = getMergedPeers();
        if (merged.length === 0) return `<div class="empty-state">暂无已发现或已配对的外部设备</div>`;
        return `<div class="queue-list">${merged
          .map(
            (p) => `
            <div class="transfer-row" style="flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap">
              <div style="display:flex;align-items:center;gap:10px;min-width:0">
                <div class="device-avatar">
                  ${platformIcon(p.platform, 18)}
                  <span class="online-dot ${p.online ? '' : 'offline'}"></span>
                </div>
                <div style="min-width:0">
                  <div style="font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <span>${escapeHtml(p.deviceName)}</span>
                    <span class="pill ${p.online ? 'pill-success' : 'pill-neutral'}" style="font-size:10.5px;padding:1px 6px">${p.online ? '在线' : '离线'}</span>
                    ${p.paired ? `<span class="pill pill-accent" style="font-size:10.5px;padding:1px 6px">已配对</span>` : `<span class="pill pill-neutral" style="font-size:10.5px;padding:1px 6px">未配对</span>`}
                  </div>
                  <div style="font-size:12px;color:var(--text-muted);font-family:var(--font-mono)">${escapeHtml(p.host)}:${p.port}</div>
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <button class="btn btn-secondary btn-sm" data-set-select-peer="${escapeHtml(p.deviceId)}">连接</button>
                <button class="btn btn-danger btn-sm" data-set-hard-del-peer="${escapeHtml(p.deviceId)}">彻底删除</button>
              </div>
            </div>`
          )
          .join('')}</div>`;
      })()}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">已授权访问本机的设备</h3>
          <p class="card-subtitle">可随时调整单台设备的读写权限或立即撤销访问令牌</p>
        </div>
      </div>
      ${authorizedClients.length === 0
        ? `<div class="empty-state">暂无已授权设备</div>`
        : `<div class="queue-list">
            ${authorizedClients
              .map(
                (c) => `
                <div class="transfer-row" style="flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap">
                  <div style="display:flex;align-items:center;gap:10px">
                    <div class="device-avatar">${platformIcon(c.platform, 18)}</div>
                    <div>
                      <div style="font-weight:600">${escapeHtml(c.deviceName)}</div>
                      <div style="font-size:12px;color:var(--text-muted)">最近活跃：${formatTime(c.lastSeenAt)}</div>
                    </div>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <button class="btn btn-secondary btn-sm" data-toggle-client="${escapeHtml(c.deviceId)}" data-next-perm="${c.permission === 'write' ? 'read' : 'write'}">
                      ${c.permission === 'write' ? '当前：读写（切只读）' : '当前：只读（切读写）'}
                    </button>
                    <button class="btn btn-danger btn-sm" data-revoke-client="${escapeHtml(c.deviceId)}">彻底撤销</button>
                  </div>
                </div>`
              )
              .join('')}
          </div>`}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">关于 轻传 AirLink</h3>
          <p class="card-subtitle">轻量、开源、零压缩的跨端局域网与热点无损互传软件</p>
        </div>
        <span class="pill pill-accent">v${escapeHtml(self.version || '1.7.0')}</span>
      </div>
      <div class="toggle-row">
        <div>
          <div style="font-weight:600">当前软件版本</div>
          <div style="font-size:12.5px;color:var(--text-secondary)">${isWin ? 'Windows 独立桌面版' : 'Android 原生客户端'} · 协议版本 airlink-v1</div>
        </div>
        <span style="font-family:var(--font-mono);font-weight:650">v${escapeHtml(self.version || '1.7.0')}</span>
      </div>
      <div class="toggle-row" style="flex-wrap:wrap">
        <div style="min-width:0;flex:1 1 220px">
          <div style="font-weight:600">GitHub 开源项目地址（MIT License）</div>
          <div style="font-size:12.5px;color:var(--text-secondary);font-family:var(--font-mono);overflow-wrap:anywhere">${escapeHtml(self.repoUrl || DEFAULT_REPO_URL)}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${isWin
            ? `<button class="btn btn-primary btn-sm" id="btnOpenRepoUrl">访问 GitHub 仓库</button>`
            : `<a class="btn btn-primary btn-sm" href="${escapeHtml(self.repoUrl || DEFAULT_REPO_URL)}" target="_blank" rel="noopener" style="text-decoration:none">访问 GitHub 仓库</a>`}
          <button class="btn btn-secondary btn-sm" id="btnCopyRepoUrl">复制地址</button>
        </div>
      </div>
    </div>`;

  bindAndroidPermBannerEvent();

  document.getElementById('btnSaveDeviceName')?.addEventListener('click', async () => {
    const deviceName = document.getElementById('setDeviceName').value.trim();
    if (!deviceName) return;
    await apiJson('/api/v1/local/settings', { method: 'POST', body: JSON.stringify({ deviceName }) });
    await loadLocalState();
    showToast('设备名称已更新', 'success');
  });

  document.getElementById('chkAllowWrite')?.addEventListener('change', async (e) => {
    await apiJson('/api/v1/local/settings', { method: 'POST', body: JSON.stringify({ allowWrite: e.target.checked }) });
    await loadLocalState();
    showToast(e.target.checked ? '已允许已授权设备修改文件' : '已切换为全局只读保护模式');
  });

  document.getElementById('chkSyncDeleteTransfers')?.addEventListener('change', async (e) => {
    await apiJson('/api/v1/local/settings', { method: 'POST', body: JSON.stringify({ syncDeleteTransfers: e.target.checked }) });
    await loadLocalState();
    showToast(e.target.checked ? '已开启传输记录双端同步删除' : '已关闭双端同步删除（仅删除当前操作端记录）', 'success');
  });

  document.getElementById('chkExposeDrives')?.addEventListener('change', async (e) => {
    await apiJson('/api/v1/local/settings', { method: 'POST', body: JSON.stringify({ exposeAllDrives: e.target.checked }) });
    await loadLocalState();
    showToast(e.target.checked ? '已开放全部本地磁盘' : '已关闭全盘共享，仅开放指定目录');
  });

  document.getElementById('btnPickReceiveDir')?.addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/v1/local/system/pick-folder', { method: 'POST' });
      if (res.ok && res.path) {
        await apiJson('/api/v1/local/settings', { method: 'POST', body: JSON.stringify({ receiveDir: res.path }) });
        await loadLocalState();
        showToast(`接收目录已更新为：${res.path}`, 'success');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnOpenReceiveDirSet')?.addEventListener('click', () => openSystemFolder(self.receiveDir));
  document.getElementById('btnBrowseRecvInApp')?.addEventListener('click', () => switchTab('history'));

  document.getElementById('btnPickSharedFolder')?.addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/v1/local/system/pick-folder', { method: 'POST' });
      if (res.ok && res.path) {
        await apiJson('/api/v1/local/roots/add', { method: 'POST', body: JSON.stringify({ path: res.path }) });
        await loadLocalState();
        showToast('已添加共享文件夹', 'success');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnAddSharedPathManual')?.addEventListener('click', () => {
    openInputModal({
      title: '添加共享文件夹',
      subtitle: '输入本机存在的完整目录路径',
      placeholder: isWin ? '例如 D:\\WorkPhotos' : '例如 /storage/emulated/0/DCIM',
      confirmText: '添加',
      onConfirm: async (folderPath) => {
        await apiJson('/api/v1/local/roots/add', { method: 'POST', body: JSON.stringify({ path: folderPath.trim() }) });
        await loadLocalState();
        showToast('已添加共享目录', 'success');
      },
    });
  });

  root.querySelectorAll('[data-open-root-path]').forEach((btn) => {
    btn.addEventListener('click', () => openSystemFolder(btn.dataset.openRootPath));
  });

  root.querySelectorAll('[data-rm-root]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await apiJson('/api/v1/local/roots/remove', { method: 'POST', body: JSON.stringify({ id: btn.dataset.rmRoot }) });
      await loadLocalState();
      showToast('已移除共享目录');
    });
  });

  document.getElementById('btnSettingsPruneOffline')?.addEventListener('click', async () => {
    const res = await apiJson('/api/v1/local/peers/prune-offline', { method: 'POST' });
    await loadLocalState();
    showToast(`已清理 ${res.removed || 0} 台离线设备`, 'success');
  });

  root.querySelectorAll('[data-set-select-peer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.selectedPeerKey = btn.dataset.setSelectPeer;
      renderDeviceList();
      switchTab('transfer');
    });
  });

  root.querySelectorAll('[data-set-hard-del-peer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetPeer = getMergedPeers().find((p) => p.deviceId === btn.dataset.setHardDelPeer);
      if (targetPeer) confirmHardDeletePeer(targetPeer);
    });
  });

  const repoUrl = self.repoUrl || DEFAULT_REPO_URL;
  document.getElementById('btnOpenRepoUrl')?.addEventListener('click', () => {
    apiJson('/api/v1/local/system/open-url', { method: 'POST', body: JSON.stringify({ url: repoUrl }) }).catch((e) =>
      showToast(e.message, 'error')
    );
  });
  document.getElementById('btnCopyRepoUrl')?.addEventListener('click', () => copyText(repoUrl, '已复制开源项目地址'));

  root.querySelectorAll('[data-toggle-client]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await apiJson('/api/v1/local/clients/update', {
        method: 'POST',
        body: JSON.stringify({ deviceId: btn.dataset.toggleClient, permission: btn.dataset.nextPerm }),
      });
      await loadLocalState();
      showToast('已更新设备权限', 'success');
    });
  });

  root.querySelectorAll('[data-revoke-client]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await apiJson('/api/v1/local/clients/update', {
        method: 'POST',
        body: JSON.stringify({ deviceId: btn.dataset.revokeClient, revoke: true }),
      });
      await loadLocalState();
      showToast('已撤销该设备的访问权限');
    });
  });
}

// ---------------- Modals & Immersive Fullscreen Lightbox ----------------

function closeModal() {
  document.getElementById('modalRoot').innerHTML = '';
}

function openModal(html, wide = false) {
  const mr = document.getElementById('modalRoot');
  mr.innerHTML = `<div class="modal-backdrop" id="modalBackdrop"><div class="modal-card ${wide ? 'wide' : ''}">${html}</div></div>`;
  document.getElementById('modalBackdrop').addEventListener('click', (e) => {
    if (e.target.id === 'modalBackdrop') closeModal();
  });
  mr.querySelectorAll('[data-close-modal]').forEach((b) => b.addEventListener('click', closeModal));
}

function openInputModal({ title, subtitle = '', initialValue = '', placeholder = '', confirmText = '确定', onConfirm }) {
  openModal(`
    <div class="modal-head">
      <div>
        <div class="card-title">${escapeHtml(title)}</div>
        ${subtitle ? `<div class="card-subtitle">${escapeHtml(subtitle)}</div>` : ''}
      </div>
      <button class="icon-btn" data-close-modal>✕</button>
    </div>
    <div class="modal-body">
      <input id="modalInputField" class="input" value="${escapeHtml(initialValue)}" placeholder="${escapeHtml(placeholder)}" />
    </div>
    <div class="modal-foot">
      <button class="btn btn-secondary" data-close-modal>取消</button>
      <button class="btn btn-primary" id="modalConfirmBtn">${escapeHtml(confirmText)}</button>
    </div>`);
  const inp = document.getElementById('modalInputField');
  inp.focus();
  inp.select();
  const submit = async () => {
    try {
      await onConfirm(inp.value);
      closeModal();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };
  document.getElementById('modalConfirmBtn').addEventListener('click', submit);
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
}

function openConfirmModal({ title, message, confirmText = '确认', danger = false, onConfirm }) {
  openModal(`
    <div class="modal-head">
      <div class="card-title">${escapeHtml(title)}</div>
      <button class="icon-btn" data-close-modal>✕</button>
    </div>
    <div class="modal-body">
      <p style="margin:0;color:var(--text-secondary)">${escapeHtml(message)}</p>
    </div>
    <div class="modal-foot">
      <button class="btn btn-secondary" data-close-modal>取消</button>
      <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="modalConfirmBtn">${escapeHtml(confirmText)}</button>
    </div>`);
  document.getElementById('modalConfirmBtn').addEventListener('click', async () => {
    try {
      await onConfirm();
      closeModal();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function openManualConnectModal() {
  openInputModal({
    title: '手动连接设备',
    subtitle: '输入同一局域网或热点中另一台设备的 IP 地址（默认端口 52384）',
    placeholder: '例如 192.168.1.28 或 192.168.43.1:52384',
    confirmText: '探测并添加',
    onConfirm: async (raw) => {
      await probeAndSelectHost(raw.trim());
    },
  });
}

async function probeAndSelectHost(raw) {
  let cleaned = raw.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const [host, portStr] = cleaned.split(':');
  const port = Number(portStr) || 52384;
  const res = await apiJson('/api/v1/local/probe', {
    method: 'POST',
    body: JSON.stringify({ host, port }),
  });
  appState.selectedPeerKey = res.peer.deviceId;
  await loadLocalState();
  showToast(`已发现设备：${res.peer.deviceName}`, 'success');
  const merged = getActiveTarget();
  if (merged && !merged.paired) {
    openPairingModal(merged);
  }
}

function openPairingModal(target) {
  if (!target) return;
  openModal(`
    <div class="modal-head">
      <div>
        <div class="card-title">配对 ${escapeHtml(target.deviceName)}</div>
        <div class="card-subtitle">${escapeHtml(target.host)}:${target.port}</div>
      </div>
      <button class="icon-btn" data-close-modal>✕</button>
    </div>
    <div class="modal-body">
      <div style="font-size:13px;color:var(--text-secondary)">
        输入对方屏幕上显示的 6 位配对码即可立即互信，或点击下方按钮在对方屏幕上弹出确认窗。
      </div>
      <div style="display:flex;gap:8px">
        <input id="pairPinField" class="input" maxlength="6" placeholder="输入 6 位配对码" style="font-family:var(--font-mono);font-size:16px;letter-spacing:0.18em;text-align:center" />
        <button class="btn btn-primary" id="btnPairWithPin">配对码连接</button>
      </div>
      <div style="text-align:center;font-size:12px;color:var(--text-muted)">或者</div>
      <button class="btn btn-secondary" id="btnPairViaPopup" style="width:100%">向「${escapeHtml(target.deviceName)}」发送弹窗授权请求</button>
      <div id="pairWaitStatus" style="font-size:12.5px;color:var(--accent-text);text-align:center"></div>
    </div>`);

  const self = appState.local?.self;
  const identity = {
    deviceId: self?.deviceId || getOrCreateBrowserDeviceId(),
    deviceName: self?.deviceName || guessBrowserDeviceName(),
    platform: self?.platform || 'web',
    requestedPermission: 'write',
  };

  const finishPair = async (res) => {
    if (appState.isLocalHost) {
      await apiJson('/api/v1/local/trusted/save', {
        method: 'POST',
        body: JSON.stringify({
          deviceId: res.deviceId || target.deviceId,
          deviceName: res.deviceName || target.deviceName,
          platform: res.platform || target.platform,
          host: target.host,
          port: target.port,
          token: res.token,
          permission: res.permission || 'write',
        }),
      });
      await loadLocalState();
    } else {
      saveRemoteBrowserAuth(target.deviceId, res);
    }
    closeModal();
    showToast(`已成功配对 ${target.deviceName}`, 'success');
    if (appState.activeTab === 'files') loadRemoteFileRoots();
    else renderCurrentView();
  };

  document.getElementById('btnPairWithPin').addEventListener('click', async () => {
    const pin = document.getElementById('pairPinField').value.trim();
    if (!pin) return showToast('请输入 6 位配对码', 'error');
    try {
      const res = await apiJson(`${target.baseUrl}/api/v1/pair/request`, {
        method: 'POST',
        body: JSON.stringify({ ...identity, pin }),
      });
      if (res.status === 'approved') await finishPair(res);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnPairViaPopup').addEventListener('click', async () => {
    const statusEl = document.getElementById('pairWaitStatus');
    statusEl.textContent = '已发送请求，请在对方屏幕上点击“允许”...';
    try {
      const res = await apiJson(`${target.baseUrl}/api/v1/pair/request`, {
        method: 'POST',
        body: JSON.stringify(identity),
      });
      if (res.status === 'approved') {
        await finishPair(res);
        return;
      }
      if (res.status === 'pending') {
        await pollPairRequest(target.baseUrl, res.requestId, async (st) => {
          if (st.status === 'approved') {
            await finishPair(st);
          } else {
            statusEl.textContent = st.status === 'rejected' ? '对方拒绝了配对请求' : '配对请求已超时';
          }
        });
      }
    } catch (err) {
      statusEl.textContent = err.message;
    }
  });
}

async function pollPairRequest(baseUrl, requestId, onDone) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const st = await apiJson(`${baseUrl}/api/v1/pair/status?requestId=${encodeURIComponent(requestId)}`);
      if (st.status !== 'pending') {
        await onDone(st);
        return;
      }
    } catch {
      return;
    }
  }
  await onDone({ status: 'expired' });
}

// ---------------- Platform-Aware Network Disk Mount Modal ----------------

function openWebDavModal(target) {
  const isWinLocal = appState.isLocalHost && appState.local?.self?.platform === 'windows';
  const davUnc = `\\\\${target.host}@${target.port}\\DavWWWRoot\\dav\\${target.token}`;
  const davNetUse = `net use * "${davUnc}"`;
  const davPathOnly = `/dav/${target.token}/`;

  if (isWinLocal) {
    openModal(`
      <div class="modal-head">
        <div>
          <div class="card-title">挂载「${escapeHtml(target.deviceName)}」为本地网络磁盘</div>
          <div class="card-subtitle">直接在 Windows「此电脑」中像打开本地盘符一样浏览和编辑对方文件</div>
        </div>
        <button class="icon-btn" data-close-modal>✕</button>
      </div>
      <div class="modal-body">
        <div style="background:var(--accent-soft);border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:10px">
          <div style="font-weight:650;color:var(--accent-text)">推荐：一键自动映射盘符（免手动输密码）</div>
          <div style="font-size:12.5px;color:var(--text-secondary)">点击下方按钮将自动检测 Windows WebClient 服务、分配可用盘符（如 Z:）并立即打开资源管理器。</div>
          <div>
            <button class="btn btn-accent" id="btnAutoMountWin">一键在「此电脑」挂载并打开</button>
          </div>
          <div id="mountStatusMsg" style="font-size:12.5px;color:var(--text-secondary)"></div>
        </div>

        <div>
          <div style="font-weight:600;margin-bottom:5px">或手动复制「此电脑」地址栏路径</div>
          <div class="code-block">${escapeHtml(davUnc)}</div>
          <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
            <button class="btn btn-secondary btn-sm" id="copyUncBtn">复制资源管理器路径</button>
            <button class="btn btn-secondary btn-sm" id="copyNetUseBtn">复制命令行挂载指令</button>
          </div>
        </div>

        <div style="font-size:12px;color:var(--text-muted);line-height:1.6;border-top:1px solid var(--border);padding-top:10px">
          提示：请确保手机端已安装最新版「轻传 AirLink」。另因 Windows 系统自带 WebDAV 限制，在资源管理器中单次复制单个文件上限默认为 50 MB；传输超大视频或原图时，请直接使用轻传内置「无线文件」或「无损互传」（无大小上限且满速）。
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn btn-secondary" data-close-modal>关闭</button>
      </div>`);

    document.getElementById('btnAutoMountWin').addEventListener('click', async () => {
      const msg = document.getElementById('mountStatusMsg');
      msg.textContent = '正在映射网络磁盘并打开「此电脑」...';
      try {
        const res = await apiJson('/api/v1/local/system/mount-webdav', {
          method: 'POST',
          body: JSON.stringify({ host: target.host, port: target.port, token: target.token }),
        });
        msg.textContent = res.message;
        showToast(res.message, res.ok ? 'success' : 'info');
      } catch (err) {
        msg.textContent = err.message;
        showToast(err.message, 'error');
      }
    });
    document.getElementById('copyUncBtn').addEventListener('click', () => copyText(davUnc, '已复制资源管理器路径'));
    document.getElementById('copyNetUseBtn').addEventListener('click', () => copyText(davNetUse, '已复制 net use 挂载命令'));
    return;
  }

  // Android / Mobile view: clear guidance instead of confusing Windows UNC or raw browser URL
  openModal(`
    <div class="modal-head">
      <div>
        <div class="card-title">手机端无线访问与网络磁盘挂载指南</div>
        <div class="card-subtitle">目标设备：${escapeHtml(target.deviceName)} (${escapeHtml(target.host)}:${target.port})</div>
      </div>
      <button class="icon-btn" data-close-modal>✕</button>
    </div>
    <div class="modal-body">
      <div class="info-box">
        <div class="info-box-title"><span class="pill pill-success">推荐</span> 直接在轻传「无线文件」内使用</div>
        <div class="info-box-desc">
          安卓手机自带的文件管理器通常不提供网络磁盘地址输入栏（请勿用手机浏览器直接打开 WebDAV 地址）。你其实<strong>无需额外挂载</strong>，直接在本软件的「无线文件」页签中就可以完整预览、全屏播放视频、在线看文档、上传、重命名与删除电脑文件。
        </div>
      </div>

      <div style="font-weight:600;margin-top:4px">若希望在第三方安卓文件管理器中挂载（如 MT 管理器 / Solid Explorer / CX 文件管理器 / MiXplorer）</div>
      <div style="font-size:12.5px;color:var(--text-secondary)">在对应 App 中选择「添加网络存储 -> WebDAV (HTTP)」，依次填入以下参数（匿名免密，无需填写账号密码）：</div>
      <div style="display:flex;flex-direction:column;gap:8px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px" class="code-block">
          <span>服务器地址：<strong>${escapeHtml(target.host)}</strong></span>
          <button class="btn btn-secondary btn-sm" data-copy-val="${escapeHtml(target.host)}">复制</button>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px" class="code-block">
          <span>端口：<strong>${target.port}</strong></span>
          <button class="btn btn-secondary btn-sm" data-copy-val="${target.port}">复制</button>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px" class="code-block">
          <span style="overflow-wrap:anywhere">路径：<strong>${escapeHtml(davPathOnly)}</strong></span>
          <button class="btn btn-secondary btn-sm" data-copy-val="${escapeHtml(davPathOnly)}">复制</button>
        </div>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn btn-primary" data-close-modal>知道了</button>
    </div>`);

  document.getElementById('modalRoot').querySelectorAll('[data-copy-val]').forEach((b) => {
    b.addEventListener('click', () => copyText(b.dataset.copyVal, '已复制参数'));
  });
}

// ---------------- Immersive Fullscreen Media Lightbox ----------------

function openLightbox(mediaList, startIndex = 0) {
  appState.lightbox = {
    list: mediaList,
    index: Math.max(0, Math.min(startIndex, mediaList.length - 1)),
    zoomed: false,
  };
  renderLightbox();
  const overlay = document.getElementById('lightboxOverlay');
  if (overlay && overlay.requestFullscreen) {
    overlay.requestFullscreen().catch(() => {});
  }
}

function closeLightbox() {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
  appState.lightbox = null;
  const root = document.getElementById('lightboxRoot');
  if (root) root.innerHTML = '';
}

function stepLightbox(delta) {
  if (!appState.lightbox || appState.lightbox.list.length <= 1) return;
  const len = appState.lightbox.list.length;
  appState.lightbox.index = (appState.lightbox.index + delta + len) % len;
  appState.lightbox.zoomed = false;
  renderLightbox();
}

function renderLightbox() {
  const root = document.getElementById('lightboxRoot');
  if (!appState.lightbox) {
    root.innerHTML = '';
    return;
  }
  const { list, index, zoomed } = appState.lightbox;
  const cur = list[index];
  const isVid = isVideoFile(cur.name, cur.mime);
  const hasMulti = list.length > 1;

  root.innerHTML = `
    <div id="lightboxOverlay" class="lightbox-overlay">
      <div class="lightbox-bar">
        <div style="min-width:0;flex:1">
          <div style="font-weight:600;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(cur.name)}</div>
          ${hasMulti ? `<div style="font-size:11.5px;color:#9ca3af">${index + 1} / ${list.length}</div>` : ''}
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          ${!isVid ? `<button class="lightbox-btn" id="lbZoomBtn">${zoomed ? '适应屏幕' : '原图放大'}</button>` : ''}
          ${cur.onLocate ? `<button class="lightbox-btn" id="lbLocateBtn">打开所在位置</button>` : ''}
          ${cur.dlUrl ? `<a class="lightbox-btn" href="${escapeHtml(cur.dlUrl)}" download style="text-decoration:none">无损下载</a>` : ''}
          <button class="lightbox-btn" id="lbCloseBtn">退出全屏 ✕</button>
        </div>
      </div>
      <div class="lightbox-stage">
        ${hasMulti ? `<button class="lightbox-nav prev" id="lbPrevBtn" title="上一个">‹</button>` : ''}
        ${isVid
          ? `<video id="lbVideoEl" class="lightbox-video" src="${escapeHtml(cur.fileUrl)}" controls autoplay playsinline></video>`
          : `<img id="lbImgEl" class="lightbox-img ${zoomed ? 'zoomed' : ''}" src="${escapeHtml(cur.fileUrl)}" alt="${escapeHtml(cur.name)}" />`}
        ${hasMulti ? `<button class="lightbox-nav next" id="lbNextBtn" title="下一个">›</button>` : ''}
      </div>
    </div>`;

  document.getElementById('lbCloseBtn')?.addEventListener('click', closeLightbox);
  document.getElementById('lbPrevBtn')?.addEventListener('click', () => stepLightbox(-1));
  document.getElementById('lbNextBtn')?.addEventListener('click', () => stepLightbox(1));
  document.getElementById('lbZoomBtn')?.addEventListener('click', () => {
    appState.lightbox.zoomed = !appState.lightbox.zoomed;
    renderLightbox();
  });
  document.getElementById('lbImgEl')?.addEventListener('click', () => {
    appState.lightbox.zoomed = !appState.lightbox.zoomed;
    renderLightbox();
  });
  document.getElementById('lbLocateBtn')?.addEventListener('click', () => {
    const fn = cur.onLocate;
    closeLightbox();
    if (fn) fn();
  });
}

// ---------------- Unified Preview & Online Edit Modal (Media + Fullscreen + Office Docs + Locate) ----------------

function renderOfficePreviewHtml(data, activeSheetIdx = 0) {
  if (data.kind === 'docx') {
    if (!data.blocks || data.blocks.length === 0) return `<div class="empty-state">文档内容为空</div>`;
    return `<div class="doc-reader">${data.blocks
      .map((b) => {
        if (b.type === 'heading') return `<h4>${escapeHtml(b.text)}</h4>`;
        if (b.type === 'table') {
          return `<div class="doc-table-wrap"><table class="doc-table">${b.rows
            .map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`)
            .join('')}</table></div>`;
        }
        return `<p>${escapeHtml(b.text)}</p>`;
      })
      .join('')}</div>`;
  }
  if (data.kind === 'xlsx') {
    const sheets = data.sheets || [];
    if (sheets.length === 0) return `<div class="empty-state">表格内容为空</div>`;
    const cur = sheets[activeSheetIdx] || sheets[0];
    const tabs = sheets.length > 1
      ? `<div class="seg-pills" style="margin-bottom:10px">${sheets
          .map((s, idx) => `<button class="seg-pill ${idx === activeSheetIdx ? 'active' : ''}" data-sheet-idx="${idx}" type="button">${escapeHtml(s.name)}</button>`)
          .join('')}</div>`
      : '';
    const table = (cur.rows || []).length > 0
      ? `<div class="doc-table-wrap"><table class="doc-table">${cur.rows
          .map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`)
          .join('')}</table></div>`
      : `<div class="empty-state">该工作表为空</div>`;
    return `${tabs}<div class="doc-reader" style="padding:12px">${table}</div>`;
  }
  if (data.kind === 'pptx') {
    const slides = data.slides || [];
    if (slides.length === 0) return `<div class="empty-state">演示文稿中未检测到文本内容</div>`;
    return `<div class="doc-reader">${slides
      .map(
        (s) => `
        <div class="slide-card">
          <div class="slide-badge">第 ${s.index} 页幻灯片</div>
          ${(s.lines || []).length > 0 ? s.lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('') : `<div style="color:var(--text-muted);font-size:12.5px">（纯图片或空页面）</div>`}
        </div>`
      )
      .join('')}</div>`;
  }
  return `<div class="empty-state">无法渲染该文档</div>`;
}

async function openPreviewAndEditModal(target, rootId, item, allowWrite, siblingList = []) {
  const qs = new URLSearchParams({ root: rootId, path: item.path, token: target.token });
  const fileUrl = `${target.baseUrl}/api/v1/fs/download?${qs.toString()}`;
  const isSelf = Boolean(target.isSelf);
  const dlUrl = isSelf ? '' : `${fileUrl}&download=1`;
  const docPreviewUrl = `${target.baseUrl}/api/v1/fs/preview-doc?${qs.toString()}`;
  const pushDest = isSelf ? getSelectedPushTarget() : null;

  // Build sibling media gallery for Next/Prev inside fullscreen lightbox
  const mediaSiblings = (siblingList || [])
    .filter((s) => !s.isDir && (isImageFile(s.name, s.mime) || isVideoFile(s.name, s.mime)))
    .map((s) => {
      const sqs = new URLSearchParams({ root: rootId, path: s.path, token: target.token });
      const u = `${target.baseUrl}/api/v1/fs/download?${sqs.toString()}`;
      return {
        name: s.name,
        mime: s.mime,
        fileUrl: u,
        dlUrl: isSelf ? '' : `${u}&download=1`,
        onLocate: () =>
          openLocationForItem({
            isLocal: isSelf,
            target,
            rootId,
            relPath: s.path,
          }),
      };
    });

  const startIdx = Math.max(0, mediaSiblings.findIndex((m) => m.fileUrl === fileUrl));

  openUnifiedPreviewModal({
    name: item.name,
    mime: item.mime,
    size: item.size,
    subtitle: `${formatBytes(item.size)} · ${target.deviceName}`,
    fileUrl,
    dlUrl,
    docPreviewUrl,
    allowWrite,
    target,
    rootId,
    itemPath: item.path,
    mediaGallery: mediaSiblings.length > 0 ? mediaSiblings : null,
    mediaStartIdx: startIdx,
    isLocalAndroid: Boolean(isSelf && appState.local?.self?.platform === 'android'),
    pushDest,
    onPushToPeer: isSelf ? () => pushLocalPathsToPeer(rootId, [item.path], pushDest) : null,
    onLocate: () =>
      openLocationForItem({
        isLocal: isSelf,
        target,
        rootId,
        relPath: item.path,
      }),
  });
}

async function openUnifiedPreviewModal({
  name,
  mime,
  size = 0,
  subtitle = '',
  fileUrl = '',
  dlUrl = '',
  docPreviewUrl = '',
  allowWrite = false,
  target = null,
  rootId = '',
  itemPath = '',
  mediaGallery = null,
  mediaStartIdx = 0,
  localFileObj = null,
  isLocalAndroid = false,
  transferId = '',
  savedPath = '',
  pushDest = null,
  onPushToPeer = null,
  onLocate = null,
}) {
  const isImage = isImageFile(name, mime);
  const isVideo = isVideoFile(name, mime);
  const isAudio = isAudioFile(name, mime);
  const isPdf = getExt(name) === '.pdf' || mime === 'application/pdf';
  const isOffice = isOfficeDoc(name);
  const isText = isTextEditable(name, mime, size);

  let contentHtml = '';
  if (isImage) {
    contentHtml = `<img id="previewImgEl" class="preview-media" src="${escapeHtml(fileUrl)}" alt="${escapeHtml(name)}" style="cursor:zoom-in" title="点击进入全屏查看" />`;
  } else if (isVideo) {
    contentHtml = `<video id="previewVideoEl" class="preview-media" src="${escapeHtml(fileUrl)}" controls playsinline preload="metadata"></video>`;
  } else if (isAudio) {
    contentHtml = `<audio src="${escapeHtml(fileUrl)}" controls style="width:100%"></audio>`;
  } else if (isPdf) {
    contentHtml = appState.local?.self?.platform === 'android'
      ? `<div class="empty-state">
          <div class="dropzone-icon">${fileIconSvg(name, mime)}</div>
          <div style="font-weight:600;color:var(--text)">${escapeHtml(name)}</div>
          <div style="font-size:12.5px">手机端建议点击下方“用系统应用打开”或“无损下载”获得流畅的 PDF 缩放阅读体验</div>
        </div>`
      : `<iframe src="${escapeHtml(fileUrl)}" style="width:100%;height:62vh;border:1px solid var(--border);border-radius:10px;background:#fff"></iframe>`;
  } else if (isOffice) {
    contentHtml = `<div id="officeDocContainer" class="empty-state">正在离线解析文档内容（无需联网）...</div>`;
  } else if (isText) {
    contentHtml = `<textarea id="remoteTextEditor" class="code-editor" ${allowWrite && target ? '' : 'readonly'}>正在加载文本内容...</textarea>`;
  } else {
    contentHtml = `
      <div class="empty-state">
        <div class="dropzone-icon">${fileIconSvg(name, mime)}</div>
        <div style="font-weight:600;color:var(--text)">${escapeHtml(name)}</div>
        <div style="font-size:12.5px">${escapeHtml(subtitle)}</div>
        <div style="font-size:12.5px">此文件类型建议点击下方按钮无损下载或打开所在位置</div>
      </div>`;
  }

  openModal(
    `
    <div class="modal-head">
      <div style="min-width:0">
        <div class="card-title" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(name)}</div>
        <div class="card-subtitle">${escapeHtml(subtitle || formatBytes(size))}</div>
      </div>
      <button class="icon-btn" data-close-modal>✕</button>
    </div>
    <div class="modal-body">
      ${contentHtml}
      <div id="previewHashBox" style="font-size:12px;color:var(--text-secondary);font-family:var(--font-mono);word-break:break-all"></div>
    </div>
    <div class="modal-foot" style="flex-wrap:wrap">
      ${isImage || isVideo ? `<button class="btn btn-accent btn-sm" id="btnEnterFullscreen">全屏${isVideo ? '播放' : '查看'}</button>` : ''}
      ${onPushToPeer ? `<button class="btn btn-accent btn-sm" id="btnPreviewPushPeer">${pushDest ? `上传发送到「${escapeHtml(pushDest.deviceName)}」` : '发送到配对设备'}</button>` : ''}
      ${onLocate ? `<button class="btn btn-secondary btn-sm" id="btnPreviewLocate">打开文件所在位置</button>` : ''}
      ${isLocalAndroid && (transferId || savedPath || (rootId && itemPath)) ? `<button class="btn btn-secondary btn-sm" id="btnAndroidSystemOpen">用系统应用打开</button>` : ''}
      ${target && itemPath ? `<button class="btn btn-secondary btn-sm" id="btnVerifyRemoteHash">校验 SHA-256</button>` : ''}
      ${dlUrl ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(dlUrl)}" download="${escapeHtml(name)}" style="text-decoration:none">无损下载</a>` : ''}
      ${isText && allowWrite && target ? `<button class="btn btn-accent btn-sm" id="btnSaveRemoteText">保存修改到对方设备</button>` : ''}
      <button class="btn btn-primary btn-sm" data-close-modal>关闭</button>
    </div>`,
    isImage || isVideo || isPdf || isOffice || isText
  );

  // Fullscreen launch for Image & Video
  const launchFullscreen = () => {
    if (isVideo) {
      const vid = document.getElementById('previewVideoEl');
      if (vid) {
        if (vid.requestFullscreen) {
          vid.requestFullscreen().catch(() => {
            openLightbox(mediaGallery || [{ name, mime, fileUrl, dlUrl, onLocate }], mediaStartIdx);
          });
          return;
        }
        if (vid.webkitEnterFullscreen) {
          vid.webkitEnterFullscreen();
          return;
        }
      }
    }
    const gallery = mediaGallery || [{ name, mime, fileUrl, dlUrl, onLocate }];
    closeModal();
    openLightbox(gallery, mediaStartIdx);
  };

  document.getElementById('btnEnterFullscreen')?.addEventListener('click', launchFullscreen);
  document.getElementById('previewImgEl')?.addEventListener('click', launchFullscreen);

  document.getElementById('btnPreviewLocate')?.addEventListener('click', () => {
    if (onLocate) onLocate();
  });

  document.getElementById('btnPreviewPushPeer')?.addEventListener('click', async () => {
    if (onPushToPeer) {
      await onPushToPeer();
      closeModal();
    }
  });

  document.getElementById('btnAndroidSystemOpen')?.addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/v1/local/system/open-folder', {
        method: 'POST',
        body: JSON.stringify({ path: savedPath, transferId, rootId, relPath: itemPath, openFile: true }),
      });
      if (!res.ok) showToast('手机上未找到可打开此类型的系统应用', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Offline Office document preview
  if (isOffice) {
    const box = document.getElementById('officeDocContainer');
    if (docPreviewUrl) {
      try {
        const data = await apiJson(docPreviewUrl, target ? { headers: { Authorization: `Bearer ${target.token}` } } : {});
        const renderWithSheet = (sheetIdx = 0) => {
          if (!box) return;
          box.className = '';
          box.innerHTML = renderOfficePreviewHtml(data, sheetIdx);
          box.querySelectorAll('[data-sheet-idx]').forEach((b) => {
            b.addEventListener('click', () => renderWithSheet(Number(b.dataset.sheetIdx)));
          });
        };
        renderWithSheet(0);
      } catch (err) {
        if (box) box.innerHTML = `<div class="empty-state" style="color:var(--danger)">${escapeHtml(err.message)}</div>`;
      }
    } else if (box) {
      box.innerHTML = `<div class="empty-state">请待传输完成后再在线解析预览文档</div>`;
    }
  }

  // Inline text read & save
  if (isText) {
    try {
      const txt = localFileObj ? await localFileObj.text() : await (await fetch(fileUrl)).text();
      const ed = document.getElementById('remoteTextEditor');
      if (ed) ed.value = txt;
    } catch (err) {
      showToast(`读取文件失败: ${err.message}`, 'error');
    }

    document.getElementById('btnSaveRemoteText')?.addEventListener('click', async () => {
      const ed = document.getElementById('remoteTextEditor');
      if (!ed || !target) return;
      try {
        const bytes = new TextEncoder().encode(ed.value);
        const blob = new Blob([bytes], { type: 'application/octet-stream' });
        const sha = await sha256File(blob);
        const uqs = new URLSearchParams({
          root: rootId,
          path: itemPath,
          overwrite: '1',
          mtime: String(Date.now()),
          sha256: sha,
        });
        const res = await fetch(`${target.baseUrl}/api/v1/fs/upload?${uqs.toString()}`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${target.token}`,
            'Content-Type': 'application/octet-stream',
          },
          body: blob,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '保存失败');
        showToast('已无损保存并校验修改', 'success');
        await loadRemoteFileList();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  document.getElementById('btnVerifyRemoteHash')?.addEventListener('click', async () => {
    const box = document.getElementById('previewHashBox');
    box.textContent = '正在对方设备上流式计算 SHA-256...';
    try {
      const st = await apiJson(
        `${target.baseUrl}/api/v1/fs/stat?root=${encodeURIComponent(rootId)}&path=${encodeURIComponent(itemPath)}&hash=1`,
        { headers: { Authorization: `Bearer ${target.token}` } }
      );
      box.textContent = `SHA-256: ${st.sha256}`;
    } catch (err) {
      box.textContent = `校验失败：${err.message}`;
    }
  });
}

// ---------------- Installed Apps Visual Picker Modal (Android Local Send + PC Remote Pull) ----------------

async function openInstalledAppsModal({ mode = 'transfer', targetPeer = null, chatId = '' }) {
  const isPull = mode === 'pull-receive' || mode === 'pull-chat';
  const titleText =
    mode === 'chat'
      ? '选择已安装应用 · 发送到传输助手'
      : mode === 'pull-chat'
        ? `从「${targetPeer?.deviceName || '手机'}」提取应用到传输助手`
        : mode === 'pull-receive'
          ? `从「${targetPeer?.deviceName || '手机'}」提取已安装应用`
          : `选择已安装应用 · 发送给「${targetPeer?.deviceName || '已配对设备'}」`;
  const subtitleText = isPull
    ? '支持原样无损提取单 APK 或 Split-APK（.apks）安装包，不压缩'
    : '多选手机已安装应用直接无损发送，含真实应用图标与准确大小（Split-APK 自动打包为 .apks）';

  const state = {
    apps: [],
    loading: true,
    permissionLimited: false,
    error: '',
    includeSystem: false,
    search: '',
    sortBy: 'recent', // recent | size | name
    selected: new Set(),
    sending: false,
  };

  const getFiltered = () => {
    let arr = state.apps.slice();
    if (state.search.trim()) {
      const q = state.search.trim().toLowerCase();
      arr = arr.filter((a) => a.name.toLowerCase().includes(q) || a.packageName.toLowerCase().includes(q));
    }
    arr.sort((a, b) => {
      if (state.sortBy === 'size') return (b.size || 0) - (a.size || 0);
      if (state.sortBy === 'name') return a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base' });
      return (b.lastUpdateTime || 0) - (a.lastUpdateTime || 0);
    });
    return arr;
  };

  const iconUrlFor = (pkg) =>
    isPull
      ? `${targetPeer.baseUrl}/api/v1/apps/icon?pkg=${encodeURIComponent(pkg)}&token=${encodeURIComponent(targetPeer.token)}`
      : `/api/v1/local/apps/icon?pkg=${encodeURIComponent(pkg)}`;

  const renderModal = () => {
    const list = getFiltered();
    const selList = state.apps.filter((a) => state.selected.has(a.packageName));
    const selBytes = selList.reduce((acc, a) => acc + (Number(a.size) || 0), 0);
    const submitLabel = state.sending
      ? '正在无损传输...'
      : isPull
        ? `提取所选 (${selList.length})`
        : `无损发送 (${selList.length})`;

    let gridHtml = '';
    if (state.loading) {
      gridHtml = `<div class="empty-state">正在读取已安装应用列表与图标...</div>`;
    } else if (state.error) {
      gridHtml = `<div class="empty-state" style="color:var(--danger)">${escapeHtml(state.error)}</div>`;
    } else if (list.length === 0) {
      gridHtml = `<div class="empty-state">${state.search ? '没有匹配的已安装应用' : '未读取到已安装应用（请确认手机端已更新至 v1.6.0）'}</div>`;
    } else {
      gridHtml = `
        <div class="app-picker-grid">
          ${list
            .map((a) => {
              const checked = state.selected.has(a.packageName);
              return `
              <div class="app-tile ${checked ? 'selected' : ''}" data-app-pkg="${escapeHtml(a.packageName)}" title="${escapeHtml(`${a.name} (${a.packageName}) ${a.versionName ? 'v' + a.versionName : ''}`)}">
                <span class="app-tile-check">${checked ? '✓' : ''}</span>
                <img class="app-tile-icon" src="${escapeHtml(iconUrlFor(a.packageName))}" loading="lazy" alt="" onerror="this.style.opacity='0.25'" />
                <div class="app-tile-name">${escapeHtml(a.name)}</div>
                <div class="app-tile-size">
                  <span>${formatBytes(a.size)}</span>
                  ${a.isSplit ? `<span class="app-split-tag">Split</span>` : ''}
                </div>
              </div>`;
            })
            .join('')}
        </div>`;
    }

    openModal(
      `
      <div class="modal-head">
        <div style="min-width:0">
          <div class="card-title">${escapeHtml(titleText)}</div>
          <div class="card-subtitle">${escapeHtml(subtitleText)}</div>
        </div>
        <button class="icon-btn" data-close-modal>✕</button>
      </div>
      <div class="modal-body" id="appPickerModalBody">
        ${state.permissionLimited && !state.loading
          ? `<div class="perm-warn-banner" style="margin-bottom:10px">
              <div>
                <strong>系统限制了「读取应用列表」权限</strong>：${isPull ? '请在手机端授予轻传「获取应用列表」权限后重试。' : '当前手机系统仅返回本应用，点击右侧一键请求权限或在系统权限管理中开启「获取应用列表」即可读取全部已安装应用。'}
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                ${!isPull ? `<button class="btn btn-primary btn-sm" id="appPickerReqPermBtn">一键请求权限</button>` : ''}
                ${!isPull ? `<button class="btn btn-secondary btn-sm" id="appPickerOpenSysPermBtn">打开权限设置</button>` : ''}
                <button class="btn btn-secondary btn-sm" id="appPickerReloadBtn">刷新列表</button>
              </div>
            </div>`
          : ''}
        <div class="app-picker-controls">
          <input id="appPickerSearch" class="input" placeholder="搜索应用名称或包名..." value="${escapeHtml(state.search)}" style="flex:1;min-width:150px;padding:6px 10px;font-size:13px" />
          <select id="appPickerSort" class="select" style="width:auto;padding:6px 8px;font-size:12.5px">
            <option value="recent" ${state.sortBy === 'recent' ? 'selected' : ''}>最近更新</option>
            <option value="size" ${state.sortBy === 'size' ? 'selected' : ''}>体积最大</option>
            <option value="name" ${state.sortBy === 'name' ? 'selected' : ''}>按名称</option>
          </select>
          <button class="btn ${state.includeSystem ? 'btn-accent' : 'btn-secondary'} btn-sm" id="appPickerToggleSys">${state.includeSystem ? '含系统应用' : '仅用户应用'} (${state.apps.length})</button>
          <button class="btn btn-secondary btn-sm" id="appPickerSelAll">全选</button>
          <button class="btn btn-secondary btn-sm" id="appPickerInvSel">反选</button>
          ${selList.length > 0 ? `<button class="btn btn-secondary btn-sm" id="appPickerClearSel">清空</button>` : ''}
        </div>
        ${gridHtml}
      </div>
      <div class="modal-foot" style="justify-content:space-between;flex-wrap:wrap">
        <div style="font-size:12.5px;color:var(--text-secondary)">
          ${selList.length > 0 ? `已选 <strong>${selList.length}</strong> 个应用 · 共 <strong>${formatBytes(selBytes)}</strong>` : '点击应用图标即可多选'}
        </div>
        <div style="display:flex;gap:8px">
          <button class="btn btn-secondary btn-sm" data-close-modal ${state.sending ? 'disabled' : ''}>取消</button>
          <button class="btn btn-primary btn-sm" id="appPickerSendBtn" ${selList.length === 0 || state.sending ? 'disabled' : ''}>${escapeHtml(submitLabel)}</button>
        </div>
      </div>`,
      true
    );

    const searchInp = document.getElementById('appPickerSearch');
    searchInp?.addEventListener('input', (e) => {
      state.search = e.target.value;
      renderModal();
      const again = document.getElementById('appPickerSearch');
      if (again) {
        again.focus();
        again.setSelectionRange(again.value.length, again.value.length);
      }
    });

    document.getElementById('appPickerReqPermBtn')?.addEventListener('click', async () => {
      try {
        await apiJson('/api/v1/local/system/request-app-list-perm', { method: 'POST' });
        showToast('请在弹出的系统窗口中选择“允许”，若未弹窗请点「打开权限设置」', 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    document.getElementById('appPickerOpenSysPermBtn')?.addEventListener('click', () => {
      apiJson('/api/v1/local/system/open-app-settings', { method: 'POST' }).catch(() => {});
      showToast('请在「权限 -> 获取应用列表」中设为允许，返回后自动刷新', 'info');
    });
    document.getElementById('appPickerReloadBtn')?.addEventListener('click', () => fetchApps());

    document.getElementById('appPickerSort')?.addEventListener('change', (e) => {
      state.sortBy = e.target.value;
      renderModal();
    });
    document.getElementById('appPickerToggleSys')?.addEventListener('click', () => {
      state.includeSystem = !state.includeSystem;
      fetchApps();
    });
    document.getElementById('appPickerSelAll')?.addEventListener('click', () => {
      for (const a of list) state.selected.add(a.packageName);
      renderModal();
    });
    document.getElementById('appPickerInvSel')?.addEventListener('click', () => {
      for (const a of list) {
        if (state.selected.has(a.packageName)) state.selected.delete(a.packageName);
        else state.selected.add(a.packageName);
      }
      renderModal();
    });
    document.getElementById('appPickerClearSel')?.addEventListener('click', () => {
      state.selected.clear();
      renderModal();
    });

    document.querySelectorAll('[data-app-pkg]').forEach((tile) => {
      tile.addEventListener('click', () => {
        if (state.sending) return;
        const pkg = tile.dataset.appPkg;
        if (state.selected.has(pkg)) state.selected.delete(pkg);
        else state.selected.add(pkg);
        renderModal();
      });
    });

    document.getElementById('appPickerSendBtn')?.addEventListener('click', async () => {
      const pkgs = [...state.selected];
      if (pkgs.length === 0 || state.sending) return;
      state.sending = true;
      renderModal();
      showToast(`正在无损处理并传输 ${pkgs.length} 个应用，请稍候...`, 'info');
      try {
        if (mode === 'transfer') {
          const res = await apiJson('/api/v1/local/apps/send-to-peer', {
            method: 'POST',
            body: JSON.stringify({
              packages: pkgs,
              targetHost: targetPeer.host,
              targetPort: targetPeer.port,
              targetToken: targetPeer.token,
              targetDeviceId: targetPeer.deviceId,
              targetName: targetPeer.deviceName,
            }),
          });
          closeModal();
          await loadLocalState();
          const failN = (res.failed || []).length;
          showToast(
            failN > 0
              ? `已发送 ${res.sentCount} 个应用到「${targetPeer.deviceName}」，${failN} 个失败`
              : `已无损发送 ${res.sentCount} 个应用到「${targetPeer.deviceName}」`,
            failN > 0 ? 'info' : 'success'
          );
        } else if (mode === 'chat') {
          const res = await apiJson('/api/v1/local/apps/send-to-chat', {
            method: 'POST',
            body: JSON.stringify({
              chatId,
              packages: pkgs,
              targetPeer: buildChatPeerPayload(targetPeer),
            }),
          });
          closeModal();
          await loadChatDialogs(true, true);
          scrollChatToBottom();
          showToast(
            targetPeer && res.syncedCount > 0
              ? `已发送 ${res.sentCount} 个应用到对话并同步至「${targetPeer.deviceName}」`
              : `已导出并保存 ${res.sentCount} 个应用到对话文件夹`,
            'success'
          );
        } else {
          const res = await apiJson('/api/v1/local/apps/pull-from-peer', {
            method: 'POST',
            body: JSON.stringify({
              packages: pkgs,
              sourceHost: targetPeer.host,
              sourcePort: targetPeer.port,
              sourceToken: targetPeer.token,
              sourceDeviceId: targetPeer.deviceId,
              sourceName: targetPeer.deviceName,
              mode: mode === 'pull-chat' ? 'chat' : 'receive',
              chatId,
            }),
          });
          closeModal();
          if (mode === 'pull-chat') {
            await loadChatDialogs(true, true);
            scrollChatToBottom();
            showToast(`已从「${targetPeer.deviceName}」无损提取 ${res.receivedCount} 个应用到当前对话`, 'success');
          } else {
            await loadLocalState();
            showToast(`已从「${targetPeer.deviceName}」无损提取 ${res.receivedCount} 个应用到本机接收目录`, 'success');
          }
        }
      } catch (err) {
        state.sending = false;
        if (err.status === 401 && targetPeer) {
          await invalidateDeadPeerToken(targetPeer);
          closeModal();
          showToast(`与「${targetPeer.deviceName}」配对凭证已失效，请重新配对`, 'error');
        } else {
          renderModal();
          showToast(err.message, 'error');
        }
      }
    });
  };

  const fetchApps = async () => {
    state.loading = true;
    state.error = '';
    renderModal();
    try {
      const qs = state.includeSystem ? '?includeSystem=1' : '';
      const data = isPull
        ? await apiJson(`${targetPeer.baseUrl}/api/v1/apps/list${qs}`, {
            headers: { Authorization: `Bearer ${targetPeer.token}` },
          })
        : await apiJson(`/api/v1/local/apps/list${qs}`);
      state.apps = data.apps || [];
      state.permissionLimited = Boolean(data.permissionLimited) || state.apps.length <= 1;
      state.loading = false;
      renderModal();
    } catch (err) {
      state.loading = false;
      if (err.status === 401 && targetPeer) {
        await invalidateDeadPeerToken(targetPeer);
        closeModal();
        showToast(`与「${targetPeer.deviceName}」配对凭证已失效，请重新配对`, 'error');
        return;
      }
      state.error = err.message;
      renderModal();
    }
  };

  window.__airlinkOnAppListPermResult = () => {
    if (document.getElementById('appPickerModalBody')) {
      fetchApps();
    }
  };
  fetchApps();
}

// ---------------- Android System Share Sheet Quick Dispatch Modal ----------------

let activeShareBatchId = '';

async function checkAndOpenPendingShareModal() {
  if (!appState.isLocalHost) return;
  try {
    const res = await apiJson('/api/v1/local/share/pending');
    const pending = res.pending;
    if (!pending || (!pending.text && !(pending.files || []).length)) return;
    if (pending.batchId === activeShareBatchId && document.getElementById('shareDispatchModalFlag')) return;
    activeShareBatchId = pending.batchId;
    await openPendingShareModal(pending);
  } catch {
    // ignore
  }
}

async function openPendingShareModal(pending) {
  let dialogs = appState.chat.dialogs || [];
  if (dialogs.length === 0) {
    try {
      const ch = await apiJson('/api/v1/local/chats');
      dialogs = ch.dialogs || [];
      appState.chat.dialogs = dialogs;
    } catch {
      dialogs = [];
    }
  }
  const pairedPeers = getPairedPushTargets();
  const files = pending.files || [];
  const totalBytes = files.reduce((a, f) => a + (Number(f.size) || 0), 0);
  let dispatchMode = pairedPeers.length > 0 ? 'peer' : 'chat';
  let chosenPeerId = (pairedPeers.find((p) => p.online) || pairedPeers[0])?.deviceId || '';
  let chosenChatId = dialogs[0]?.id || 'default';
  let sending = false;

  const renderShareModal = () => {
    openModal(
      `
      <div class="modal-head" id="shareDispatchModalFlag">
        <div>
          <div class="card-title">快捷分享到轻传 AirLink</div>
          <div class="card-subtitle">已收到来自系统分享的 ${files.length > 0 ? `${files.length} 个文件（共 ${formatBytes(totalBytes)}）` : ''}${files.length > 0 && pending.text ? ' 与 ' : ''}${pending.text ? '1 段文字' : ''}</div>
        </div>
        <button class="icon-btn" id="btnCloseShareModal">✕</button>
      </div>
      <div class="modal-body">
        ${pending.text ? `<div class="info-box" style="margin-bottom:8px;font-size:13px;white-space:pre-wrap;max-height:90px;overflow:auto">${escapeHtml(pending.text)}</div>` : ''}
        ${files.length > 0
          ? `<div class="share-file-list">
              ${files
                .map(
                  (f) => `
                  <div class="share-file-row">
                    <div class="chat-ext-badge" style="width:36px;height:36px">${escapeHtml(getChatExtLabel(f.name))}</div>
                    <div style="min-width:0;flex:1">
                      <div style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(f.name)}</div>
                      <div style="font-size:11.5px;color:var(--text-muted)">${formatBytes(f.size)}</div>
                    </div>
                  </div>`
                )
                .join('')}
            </div>`
          : ''}

        <div style="margin-top:12px">
          <div class="seg-pills" style="margin-bottom:10px">
            <button class="seg-pill ${dispatchMode === 'peer' ? 'active' : ''}" data-share-mode="peer" type="button">直接发送给设备</button>
            <button class="seg-pill ${dispatchMode === 'chat' ? 'active' : ''}" data-share-mode="chat" type="button">发送到传输助手对话</button>
          </div>
          ${dispatchMode === 'peer'
            ? pairedPeers.length === 0
              ? `<div class="empty-state" style="padding:14px">暂无已配对设备，可切换到「发送到传输助手对话」先保存到本机，或前往配对设备</div>`
              : `<select id="sharePeerSelect" class="select">
                  ${pairedPeers
                    .map(
                      (p) => `<option value="${escapeHtml(p.deviceId)}" ${chosenPeerId === p.deviceId ? 'selected' : ''}>${escapeHtml(p.deviceName)} (${escapeHtml(p.host)} · ${p.online ? '在线' : '离线'})</option>`
                    )
                    .join('')}
                </select>`
            : `<div style="display:flex;flex-direction:column;gap:8px">
                <select id="shareChatSelect" class="select">
                  ${dialogs.map((d) => `<option value="${escapeHtml(d.id)}" ${chosenChatId === d.id ? 'selected' : ''}>对话框：${escapeHtml(d.name)}</option>`).join('')}
                </select>
                ${pairedPeers.length > 0
                  ? `<select id="shareChatSyncPeer" class="select">
                      <option value="">仅保存至本机对话文件夹</option>
                      ${pairedPeers
                        .map((p) => `<option value="${escapeHtml(p.deviceId)}" ${chosenPeerId === p.deviceId ? 'selected' : ''}>同时实时同步给：${escapeHtml(p.deviceName)}${p.online ? ' (在线)' : ' (离线)'}</option>`)
                        .join('')}
                    </select>`
                  : ''}
              </div>`}
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn btn-secondary btn-sm" id="btnCancelShare" ${sending ? 'disabled' : ''}>取消分享</button>
        <button class="btn btn-primary btn-sm" id="btnDispatchShare" ${sending || (dispatchMode === 'peer' && pairedPeers.length === 0) ? 'disabled' : ''}>
          ${sending ? '正在无损发送...' : dispatchMode === 'peer' ? '立即无损发送' : '发送到对话框'}
        </button>
      </div>`,
      true
    );

    const dismiss = async () => {
      activeShareBatchId = '';
      await apiJson('/api/v1/local/share/clear', { method: 'POST' }).catch(() => {});
      closeModal();
    };
    document.getElementById('btnCloseShareModal')?.addEventListener('click', dismiss);
    document.getElementById('btnCancelShare')?.addEventListener('click', dismiss);
    document.querySelectorAll('[data-share-mode]').forEach((b) => {
      b.addEventListener('click', () => {
        dispatchMode = b.dataset.shareMode;
        renderShareModal();
      });
    });
    document.getElementById('sharePeerSelect')?.addEventListener('change', (e) => { chosenPeerId = e.target.value; });
    document.getElementById('shareChatSelect')?.addEventListener('change', (e) => { chosenChatId = e.target.value; });
    document.getElementById('shareChatSyncPeer')?.addEventListener('change', (e) => { chosenPeerId = e.target.value; });

    document.getElementById('btnDispatchShare')?.addEventListener('click', async () => {
      if (sending) return;
      const chosenPeer = pairedPeers.find((p) => p.deviceId === chosenPeerId) || null;
      if (dispatchMode === 'peer' && !chosenPeer) return showToast('请先选择一台已配对设备', 'error');
      sending = true;
      renderShareModal();
      try {
        const res = await apiJson('/api/v1/local/share/dispatch', {
          method: 'POST',
          body: JSON.stringify({
            mode: dispatchMode,
            chatId: chosenChatId,
            targetPeer: buildChatPeerPayload(chosenPeer),
          }),
        });
        activeShareBatchId = '';
        closeModal();
        if (dispatchMode === 'chat') {
          appState.chat.activeChatId = chosenChatId;
          appState.chat.mobileShowThread = true;
          switchTab('chat');
          showToast(`已将 ${res.sentCount} 项分享内容发送至传输助手`, 'success');
        } else {
          await loadLocalState();
          showToast(`已无损发送 ${res.sentCount} 项分享内容至「${chosenPeer.deviceName}」`, 'success');
        }
      } catch (err) {
        sending = false;
        renderShareModal();
        showToast(err.message, 'error');
      }
    });
  };

  renderShareModal();
}

bootstrap();
