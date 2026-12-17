import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SpawnCliOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdinText?: string;
}

export type KnownCliName = 'codex' | 'agy' | 'gemini';

const ENV_OVERRIDE_KEY: Record<KnownCliName, string> = {
  codex: 'THETEAM_CODEX_BIN',
  agy: 'THETEAM_AGY_BIN',
  gemini: 'THETEAM_GEMINI_BIN',
};

/**
 * Returns common installation directories for user CLIs on Windows / macOS / Linux
 * so desktop users don't need to manually configure system PATH.
 */
export function getKnownCliCandidatePaths(
  name: KnownCliName,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const nvmSymlink = env.NVM_SYMLINK;

  if (platform === 'win32') {
    const commonNpmDirs = [
      path.join(appData, 'npm'),
      path.join(localAppData, 'pnpm'),
      path.join(home, '.npm-global'),
      path.join(home, '.volta', 'bin'),
      path.join(home, 'scoop', 'shims'),
      path.join(home, '.local', 'bin'),
      ...(nvmSymlink ? [nvmSymlink] : []),
      path.join(programFiles, 'nodejs'),
    ];

    if (name === 'codex') {
      const list = [
        // Official Codex Desktop App bundled binary (works even without Node/npm installed!)
        path.join(localAppData, 'OpenAI', 'Codex', 'bin', 'codex.exe'),
        path.join(home, '.cargo', 'bin', 'codex.exe'),
        path.join(home, '.codex', 'bin', 'codex.exe'),
      ];
      for (const dir of commonNpmDirs) {
        list.push(path.join(dir, 'codex.exe'), path.join(dir, 'codex.cmd'));
      }
      return list;
    }

    if (name === 'agy') {
      return [
        // Official Antigravity CLI default install location on Windows
        path.join(localAppData, 'agy', 'bin', 'agy.exe'),
        path.join(localAppData, 'agy', 'bin', 'agy.cmd'),
        path.join(localAppData, 'Programs', 'antigravity', 'bin', 'agy.exe'),
        path.join(localAppData, 'Programs', 'antigravity', 'bin', 'agy.cmd'),
        path.join(programFiles, 'Antigravity', 'bin', 'agy.exe'),
        path.join(home, '.antigravity', 'bin', 'agy.exe'),
        path.join(home, '.local', 'bin', 'agy.exe'),
        ...commonNpmDirs.flatMap((dir) => [path.join(dir, 'agy.exe'), path.join(dir, 'agy.cmd')]),
      ];
    }

    // gemini
    return commonNpmDirs.flatMap((dir) => [path.join(dir, 'gemini.exe'), path.join(dir, 'gemini.cmd')]);
  }

  // macOS / Linux common paths (GUI launches often lack shell profile PATH additions)
  const posixDirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, 'Library', 'pnpm'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  if (name === 'agy') {
    posixDirs.unshift(path.join(home, '.antigravity', 'bin'), path.join(home, '.agy', 'bin'));
  }
  return posixDirs.map((d) => path.join(d, name));
}

function isKnownCliName(raw: string): raw is KnownCliName {
  return raw === 'codex' || raw === 'agy' || raw === 'gemini';
}

function searchInPathEnv(
  baseName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const pathVal = env.PATH || env.Path || '';
  if (!pathVal) return null;
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = pathVal.split(sep).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${baseName}${ext}`);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // ignore inaccessible dirs
      }
    }
  }
  return null;
}

/**
 * On Windows, npm's `codex.cmd` launches `@openai/codex/bin/codex.js`, which spawns
 * the native `codex.exe` WITHOUT `windowsHide: true` — causing a visible black CMD
 * window to flash on every health probe / quota refresh / app-server startup.
 * Resolving directly to the bundled native `codex.exe` eliminates the flash completely
 * and avoids the intermediate `cmd.exe` + `node.exe` wrapper layers.
 */
function unwrapWindowsCodexNativeExe(resolvedPath: string): string {
  if (!/(?:^|[\\/])codex\.(?:cmd|bat)$/i.test(resolvedPath)) {
    return resolvedPath;
  }
  const shimDir = path.dirname(resolvedPath);
  const archSpecs: Array<{ pkg: string; triple: string }> =
    process.arch === 'arm64'
      ? [
          { pkg: 'codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' },
          { pkg: 'codex-win32-x64', triple: 'x86_64-pc-windows-msvc' },
        ]
      : [
          { pkg: 'codex-win32-x64', triple: 'x86_64-pc-windows-msvc' },
          { pkg: 'codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' },
        ];

  const candidates: string[] = [];
  for (const { pkg, triple } of archSpecs) {
    for (const sub of ['bin', 'codex']) {
      candidates.push(
        path.join(shimDir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', pkg, 'vendor', triple, sub, 'codex.exe'),
        path.join(shimDir, 'node_modules', '@openai', pkg, 'vendor', triple, sub, 'codex.exe'),
        path.join(shimDir, 'node_modules', '@openai', 'codex', 'vendor', triple, sub, 'codex.exe'),
      );
    }
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return resolvedPath;
}

let preferredCodexCache: { path: string; version: string; ts: number } | null = null;

export function clearPreferredCliCaches(): void {
  preferredCodexCache = null;
}

export function parseSemverTuple(raw?: string | null): [number, number, number] | null {
  if (!raw) return null;
  const m = raw.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a?: string | null, b?: string | null): number {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  if (!ta && !tb) return 0;
  if (ta && !tb) return 1;
  if (!ta && tb) return -1;
  for (let i = 0; i < 3; i++) {
    if (ta![i] !== tb![i]) return ta![i] - tb![i];
  }
  return 0;
}

export function detectAntigravityDesktopInstalled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const candidates =
    platform === 'win32'
      ? [
          path.join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'),
          path.join(programFiles, 'Antigravity', 'Antigravity.exe'),
        ]
      : platform === 'darwin'
        ? ['/Applications/Antigravity.app']
        : [];
  return candidates.some((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
}

export function collectAllCliCandidates(
  name: KnownCliName,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const raw: string[] = [];
  const pathVal = env.PATH || env.Path || '';
  const sep = platform === 'win32' ? ';' : ':';
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  if (pathVal) {
    for (const dir of pathVal.split(sep).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
      for (const ext of exts) {
        raw.push(path.join(dir, `${name}${ext}`));
      }
    }
  }
  raw.push(...getKnownCliCandidatePaths(name, env, platform));

  const seen = new Set<string>();
  const out: string[] = [];
  for (const cand of raw) {
    try {
      if (!fs.existsSync(cand) || !fs.statSync(cand).isFile()) continue;
      const unwrapped = platform === 'win32' && name === 'codex' ? unwrapWindowsCodexNativeExe(cand) : cand;
      const key = platform === 'win32' ? unwrapped.toLowerCase() : unwrapped;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(unwrapped);
      }
    } catch {
      // ignore inaccessible paths
    }
  }
  return out;
}

/**
 * When multiple `codex` installations exist (e.g. an ancient npm global `codex` in PATH
 * alongside a newer Codex Desktop or updated binary), probes all of them and caches the
 * highest semver binary so old PATH shims never shadow newer Codex CLIs.
 */
export async function pickNewestCodexBinary(force = false): Promise<{ path: string; version: string | null } | null> {
  if (!force && preferredCodexCache && Date.now() - preferredCodexCache.ts < 120_000 && fs.existsSync(preferredCodexCache.path)) {
    return { path: preferredCodexCache.path, version: preferredCodexCache.version };
  }
  const override = process.env[ENV_OVERRIDE_KEY.codex]?.trim();
  if (override && fs.existsSync(override)) {
    const resolved = process.platform === 'win32' ? unwrapWindowsCodexNativeExe(override) : override;
    const ver = await probeCliVersion(resolved, ['--version']);
    if (ver) {
      preferredCodexCache = { path: resolved, version: ver, ts: Date.now() };
      return { path: resolved, version: ver };
    }
  }

  const candidates = collectAllCliCandidates('codex');
  if (candidates.length === 0) return null;

  const probed = await Promise.all(
    candidates.map(async (p) => ({
      path: p,
      version: await probeCliVersion(p, ['--version']),
    })),
  );
  const valid = probed.filter((item): item is { path: string; version: string } => Boolean(item.version));
  if (valid.length === 0) return null;

  valid.sort((a, b) => compareSemver(b.version, a.version));
  const best = valid[0];
  preferredCodexCache = { path: best.path, version: best.version, ts: Date.now() };
  return best;
}

/**
 * Resolves the OpenSSH client binary (`ssh` / `ssh.exe`) across PATH and standard
 * Windows/POSIX installation paths (Windows System32 OpenSSH, Sysnative, Git for Windows,
 * MSYS2, Scoop) so desktop/compute-client GUI launches never crash with ENOENT when PATH
 * omits OpenSSH. Returns `null` if no SSH client exists on the machine.
 */
export function resolveSshBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const override = env.THETEAM_SSH_BIN?.trim();
  if (override) {
    try {
      if (fs.existsSync(override) && fs.statSync(override).isFile()) {
        return override;
      }
    } catch {
      // ignore invalid override
    }
  }

  const fromPath = searchInPathEnv('ssh', env, platform);
  if (fromPath) return fromPath;

  const home = env.USERPROFILE || env.HOME || os.homedir();
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  const candidates =
    platform === 'win32'
      ? [
          path.join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe'),
          path.join(systemRoot, 'Sysnative', 'OpenSSH', 'ssh.exe'),
          path.join(programFiles, 'OpenSSH', 'ssh.exe'),
          path.join(programFiles, 'OpenSSH-Win64', 'ssh.exe'),
          path.join(programFiles, 'Git', 'usr', 'bin', 'ssh.exe'),
          path.join(programFilesX86, 'Git', 'usr', 'bin', 'ssh.exe'),
          path.join(localAppData, 'Programs', 'Git', 'usr', 'bin', 'ssh.exe'),
          'C:\\msys64\\usr\\bin\\ssh.exe',
          path.join(home, 'scoop', 'shims', 'ssh.exe'),
        ]
      : ['/usr/bin/ssh', '/usr/local/bin/ssh', '/opt/homebrew/bin/ssh'];

  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {
      // ignore inaccessible paths
    }
  }
  return null;
}

/**
 * Resolves a CLI binary (`codex`, `agy`, `gemini`, or an explicit path) by checking:
 * 1. Explicit env override (`THETEAM_CODEX_BIN` / `THETEAM_AGY_BIN` / `THETEAM_GEMINI_BIN`)
 * 2. Cached newest Codex binary (when using default process.env)
 * 3. Current PATH directories (preferring `.exe` over `.cmd` on Windows)
 * 4. Well-known official desktop / npm / pnpm / volta / scoop install paths
 */
export function resolveCliBinary(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = command.trim();
  if (!trimmed) return trimmed;

  // Already an explicit path (absolute or relative with separator)
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return platform === 'win32' ? unwrapWindowsCodexNativeExe(trimmed) : trimmed;
  }

  const baseName = trimmed.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
  if (isKnownCliName(baseName)) {
    const override = env[ENV_OVERRIDE_KEY[baseName]]?.trim();
    if (override && fs.existsSync(override)) {
      return platform === 'win32' && baseName === 'codex' ? unwrapWindowsCodexNativeExe(override) : override;
    }
    if (
      baseName === 'codex' &&
      env === process.env &&
      preferredCodexCache &&
      fs.existsSync(preferredCodexCache.path)
    ) {
      return preferredCodexCache.path;
    }
  }

  const fromPath = searchInPathEnv(baseName, env, platform);
  if (fromPath) {
    return platform === 'win32' && baseName === 'codex' ? unwrapWindowsCodexNativeExe(fromPath) : fromPath;
  }

  if (isKnownCliName(baseName)) {
    for (const candidate of getKnownCliCandidatePaths(baseName, env, platform)) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return platform === 'win32' && baseName === 'codex' ? unwrapWindowsCodexNativeExe(candidate) : candidate;
        }
      } catch {
        // ignore
      }
    }
  }

  return trimmed;
}

/**
 * Builds a child process environment whose PATH includes:
 * - The resolved binary's own directory
 * - The running Node.js runtime directory (so bundled `runtime/node.exe` powers `.cmd` shims even if Node isn't on system PATH!)
 * - Common user CLI directories
 */
export function buildEnrichedCliEnv(
  resolvedBin?: string,
  extraEnv?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const isWin = process.platform === 'win32';
  const sep = isWin ? ';' : ':';
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

  const extraDirs: string[] = [];
  if (resolvedBin && (resolvedBin.includes('/') || resolvedBin.includes('\\'))) {
    extraDirs.push(path.dirname(resolvedBin));
  }
  const nodeDir = path.dirname(process.execPath);
  if (nodeDir) extraDirs.push(nodeDir);

  if (isWin) {
    extraDirs.push(
      path.join(localAppData, 'OpenAI', 'Codex', 'bin'),
      path.join(localAppData, 'agy', 'bin'),
      path.join(appData, 'npm'),
      path.join(localAppData, 'pnpm'),
      path.join(home, '.volta', 'bin'),
      path.join(home, 'scoop', 'shims'),
    );
  } else {
    extraDirs.push(path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin');
  }

  const existingPath = extraEnv?.PATH || extraEnv?.Path || process.env.PATH || process.env.Path || '';
  const existingParts = existingPath.split(sep).filter(Boolean);
  const seen = new Set(existingParts.map((d) => (isWin ? d.toLowerCase() : d)));
  const prepend: string[] = [];
  for (const dir of extraDirs) {
    const key = isWin ? dir.toLowerCase() : dir;
    if (!seen.has(key) && fs.existsSync(dir)) {
      seen.add(key);
      prepend.push(dir);
    }
  }

  const mergedPath = [...prepend, ...existingParts].join(sep);
  const merged: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    ...extraEnv,
    PATH: mergedPath,
  };
  if (isWin) {
    merged.Path = mergedPath;
  }
  return merged;
}

/**
 * Spawns a CLI process safely across Windows (.exe directly, .cmd/.bat via cmd.exe) and POSIX.
 * Automatically discovers binaries outside PATH and enriches PATH with the bundled Node runtime.
 */
export function spawnCli(options: SpawnCliOptions): ChildProcess {
  const cwd = options.cwd?.trim();
  let cwdIsDir = false;
  if (cwd) {
    try {
      cwdIsDir = fs.existsSync(cwd) && fs.statSync(cwd).isDirectory();
    } catch {
      cwdIsDir = false;
    }
  }
  if (!cwdIsDir) {
    throw new Error(
      `工作区目录不存在：${cwd || '(未设置)'}（请在左侧右键项目 →「编辑项目与多目录...」选择有效的本地文件夹）`,
    );
  }

  const isWin = process.platform === 'win32';
  const resolved = resolveCliBinary(options.command);
  const env = buildEnrichedCliEnv(resolved, options.env);

  let child: ChildProcess;
  const lower = resolved.toLowerCase();
  const isBatchShim = isWin && (lower.endsWith('.cmd') || lower.endsWith('.bat') || (!lower.endsWith('.exe') && !resolved.includes('\\') && !resolved.includes('/')));

  if (isBatchShim) {
    const cmdBin = lower.endsWith('.cmd') || lower.endsWith('.bat') ? resolved : `${resolved}.cmd`;
    child = spawn('cmd.exe', ['/d', '/s', '/c', cmdBin, ...options.args], {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } else {
    child = spawn(resolved, options.args, {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }

  if (options.stdinText !== undefined && child.stdin) {
    child.stdin.write(options.stdinText, 'utf8');
    child.stdin.end();
  }

  return child;
}

export async function probeCliVersion(command: string, args: string[] = ['--version']): Promise<string | null> {
  const isWin = process.platform === 'win32';
  const resolved = resolveCliBinary(command);
  const env = buildEnrichedCliEnv(resolved);
  const lower = resolved.toLowerCase();
  const isBatchShim = isWin && (lower.endsWith('.cmd') || lower.endsWith('.bat') || (!lower.endsWith('.exe') && !resolved.includes('\\') && !resolved.includes('/')));

  try {
    if (isBatchShim) {
      const cmdBin = lower.endsWith('.cmd') || lower.endsWith('.bat') ? resolved : `${resolved}.cmd`;
      const { stdout, stderr } = await execFileAsync('cmd.exe', ['/d', '/s', '/c', cmdBin, ...args], {
        env,
        timeout: 8000,
        windowsHide: true,
      });
      return (stdout || stderr).trim().split(/\r?\n/)[0] || null;
    }
    const { stdout, stderr } = await execFileAsync(resolved, args, {
      env,
      timeout: 8000,
      windowsHide: true,
    });
    return (stdout || stderr).trim().split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

export interface ProcessKillAuditEntry {
  pid: number;
  method: string;
  reason: string;
  command?: string;
}

let processKillLogDir: string | null = null;
const MAX_KILL_LOG_BYTES = 2 * 1024 * 1024;

export function setProcessKillLogDir(dir: string | null): void {
  processKillLogDir = dir?.trim() || null;
}

export function logProcessKillAudit(entry: ProcessKillAuditEntry): void {
  const ts = new Date().toISOString();
  const cmdPart = entry.command ? ` cmd=${JSON.stringify(entry.command.slice(0, 220))}` : '';
  const line = `[process-kill ${ts}] pid=${entry.pid} method=${entry.method} reason=${JSON.stringify(entry.reason)}${cmdPart}`;
  try {
    console.error(line);
  } catch {
    // ignore stderr write failure
  }
  if (!processKillLogDir) return;
  try {
    const logPath = path.join(processKillLogDir, 'process-kill.log');
    fs.mkdirSync(processKillLogDir, { recursive: true });
    try {
      const st = fs.statSync(logPath);
      if (st.size > MAX_KILL_LOG_BYTES) {
        const prevPath = path.join(processKillLogDir, 'process-kill.prev.log');
        try {
          fs.renameSync(logPath, prevPath);
        } catch {
          // ignore rotate failure
        }
      }
    } catch {
      // file does not exist yet
    }
    fs.appendFileSync(logPath, `${line}\n`, 'utf8');
  } catch {
    // audit log must never throw during cleanup
  }
}

export function killProcessTree(child: ChildProcess, reason = 'unspecified'): void {
  if (!child.pid) return;
  const cmdSummary = Array.isArray(child.spawnargs) && child.spawnargs.length > 0
    ? child.spawnargs.join(' ')
    : child.spawnfile || undefined;
  if (process.platform === 'win32') {
    logProcessKillAudit({
      pid: child.pid,
      method: 'taskkill/T/F',
      reason,
      command: cmdSummary,
    });
    const tk = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    tk.on('error', () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore fallback kill failure
      }
    });
  } else {
    logProcessKillAudit({
      pid: child.pid,
      method: 'SIGTERM',
      reason,
      command: cmdSummary,
    });
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}
