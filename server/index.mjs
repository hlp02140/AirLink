import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HTTP_PORT, PeerConfigStore } from './config.mjs';
import { createPeerHttpServer } from './http-server.mjs';
import { PeerDiscovery, getPreferredAddress } from './network.mjs';

const __dirname = typeof import.meta !== 'undefined' && import.meta.url
  ? path.dirname(fileURLToPath(import.meta.url))
  : process.cwd();
const WEB_DIR = path.resolve(__dirname, '../web');

function parseArgs(argv) {
  const args = { port: DEFAULT_HTTP_PORT, name: '', dataDir: '', open: false, strictPort: false };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]) || DEFAULT_HTTP_PORT;
      args.strictPort = true;
    } else if (cur === '--name' && argv[i + 1]) {
      args.name = argv[++i];
    } else if (cur === '--data-dir' && argv[i + 1]) {
      args.dataDir = argv[++i];
    } else if (cur === '--open') {
      args.open = true;
    }
  }
  return args;
}

function openDesktopAppWindow(url) {
  if (process.platform !== 'win32') return;
  const edgePaths = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ];
  const browser = edgePaths.find((p) => fs.existsSync(p));
  if (browser) {
    const child = spawn(browser, [`--app=${url}`, '--window-size=1180,780'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return;
  }
  const fallback = spawn('cmd.exe', ['/c', 'start', '', url], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  fallback.unref();
}

export async function startPeerNode(options = {}) {
  const configStore = new PeerConfigStore({
    dataDir: options.dataDir,
    deviceName: options.name,
  });

  let listenPort = options.port || DEFAULT_HTTP_PORT;
  let emitRef = () => {};

  const discovery = new PeerDiscovery(configStore, listenPort, (peers) => {
    emitRef('peers_updated', peers);
  });

  const startOnPort = (port) =>
    new Promise((resolve, reject) => {
      discovery.httpPort = port;
      const { server, emitEvent } = createPeerHttpServer({
        configStore,
        discovery,
        webDir: options.webDir || WEB_DIR,
        embeddedWebAssets: options.embeddedWebAssets || null,
        httpPort: port,
      });
      emitRef = emitEvent;

      server.once('error', (err) => {
        reject(err);
      });
      server.listen(port, '0.0.0.0', () => {
        resolve({ server, emitEvent, port });
      });
    });

  let bound;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      bound = await startOnPort(listenPort);
      break;
    } catch (err) {
      if (err.code === 'EADDRINUSE' && !options.strictPort) {
        listenPort += 1;
        continue;
      }
      throw err;
    }
  }

  discovery.start();

  const localUrl = `http://127.0.0.1:${bound.port}`;
  const lanIp = getPreferredAddress(configStore.state.mode);
  const lanUrl = `http://${lanIp}:${bound.port}`;

  return {
    port: bound.port,
    localUrl,
    lanUrl,
    configStore,
    discovery,
    server: bound.server,
    async close() {
      discovery.stop();
      bound.server.closeAllConnections?.();
      await new Promise((resolve) => bound.server.close(() => resolve()));
    },
  };
}

// Run directly if invoked via CLI (skip when imported by SEA wrapper or test suite)
const isDirectRun =
  !globalThis.__AIRLINK_SEA_ENTRY__ &&
  process.argv[1] &&
  typeof import.meta !== 'undefined' &&
  import.meta.url &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2));
  startPeerNode(args)
    .then((node) => {
      console.log('');
      console.log('  ┌──────────────────────────────────────────────────────┐');
      console.log(`  │  轻传 AirLink 已启动  (${node.configStore.state.deviceName})`);
      console.log(`  │  本机界面:  ${node.localUrl}`);
      console.log(`  │  局域网地址: ${node.lanUrl}`);
      console.log(`  │  6位配对码: ${node.configStore.currentPin}`);
      console.log(`  │  接收目录:  ${node.configStore.state.receiveDir}`);
      console.log('  └──────────────────────────────────────────────────────┘');
      console.log('');
      if (args.open) {
        openDesktopAppWindow(node.localUrl);
      }
      const shutdown = async () => {
        await node.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('轻传启动失败:', err.message);
      process.exit(1);
    });
}
