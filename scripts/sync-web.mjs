import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, '../web');
const dstDir = path.resolve(__dirname, '../android/app/src/main/assets/web');

fs.mkdirSync(dstDir, { recursive: true });
for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
  if (!entry.isFile()) continue;
  fs.copyFileSync(path.join(srcDir, entry.name), path.join(dstDir, entry.name));
}
console.log(`Synced web UI assets -> ${dstDir}`);
