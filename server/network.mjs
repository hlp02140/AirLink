import dgram from 'node:dgram';
import http from 'node:http';
import os from 'node:os';
import { APP_VERSION, DEFAULT_HTTP_PORT, DISCOVERY_UDP_PORT, PROTOCOL_VERSION } from './config.mjs';

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return 0;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function intToIpv4(num) {
  return [
    (num >>> 24) & 255,
    (num >>> 16) & 255,
    (num >>> 8) & 255,
    num & 255,
  ].join('.');
}

function computeBroadcast(address, netmask) {
  const ipInt = ipv4ToInt(address);
  const maskInt = ipv4ToInt(netmask);
  return intToIpv4((ipInt | (~maskInt >>> 0)) >>> 0);
}

function guessGateway(address) {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  if (parts[3] === '1') return null;
  return `${parts[0]}.${parts[1]}.${parts[2]}.1`;
}

function classifyInterface(name, address) {
  const lower = name.toLowerCase();
  // Windows Mobile Hotspot creates "Local Area Connection* xx" with 192.168.137.1
  if (address === '192.168.137.1' || lower.includes('wi-fi direct') || lower.includes('local area connection*')) {
    return { kind: 'hotspot-host', label: '本机热点 (Windows 移动热点)', priority: 100 };
  }
  if (address.startsWith('192.168.137.')) {
    return { kind: 'hotspot-client', label: '已连入 Windows 热点', priority: 95 };
  }
  if (address.startsWith('192.168.43.') || address.startsWith('172.20.10.')) {
    return { kind: 'hotspot-client', label: '已连入手机热点', priority: 95 };
  }
  if (
    lower.includes('vmware') ||
    lower.includes('virtualbox') ||
    lower.includes('vethernet') ||
    lower.includes('wsl') ||
    lower.includes('hyper-v') ||
    lower.includes('tailscale') ||
    lower.includes('zerotier') ||
    lower.includes('docker') ||
    lower.includes('loopback') ||
    address.startsWith('169.254.')
  ) {
    return { kind: 'virtual', label: `虚拟网卡 (${name})`, priority: 10 };
  }
  if (lower.includes('wi-fi') || lower.includes('wlan') || lower.includes('wireless')) {
    return { kind: 'wifi', label: `Wi-Fi (${name})`, priority: 85 };
  }
  if (lower.includes('ethernet') || lower.includes('以太网')) {
    return { kind: 'ethernet', label: `有线局域网 (${name})`, priority: 80 };
  }
  return { kind: 'lan', label: name, priority: 60 };
}

export function getNetworkInterfacesInfo() {
  const raw = os.networkInterfaces();
  const list = [];
  for (const [name, addrs] of Object.entries(raw)) {
    if (!addrs) continue;
    for (const info of addrs) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const meta = classifyInterface(name, info.address);
      list.push({
        name,
        address: info.address,
        netmask: info.netmask,
        broadcast: computeBroadcast(info.address, info.netmask),
        gatewayGuess: guessGateway(info.address),
        kind: meta.kind,
        label: meta.label,
        priority: meta.priority,
      });
    }
  }
  list.sort((a, b) => b.priority - a.priority || a.address.localeCompare(b.address));
  return list;
}

export function getPreferredAddress(mode = 'lan') {
  const list = getNetworkInterfacesInfo();
  if (list.length === 0) return '127.0.0.1';
  if (mode === 'hotspot') {
    const hotspot = list.find((i) => i.kind === 'hotspot-host' || i.kind === 'hotspot-client');
    if (hotspot) return hotspot.address;
  }
  const real = list.find((i) => i.kind !== 'virtual');
  return (real || list[0]).address;
}

export function probeHttpPeer(host, port = DEFAULT_HTTP_PORT, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host,
        port,
        path: '/api/v1/info',
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
          if (raw.length > 16384) req.destroy();
        });
        res.on('end', () => {
          try {
            const data = JSON.parse(raw);
            if (data && data.protocol === PROTOCOL_VERSION && data.deviceId) {
              resolve({
                deviceId: data.deviceId,
                deviceName: data.deviceName || host,
                platform: data.platform || 'unknown',
                host,
                port: Number(data.port) || port,
                version: data.version || APP_VERSION,
                allowWrite: Boolean(data.allowWrite),
                mode: data.mode || 'lan',
              });
              return;
            }
          } catch {
            // Ignore non-AirLink services
          }
          resolve(null);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

export class PeerDiscovery {
  constructor(configStore, httpPort, onPeersChanged) {
    this.config = configStore;
    this.httpPort = httpPort;
    this.onPeersChanged = onPeersChanged;
    this.peers = new Map(); // deviceId -> { deviceId, deviceName, platform, host, port, allowWrite, mode, lastSeenAt, via }
    this.socket = null;
    this.timer = null;
    this.pruneTimer = null;
  }

  start() {
    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    this.socket.on('error', () => {
      // If UDP discovery port is blocked/busy, HTTP probe & QR connect still work cleanly.
      try {
        this.socket.close();
      } catch {
        // ignore
      }
      this.socket = null;
    });

    this.socket.on('message', (msg, rinfo) => {
      this._handleMessage(msg, rinfo);
    });

    this.socket.bind(DISCOVERY_UDP_PORT, () => {
      try {
        this.socket.setBroadcast(true);
      } catch {
        // ignore
      }
      this.broadcast('discover');
      this.broadcast('announce');
    });

    this.timer = setInterval(() => {
      this.broadcast('announce');
    }, 3000);

    this.pruneTimer = setInterval(() => {
      this._pruneStalePeers();
    }, 5000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // ignore
      }
      this.socket = null;
    }
  }

  _buildBeacon(type) {
    return Buffer.from(
      JSON.stringify({
        protocol: PROTOCOL_VERSION,
        type,
        deviceId: this.config.state.deviceId,
        deviceName: this.config.state.deviceName,
        platform: this.config.state.platform,
        port: this.httpPort,
        version: APP_VERSION,
        allowWrite: this.config.state.allowWrite,
        mode: this.config.state.mode,
      }),
      'utf8'
    );
  }

  broadcast(type = 'announce') {
    if (!this.socket) return;
    const payload = this._buildBeacon(type);
    const targets = new Set(['255.255.255.255']);
    for (const iface of getNetworkInterfacesInfo()) {
      if (iface.kind !== 'virtual' && iface.broadcast) {
        targets.add(iface.broadcast);
      }
    }
    for (const target of targets) {
      try {
        this.socket.send(payload, 0, payload.length, DISCOVERY_UDP_PORT, target);
      } catch {
        // Ignore transient per-interface send errors
      }
    }
  }

  _handleMessage(buf, rinfo) {
    let data;
    try {
      data = JSON.parse(buf.toString('utf8'));
    } catch {
      return;
    }
    if (!data || data.protocol !== PROTOCOL_VERSION || !data.deviceId) return;
    if (data.deviceId === this.config.state.deviceId) return;

    this.upsertPeer({
      deviceId: data.deviceId,
      deviceName: data.deviceName || rinfo.address,
      platform: data.platform || 'unknown',
      host: rinfo.address,
      port: Number(data.port) || DEFAULT_HTTP_PORT,
      version: data.version || APP_VERSION,
      allowWrite: Boolean(data.allowWrite),
      mode: data.mode || 'lan',
      via: 'udp',
    });

    if (data.type === 'discover' && this.socket) {
      const reply = this._buildBeacon('announce');
      try {
        this.socket.send(reply, 0, reply.length, rinfo.port || DISCOVERY_UDP_PORT, rinfo.address);
      } catch {
        // ignore
      }
    }
  }

  upsertPeer(peer) {
    if (!peer || !peer.deviceId || peer.deviceId === this.config.state.deviceId) return null;
    const prev = this.peers.get(peer.deviceId);
    const next = {
      deviceId: peer.deviceId,
      deviceName: peer.deviceName,
      platform: peer.platform || 'unknown',
      host: peer.host,
      port: Number(peer.port) || DEFAULT_HTTP_PORT,
      version: peer.version || APP_VERSION,
      allowWrite: Boolean(peer.allowWrite),
      mode: peer.mode || 'lan',
      via: peer.via || 'manual',
      lastSeenAt: Date.now(),
    };
    this.peers.set(peer.deviceId, next);

    // Keep trusted peer's latest IP/port fresh when device reconnects on a new LAN/hotspot IP
    const trusted = this.config.state.trustedPeers[peer.deviceId];
    if (trusted && (trusted.host !== next.host || trusted.port !== next.port || trusted.deviceName !== next.deviceName)) {
      trusted.host = next.host;
      trusted.port = next.port;
      trusted.deviceName = next.deviceName;
      trusted.updatedAt = Date.now();
      this.config.save();
    }

    const changed =
      !prev ||
      prev.host !== next.host ||
      prev.port !== next.port ||
      prev.deviceName !== next.deviceName ||
      prev.allowWrite !== next.allowWrite ||
      prev.mode !== next.mode;
    if (changed && this.onPeersChanged) {
      this.onPeersChanged(this.listPeers());
    }
    return next;
  }

  _pruneStalePeers() {
    const now = Date.now();
    let changed = false;
    for (const [id, peer] of this.peers.entries()) {
      // Manual/probed peers stick around longer than UDP beacons
      const ttl = peer.via === 'udp' ? 15_000 : 120_000;
      if (now - peer.lastSeenAt > ttl) {
        this.peers.delete(id);
        changed = true;
      }
    }
    if (changed && this.onPeersChanged) {
      this.onPeersChanged(this.listPeers());
    }
  }

  async triggerActiveDiscovery() {
    this.broadcast('discover');
    this.broadcast('announce');

    // Also probe likely hotspot gateways (e.g. 192.168.43.1, 192.168.137.1) and known trusted peers
    const probeTargets = new Map();
    for (const iface of getNetworkInterfacesInfo()) {
      if (iface.kind !== 'virtual' && iface.gatewayGuess) {
        probeTargets.set(`${iface.gatewayGuess}:${DEFAULT_HTTP_PORT}`, {
          host: iface.gatewayGuess,
          port: DEFAULT_HTTP_PORT,
        });
      }
    }
    for (const tp of Object.values(this.config.state.trustedPeers)) {
      if (tp.host) {
        probeTargets.set(`${tp.host}:${tp.port || DEFAULT_HTTP_PORT}`, {
          host: tp.host,
          port: tp.port || DEFAULT_HTTP_PORT,
        });
      }
    }

    const results = await Promise.all(
      [...probeTargets.values()].map((t) => probeHttpPeer(t.host, t.port, 1200))
    );
    for (const found of results) {
      if (found && found.deviceId !== this.config.state.deviceId) {
        this.upsertPeer({ ...found, via: 'probe' });
      }
    }
    return this.listPeers();
  }

  async probeSingle(host, port = DEFAULT_HTTP_PORT) {
    const found = await probeHttpPeer(host, port, 2500);
    if (!found) return null;
    if (found.deviceId === this.config.state.deviceId) {
      throw new Error('不能连接本机自己');
    }
    return this.upsertPeer({ ...found, via: 'manual' });
  }

  forgetPeer(deviceId) {
    const deleted = this.peers.delete(deviceId);
    if (deleted && this.onPeersChanged) {
      this.onPeersChanged(this.listPeers());
    }
    return deleted;
  }

  listPeers() {
    return [...this.peers.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }
}
