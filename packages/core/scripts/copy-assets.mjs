import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

for (const file of ['remote-relay.py', 'remote-session-host.py', 'remote-browser-host.py', 'compute-agent.py']) {
  const src = path.join(root, 'src', 'bridge', file);
  const dst = path.join(root, 'dist', 'bridge', file);
  if (fs.existsSync(src)) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}
