import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateAllIcons } from './generate-icons.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BUILD_DIR = path.join(ROOT, '.build-win');
const DIST_WIN = path.join(ROOT, 'dist', 'AirLink-Windows');
const ICO_PATH = path.join(ROOT, 'windows', 'airlink.ico');

// ---------------- 1. Pure-Node PNG-in-ICO Generator (crisp minimalist AirLink logo) ----------------

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbaToPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function renderLogoPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const s = size;
  const pad = s * 0.06;
  const r = s * 0.23; // rounded square corner radius
  const stroke = s * 0.085;
  const halfStroke = stroke * 0.5;

  // Coordinates normalized in [0, 1] matching SVG logo
  const p = (v) => v * s;

  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const cx = x + 0.5;
      const cy = y + 0.5;

      // Signed distance to rounded rectangle
      const bx = s * 0.5 - pad - r;
      const by = s * 0.5 - pad - r;
      const qx = Math.abs(cx - s * 0.5) - bx;
      const qy = Math.abs(cy - s * 0.5) - by;
      const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;

      const bgAlpha = Math.max(0, Math.min(1, 0.5 - sdf));
      if (bgAlpha <= 0) continue;

      // Subtle vertical obsidian gradient (#172033 -> #0f172a)
      const gradT = y / s;
      let R = 23 * (1 - gradT) + 15 * gradT;
      let G = 32 * (1 - gradT) + 23 * gradT;
      let B = 51 * (1 - gradT) + 42 * gradT;

      // Secondary subtle arrow (bottom-left L shape)
      const dSub = Math.min(
        distToSegment(cx, cy, p(0.30), p(0.35), p(0.30), p(0.70)),
        distToSegment(cx, cy, p(0.30), p(0.70), p(0.65), p(0.70))
      );
      const subCov = Math.max(0, Math.min(1, halfStroke * 0.85 + 0.6 - dSub)) * 0.36;
      R = R * (1 - subCov) + 255 * subCov;
      G = G * (1 - subCov) + 255 * subCov;
      B = B * (1 - subCov) + 255 * subCov;

      // Primary crisp white arrow: (0.30, 0.70) -> (0.70, 0.30) + head (0.40,0.30)-(0.70,0.30)-(0.70,0.60)
      const dMain = Math.min(
        distToSegment(cx, cy, p(0.30), p(0.70), p(0.70), p(0.30)),
        distToSegment(cx, cy, p(0.41), p(0.30), p(0.70), p(0.30)),
        distToSegment(cx, cy, p(0.70), p(0.30), p(0.70), p(0.59))
      );
      const mainCov = Math.max(0, Math.min(1, halfStroke + 0.6 - dMain));
      R = R * (1 - mainCov) + 255 * mainCov;
      G = G * (1 - mainCov) + 255 * mainCov;
      B = B * (1 - mainCov) + 255 * mainCov;

      const idx = (y * s + x) * 4;
      rgba[idx] = Math.round(R);
      rgba[idx + 1] = Math.round(G);
      rgba[idx + 2] = Math.round(B);
      rgba[idx + 3] = Math.round(bgAlpha * 255);
    }
  }
  return encodeRgbaToPng(s, s, rgba);
}

function generateIcoFile(outPath) {
  const sizes = [256, 64, 48, 32, 16];
  const pngs = sizes.map((sz) => ({ size: sz, data: renderLogoPng(sz) }));
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(sizes.length, 4);

  let offset = header.length;
  pngs.forEach((img, idx) => {
    const pos = 6 + idx * 16;
    header[pos] = img.size >= 256 ? 0 : img.size;
    header[pos + 1] = img.size >= 256 ? 0 : img.size;
    header[pos + 2] = 0;
    header[pos + 3] = 0;
    header.writeUInt16LE(1, pos + 4);
    header.writeUInt16LE(32, pos + 6);
    header.writeUInt32LE(img.data.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += img.data.length;
  });

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, Buffer.concat([header, ...pngs.map((p) => p.data)]));
  console.log(`[1/5] Generated multi-res Windows icon -> ${outPath}`);
}

// Clear PE Authenticode certificate table so postject injection leaves a clean unsigned PE
function stripPeSignature(exePath) {
  const buf = fs.readFileSync(exePath);
  const peOffset = buf.readUInt32LE(0x3c);
  const magic = buf.readUInt16LE(peOffset + 24);
  const isPe32Plus = magic === 0x20b;
  const certEntryOffset = peOffset + 24 + (isPe32Plus ? 144 : 128);
  const certRva = buf.readUInt32LE(certEntryOffset);
  const certSize = buf.readUInt32LE(certEntryOffset + 4);
  if (certRva > 0 && certSize > 0) {
    buf.writeUInt32LE(0, certEntryOffset);
    buf.writeUInt32LE(0, certEntryOffset + 4);
    // Truncate trailing signature blob if it sits at EOF
    const finalBuf = certRva + certSize === buf.length ? buf.subarray(0, certRva) : buf;
    fs.writeFileSync(exePath, finalBuf);
  }
}

function runCmd(cmd, args, cwd = ROOT) {
  execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: true });
}

function main() {
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  fs.mkdirSync(DIST_WIN, { recursive: true });

  // 1. Generate all Windows ICO, Web favicons/manifest, and Android mipmap icons
  generateAllIcons();

  // 2. Generate SEA entry embedding all web/ assets as base64
  console.log('[2/5] Embedding web UI assets & generating SEA entry...');
  const webDir = path.join(ROOT, 'web');
  const assetEntries = [];
  for (const entry of fs.readdirSync(webDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const b64 = fs.readFileSync(path.join(webDir, entry.name)).toString('base64');
    assetEntries.push(`  [${JSON.stringify(entry.name)}, Buffer.from(${JSON.stringify(b64)}, 'base64')]`);
  }

  const seaEntryPath = path.join(BUILD_DIR, 'sea-entry.mjs');
  fs.writeFileSync(
    seaEntryPath,
    `globalThis.__AIRLINK_SEA_ENTRY__ = true;
import { startPeerNode } from '../server/index.mjs';

const EMBEDDED_WEB = new Map([
${assetEntries.join(',\n')}
]);

function parseArgs(argv) {
  const args = { port: 52384, name: '', dataDir: '', strictPort: false };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]) || 52384;
      args.strictPort = true;
    } else if (cur === '--name' && argv[i + 1]) {
      args.name = argv[++i];
    } else if (cur === '--data-dir' && argv[i + 1]) {
      args.dataDir = argv[++i];
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
startPeerNode({ ...args, embeddedWebAssets: EMBEDDED_WEB })
  .then((node) => {
    console.log('AIRLINK_PORT=' + node.port);
    console.log('AIRLINK_URL=' + node.localUrl);
    console.log('AIRLINK_PIN=' + node.configStore.currentPin);
    const shutdown = async () => {
      await node.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  })
  .catch((err) => {
    console.error('AIRLINK_ERR=' + err.message);
    process.exit(1);
  });
`,
    'utf8'
  );

  // 3. Bundle single CJS file via esbuild & build Node 24 SEA blob
  console.log('[3/5] Bundling backend + UI into Node 24 SEA executable...');
  const bundleCjs = path.join(BUILD_DIR, 'airlink-bundle.cjs');
  runCmd('npx.cmd', [
    '--yes',
    'esbuild',
    `"${seaEntryPath}"`,
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--target=node22',
    `--outfile="${bundleCjs}"`,
  ]);

  const seaBlob = path.join(BUILD_DIR, 'sea-prep.blob');
  const seaConfig = path.join(BUILD_DIR, 'sea-config.json');
  fs.writeFileSync(
    seaConfig,
    JSON.stringify({
      main: bundleCjs,
      output: seaBlob,
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
    }),
    'utf8'
  );

  runCmd(process.execPath, ['--experimental-sea-config', `"${seaConfig}"`]);

  const engineExe = path.join(DIST_WIN, 'airlink-engine.exe');
  fs.copyFileSync(process.execPath, engineExe);
  stripPeSignature(engineExe);

  runCmd('npx.cmd', [
    '--yes',
    'postject',
    `"${engineExe}"`,
    'NODE_SEA_BLOB',
    `"${seaBlob}"`,
    '--sentinel-fuse',
    'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    '--overwrite',
  ]);

  // 4. Compile Native Windows GUI Tray Host (轻传 AirLink.exe) with custom icon
  console.log('[4/5] Compiling native Windows desktop app (轻传 AirLink.exe)...');
  const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  const appExe = path.join(DIST_WIN, '轻传 AirLink.exe');
  const csSrc = path.join(ROOT, 'windows', 'AirLinkApp.cs');
  runCmd(`"${csc}"`, [
    '/nologo',
    '/optimize+',
    '/target:winexe',
    `/win32icon:"${ICO_PATH}"`,
    '/r:System.Windows.Forms.dll',
    '/r:System.Drawing.dll',
    `/out:"${appExe}"`,
    `"${csSrc}"`,
  ]);

  // Also include a tiny quick-help readme inside dist/AirLink-Windows/
  fs.writeFileSync(
    path.join(DIST_WIN, '使用说明.txt'),
    [
      '轻传 AirLink — Windows 独立版',
      '====================================',
      '1. 双击「轻传 AirLink.exe」即可启动（无需安装 Node.js，无黑窗，常驻系统托盘）。',
      '2. 关闭主窗口后软件会在右下角系统托盘继续运行，方便手机随时无线浏览/修改电脑文件。',
      '3. 右键系统托盘图标可打开主界面、打开接收目录、快速打开 Windows 移动热点或彻底退出。',
      '4. 首次启动若 Windows 防火墙弹窗，请勾选“专用网络”并点击“允许访问”，确保局域网与热点设备可正常发现本机。',
    ].join('\r\n'),
    'utf8'
  );

  // Clean intermediate build dir
  fs.rmSync(BUILD_DIR, { recursive: true, force: true });

  console.log(`[5/5] Windows standalone app ready -> ${DIST_WIN}`);
}

main();
