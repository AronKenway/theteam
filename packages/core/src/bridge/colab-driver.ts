import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  COLAB_COMPUTE_NODE_ID,
  type ColabAccelerator,
  type ColabCliInstallProgress,
  type ColabCliInstallResult,
  type ColabComputePreferences,
  type ColabLoginStartResult,
  type ColabLoginSubmitResult,
  type ColabSessionInfo,
  type ColabStatusSnapshot,
  type ColabUsageInfo,
  type ComputeGpuMetric,
  type ComputeJobLogsResult,
  type ComputeJobRecord,
  type ComputeNodeMetrics,
  type ComputeSyncPullResult,
  type RunComputeJobInput,
} from '@theteam/shared';
import { resolveSystemHttpProxy } from '../net/proxy-fetch.js';
import { killProcessTree } from '../process-utils.js';
import type { HarnessStore } from '../storage/workspace-store.js';

const execFileAsync = promisify(execFile);

const GPU_ACCELERATORS = new Set<ColabAccelerator>(['T4', 'L4', 'G4', 'A100', 'H100']);
const TPU_ACCELERATORS = new Set<ColabAccelerator>(['V5E1', 'V6E1']);
const IGNORED_SYNC_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.myharness',
  'compute_outputs',
]);
const MAX_SYNC_FILE_BYTES = 5 * 1024 * 1024;
const MAX_SYNC_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_SYNC_FILES = 150;
const LOGIN_SESSION_TTL_MS = 10 * 60 * 1000;

interface PendingLoginSession {
  loginId: string;
  authUrl: string;
  startedAt: string;
  child: ChildProcess;
  stdoutBuf: string;
  stderrBuf: string;
  timer: ReturnType<typeof setTimeout>;
  closed: boolean;
}

interface ColabJobMeta extends ComputeJobRecord {
  logFile: string;
  workspaceRoot?: string;
  remoteSubdir?: string;
  pullPaths?: string[];
  keepSession?: boolean;
}

const GPU_VRAM_MIB_HINT: Record<string, number> = {
  T4: 15360,
  L4: 23034,
  G4: 24576,
  A100: 40960,
  H100: 81920,
};

export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/**
 * Detects whether a `colab` CLI invocation crashed due to a broken local Python/uv tool
 * environment (for example, when `uv tool install --upgrade` ran on Windows while another
 * `colab.exe` process held a file lock, leaving `Lib/site-packages` missing).
 */
export function isColabCliBrokenOutput(raw: string): boolean {
  const clean = stripAnsi(raw);
  return (
    /ModuleNotFoundError:\s*No module named ['"]colab_cli['"]/i.test(clean) ||
    /Could not find a suitable TLS CA certificate bundle/i.test(clean) ||
    /Failed find package ['"]google-colab-cli['"]/i.test(clean) ||
    (/ImportError:\s*cannot import name/i.test(clean) && /colab_cli|typer/i.test(clean)) ||
    (/ModuleNotFoundError:\s*No module named/i.test(clean) && /colab\.exe|google-colab-cli/i.test(clean))
  );
}

/**
 * Detects whether `colab stop -s <name>` returned a benign "session does not exist" error.
 */
export function isColabSessionMissingOutput(raw: string): boolean {
  const clean = stripAnsi(raw);
  return /Session ['"]?[^'"]+['"]? not found|No session named|No active sessions found|Unknown session/i.test(clean);
}

/**
 * Produces an actionable Chinese + raw-detail error message when `colab new` fails so
 * users and AI models immediately understand whether the issue is Google 503 (TOS / GPU pool
 * capacity), 412 quota/session limit, 400 unsupported accelerator, local CLI damage, or timeout.
 */
export function formatColabAssignError(
  exitCode: number,
  rawOutput: string,
  accelerator: ColabAccelerator,
  highMem: boolean,
): string {
  const clean = stripAnsi(rawOutput).trim();
  const spec = `${accelerator}${highMem ? ' · 大内存' : ''}`;

  if (isColabCliBrokenOutput(clean)) {
    return '本机 Google Colab CLI 运行环境已损坏（常见于运行期间升级被 Windows 文件占用中断）。请在「算力设备 → Google Colab」点击「修复重装 CLI」自动恢复后再重试。';
  }

  if (/\bHTTP\s*50[234]\b|Service Unavailable|503\./i.test(clean)) {
    const isPaidTier = accelerator !== 'CPU' && accelerator !== 'T4';
    const tosTip = isPaidTier
      ? '① 若该账号首次通过 CLI 申请付费高配卡（L4/G4/A100/H100），请先在浏览器用同一 Google 账号打开 https://colab.research.google.com/ 确认付费服务条款并手动连接一次 GPU；'
      : '① 请确认该 Google 账号已在浏览器打开过 https://colab.research.google.com/ 接受 Colab 服务条款；';
    const altTip = isPaidTier
      ? `② 或 Google 云端 ${spec} 当前区域库存紧张，可先改选 T4 / CPU 验证，或稍后重试${highMem ? '（也可取消 --high-mem 重试）' : ''}。`
      : '② 或 Google Colab 后端暂时拥堵，请稍后重试。';
    const detailLine = clean
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /Backend returned HTTP|Service Unavailable|ColabRequestError/i.test(l));
    return `Google Colab 后端返回 HTTP 503（${spec} 分配暂不可用）。${tosTip}${altTip}${detailLine ? `\n原始返回：${detailLine.slice(0, 260)}` : ''}`;
  }

  if (/Allocation refused|TooManyAssignmentsError|\b412\b|too many active sessions/i.test(clean)) {
    return `Google Colab 拒绝分配 ${spec}（HTTP 412：活跃会话数达到上限或临时配额限制）。请先在 Colab 面板点击「停止全部云端会话」，或更换加速卡规格后重试。`;
  }

  if (/Backend rejected accelerator|\bHTTP\s*400\b/i.test(clean)) {
    return `当前 Google 账号暂无 ${spec} 的使用权限或该规格不受支持（HTTP 400）。请尝试切换为 T4 / L4 / CPU。`;
  }

  if (/To authorize colab-cli|Enter the authorization code|No valid default credentials|invalid_grant/i.test(clean)) {
    return 'Google Colab 登录态已失效或尚未授权，请在「算力设备 → Google Colab」重新登录个人 Google 账号。';
  }

  if (exitCode === 124) {
    return `申请云端实例 ${spec} 超时（130 秒，Google 分配队列未响应或本机代理异常）。请先检查「Google Colab」面板是否能正常访问，或换用 T4 / CPU 试跑。`;
  }

  const meaningful = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\[colab\]\s*Creating session/i.test(l))
    .join('\n')
    .slice(0, 600);
  return meaningful || `colab new 退出异常 (exit ${exitCode})`;
}

/**
 * Parses `colab usage` output:
 *   Current balance: 98.42 compute units
 *   Usage rate: 1.96/hr
 *   Active assignments: 1
 */
export function parseColabUsageOutput(raw: string): ColabUsageInfo | undefined {
  const clean = stripAnsi(raw).trim();
  if (!clean) return undefined;
  const balMatch = clean.match(/Current\s+balance:\s*([0-9]+(?:\.[0-9]+)?)/i);
  const rateMatch = clean.match(/Usage\s+rate:\s*([0-9]+(?:\.[0-9]+)?)/i);
  const assignMatch = clean.match(/Active\s+assignments:\s*([0-9]+)/i);
  if (!balMatch && !rateMatch && !assignMatch) return undefined;
  return {
    balanceUnits: balMatch ? Number(balMatch[1]) : undefined,
    usageRateHourly: rateMatch ? Number(rateMatch[1]) : undefined,
    activeAssignments: assignMatch ? Number(assignMatch[1]) : undefined,
    rawText: clean,
  };
}

/**
 * Parses `colab sessions` lines formatted by google-colab-cli:
 *   [name] endpoint | Hardware: A100 | Shape: HIGHMEM | Variant: GPU | Status: RUNNING
 */
export function parseColabSessionsOutput(raw: string): ColabSessionInfo[] {
  const clean = stripAnsi(raw);
  const sessions: ColabSessionInfo[] = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('|')) continue;
    const m = line.match(/^\[([^\]]+)\]\s+(\S+)\s*\|\s*(.+)$/);
    if (!m) continue;
    const name = m[1].trim();
    const endpoint = m[2].trim();
    const rest = m[3];
    const kv: Record<string, string> = {};
    for (const part of rest.split('|')) {
      const idx = part.indexOf(':');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      kv[k] = v;
    }
    sessions.push({
      name,
      endpoint,
      hardware: kv.hardware || 'CPU',
      shape: kv.shape,
      variant: kv.variant,
      status: kv.status,
    });
  }
  return sessions;
}

/**
 * Extracts Google OAuth authorization URL from `colab` stderr/stdout (tolerant to line wrapping).
 */
export function extractColabOAuthUrl(raw: string): string | null {
  const clean = stripAnsi(raw);
  const startIdx = clean.indexOf('https://accounts.google.com/');
  if (startIdx < 0) return null;
  // URL ends at blank line or instruction text ("After approving")
  const tail = clean.slice(startIdx);
  const lines = tail.split(/\r?\n/);
  const urlParts: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) break;
    if (/^After\s+approving|^Enter\s+the\s+authorization/i.test(t)) break;
    if (urlParts.length > 0 && /\s/.test(t)) break;
    urlParts.push(t);
  }
  const joined = urlParts.join('');
  return /^https:\/\/accounts\.google\.com\/\S+/.test(joined) ? joined : null;
}

export function buildColabNewArgs(
  sessionName: string,
  accelerator: ColabAccelerator,
  highMem: boolean,
): string[] {
  const args = ['new', '-s', sessionName];
  if (GPU_ACCELERATORS.has(accelerator)) {
    args.push('--gpu', accelerator);
  } else if (TPU_ACCELERATORS.has(accelerator)) {
    args.push('--tpu', accelerator);
  }
  if (highMem) {
    args.push('--high-mem');
  }
  return args;
}

export function resolveColabBinaryPath(customPath?: string): string | null {
  if (customPath?.trim()) {
    const expanded = customPath.trim().replace(/^~(?=$|[\\/])/, os.homedir());
    if (fs.existsSync(expanded)) return expanded;
  }

  const isWin = process.platform === 'win32';
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const exe = isWin ? 'colab.exe' : 'colab';

  const candidates: string[] = [];
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = isWin ? ';' : ':';
  for (const dir of pathEnv.split(sep).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    candidates.push(path.join(dir, exe));
  }

  if (isWin) {
    candidates.push(
      path.join(home, '.local', 'bin', 'colab.exe'),
      path.join(appData, 'uv', 'tools', 'google-colab-cli', 'Scripts', 'colab.exe'),
      path.join(localAppData, 'uv', 'tools', 'google-colab-cli', 'Scripts', 'colab.exe'),
      path.join(home, '.cargo', 'bin', 'colab.exe'),
    );
    // Also discover pip `--user` / standard Python 3.12+ Scripts directories on Windows
    for (const pyRoot of [
      path.join(appData, 'Python'),
      path.join(localAppData, 'Programs', 'Python'),
    ]) {
      try {
        if (!fs.existsSync(pyRoot)) continue;
        for (const ent of fs.readdirSync(pyRoot, { withFileTypes: true })) {
          if (ent.isDirectory() && /^Python3\d+/i.test(ent.name)) {
            candidates.push(path.join(pyRoot, ent.name, 'Scripts', 'colab.exe'));
          }
        }
      } catch {
        // ignore
      }
    }
  } else {
    candidates.push(
      path.join(home, '.local', 'bin', 'colab'),
      '/opt/homebrew/bin/colab',
      '/usr/local/bin/colab',
    );
  }

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        return c;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function resolveUvBinary(): string | null {
  const isWin = process.platform === 'win32';
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = isWin ? ';' : ':';
  const dirs = pathEnv.split(sep).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);

  const uvCandidates = [
    ...dirs.map((d) => path.join(d, isWin ? 'uv.exe' : 'uv')),
    path.join(home, '.local', 'bin', isWin ? 'uv.exe' : 'uv'),
    path.join(home, '.cargo', 'bin', isWin ? 'uv.exe' : 'uv'),
    ...(isWin
      ? [
          path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'uv.exe'),
          path.join(localAppData, 'Programs', 'uv', 'uv.exe'),
        ]
      : ['/opt/homebrew/bin/uv', '/usr/local/bin/uv']),
  ];
  for (const c of uvCandidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

function listPythonBinaryCandidates(): string[] {
  const isWin = process.platform === 'win32';
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = isWin ? ';' : ':';
  const dirs = pathEnv.split(sep).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const pyCandidates: string[] = [
    ...dirs.map((d) => path.join(d, isWin ? 'python.exe' : 'python3')),
  ];
  if (isWin) {
    for (const ver of ['Python314', 'Python313', 'Python312']) {
      pyCandidates.push(
        path.join(localAppData, 'Programs', 'Python', ver, 'python.exe'),
        path.join('C:\\', ver, 'python.exe'),
        path.join('C:\\Program Files', ver, 'python.exe'),
      );
    }
    pyCandidates.push(
      path.join(home, 'anaconda3', 'python.exe'),
      path.join(home, 'miniconda3', 'python.exe'),
    );
  } else {
    pyCandidates.push('/usr/bin/python3', '/usr/local/bin/python3');
  }
  const seen = new Set<string>();
  const existing: string[] = [];
  for (const c of pyCandidates) {
    const key = isWin ? c.toLowerCase() : c;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) existing.push(c);
    } catch {
      // ignore
    }
  }
  return existing;
}

async function resolvePython312Binary(): Promise<string | null> {
  for (const py of listPythonBinaryCandidates()) {
    try {
      const { stdout } = await execFileAsync(
        py,
        ['-c', 'import sys; print("OK" if sys.version_info >= (3, 12) else "OLD")'],
        { timeout: 5_000, windowsHide: true },
      );
      if (stdout.trim() === 'OK') return py;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function runStreamingProcess(
  command: string,
  args: string[],
  opts: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    onChunk: (text: string) => void;
    tag: string;
  },
): Promise<{ exitCode: number; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let done = false;
    let timedOut = false;
    const finish = (exitCode: number) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ exitCode, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      opts.onChunk(`\n[${opts.tag}] 超时 (${Math.round(opts.timeoutMs / 1000)}s)，正在中止该步骤...\n`);
      killProcessTree(child, `colab:${opts.tag}:timeout`);
      finish(124);
    }, opts.timeoutMs);
    const onData = (text: string) => {
      const s = stripAnsi(text);
      if (s) opts.onChunk(s);
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (err) => {
      opts.onChunk(`\n[${opts.tag}] 启动失败: ${err.message}\n`);
      finish(1);
    });
    child.on('close', (code) => finish(code ?? 1));
  });
}

async function bootstrapUvBinary(onChunk?: (text: string) => void): Promise<{ uvBin: string | null; logs: string }> {
  const logs: string[] = [];
  const push = (s: string) => {
    logs.push(s);
    onChunk?.(s);
  };
  if (process.platform === 'win32') {
    push('[1/2] 正在通过 Astral 官方脚本安装 uv（免管理员权限，支持系统代理）...\n');
    const ps1 = await runStreamingProcess(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        '[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; irm -TimeoutSec 45 https://astral.sh/uv/install.ps1 | iex',
      ],
      {
        env: await buildColabEnvWithProxy(),
        timeoutMs: 75_000,
        onChunk: push,
        tag: 'uv-ps1',
      },
    );
    const afterPs1 = resolveUvBinary();
    if (afterPs1) return { uvBin: afterPs1, logs: logs.join('').trim() };

    if (ps1.exitCode !== 0) {
      push('\n[1/2] 官方脚本未成功，正在尝试通过 winget 安装 astral-sh.uv...\n');
      await runStreamingProcess(
        'winget.exe',
        [
          'install',
          '--id',
          'astral-sh.uv',
          '-e',
          '--accept-package-agreements',
          '--accept-source-agreements',
        ],
        {
          env: await buildColabEnvWithProxy(),
          timeoutMs: 75_000,
          onChunk: push,
          tag: 'uv-winget',
        },
      );
    }
    return { uvBin: resolveUvBinary(), logs: logs.join('').trim() };
  }

  push('[1/2] 正在通过 Astral 官方脚本安装 uv...\n');
  await runStreamingProcess('/bin/sh', ['-c', 'curl -LsSf https://astral.sh/uv/install.sh | sh'], {
    env: await buildColabEnvWithProxy(),
    timeoutMs: 75_000,
    onChunk: push,
    tag: 'uv-sh',
  });
  return { uvBin: resolveUvBinary(), logs: logs.join('').trim() };
}

function buildColabEnv(binPath?: string | null, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const isWin = process.platform === 'win32';
  const sep = isWin ? ';' : ':';
  const home = os.homedir();
  const extraDirs = [
    ...(binPath ? [path.dirname(binPath)] : []),
    path.join(home, '.local', 'bin'),
  ];
  const curPath = process.env.PATH || process.env.Path || '';
  const mergedPath = [...extraDirs.filter((d) => fs.existsSync(d)), curPath].filter(Boolean).join(sep);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    COLUMNS: '240',
    PATH: mergedPath,
    ...(extraEnv ?? {}),
  };
  if (isWin) env.Path = mergedPath;
  return env;
}

async function buildColabEnvWithProxy(
  binPath?: string | null,
  extraEnv?: Record<string, string>,
): Promise<NodeJS.ProcessEnv> {
  const env = buildColabEnv(binPath, extraEnv);
  const hasProxyEnv = Boolean(
    env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy,
  );
  if (!hasProxyEnv && process.platform === 'win32') {
    try {
      const sysProxy = await resolveSystemHttpProxy(new URL('https://colab.research.google.com/'));
      if (sysProxy) {
        const proxyUrl = `http://${sysProxy.host}:${sysProxy.port}`;
        env.HTTP_PROXY = proxyUrl;
        env.HTTPS_PROXY = proxyUrl;
        env.http_proxy = proxyUrl;
        env.https_proxy = proxyUrl;
      }
    } catch {
      // ignore proxy detection errors and proceed directly
    }
  }
  return env;
}

function buildWorkspaceBundleGz(workspaceRoot: string, destFile: string): {
  fileCount: number;
  totalBytes: number;
  skippedLarge: number;
} {
  const files: Array<{ path: string; b64: string }> = [];
  let totalBytes = 0;
  let skippedLarge = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > 6 || files.length >= MAX_SYNC_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (files.length >= MAX_SYNC_FILES) break;
      if (ent.name.startsWith('.') && ent.name !== '.env.example') continue;
      if (IGNORED_SYNC_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        let st: fs.Stats;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (st.size > MAX_SYNC_FILE_BYTES) {
          skippedLarge += 1;
          continue;
        }
        if (totalBytes + st.size > MAX_SYNC_TOTAL_BYTES) {
          skippedLarge += 1;
          continue;
        }
        try {
          const buf = fs.readFileSync(full);
          const rel = path.relative(workspaceRoot, full).replace(/\\/g, '/');
          files.push({ path: rel, b64: buf.toString('base64') });
          totalBytes += buf.length;
        } catch {
          // skip unreadable file
        }
      }
    }
  };

  walk(workspaceRoot, 0);
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ files }), 'utf8'), { level: 6 });
  fs.writeFileSync(destFile, gz);
  return { fileCount: files.length, totalBytes, skippedLarge };
}

/**
 * Generates a pure-Python remote runner script executed inside the Colab VM via `colab exec -f`.
 * Unpacks synced workspace bundle if present, prints GPU telemetry, streams stdout/stderr live,
 * and emits an explicit exit-code marker so the driver detects failure accurately.
 */
export function buildColabRemoteRunnerScript(params: {
  kind: 'python' | 'shell';
  command: string;
  hasWorkspaceBundle: boolean;
  bundleRemoteName: string;
  env?: Record<string, string>;
}): string {
  const cfg = JSON.stringify({
    kind: params.kind,
    command: params.command,
    hasBundle: params.hasWorkspaceBundle,
    bundleName: params.bundleRemoteName,
    env: params.env ?? {},
  });

  return [
    '# Auto-generated by The Team ColabComputeDriver',
    'import base64, gzip, json, os, shlex, subprocess, sys',
    '',
    `CFG = json.loads(${JSON.stringify(cfg)})`,
    'WS_DIR = "/content/workspace"',
    '',
    'if CFG["hasBundle"]:',
    '    os.makedirs(WS_DIR, exist_ok=True)',
    '    bpath = os.path.join("/content", CFG["bundleName"])',
    '    if not os.path.exists(bpath):',
    '        bpath = CFG["bundleName"]',
    '    if os.path.exists(bpath):',
    '        with gzip.open(bpath, "rb") as gz:',
    '            data = json.loads(gz.read().decode("utf-8"))',
    '        count = 0',
    '        for item in data.get("files", []):',
    '            rel = str(item.get("path", "")).lstrip("/")',
    '            if not rel or ".." in rel.split("/"):',
    '                continue',
    '            dst = os.path.normpath(os.path.join(WS_DIR, rel))',
    '            if not dst.startswith(WS_DIR):',
    '                continue',
    '            os.makedirs(os.path.dirname(dst), exist_ok=True)',
    '            with open(dst, "wb") as f:',
    '                f.write(base64.b64decode(item["b64"]))',
    '            count += 1',
    '        try:',
    '            os.remove(bpath)',
    '        except Exception:',
    '            pass',
    '        print(f"[Colab] Synced {count} workspace files -> {WS_DIR}", flush=True)',
    '    os.chdir(WS_DIR)',
    'else:',
    '    os.makedirs("/content", exist_ok=True)',
    '    os.chdir("/content")',
    '',
    'try:',
    '    smi = subprocess.run(',
    '        ["nvidia-smi", "--query-gpu=name,memory.total,memory.free", "--format=csv,noheader"],',
    '        capture_output=True, text=True, timeout=5',
    '    )',
    '    if smi.returncode == 0 and smi.stdout.strip():',
    '        print(f"[Colab GPU] {smi.stdout.strip()}", flush=True)',
    'except Exception:',
    '    pass',
    '',
    'run_env = os.environ.copy()',
    'run_env["PYTHONUNBUFFERED"] = "1"',
    'for k, v in (CFG.get("env") or {}).items():',
    '    run_env[str(k)] = str(v)',
    '',
    'cmd_str = str(CFG["command"]).strip()',
    'kind = CFG["kind"]',
    'if kind == "shell":',
    '    popen_cmd = ["/bin/bash", "-lc", cmd_str]',
    'else:',
    '    tokens = []',
    '    try:',
    '        tokens = shlex.split(cmd_str)',
    '    except Exception:',
    '        tokens = []',
    '    if tokens and tokens[0] in ("python", "python3"):',
    '        popen_cmd = ["/bin/bash", "-lc", cmd_str]',
    '    elif tokens and tokens[0].endswith(".py") and os.path.isfile(tokens[0]):',
    '        popen_cmd = [sys.executable, "-u", *tokens]',
    '    else:',
    '        popen_cmd = [sys.executable, "-u", "-c", cmd_str]',
    '',
    'proc = subprocess.Popen(',
    '    popen_cmd,',
    '    stdout=subprocess.PIPE,',
    '    stderr=subprocess.STDOUT,',
    '    text=True,',
    '    bufsize=1,',
    '    env=run_env,',
    ')',
    'assert proc.stdout is not None',
    'for line in proc.stdout:',
    '    sys.stdout.write(line)',
    '    sys.stdout.flush()',
    'rc = proc.wait()',
    'print(f"__THETEAM_COLAB_EXIT__={rc}", flush=True)',
    'if rc != 0:',
    '    raise SystemExit(rc)',
    '',
  ].join('\n');
}

export interface ColabDriverOptions {
  /** Optional command-resolution hook used by unit tests to invoke a fake colab CLI via Node. */
  resolveSpawn?: (bin: string, args: string[]) => { command: string; args: string[] };
}

export class ColabComputeDriver {
  private readonly jobsRoot: string;
  private readonly activeJobIds = new Set<string>();
  private readonly activeProcs = new Map<string, { child: ChildProcess; sessionName: string; keepSession: boolean }>();
  private readonly jobExitListeners = new Set<(jobId: string) => void>();
  private pendingLogin: PendingLoginSession | null = null;
  private cachedStatus: { ts: number; snapshot: ColabStatusSnapshot } | null = null;
  private inFlightStatus: Promise<ColabStatusSnapshot> | null = null;
  private cachedCliVersion: { bin: string; version: string | null } | null = null;
  private installProgress: ColabCliInstallProgress = { state: 'idle', stage: '', logs: '' };
  private installPromise: Promise<ColabCliInstallResult> | null = null;

  constructor(
    private readonly store: HarnessStore,
    private readonly options: ColabDriverOptions = {},
  ) {
    this.jobsRoot = path.join(store.dataDir, 'colab-jobs');
    fs.mkdirSync(this.jobsRoot, { recursive: true });
    this.reconcileStaleJobsOnStartup();
  }

  private resolveSpawnTarget(bin: string, args: string[]): { command: string; args: string[] } {
    return this.options.resolveSpawn ? this.options.resolveSpawn(bin, args) : { command: bin, args };
  }

  onJobExit(listener: (jobId: string) => void): () => void {
    this.jobExitListeners.add(listener);
    return () => {
      this.jobExitListeners.delete(listener);
    };
  }

  private emitJobExit(jobId: string): void {
    for (const listener of this.jobExitListeners) {
      try {
        listener(jobId);
      } catch {
        // ignore listener error
      }
    }
  }

  private reconcileStaleJobsOnStartup(): void {
    const orphanSessions: Array<{ sessionName: string; logFile: string }> = [];
    try {
      const dirs = fs.readdirSync(this.jobsRoot, { withFileTypes: true });
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const metaPath = path.join(this.jobsRoot, d.name, 'meta.json');
        if (!fs.existsSync(metaPath)) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ColabJobMeta;
          if (meta.status === 'running') {
            meta.status = 'failed';
            meta.exitCode = -1;
            meta.finishedAt = meta.finishedAt || new Date().toISOString();
            fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
            if (meta.colabSessionName && !meta.keepSession) {
              orphanSessions.push({ sessionName: meta.colabSessionName, logFile: meta.logFile });
            }
            try {
              fs.appendFileSync(
                meta.logFile,
                `\n[Colab] 应用重启，已将前序未完成作业标记为终止${meta.colabSessionName && !meta.keepSession ? `，正在后台自动补停云端会话 ${meta.colabSessionName} 防止空耗额度...` : ''}\n`,
                'utf8',
              );
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore corrupt meta
        }
      }
    } catch {
      // ignore
    }

    if (orphanSessions.length > 0) {
      const bin = this.getColabBin();
      if (bin) {
        for (const item of orphanSessions) {
          void this.runColabSync(bin, ['stop', '-s', item.sessionName], 20_000)
            .then((res) => {
              this.appendLog(
                item.logFile,
                res.exitCode === 0
                  ? `[Colab] 重启自检已成功补停孤儿会话 ${item.sessionName}，已停止计费。\n`
                  : `[Colab] 重启自检补停会话 ${item.sessionName} 完成（如已自动释放则无需处理）。\n`,
              );
              this.cachedStatus = null;
            })
            .catch(() => {});
        }
      }
    }
  }

  getPreferences(): ColabComputePreferences {
    return this.store.getColabComputePreferences();
  }

  setPreferences(patch: Partial<ColabComputePreferences>): ColabComputePreferences {
    this.cachedStatus = null;
    return this.store.setColabComputePreferences(patch);
  }

  private getColabBin(): string | null {
    return resolveColabBinaryPath(this.getPreferences().colabBinPath);
  }

  private async runColabSync(
    bin: string,
    args: string[],
    timeoutMs = 20_000,
    extraEnv?: Record<string, string>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const env = await buildColabEnvWithProxy(bin, extraEnv);
    return new Promise((resolve) => {
      const target = this.resolveSpawnTarget(bin, args);
      const child = spawn(target.command, target.args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      let done = false;
      const finish = (exitCode: number) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ exitCode, stdout, stderr });
      };
      const timer = setTimeout(() => {
        killProcessTree(child, `colab:${args[0] || 'cmd'}:timeout`);
        finish(124);
      }, timeoutMs);
      child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
      child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
      child.on('error', (err) => {
        stderr += `\n${err.message}`;
        finish(1);
      });
      child.on('close', (code) => finish(code ?? 1));
    });
  }

  getInstallCliProgress(): ColabCliInstallProgress {
    return { ...this.installProgress };
  }

  startInstallCli(): ColabCliInstallProgress {
    if (this.installProgress.state === 'running' && this.installPromise) {
      return this.getInstallCliProgress();
    }
    this.installProgress = {
      state: 'running',
      stage: '正在检测本机 uv / Python 环境...',
      logs: '',
      startedAt: new Date().toISOString(),
    };
    this.installPromise = this.runInstallCliTask().finally(() => {
      this.installPromise = null;
    });
    return this.getInstallCliProgress();
  }

  async installCli(): Promise<ColabCliInstallResult> {
    if (this.installPromise) {
      return this.installPromise;
    }
    this.startInstallCli();
    return this.installPromise!;
  }

  private appendInstallLog(chunk: string): void {
    if (!chunk) return;
    const next = this.installProgress.logs + chunk;
    this.installProgress.logs = next.length > 10_000 ? next.slice(-10_000) : next;
  }

  private async runInstallCliTask(): Promise<ColabCliInstallResult> {
    const finish = (result: ColabCliInstallResult): ColabCliInstallResult => {
      this.installProgress = {
        state: result.ok ? 'done' : 'error',
        stage: result.ok ? '安装完成' : '安装未完成',
        logs: this.installProgress.logs || result.logs,
        result,
        startedAt: this.installProgress.startedAt,
        finishedAt: new Date().toISOString(),
      };
      return result;
    };

    // Refuse upgrading/reinstalling while any Colab job is active (on Windows, running `colab.exe`
    // holds file locks inside the uv tool venv and causes `uv tool install --upgrade` to wipe
    // Lib/site-packages and abort mid-way).
    if (this.activeJobIds.size > 0 || this.activeProcs.size > 0) {
      return finish({
        ok: false,
        beforeVersion: null,
        message: '当前有 Colab 云端作业正在运行（或正在申请实例），请等待完成或先终止作业后再升级/修复 CLI，避免 Windows 文件占用损坏运行环境。',
        logs: '已阻止在活跃作业期间执行 CLI 升级。',
      });
    }
    // Cancel any idle pending-login process so it does not hold a file handle on `colab.exe`
    this.cancelLogin();

    const existingBin = this.getColabBin();
    let beforeVersion: string | null = null;
    let existingBinBroken = false;
    if (existingBin) {
      const ver = await this.runColabSync(existingBin, ['version'], 8_000);
      if (ver.exitCode === 0) {
        beforeVersion = stripAnsi(ver.stdout).replace(/^Version:\s*/i, '').trim() || null;
      } else {
        existingBinBroken = true;
        this.appendInstallLog(
          `检测到现有 Colab CLI 无法正常启动 (exit ${ver.exitCode})，将执行强制干净重装以修复环境。\n`,
        );
      }
    }

    let installer: { tool: 'uv' | 'pip'; bin: string } | null = null;
    const existingUv = resolveUvBinary();
    if (existingUv) {
      installer = { tool: 'uv', bin: existingUv };
      this.appendInstallLog(`检测到本机 uv：${existingUv}\n`);
    } else {
      // Fast path: if local Python >= 3.12 already exists, pip works directly (even on campus mirrors without GitHub)
      const py312 = await resolvePython312Binary();
      if (py312) {
        installer = { tool: 'pip', bin: py312 };
        this.appendInstallLog(`检测到本机 Python >= 3.12：${py312}\n`);
      } else {
        this.installProgress.stage = '正在自动安装 uv（官方包管理器，无需 WSL / 管理员权限）...';
        const boot = await bootstrapUvBinary((s) => this.appendInstallLog(s));
        if (boot.uvBin) {
          installer = { tool: 'uv', bin: boot.uvBin };
          this.appendInstallLog(`\nuv 安装成功：${boot.uvBin}\n`);
        }
      }
    }

    if (!installer) {
      return finish({
        ok: false,
        beforeVersion,
        message:
          '自动安装 uv 失败且本机未检测到 Python 3.12+。请确认本机已开启代理或可访问 astral.sh / GitHub 后重试（使用 Google Colab 本身也需要能访问 Google）。',
        logs: this.installProgress.logs.slice(-3000),
      });
    }

    this.installProgress.stage =
      installer.tool === 'uv'
        ? existingBinBroken
          ? '检测到旧环境损坏，正在通过 uv 强制干净重装 google-colab-cli...'
          : '正在通过 uv 拉取独立 Python 3.12+ 并安装 google-colab-cli（首次约需 20~90 秒）...'
        : '正在通过 pip 安装 google-colab-cli...';

    const args =
      installer.tool === 'uv'
        ? existingBinBroken
          ? ['tool', 'install', '--reinstall', '--force', '--python', '>=3.12', 'google-colab-cli']
          : ['tool', 'install', '--upgrade', '--python', '>=3.12', 'google-colab-cli']
        : existingBinBroken
          ? ['-m', 'pip', 'install', '--user', '--force-reinstall', '--upgrade', 'google-colab-cli']
          : ['-m', 'pip', 'install', '--user', '--upgrade', 'google-colab-cli'];

    const installEnv = await buildColabEnvWithProxy(installer.bin);
    this.appendInstallLog(`\n[2/2] 执行：${path.basename(installer.bin)} ${args.join(' ')}\n`);
    let run = await runStreamingProcess(installer.bin, args, {
      env: installEnv,
      timeoutMs: 240_000,
      onChunk: (s) => this.appendInstallLog(s),
      tag: 'colab-install',
    });

    // If normal `uv tool install --upgrade` failed (e.g. corrupt existing receipt/venv), retry once with --reinstall --force
    if (run.exitCode !== 0 && !run.timedOut && installer.tool === 'uv' && !existingBinBroken) {
      const repairArgs = ['tool', 'install', '--reinstall', '--force', '--python', '>=3.12', 'google-colab-cli'];
      this.installProgress.stage = '常规升级未成功，正在自动执行强制干净重装...';
      this.appendInstallLog(`\n[修复重试] 执行：${path.basename(installer.bin)} ${repairArgs.join(' ')}\n`);
      run = await runStreamingProcess(installer.bin, repairArgs, {
        env: installEnv,
        timeoutMs: 240_000,
        onChunk: (s) => this.appendInstallLog(s),
        tag: 'colab-reinstall',
      });
    }

    this.cachedStatus = null;
    this.cachedCliVersion = null;
    const newBin = this.getColabBin();
    if (run.exitCode !== 0 || !newBin) {
      return finish({
        ok: false,
        beforeVersion,
        message: run.timedOut
          ? '下载安装超时，请检查本机代理是否畅通（需可访问 GitHub / PyPI）后重试。'
          : !newBin
            ? '安装命令已退出，但未在 PATH / ~/.local/bin / Python Scripts 中找到 colab 可执行文件。'
            : `安装 google-colab-cli 失败 (exit ${run.exitCode})，请查看下方日志排查网络或代理。`,
        logs: this.installProgress.logs.slice(-3000),
      });
    }

    let afterVersion: string | null = null;
    let ver = await this.runColabSync(newBin, ['version'], 10_000);
    if (ver.exitCode !== 0 && installer.tool === 'uv') {
      const repairArgs = ['tool', 'install', '--reinstall', '--force', '--python', '>=3.12', 'google-colab-cli'];
      this.installProgress.stage = '自检未通过，正在强制重装修复 google-colab-cli...';
      this.appendInstallLog(`\n[自检修复] 执行：${path.basename(installer.bin)} ${repairArgs.join(' ')}\n`);
      await runStreamingProcess(installer.bin, repairArgs, {
        env: installEnv,
        timeoutMs: 240_000,
        onChunk: (s) => this.appendInstallLog(s),
        tag: 'colab-repair',
      });
      ver = await this.runColabSync(newBin, ['version'], 10_000);
    }

    if (ver.exitCode !== 0 || isColabCliBrokenOutput(`${ver.stdout}\n${ver.stderr}`)) {
      return finish({
        ok: false,
        beforeVersion,
        binaryPath: newBin,
        message: `安装完成但自检 \`colab version\` 失败：${stripAnsi(ver.stderr || ver.stdout).trim().slice(-240) || `exit ${ver.exitCode}`}`,
        logs: this.installProgress.logs.slice(-3000),
      });
    }

    afterVersion = stripAnsi(ver.stdout).replace(/^Version:\s*/i, '').trim() || null;
    if (afterVersion) {
      this.cachedCliVersion = { bin: newBin, version: afterVersion };
    }

    return finish({
      ok: true,
      beforeVersion,
      afterVersion,
      binaryPath: newBin,
      message: existingBinBroken
        ? `Google Colab CLI 已成功修复重装（${afterVersion ? `v${afterVersion}` : newBin}）`
        : `Google Colab CLI 安装成功（${afterVersion ? `v${afterVersion}` : newBin}）`,
      logs: this.installProgress.logs.slice(-3000),
    });
  }

  getCachedStatusSnapshot(): ColabStatusSnapshot | null {
    return this.cachedStatus?.snapshot ?? null;
  }

  async getStatus(opts?: { force?: boolean }): Promise<ColabStatusSnapshot> {
    if (!opts?.force && this.cachedStatus && Date.now() - this.cachedStatus.ts < 180_000) {
      return {
        ...this.cachedStatus.snapshot,
        prefs: this.getPreferences(),
        loginPending: this.pendingLogin && !this.pendingLogin.closed
          ? {
              loginId: this.pendingLogin.loginId,
              authUrl: this.pendingLogin.authUrl,
              startedAt: this.pendingLogin.startedAt,
            }
          : null,
      };
    }

    if (!opts?.force && this.inFlightStatus) {
      return this.inFlightStatus;
    }

    const work = this.probeStatusFresh();
    this.inFlightStatus = work;
    try {
      return await work;
    } finally {
      if (this.inFlightStatus === work) {
        this.inFlightStatus = null;
      }
    }
  }

  private async probeStatusFresh(): Promise<ColabStatusSnapshot> {
    const prefs = this.getPreferences();
    const bin = this.getColabBin();
    const checkedAt = new Date().toISOString();
    const loginPending =
      this.pendingLogin && !this.pendingLogin.closed
        ? {
            loginId: this.pendingLogin.loginId,
            authUrl: this.pendingLogin.authUrl,
            startedAt: this.pendingLogin.startedAt,
          }
        : null;

    if (!bin) {
      const snap: ColabStatusSnapshot = {
        cliInstalled: false,
        cliVersion: null,
        cliPath: null,
        authenticated: false,
        sessions: [],
        prefs,
        loginPending,
        checkedAt,
      };
      this.cachedStatus = { ts: Date.now(), snapshot: snap };
      return snap;
    }

    // Cache `colab version` once per binary path (only when non-null!) to avoid spawning an extra
    // Python interpreter on every refresh while still recovering immediately after a CLI repair.
    const needVersion =
      !this.cachedCliVersion || this.cachedCliVersion.bin !== bin || !this.cachedCliVersion.version;
    const [verRes, usageRes] = await Promise.all([
      needVersion ? this.runColabSync(bin, ['version'], 8_000) : Promise.resolve(null),
      this.runColabSync(bin, ['usage'], 15_000),
    ]);
    let cliVersion = this.cachedCliVersion?.bin === bin ? this.cachedCliVersion.version : null;
    if (verRes) {
      cliVersion =
        verRes.exitCode === 0
          ? stripAnsi(verRes.stdout).replace(/^Version:\s*/i, '').trim() || null
          : null;
      this.cachedCliVersion = cliVersion ? { bin, version: cliVersion } : null;
    }

    const combinedVer = verRes ? `${verRes.stdout}\n${verRes.stderr}` : '';
    const combinedUsage = `${usageRes.stdout}\n${usageRes.stderr}`;
    const parsedUsage = usageRes.exitCode === 0 ? parseColabUsageOutput(usageRes.stdout) : undefined;
    const cliBroken =
      !parsedUsage &&
      ((verRes !== null && verRes.exitCode !== 0 && isColabCliBrokenOutput(combinedVer)) ||
        (usageRes.exitCode !== 0 && isColabCliBrokenOutput(combinedUsage)));
    const needsAuth =
      !parsedUsage &&
      !cliBroken &&
      /To authorize colab-cli|Enter the authorization code|EOFError|No valid default credentials/i.test(
        combinedUsage,
      );

    let sessions: ColabSessionInfo[] = [];
    let error: string | undefined;
    const authenticated = Boolean(parsedUsage);
    // Skip extra `colab sessions` spawn when usage explicitly reports 0 active assignments (saves ~2.5s!)
    if (authenticated && parsedUsage?.activeAssignments !== 0) {
      const sessRes = await this.runColabSync(bin, ['sessions'], 12_000);
      if (sessRes.exitCode === 0) {
        sessions = parseColabSessionsOutput(sessRes.stdout);
      }
    } else if (cliBroken) {
      this.cachedCliVersion = null;
      error =
        '检测到本机 Google Colab CLI 运行环境损坏（常见于运行中升级被 Windows 文件占用中断），请点击「修复重装 CLI」一键恢复。';
    } else if (!authenticated && !needsAuth && usageRes.exitCode !== 0) {
      error = stripAnsi(usageRes.stderr || usageRes.stdout).trim().slice(0, 300) || `colab usage exit ${usageRes.exitCode}`;
    }

    const snap: ColabStatusSnapshot = {
      cliInstalled: true,
      cliBroken: cliBroken || undefined,
      cliVersion,
      cliPath: bin,
      authenticated,
      usage: parsedUsage,
      sessions,
      prefs,
      loginPending,
      error,
      checkedAt,
    };
    this.cachedStatus = { ts: Date.now(), snapshot: snap };
    return snap;
  }

  async startLogin(): Promise<ColabLoginStartResult> {
    const bin = this.getColabBin();
    if (!bin) {
      return {
        ok: false,
        alreadyAuthenticated: false,
        message: '尚未安装 Google Colab CLI，请先点击「一键安装 Colab CLI」。',
      };
    }

    this.cancelLogin();
    const env = await buildColabEnvWithProxy(bin);

    return new Promise<ColabLoginStartResult>((resolve) => {
      const target = this.resolveSpawnTarget(bin, ['usage']);
      const child = spawn(target.command, target.args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const loginId = `colab-login-${randomBytes(6).toString('hex')}`;
      let stdoutBuf = '';
      let stderrBuf = '';
      let settled = false;

      const finish = (res: ColabLoginStartResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(probeTimer);
        resolve(res);
      };

      const checkOutput = () => {
        const combined = `${stderrBuf}\n${stdoutBuf}`;
        const url = extractColabOAuthUrl(combined);
        if (url && /Enter the authorization code/i.test(combined)) {
          const ttlTimer = setTimeout(() => {
            if (this.pendingLogin?.loginId === loginId) {
              this.cancelLogin();
            }
          }, LOGIN_SESSION_TTL_MS);
          ttlTimer.unref?.();
          this.pendingLogin = {
            loginId,
            authUrl: url,
            startedAt: new Date().toISOString(),
            child,
            stdoutBuf,
            stderrBuf,
            timer: ttlTimer,
            closed: false,
          };
          finish({
            ok: true,
            alreadyAuthenticated: false,
            loginId,
            authUrl: url,
            message: '请在浏览器中完成 Google 授权，并将页面显示的授权码粘贴回来。',
          });
        }
      };

      const probeTimer = setTimeout(() => {
        killProcessTree(child, 'colab:login-start-timeout');
        finish({
          ok: false,
          alreadyAuthenticated: false,
          message: `等待 Google 授权链接超时，请检查本机代理是否可访问 Google。${stripAnsi(stderrBuf).slice(-200)}`,
        });
      }, 20_000);

      child.stdout?.on('data', (c: Buffer) => {
        const s = c.toString('utf8');
        stdoutBuf += s;
        if (this.pendingLogin?.loginId === loginId) this.pendingLogin.stdoutBuf += s;
        checkOutput();
      });
      child.stderr?.on('data', (c: Buffer) => {
        const s = c.toString('utf8');
        stderrBuf += s;
        if (this.pendingLogin?.loginId === loginId) this.pendingLogin.stderrBuf += s;
        checkOutput();
      });
      child.on('error', (err) => {
        if (this.pendingLogin?.loginId === loginId) {
          this.pendingLogin.closed = true;
          clearTimeout(this.pendingLogin.timer);
          this.pendingLogin = null;
        }
        finish({ ok: false, alreadyAuthenticated: false, message: `启动 colab 登录失败：${err.message}` });
      });
      child.on('close', (code) => {
        if (this.pendingLogin?.loginId === loginId) {
          this.pendingLogin.closed = true;
          clearTimeout(this.pendingLogin.timer);
          this.pendingLogin = null;
        }
        if (settled) return;
        const usage = code === 0 ? parseColabUsageOutput(stdoutBuf) : undefined;
        if (usage) {
          this.cachedStatus = null;
          this.setPreferences({ enabled: true });
          finish({
            ok: true,
            alreadyAuthenticated: true,
            usage,
            message: '已检测到本机已登录 Google Colab 账号。',
          });
        } else {
          const combinedErr = `${stderrBuf}\n${stdoutBuf}`;
          finish({
            ok: false,
            alreadyAuthenticated: false,
            message: isColabCliBrokenOutput(combinedErr)
              ? '本机 Google Colab CLI 运行环境已损坏（缺少 colab_cli 模块或证书文件），请先点击上方「修复重装 CLI」，完成后再登录。'
              : stripAnsi(stderrBuf || stdoutBuf).trim().slice(-300) ||
                `colab 登录进程退出 (code ${code ?? 1})`,
          });
        }
      });
    });
  }

  async submitLoginCode(loginId: string, code: string): Promise<ColabLoginSubmitResult> {
    const cleanCode = code.trim();
    if (!cleanCode) {
      return { ok: false, authenticated: false, message: '授权码不能为空。' };
    }
    const pending = this.pendingLogin;
    if (!pending || pending.closed || (loginId && pending.loginId !== loginId)) {
      return {
        ok: false,
        authenticated: false,
        message: '登录会话已过期或不存在，请重新点击「登录我的 Google 账号」。',
      };
    }

    return new Promise<ColabLoginSubmitResult>((resolve) => {
      let done = false;
      const finish = (res: ColabLoginSubmitResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(pending.timer);
        if (this.pendingLogin?.loginId === pending.loginId) {
          this.pendingLogin = null;
        }
        resolve(res);
      };

      const timer = setTimeout(() => {
        killProcessTree(pending.child, 'colab:login-submit-timeout');
        finish({
          ok: false,
          authenticated: false,
          message: '换取 Google OAuth 令牌超时，请确认代理畅通后重试。',
        });
      }, 35_000);

      pending.child.once('close', (exitCode) => {
        pending.closed = true;
        const usage = exitCode === 0 ? parseColabUsageOutput(pending.stdoutBuf) : undefined;
        const stderrClean = stripAnsi(pending.stderrBuf).trim();
        const keyringWarn = /Could not save the OAuth token to the OS keyring/i.test(stderrClean);
        if (exitCode === 0 && usage) {
          this.cachedStatus = null;
          this.setPreferences({ enabled: true });
          finish({
            ok: true,
            authenticated: true,
            usage,
            message: keyringWarn
              ? '授权验证通过，但系统凭据库未能保存令牌（可能是 Windows 凭据长度限制），建议检查系统凭据管理器或使用 gcloud ADC。'
              : 'Google Colab 账号绑定成功！已自动启用云端 GPU 节点。',
          });
        } else {
          finish({
            ok: false,
            authenticated: false,
            message:
              stderrClean.slice(-300) ||
              stripAnsi(pending.stdoutBuf).trim().slice(-300) ||
              `授权码校验失败 (exit ${exitCode ?? 1})`,
          });
        }
      });

      try {
        pending.child.stdin?.write(`${cleanCode}\n`, 'utf8');
        pending.child.stdin?.end();
      } catch (err) {
        finish({
          ok: false,
          authenticated: false,
          message: `提交授权码失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });
  }

  cancelLogin(): void {
    const pending = this.pendingLogin;
    if (!pending) return;
    this.pendingLogin = null;
    pending.closed = true;
    clearTimeout(pending.timer);
    if (pending.child.exitCode === null) {
      killProcessTree(pending.child, 'colab:login-cancel');
    }
  }

  async logout(): Promise<{ ok: boolean; message: string }> {
    this.cancelLogin();
    const bin = this.getColabBin();
    this.cachedStatus = null;
    if (!bin) {
      this.setPreferences({ enabled: false });
      return { ok: true, message: '已退出 Colab 绑定。' };
    }
    const res = await this.runColabSync(bin, ['logout'], 15_000);
    this.setPreferences({ enabled: false });
    return {
      ok: res.exitCode === 0,
      message:
        res.exitCode === 0
          ? '已清除本地 Google Colab 授权令牌并退出登录。'
          : stripAnsi(res.stderr || res.stdout).trim() || '退出登录完成。',
    };
  }

  async stopSessions(opts: { session?: string; all?: boolean }): Promise<{ ok: boolean; message: string }> {
    const bin = this.getColabBin();
    if (!bin) {
      return { ok: false, message: '尚未安装 Colab CLI。' };
    }
    const args = opts.all
      ? ['stop', '--all']
      : opts.session?.trim()
        ? ['stop', '-s', opts.session.trim()]
        : ['stop', '--all'];
    const res = await this.runColabSync(bin, args, 25_000);
    this.cachedStatus = null;
    const out = stripAnsi(res.stdout || res.stderr).trim();
    return {
      ok: res.exitCode === 0,
      message: out || (res.exitCode === 0 ? '已停止并释放 Colab 云端会话。' : `停止会话失败 (code ${res.exitCode})`),
    };
  }

  async getMetrics(opts?: { force?: boolean }): Promise<ComputeNodeMetrics> {
    const snap = await this.getStatus(opts);
    const activeJobs = this.listJobs().filter((j) => j.status === 'running').length;
    const gpus: ComputeGpuMetric[] = [];
    if (snap.authenticated) {
      const activeAcc =
        snap.sessions[0]?.hardware && snap.sessions[0].hardware !== 'CPU'
          ? snap.sessions[0].hardware
          : snap.prefs.defaultAccelerator !== 'CPU'
            ? snap.prefs.defaultAccelerator
            : null;
      if (activeAcc) {
        gpus.push({
          index: 0,
          name: `Google Colab ${activeAcc}${snap.prefs.highMem ? ' (High-RAM)' : ''} · 按需云端`,
          memoryUsedMiB: 0,
          memoryTotalMiB: GPU_VRAM_MIB_HINT[activeAcc.toUpperCase()] ?? 16384,
          utilizationPct: snap.sessions.length > 0 ? 50 : 0,
        });
      }
    }

    return {
      nodeId: COLAB_COMPUTE_NODE_ID,
      name: 'Google Colab 云端 GPU',
      online: snap.cliInstalled && snap.authenticated,
      agentVersion: snap.cliVersion || undefined,
      route: snap.cliInstalled && snap.authenticated ? 'colab' : 'offline',
      platform: 'linux (Colab Cloud)',
      gpus,
      runtimes: snap.authenticated
        ? { python: 'Python 3 (CUDA / PyTorch / CuPy · Linux Cloud)' }
        : {},
      activeJobsCount: Math.max(activeJobs, snap.usage?.activeAssignments ?? 0),
      myActiveJobsCount: activeJobs,
      colab: {
        cliInstalled: snap.cliInstalled,
        authenticated: snap.authenticated,
        balanceUnits: snap.usage?.balanceUnits,
        usageRateHourly: snap.usage?.usageRateHourly,
        activeAssignments: snap.usage?.activeAssignments,
        defaultAccelerator: snap.prefs.defaultAccelerator,
        highMem: snap.prefs.highMem,
        autoStopAfterJob: snap.prefs.autoStopAfterJob,
        sessions: snap.sessions,
      },
      error: !snap.cliInstalled
        ? '未安装 google-colab-cli'
        : !snap.authenticated
          ? snap.error || '尚未登录 Google 账号'
          : undefined,
      checkedAt: snap.checkedAt,
    };
  }

  private readJobMeta(jobId: string): ColabJobMeta | null {
    const safeId = jobId.replace(/[^A-Za-z0-9._-]/g, '');
    const metaPath = path.join(this.jobsRoot, safeId, 'meta.json');
    if (!fs.existsSync(metaPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ColabJobMeta;
    } catch {
      return null;
    }
  }

  private writeJobMeta(meta: ColabJobMeta): void {
    const dir = path.join(this.jobsRoot, meta.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  }

  private appendLog(logFile: string, text: string): void {
    try {
      fs.appendFileSync(logFile, text, 'utf8');
    } catch {
      // ignore
    }
  }

  listJobs(): ComputeJobRecord[] {
    const out: ComputeJobRecord[] = [];
    try {
      const dirs = fs.readdirSync(this.jobsRoot, { withFileTypes: true });
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const meta = this.readJobMeta(d.name);
        if (meta) {
          const { logFile: _lf, workspaceRoot: _wr, remoteSubdir: _rs, pullPaths: _pp, keepSession: _ks, ...rec } = meta;
          out.push(rec);
        }
      }
    } catch {
      // ignore
    }
    out.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    return out;
  }

  getJobLogs(jobId: string, offset = 0, opts?: { tailBytes?: number }): ComputeJobLogsResult {
    const meta = this.readJobMeta(jobId);
    if (!meta) throw new Error(`未找到 Colab 作业：${jobId}`);
    const safeOffset = Math.max(0, Math.floor(offset));
    let content = '';
    let actualOffset = safeOffset;
    let nextOffset = safeOffset;
    let truncated = false;

    if (fs.existsSync(meta.logFile)) {
      const st = fs.statSync(meta.logFile);
      const maxChunk = 128 * 1024;
      const tailLimit =
        opts?.tailBytes && opts.tailBytes > 0 ? Math.min(256 * 1024, Math.max(1024, Math.floor(opts.tailBytes))) : 0;
      const start = tailLimit > 0 ? Math.max(0, st.size - tailLimit) : Math.min(safeOffset, st.size);
      actualOffset = start;
      const len = tailLimit > 0 ? Math.min(tailLimit, st.size - start) : Math.min(maxChunk, st.size - start);
      if (len > 0) {
        const fd = fs.openSync(meta.logFile, 'r');
        try {
          const buf = Buffer.allocUnsafe(len);
          const bytesRead = fs.readSync(fd, buf, 0, len, start);
          content = buf.subarray(0, bytesRead).toString('utf8');
          nextOffset = start + bytesRead;
          truncated = tailLimit > 0 ? false : nextOffset < st.size;
        } finally {
          fs.closeSync(fd);
        }
      } else {
        nextOffset = st.size;
      }
    }

    const { logFile: _lf, workspaceRoot: _wr, remoteSubdir: _rs, pullPaths: _pp, keepSession: _ks, ...job } = meta;
    return { job, offset: actualOffset, nextOffset, content, truncated };
  }

  async startJob(input: RunComputeJobInput): Promise<ComputeJobRecord> {
    if (input.kind === 'matlab') {
      throw new Error(
        'Google Colab 为云端 Linux 环境，无法直接运行商业版 MATLAB；建议让 AI 把耗时计算核改写为 GPU Python（PyTorch / CuPy / Numba CUDA）并用 scipy.io.savemat 导出 .mat，在本机与原 MATLAB 数值对拍后再提交到 Colab A100/L4/H100 跑全量！',
      );
    }

    const bin = this.getColabBin();
    if (!bin) {
      throw new Error('尚未安装 Google Colab CLI，请先在「算力设备 → Google Colab」中点击一键安装。');
    }

    const prefs = this.getPreferences();
    const accelerator: ColabAccelerator = input.colabAccelerator || prefs.defaultAccelerator || 'L4';
    const highMem = input.colabHighMem !== undefined ? Boolean(input.colabHighMem) : prefs.highMem;
    const keepSession =
      input.colabKeepSession !== undefined ? Boolean(input.colabKeepSession) : !prefs.autoStopAfterJob;

    const jobId = `colab-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const sessionName = `tt-${jobId.slice(-8)}`;
    const jobDir = path.join(this.jobsRoot, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const logFile = path.join(jobDir, 'output.log');
    fs.writeFileSync(logFile, '', 'utf8');

    const meta: ColabJobMeta = {
      id: jobId,
      nodeId: COLAB_COMPUTE_NODE_ID,
      label: input.label?.trim() || `${accelerator} ${input.kind.toUpperCase()} 任务`,
      kind: input.kind,
      command: input.command.trim(),
      cwd: input.workspaceRoot ? '/content/workspace' : '/content',
      status: 'running',
      colabSessionName: sessionName,
      colabAccelerator: accelerator,
      colabHighMem: highMem,
      startedAt: new Date().toISOString(),
      logFile,
      workspaceRoot: input.workspaceRoot,
      remoteSubdir: input.subdir,
      pullPaths: input.pullPaths,
      keepSession,
    };
    this.writeJobMeta(meta);
    this.activeJobIds.add(jobId);

    // Launch full Colab provisioning + execution + auto-pull + guaranteed auto-stop in background
    void this.executeJobLifecycle(bin, meta, input).catch(() => {});

    const { logFile: _lf, workspaceRoot: _wr, remoteSubdir: _rs, pullPaths: _pp, keepSession: _ks, ...rec } = meta;
    return rec;
  }

  private async executeJobLifecycle(
    bin: string,
    meta: ColabJobMeta,
    input: RunComputeJobInput,
  ): Promise<void> {
    const sessionName = meta.colabSessionName!;
    const acc = meta.colabAccelerator || 'L4';
    const highMem = Boolean(meta.colabHighMem);
    const jobDir = path.join(this.jobsRoot, meta.id);
    let sessionCreated = false;
    let finalExitCode = 1;
    let killedByUser = false;

    const isKilled = () => {
      const latest = this.readJobMeta(meta.id);
      return latest?.status === 'killed';
    };

    try {
      this.appendLog(
        meta.logFile,
        `[Colab] 正在申请云端实例（规格：${acc}${highMem ? ' · 大内存' : ''}，会话：${sessionName}）...\n`,
      );
      const newArgs = buildColabNewArgs(sessionName, acc, highMem);
      // Bound google-colab-cli's internal 502/503/504 backoff so it finishes and surfaces Google's
      // real HTTP error well inside our 130s guard (defaults are 3 retries × 10/20/40s backoff,
      // which previously got killed mid-retry at 90s and hid the true 503 reason!).
      const assignEnv: Record<string, string> = {
        COLAB_CLI_ASSIGN_RETRIES: process.env.COLAB_CLI_ASSIGN_RETRIES ?? '1',
        COLAB_CLI_RETRY_BACKOFF: process.env.COLAB_CLI_RETRY_BACKOFF ?? '5',
      };
      const newRes = await this.runColabSync(bin, newArgs, 130_000, assignEnv);
      if (newRes.stdout.trim()) this.appendLog(meta.logFile, `${stripAnsi(newRes.stdout).trim()}\n`);
      if (newRes.exitCode !== 0) {
        const formattedErr = formatColabAssignError(
          newRes.exitCode,
          `${newRes.stderr}\n${newRes.stdout}`,
          acc,
          highMem,
        );
        this.appendLog(meta.logFile, `[Colab Error] 申请云端实例失败：${formattedErr}\n`);
        // If `colab new` timed out, Google may still have allocated the session — stop it defensively!
        if (newRes.exitCode === 124) {
          sessionCreated = true;
        }
        finalExitCode = newRes.exitCode || 1;
        return;
      }
      sessionCreated = true;
      this.cachedStatus = null;

      if (isKilled()) {
        killedByUser = true;
        return;
      }

      // Sync workspace files as a single gzipped JSON bundle for fast upload
      let hasWorkspaceBundle = false;
      const bundleRemoteName = `_theteam_ws_${meta.id}.json.gz`;
      if (input.workspaceRoot && input.syncWorkspace !== false && fs.existsSync(input.workspaceRoot)) {
        const localBundle = path.join(jobDir, bundleRemoteName);
        const packed = buildWorkspaceBundleGz(input.workspaceRoot, localBundle);
        if (packed.fileCount > 0) {
          this.appendLog(
            meta.logFile,
            `[Colab] 正在上传工作区代码包（${packed.fileCount} 个文件，${(packed.totalBytes / 1024).toFixed(1)} KB${packed.skippedLarge > 0 ? `，已跳过 ${packed.skippedLarge} 个大文件` : ''}）...\n`,
          );
          const upRes = await this.runColabSync(
            bin,
            ['upload', '-s', sessionName, localBundle, bundleRemoteName],
            120_000,
          );
          try {
            fs.unlinkSync(localBundle);
          } catch {
            // ignore
          }
          if (upRes.exitCode !== 0) {
            this.appendLog(
              meta.logFile,
              `[Colab Error] 上传工作区失败：${stripAnsi(upRes.stderr || upRes.stdout).trim()}\n`,
            );
            finalExitCode = upRes.exitCode || 1;
            return;
          }
          hasWorkspaceBundle = true;
        } else {
          try {
            fs.unlinkSync(localBundle);
          } catch {
            // ignore
          }
        }
      }

      if (isKilled()) {
        killedByUser = true;
        return;
      }

      // Write runner script and stream execution output live to output.log
      const runnerPath = path.join(jobDir, 'runner.py');
      const runnerSrc = buildColabRemoteRunnerScript({
        kind: input.kind === 'shell' ? 'shell' : 'python',
        command: input.command.trim(),
        hasWorkspaceBundle,
        bundleRemoteName,
        env: input.env,
      });
      fs.writeFileSync(runnerPath, runnerSrc, 'utf8');

      this.appendLog(meta.logFile, `[Colab] 开始在云端执行 ${input.kind.toUpperCase()} 任务...\n`);
      let sentinelExit: number | null = null;
      const execEnv = await buildColabEnvWithProxy(bin);
      const execExit = await new Promise<number>((resolve) => {
        const target = this.resolveSpawnTarget(bin, ['exec', '-s', sessionName, '--timeout', '0', '-f', runnerPath]);
        const child = spawn(
          target.command,
          target.args,
          {
            env: execEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          },
        );
        this.activeProcs.set(meta.id, { child, sessionName, keepSession: Boolean(meta.keepSession) });

        const onChunk = (buf: Buffer) => {
          const text = stripAnsi(buf.toString('utf8'));
          const m = text.match(/__THETEAM_COLAB_EXIT__=(-?\d+)/);
          if (m) {
            sentinelExit = Number(m[1]);
          }
          const cleaned = text.replace(/__THETEAM_COLAB_EXIT__=-?\d+\r?\n?/g, '');
          if (cleaned) this.appendLog(meta.logFile, cleaned);
        };
        child.stdout?.on('data', onChunk);
        child.stderr?.on('data', onChunk);
        child.on('error', (err) => {
          this.appendLog(meta.logFile, `\n[Colab Error] ${err.message}\n`);
          this.activeProcs.delete(meta.id);
          resolve(1);
        });
        child.on('close', (code) => {
          this.activeProcs.delete(meta.id);
          resolve(code ?? 1);
        });
      });

      if (isKilled()) {
        killedByUser = true;
        return;
      }

      finalExitCode = sentinelExit !== null ? sentinelExit : execExit;

      // Auto-download requested output files back to local workspace BEFORE stopping the VM!
      if (input.workspaceRoot && Array.isArray(input.pullPaths) && input.pullPaths.length > 0) {
        const destBase = path.join(input.workspaceRoot, 'compute_outputs');
        fs.mkdirSync(destBase, { recursive: true });
        for (const rawRel of input.pullPaths) {
          const cleanRel = String(rawRel || '').trim().replace(/^[/\\]+/, '').replace(/\\/g, '/');
          if (!cleanRel || cleanRel.split('/').includes('..')) continue;
          const remotePath = hasWorkspaceBundle ? `/content/workspace/${cleanRel}` : `/content/${cleanRel}`;
          const localDest = path.resolve(destBase, cleanRel);
          if (!localDest.startsWith(path.resolve(destBase))) continue;
          fs.mkdirSync(path.dirname(localDest), { recursive: true });
          const dlRes = await this.runColabSync(
            bin,
            ['download', '-s', sessionName, remotePath, localDest],
            120_000,
          );
          if (dlRes.exitCode === 0) {
            this.appendLog(meta.logFile, `[Colab] 已拉回产物：compute_outputs/${cleanRel}\n`);
          } else {
            this.appendLog(
              meta.logFile,
              `[Colab Warning] 拉回产物失败 (${cleanRel})：${stripAnsi(dlRes.stderr || dlRes.stdout).trim()}\n`,
            );
          }
        }
      }
    } finally {
      this.activeProcs.delete(meta.id);
      if (sessionCreated && (!meta.keepSession || killedByUser)) {
        let stopRes = await this.runColabSync(bin, ['stop', '-s', sessionName], 25_000);
        const missingFirst = stopRes.exitCode !== 0 && isColabSessionMissingOutput(`${stopRes.stderr}\n${stopRes.stdout}`);
        if (stopRes.exitCode !== 0 && !missingFirst) {
          await new Promise((r) => setTimeout(r, 3_000));
          stopRes = await this.runColabSync(bin, ['stop', '-s', sessionName], 25_000);
        }
        const missingFinal = stopRes.exitCode !== 0 && isColabSessionMissingOutput(`${stopRes.stderr}\n${stopRes.stdout}`);
        this.appendLog(
          meta.logFile,
          stopRes.exitCode === 0
            ? `[Colab] 已自动销毁会话 ${sessionName} 并释放云端 GPU，停止计费。\n`
            : missingFinal
              ? `[Colab] 确认云端未生成残留会话 ${sessionName}，不会产生额外计费。\n`
              : `[Colab Warning] 自动释放会话 ${sessionName} 两次尝试均返回异常（请在 Colab 面板点击「停止全部会话」确认）。\n`,
        );
        this.cachedStatus = null;
      } else if (sessionCreated && meta.keepSession) {
        this.appendLog(
          meta.logFile,
          `[Colab] 已按配置保留云端会话 ${sessionName}（注意：活跃会话会持续消耗 Compute Units，用完请及时点击停止）。\n`,
        );
      }

      this.activeJobIds.delete(meta.id);
      const latest = this.readJobMeta(meta.id) || meta;
      if (latest.status !== 'killed') {
        latest.status = finalExitCode === 0 ? 'completed' : 'failed';
        latest.exitCode = finalExitCode;
      }
      latest.finishedAt = new Date().toISOString();
      this.writeJobMeta(latest);
      this.emitJobExit(meta.id);
    }
  }

  async killJob(jobId: string): Promise<ComputeJobRecord> {
    const meta = this.readJobMeta(jobId);
    if (!meta) throw new Error(`未找到 Colab 作业：${jobId}`);
    meta.status = 'killed';
    meta.exitCode = -1;
    meta.finishedAt = new Date().toISOString();
    this.writeJobMeta(meta);
    this.appendLog(meta.logFile, '\n[Colab] 用户已终止任务，正在销毁云端实例...\n');

    const active = this.activeProcs.get(jobId);
    if (active) {
      killProcessTree(active.child, `colab:killJob:${jobId}`);
      this.activeProcs.delete(jobId);
    }
    const bin = this.getColabBin();
    if (bin && meta.colabSessionName) {
      await this.runColabSync(bin, ['stop', '-s', meta.colabSessionName], 20_000);
      this.cachedStatus = null;
    }
    this.emitJobExit(jobId);

    const { logFile: _lf, workspaceRoot: _wr, remoteSubdir: _rs, pullPaths: _pp, keepSession: _ks, ...rec } = meta;
    return rec;
  }

  deleteJob(jobId: string): { ok: boolean; deletedJobId: string } {
    const meta = this.readJobMeta(jobId);
    if (!meta) return { ok: true, deletedJobId: jobId };
    if (meta.status === 'running') {
      throw new Error('运行中的 Colab 作业不可直接删除，请先点击「终止」。');
    }
    fs.rmSync(path.join(this.jobsRoot, meta.id), { recursive: true, force: true });
    return { ok: true, deletedJobId: jobId };
  }

  cleanupJobs(opts?: {
    statuses?: Array<'failed' | 'killed' | 'completed'>;
    jobIds?: string[];
  }): { ok: boolean; deletedIds: string[]; deletedCount: number } {
    const jobs = this.listJobs();
    const statusSet =
      Array.isArray(opts?.statuses) && opts.statuses.length > 0
        ? new Set(opts.statuses)
        : new Set<'failed' | 'killed' | 'completed'>(['failed', 'killed']);
    const idSet =
      Array.isArray(opts?.jobIds) && opts.jobIds.length > 0
        ? new Set(opts.jobIds)
        : null;
    const deletedIds: string[] = [];
    for (const j of jobs) {
      if (j.status === 'running') continue;
      if (idSet ? !idSet.has(j.id) : !statusSet.has(j.status)) continue;
      try {
        fs.rmSync(path.join(this.jobsRoot, j.id), { recursive: true, force: true });
        deletedIds.push(j.id);
      } catch {
        // ignore
      }
    }
    return { ok: true, deletedIds, deletedCount: deletedIds.length };
  }

  clearFinishedJobs(scope: 'failed' | 'completed' | 'all' = 'failed'): { ok: boolean; deletedCount: number } {
    const statuses: Array<'failed' | 'killed' | 'completed'> =
      scope === 'all'
        ? ['failed', 'killed', 'completed']
        : scope === 'completed'
          ? ['completed']
          : ['failed', 'killed'];
    const res = this.cleanupJobs({ statuses });
    return { ok: res.ok, deletedCount: res.deletedCount };
  }

  async pullFilesFromSession(
    workspaceRoot: string,
    remotePaths: string[],
    destDir = 'compute_outputs',
    sessionName?: string,
  ): Promise<ComputeSyncPullResult & { localHostPaths: string[] }> {
    const pulledFiles: ComputeSyncPullResult['pulledFiles'] = [];
    const failedFiles: ComputeSyncPullResult['failedFiles'] = [];
    const localHostPaths: string[] = [];
    const bin = this.getColabBin();
    const targetSession = sessionName?.trim();
    const absDestBase = path.resolve(workspaceRoot, destDir);
    fs.mkdirSync(absDestBase, { recursive: true });

    for (const raw of remotePaths) {
      const cleanRel = String(raw || '').trim().replace(/^[/\\]+/, '').replace(/\\/g, '/');
      if (!cleanRel || cleanRel.split('/').includes('..')) {
        failedFiles.push({ remotePath: raw, error: '非法路径' });
        continue;
      }
      const localDest = path.resolve(absDestBase, cleanRel);
      if (!localDest.startsWith(absDestBase)) {
        failedFiles.push({ remotePath: raw, error: '路径越界' });
        continue;
      }
      // When a live session is specified, ALWAYS download fresh from Colab so we never hand back
      // stale artifacts left on disk by an earlier run! Only fall back to an existing local file
      // when no live session exists (i.e. executeJobLifecycle already auto-pulled and stopped the VM).
      if (bin && targetSession) {
        fs.mkdirSync(path.dirname(localDest), { recursive: true });
        const tmpDest = `${localDest}.theteam-dl-${Date.now()}`;
        let res = await this.runColabSync(
          bin,
          ['download', '-s', targetSession, `/content/workspace/${cleanRel}`, tmpDest],
          120_000,
        );
        if (res.exitCode !== 0 || !fs.existsSync(tmpDest)) {
          res = await this.runColabSync(
            bin,
            ['download', '-s', targetSession, `/content/${cleanRel}`, tmpDest],
            120_000,
          );
        }
        if (res.exitCode === 0 && fs.existsSync(tmpDest)) {
          fs.renameSync(tmpDest, localDest);
          pulledFiles.push({
            remotePath: cleanRel,
            localVirtualPath: `/workspace/${destDir.replace(/\\/g, '/')}/${cleanRel}`,
            size: fs.statSync(localDest).size,
          });
          localHostPaths.push(localDest);
          continue;
        }
        try {
          if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
        } catch {
          // ignore
        }
        // If session was already auto-stopped AFTER auto-pull saved the file, allow fallback cleanly
        if (isColabSessionMissingOutput(`${res.stderr}\n${res.stdout}`) && fs.existsSync(localDest) && fs.statSync(localDest).isFile()) {
          pulledFiles.push({
            remotePath: cleanRel,
            localVirtualPath: `/workspace/${destDir.replace(/\\/g, '/')}/${cleanRel}`,
            size: fs.statSync(localDest).size,
          });
          localHostPaths.push(localDest);
          continue;
        }
        failedFiles.push({
          remotePath: cleanRel,
          error: stripAnsi(res.stderr || res.stdout).trim() || `download failed (${res.exitCode})`,
        });
        continue;
      }

      if (fs.existsSync(localDest) && fs.statSync(localDest).isFile()) {
        pulledFiles.push({
          remotePath: cleanRel,
          localVirtualPath: `/workspace/${destDir.replace(/\\/g, '/')}/${cleanRel}`,
          size: fs.statSync(localDest).size,
        });
        localHostPaths.push(localDest);
        continue;
      }
      failedFiles.push({
        remotePath: cleanRel,
        error: 'Colab 临时实例已在任务结束时自动释放（请在提交任务时通过 pullPaths 声明需要自动拉回的文件）',
      });
    }

    return {
      nodeId: COLAB_COMPUTE_NODE_ID,
      remoteSubdir: '/content/workspace',
      pulledFiles,
      failedFiles,
      localHostPaths,
    };
  }

  dispose(): void {
    this.cancelLogin();
    const bin = this.getColabBin();
    for (const [jobId, entry] of this.activeProcs.entries()) {
      killProcessTree(entry.child, `colab:dispose:${jobId}`);
      if (bin && entry.sessionName && !entry.keepSession) {
        try {
          const target = this.resolveSpawnTarget(bin, ['stop', '-s', entry.sessionName]);
          const stopChild = spawn(target.command, target.args, {
            env: buildColabEnv(bin),
            stdio: 'ignore',
            detached: true,
            windowsHide: true,
          });
          stopChild.unref();
        } catch {
          // ignore best-effort exit stop
        }
      }
    }
    this.activeProcs.clear();
  }
}
