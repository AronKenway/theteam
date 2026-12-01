import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcRelay = path.join(root, 'src', 'bridge', 'remote-relay.py');
const dstRelay = path.join(root, 'dist', 'bridge', 'remote-relay.py');

if (fs.existsSync(srcRelay)) {
  fs.mkdirSync(path.dirname(dstRelay), { recursive: true });
  fs.copyFileSync(srcRelay, dstRelay);
}
