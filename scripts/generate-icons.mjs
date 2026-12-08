import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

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
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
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

export function renderLogoPng(size, { round = false } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const s = size;
  const pad = s * 0.05;
  const r = round ? s * 0.5 - pad : s * 0.24;
  const stroke = s * 0.085;
  const halfStroke = stroke * 0.5;
  const p = (v) => v * s;

  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const cx = x + 0.5;
      const cy = y + 0.5;

      let sdf;
      if (round) {
        sdf = Math.hypot(cx - s * 0.5, cy - s * 0.5) - (s * 0.5 - pad);
      } else {
        const bx = s * 0.5 - pad - r;
        const by = s * 0.5 - pad - r;
        const qx = Math.abs(cx - s * 0.5) - bx;
        const qy = Math.abs(cy - s * 0.5) - by;
        sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
      }

      const bgAlpha = Math.max(0, Math.min(1, 0.5 - sdf));
      if (bgAlpha <= 0) continue;

      const gradT = y / s;
      let R = 23 * (1 - gradT) + 15 * gradT;
      let G = 32 * (1 - gradT) + 23 * gradT;
      let B = 51 * (1 - gradT) + 42 * gradT;

      const dSub = Math.min(
        distToSegment(cx, cy, p(0.30), p(0.35), p(0.30), p(0.70)),
        distToSegment(cx, cy, p(0.30), p(0.70), p(0.65), p(0.70))
      );
      const subCov = Math.max(0, Math.min(1, halfStroke * 0.85 + 0.6 - dSub)) * 0.36;
      R = R * (1 - subCov) + 255 * subCov;
      G = G * (1 - subCov) + 255 * subCov;
      B = B * (1 - subCov) + 255 * subCov;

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

export function buildIcoBuffer() {
  const sizes = [256, 64, 48, 32, 16];
  const pngs = sizes.map((sz) => ({ size: sz, data: renderLogoPng(sz) }));
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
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
  return Buffer.concat([header, ...pngs.map((p) => p.data)]);
}

export function generateAllIcons() {
  const icoBuf = buildIcoBuffer();

  // 1. Windows desktop EXE icon
  fs.mkdirSync(path.join(ROOT, 'windows'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'windows', 'airlink.ico'), icoBuf);

  // 2. Web UI favicon, PNG icons & manifest (used by Edge --app titlebar, Windows taskbar, & browser tabs)
  const webDir = path.join(ROOT, 'web');
  fs.writeFileSync(path.join(webDir, 'favicon.ico'), icoBuf);
  fs.writeFileSync(path.join(webDir, 'icon-192.png'), renderLogoPng(192));
  fs.writeFileSync(path.join(webDir, 'icon-512.png'), renderLogoPng(512));
  fs.writeFileSync(
    path.join(webDir, 'favicon.svg'),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect x="3" y="3" width="58" height="58" rx="15" fill="#111827"/>
  <path d="M43 45H19V21" fill="none" stroke="#ffffff" stroke-opacity="0.38" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M19 45L45 19" fill="none" stroke="#ffffff" stroke-width="5.5" stroke-linecap="round"/>
  <path d="M25 19H45V39" fill="none" stroke="#ffffff" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(webDir, 'manifest.json'),
    JSON.stringify(
      {
        name: '轻传 AirLink',
        short_name: '轻传',
        start_url: '/',
        display: 'standalone',
        theme_color: '#111827',
        background_color: '#f6f6f4',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
      null,
      2
    ),
    'utf8'
  );

  // 3. Android mipmap launcher icons (square + round across all DPIs for vivo/MIUI/ColorOS/stock)
  const resDir = path.join(ROOT, 'android', 'app', 'src', 'main', 'res');
  const dpis = [
    ['mipmap-mdpi', 48],
    ['mipmap-hdpi', 72],
    ['mipmap-xhdpi', 96],
    ['mipmap-xxhdpi', 144],
    ['mipmap-xxxhdpi', 192],
  ];
  for (const [folder, px] of dpis) {
    const dir = path.join(resDir, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ic_launcher.png'), renderLogoPng(px, { round: false }));
    fs.writeFileSync(path.join(dir, 'ic_launcher_round.png'), renderLogoPng(px, { round: true }));
  }

  console.log('Generated Windows ICO, Web favicons/manifest, and Android mipmap icons.');
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  generateAllIcons();
}
