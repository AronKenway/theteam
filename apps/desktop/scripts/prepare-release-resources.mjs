import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '..', '..');
const coreDir = path.join(repoRoot, 'packages', 'core');
const outBase = path.join(desktopDir, 'src-tauri', 'bundled');
const outCoreDir = path.join(outBase, 'core');
const outRuntimeDir = path.join(outBase, 'runtime');

fs.mkdirSync(outCoreDir, { recursive: true });
fs.mkdirSync(outRuntimeDir, { recursive: true });

// 1. Resolve esbuild from local workspace (already installed with vite/tsx, zero network needed)
function resolveEsbuild() {
  const candidates = [
    path.join(repoRoot, 'package.json'),
    path.join(desktopDir, 'package.json'),
    path.join(desktopDir, 'node_modules', 'vite', 'package.json'),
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

const entryFile = path.join(coreDir, 'src', 'cli.ts');
const bundleOut = path.join(outCoreDir, 'cli.mjs');
const bannerJs = "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);";

const esbuild = resolveEsbuild();
if (esbuild) {
  await esbuild.build({
    entryPoints: [entryFile],
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    packages: 'bundle',
    external: ['node:*', 'bufferutil', 'utf-8-validate'],
    banner: { js: bannerJs },
    logLevel: 'warning',
  });
} else {
  // Fallback to pnpm exec esbuild
  const bin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  execFileSync(
    bin,
    [
      'exec',
      'esbuild',
      entryFile,
      `--outfile=${bundleOut}`,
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

// 2. Copy remote-relay.py & remote-session-host.py next to bundled cli.mjs (required for VPS Claude SSH+MCP bridge)
for (const pyFile of ['remote-relay.py', 'remote-session-host.py', 'remote-browser-host.py', 'compute-agent.py']) {
  fs.copyFileSync(
    path.join(coreDir, 'src', 'bridge', pyFile),
    path.join(outCoreDir, pyFile),
  );
}

// 2.5 Copy built frontend SPA (apps/desktop/dist) into bundled/core/web so the remote LAN/mobile gateway can serve it
const webDistSrc = path.join(desktopDir, 'dist');
const webDistDst = path.join(outCoreDir, 'web');
if (fs.existsSync(path.join(webDistSrc, 'index.html'))) {
  fs.rmSync(webDistDst, { recursive: true, force: true });
  fs.cpSync(webDistSrc, webDistDst, { recursive: true });
}

// 3. Copy portable Node.js runtime into bundled/runtime/node.exe (skip if identical size)
const nodeSrc = process.execPath;
const nodeDst = path.join(outRuntimeDir, process.platform === 'win32' ? 'node.exe' : 'node');
const srcStat = fs.statSync(nodeSrc);
const needCopyNode =
  !fs.existsSync(nodeDst) || fs.statSync(nodeDst).size !== srcStat.size;
if (needCopyNode) {
  fs.copyFileSync(nodeSrc, nodeDst);
}

console.log(
  `[prepare-release-resources] Bundled core -> ${path.relative(repoRoot, bundleOut)} + runtime (${Math.round(srcStat.size / 1024 / 1024)} MB)`,
);
