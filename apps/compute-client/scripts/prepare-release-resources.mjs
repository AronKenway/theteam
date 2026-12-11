import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appDir, '..', '..');
const coreDir = path.join(repoRoot, 'packages', 'core');
const outBase = path.join(appDir, 'src-tauri', 'bundled');
const outCoreDir = path.join(outBase, 'core');
const outRuntimeDir = path.join(outBase, 'runtime');

fs.mkdirSync(outCoreDir, { recursive: true });
fs.mkdirSync(outRuntimeDir, { recursive: true });

function resolveEsbuild() {
  const candidates = [
    path.join(repoRoot, 'package.json'),
    path.join(appDir, 'package.json'),
    path.join(appDir, 'node_modules', 'vite', 'package.json'),
    path.join(repoRoot, 'node_modules', 'tsx', 'package.json'),
  ];
  for (const pkg of candidates) {
    if (!fs.existsSync(pkg)) continue;
    try {
      const req = createRequire(fs.realpathSync(pkg));
      return req('esbuild');
    } catch {
      // try next
    }
  }
  return null;
}

const bannerJs =
  "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);";

async function bundleEntry(entryFile, outFile) {
  const esbuild = resolveEsbuild();
  if (esbuild) {
    await esbuild.build({
      entryPoints: [entryFile],
      outfile: outFile,
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      packages: 'bundle',
      external: ['node:*', 'bufferutil', 'utf-8-validate'],
      banner: { js: bannerJs },
      logLevel: 'warning',
    });
    return;
  }
  const bin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  execFileSync(
    bin,
    [
      'exec',
      'esbuild',
      entryFile,
      `--outfile=${outFile}`,
      '--bundle',
      '--platform=node',
      '--target=node22',
      '--format=esm',
      '--external:node:*',
      '--external:bufferutil',
      '--external:utf-8-validate',
      `--banner:js=${bannerJs}`,
    ],
    { cwd: repoRoot, stdio: 'inherit', shell: process.platform === 'win32' },
  );
}

const serverEntry = path.join(coreDir, 'src', 'compute-client-entry.ts');
const serverOut = path.join(outCoreDir, 'compute-server.mjs');
const cliEntry = path.join(coreDir, 'src', 'compute-client-cli.ts');
const cliOut = path.join(outCoreDir, 'ttcompute.mjs');

await bundleEntry(serverEntry, serverOut);
await bundleEntry(cliEntry, cliOut);

// Copy compute-agent.py next to bundled compute-server.mjs
fs.copyFileSync(
  path.join(coreDir, 'src', 'bridge', 'compute-agent.py'),
  path.join(outCoreDir, 'compute-agent.py'),
);

// Copy portable Node.js runtime into bundled/runtime/node.exe (skip if identical size)
const nodeSrc = process.execPath;
const nodeDst = path.join(outRuntimeDir, process.platform === 'win32' ? 'node.exe' : 'node');
const srcStat = fs.statSync(nodeSrc);
const needCopyNode = !fs.existsSync(nodeDst) || fs.statSync(nodeDst).size !== srcStat.size;
if (needCopyNode) {
  fs.copyFileSync(nodeSrc, nodeDst);
}

console.log(
  `[prepare-compute-client] Bundled ${path.relative(repoRoot, serverOut)} + ${path.relative(repoRoot, cliOut)} + runtime (${Math.round(srcStat.size / 1024 / 1024)} MB)`,
);
