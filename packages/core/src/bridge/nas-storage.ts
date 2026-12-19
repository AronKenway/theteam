import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  NasAutoSyncMode,
  NasEntry,
  NasPullInput,
  NasPushInput,
  NasStorageConfig,
  NasTestResult,
  NasTransferFileRecord,
  NasTransferResult,
  SaveNasStorageInput,
} from '@theteam/shared';
import { killProcessTree } from '../process-utils.js';
import type { HarnessStore } from '../storage/workspace-store.js';
import type { ComputeManager } from './compute-manager.js';

const execFileAsync = promisify(execFile);

export const ALLOWED_NAS_ROOTS = ['/_inbox', '/projects', '/_staging'] as const;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.mypy_cache']);

/**
 * Parses OpenSSH `sftp ls -l` output into a map of filename/path -> byte size (files only, skips dirs).
 */
export function parseSftpLsSizes(rawOutput: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const rawLine of rawOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('sftp>') || line.startsWith('total ')) continue;
    // Supports both POSIX (`-rw-r--r-- 1 1026 100 1234 ...`) and Windows OpenSSH (`-rw-****** ? 1026 100 1234 ...`)
    const m = /^([-l])[rwxstST@*-]{9}\s+\S+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(line);
    if (!m) continue;
    const size = Number.parseInt(m[2], 10);
    const name = m[3].trim();
    if (!Number.isFinite(size) || !name || name === '.' || name === '..' || name.endsWith('.part')) continue;
    const leaf = name.split('/').pop() || name;
    sizes.set(leaf, size);
    if (name.startsWith('/')) {
      sizes.set(name, size);
    }
  }
  return sizes;
}

/**
 * Computes a generous per-file SFTP timeout (>= 10 min, scaling with file size at a 256 KB/s safety floor)
 * so single multi-GB simulation outputs never hit an arbitrary fixed cutoff.
 */
export function computePerFileSftpTimeoutMs(sizeBytes: number): number {
  const safeBytes = Math.max(0, Number.isFinite(sizeBytes) ? sizeBytes : 0);
  return Math.max(600_000, Math.ceil((safeBytes / (256 * 1024)) * 1000) + 300_000);
}

export function sanitizeNasSlug(raw: string | undefined, fallback = 'default', maxLen = 40): string {
  const clean = (raw ?? '')
    .trim()
    .replace(/[^\w\u4e00-\u9fff.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return clean || fallback;
}

export function normalizeNasPath(rawPath: string | undefined, allowRoot = false): string {
  let text = (rawPath ?? '').trim().replace(/\\/g, '/');
  if (!text) text = '/';
  if (!text.startsWith('/')) text = `/${text}`;
  if (/[\r\n"'\0]/.test(text)) {
    throw new Error(`非法的 NAS 路径字符：${rawPath}`);
  }
  const parts = text.split('/').filter(Boolean);
  if (parts.some((p) => p === '.' || p === '..')) {
    throw new Error(`禁止路径穿越：${rawPath}`);
  }
  const norm = `/${parts.join('/')}`;
  if (allowRoot && norm === '/') return '/';
  const ok = ALLOWED_NAS_ROOTS.some((root) => norm === root || norm.startsWith(`${root}/`));
  if (!ok) {
    throw new Error(`NAS 路径必须位于 /_inbox、/projects 或 /_staging 目录下：${norm}`);
  }
  return norm;
}

export function buildNasArchiveDir(params: {
  projectName?: string;
  memberSlug?: string;
  label?: string;
  nodeName?: string;
  now?: Date;
}): string {
  const d = params.now ?? new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  const project = sanitizeNasSlug(params.projectName, 'general', 40);
  const member = sanitizeNasSlug(params.memberSlug, sanitizeNasSlug(os.userInfo().username, 'user', 24), 24);
  const label = sanitizeNasSlug(params.label, 'run', 36);
  const node = sanitizeNasSlug(params.nodeName, 'local', 24);
  return normalizeNasPath(`/projects/${project}/${member}/${stamp}_${label}_${node}`);
}

export function parseSftpLsLongOutput(stdout: string, baseDir: string): NasEntry[] {
  const entries: NasEntry[] = [];
  const normBase = baseDir === '/' ? '' : baseDir.replace(/\/+$/, '');
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('sftp>') || line.startsWith('total ')) continue;
    // Supports both POSIX OpenSSH (`drwxr-xr-x 2 1026 100 ...`) and Windows OpenSSH (`drwx****** ? 1026 100 ... /_inbox`)
    const m = line.match(
      /^([d\-l])[^\s]{9,11}\s+\S+\s+\S+\s+\S+\s+(\d+)\s+([A-Z][a-z]{2}\s+\d+\s+[\d:]+)\s+(.+)$/,
    );
    if (!m) continue;
    const [, kindChar, sizeStr, mtime, rawName] = m;
    const trimmed = rawName.trim().replace(/\/+$/, '');
    const cleanName = trimmed.includes('/') ? trimmed.split('/').pop()! : trimmed;
    if (!cleanName || cleanName === '.' || cleanName === '..' || cleanName.endsWith('.part')) continue;
    const fullPath = `${normBase}/${cleanName}`;
    entries.push({
      name: cleanName,
      path: fullPath,
      isDir: kindChar === 'd',
      size: Number(sizeStr) || 0,
      mtime: mtime.trim(),
    });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  return entries;
}

function sftpQuote(val: string): string {
  return `"${val.replace(/"/g, '')}"`;
}

function buildSftpMkdirLines(remoteDir: string): string[] {
  const parts = remoteDir.split('/').filter(Boolean);
  const lines: string[] = [];
  let cur = '';
  for (let i = 0; i < parts.length; i++) {
    cur = `${cur}/${parts[i]}`;
    if (i === 0) continue; // _inbox / projects / _staging already exist under chroot
    lines.push(`-mkdir "${cur}"`);
  }
  return lines;
}

function findLocalSftpBin(): string {
  if (process.platform === 'win32') {
    const winDir = process.env.WINDIR || 'C:\\Windows';
    const candidate = path.join(winDir, 'System32', 'OpenSSH', 'sftp.exe');
    if (fs.existsSync(candidate)) return candidate;
    return 'sftp.exe';
  }
  return 'sftp';
}

function isPrivateLanHost(host: string): boolean {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(host.trim());
}

async function detectWindowsVpnRouteHint(host: string): Promise<string | undefined> {
  if (process.platform !== 'win32' || !isPrivateLanHost(host)) return undefined;
  try {
    const { stdout } = await execFileAsync('route', ['print', host], { timeout: 4000, windowsHide: true });
    if (/198\.18\.0\.|198\.19\./.test(stdout)) {
      return `检测到本机 VPN（如 iKuuuVPN 198.18.0.x）可能劫持了内网地址 ${host}，请关闭 VPN 或添加静态路由绕过该网段。`;
    }
  } catch {
    // ignore
  }
  return undefined;
}

async function computeFileSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

const NAS_HOST_CACHE_TTL_MS = 60_000;

/**
 * Fast non-blocking TCP reachability probe used to pick LAN primary vs Tailscale/external fallback.
 * On campus Gigabit LAN, primary responds in ~1-3 ms; off-campus fails/times out in <= 1.5s and
 * immediately switches to the fallback host.
 */
export async function probeTcpReachable(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  const cleanHost = host.trim();
  if (!cleanHost) return false;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection({ host: cleanHost, port });
    socket.setTimeout(Math.max(200, timeoutMs));
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export async function resolveNasEffectiveHost(params: {
  host: string;
  fallbackHost?: string;
  port: number;
  probeFn?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  primaryTimeoutMs?: number;
  fallbackTimeoutMs?: number;
}): Promise<{ host: string; usedFallback: boolean }> {
  const primary = params.host.trim();
  const fallback = params.fallbackHost?.trim() || '';
  if (!fallback || fallback === primary) {
    return { host: primary, usedFallback: false };
  }
  const probe = params.probeFn ?? probeTcpReachable;
  const primaryOk = await probe(primary, params.port, params.primaryTimeoutMs ?? 1500);
  if (primaryOk) {
    return { host: primary, usedFallback: false };
  }
  const fallbackOk = await probe(fallback, params.port, params.fallbackTimeoutMs ?? 4500);
  if (fallbackOk) {
    return { host: fallback, usedFallback: true };
  }
  return { host: primary, usedFallback: false };
}

export class NasStorageManager {
  private readonly localHostCache = new Map<string, { host: string; usedFallback: boolean; expiresAt: number }>();

  constructor(
    private readonly store: HarnessStore,
    private readonly compute: ComputeManager,
  ) {}

  getConfig(): NasStorageConfig {
    return this.store.getNasStorageConfig();
  }

  /**
   * Builds a strictly sanitized summary of the NAS transfer hub for AI prompts
   * (zero passwords, zero private keys, zero raw credentials).
   */
  buildSanitizedPromptSummary(): string | null {
    const cfg = this.store.getNasStorageConfig();
    if (!cfg.enabled || !cfg.host) return null;
    const smbHint = cfg.smbBrowsePath ? ` (Windows SMB browse: ${cfg.smbBrowsePath})` : '';
    const fallbackHint = cfg.fallbackHost ? `, auto-fallback: ${cfg.fallbackHost}` : '';
    const lines = [
      `NAS Shared Transfer Hub "${cfg.name}" is ENABLED via SFTP (${cfg.username}@${cfg.host}:${cfg.port}${fallbackHint}${smbHint}).`,
      '  - Directory conventions inside chroot:',
      '    * /_inbox/<project>/ : shared input datasets/meshes uploaded for cross-machine access',
      '    * /projects/<project>/<member>/<YYYYMMDD_HHMM>_<label>_<node>/ : archived compute outputs + manifest.json',
      '    * /_staging/ : temporary cross-machine handoff',
      `  - Default member folder: ${cfg.defaultMemberSlug || 'auto'}; large-file auto-archive threshold: ${cfg.largeFileThresholdMb} MB.`,
      '  - Tools: compute_nas_list (browse NAS directories), compute_nas_push (archive local/remote job outputs directly to NAS), compute_nas_pull (download datasets/results from NAS onto local or a compute node).',
      '  - Large NAS transfers have NO 10-minute / 30-minute time limit and require NO approval card: pass ALL files in a single call! Small batches return inline within ~55s; multi-GB batches automatically hand off to the zero-token background watchdog with per-file incremental resume (already-uploaded files of identical size are skipped automatically). You may pass `onCompletePrompt` to auto-resume after a huge background transfer finishes.',
      '  - Never pull giant raw datasets into /workspace via compute_sync_pull; keep heavy files on NAS or compute node local SSD and pull only summaries/plots or pull directly to the target node.',
    ];
    return lines.join('\n');
  }

  saveConfig(input: SaveNasStorageInput): NasStorageConfig {
    this.localHostCache.clear();
    return this.store.saveNasStorageConfig(input);
  }

  getEffectiveNodeSyncMode(nodeId: string): NasAutoSyncMode {
    const cfg = this.store.getNasStorageConfig();
    if (!cfg.enabled || !cfg.host) return 'off';
    return cfg.nodeSyncModes[nodeId] ?? cfg.autoSyncMode ?? 'off';
  }

  private getRequiredNasPayload(): {
    host: string;
    fallbackHost?: string;
    port: number;
    username: string;
    authMethod: 'key' | 'password';
    privateKeyPath?: string;
    privateKeyPem?: string;
    password?: string;
  } {
    const cfg = this.store.getNasStorageConfig();
    if (!cfg.host) {
      throw new Error('尚未配置 NAS 主机地址，请先在「NAS 共享存储」填写并保存。');
    }
    const secrets = this.store.getNasStorageSecrets();
    if (cfg.authMethod === 'key' && !secrets.privateKeyPem && !(cfg.privateKeyPath && fs.existsSync(cfg.privateKeyPath))) {
      throw new Error('缺少 NAS SFTP 私钥（请填写本地私钥路径或粘贴私钥内容）。');
    }
    if (cfg.authMethod === 'password' && !secrets.password) {
      throw new Error('缺少 NAS SFTP 登录密码。');
    }
    return {
      host: cfg.host,
      fallbackHost: cfg.fallbackHost,
      port: cfg.port || 2222,
      username: cfg.username || 'datatransfer',
      authMethod: cfg.authMethod,
      privateKeyPath: cfg.privateKeyPath,
      privateKeyPem: secrets.privateKeyPem,
      password: secrets.password,
    };
  }

  private async resolveLocalHost(
    nas: { host: string; fallbackHost?: string; port: number },
    forceFresh = false,
  ): Promise<{ host: string; usedFallback: boolean }> {
    const cacheKey = `${nas.host}|${nas.fallbackHost ?? ''}|${nas.port}`;
    if (!forceFresh) {
      const cached = this.localHostCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return { host: cached.host, usedFallback: cached.usedFallback };
      }
    }
    const resolved = await resolveNasEffectiveHost({
      host: nas.host,
      fallbackHost: nas.fallbackHost,
      port: nas.port,
    });
    this.localHostCache.set(cacheKey, {
      ...resolved,
      expiresAt: Date.now() + NAS_HOST_CACHE_TTL_MS,
    });
    return resolved;
  }

  private async runLocalSftpBatch(
    batchLines: string[],
    timeoutMs = 180_000,
    cancelSignal?: AbortSignal,
    opts?: { forceFreshHost?: boolean },
  ): Promise<{ exitCode: number; stdout: string; stderr: string; resolvedHost: string; usedFallback: boolean }> {
    const nas = this.getRequiredNasPayload();
    const resolved = await this.resolveLocalHost(nas, Boolean(opts?.forceFreshHost));
    const sftpBin = findLocalSftpBin();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-local-'));

    try {
      const batchFile = path.join(tmpDir, 'batch.txt');
      fs.writeFileSync(batchFile, `${batchLines.join('\n')}\n`, 'utf8');

      const env: NodeJS.ProcessEnv = { ...process.env };
      const args: string[] = [
        '-B',
        '262144',
        '-R',
        '64',
        '-P',
        String(nas.port),
        '-o',
        'StrictHostKeyChecking=accept-new',
        '-o',
        'ConnectTimeout=15',
        '-o',
        'ServerAliveInterval=15',
        '-o',
        'ServerAliveCountMax=4',
      ];

      if (nas.authMethod === 'key') {
        let keyPath = nas.privateKeyPath && fs.existsSync(nas.privateKeyPath) ? nas.privateKeyPath : '';
        if (!keyPath && nas.privateKeyPem) {
          keyPath = path.join(tmpDir, 'id_nas_ed25519');
          fs.writeFileSync(keyPath, `${nas.privateKeyPem.replace(/\r\n/g, '\n').trim()}\n`, {
            encoding: 'utf8',
            mode: 0o600,
          });
          if (process.platform === 'win32') {
            try {
              let principal = '';
              try {
                const { stdout: whoOut } = await execFileAsync('whoami', ['/user', '/fo', 'csv', '/nh'], {
                  timeout: 4000,
                  windowsHide: true,
                });
                const parts = whoOut
                  .trim()
                  .split(',')
                  .map((p) => p.trim().replace(/^"|"$/g, ''));
                if (parts.length >= 2 && parts[parts.length - 1].startsWith('S-1-')) {
                  principal = `*${parts[parts.length - 1]}`;
                }
              } catch {
                // fallback below
              }
              if (!principal) {
                const uname = process.env.USERNAME || '';
                principal = !uname || uname.endsWith('$') ? '*S-1-5-18' : uname;
              }
              await execFileAsync('icacls', [keyPath, '/inheritance:r', '/grant:r', `${principal}:(R,W)`], {
                timeout: 6000,
                windowsHide: true,
              });
            } catch {
              // ignore icacls error on non-NTFS temp
            }
          }
        }
        args.push('-i', keyPath, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes');
      } else {
        const jsHelper = path.join(tmpDir, 'askpass.cjs');
        fs.writeFileSync(jsHelper, 'process.stdout.write(process.env.THETEAM_NAS_SFTP_PASS || "");\n', 'utf8');
        let askpassBin: string;
        if (process.platform === 'win32') {
          askpassBin = path.join(tmpDir, 'askpass.cmd');
          fs.writeFileSync(askpassBin, `@echo off\r\n"${process.execPath}" "${jsHelper}"\r\n`, 'utf8');
        } else {
          askpassBin = path.join(tmpDir, 'askpass.sh');
          fs.writeFileSync(askpassBin, `#!/bin/sh\nexec "${process.execPath}" "${jsHelper}"\n`, { mode: 0o700 });
        }
        env.SSH_ASKPASS = askpassBin;
        env.SSH_ASKPASS_REQUIRE = 'force';
        env.DISPLAY = 'theteam:0';
        env.THETEAM_NAS_SFTP_PASS = nas.password || '';
        args.push(
          '-o',
          'BatchMode=no',
          '-o',
          'PubkeyAuthentication=no',
          '-o',
          'PreferredAuthentications=password,keyboard-interactive',
        );
      }

      args.push('-b', batchFile, `${nas.username}@${resolved.host}`);

      return await new Promise<{
        exitCode: number;
        stdout: string;
        stderr: string;
        resolvedHost: string;
        usedFallback: boolean;
      }>((resolve, reject) => {
        if (cancelSignal?.aborted) {
          resolve({
            exitCode: 137,
            stdout: '',
            stderr: 'NAS transfer cancelled by user',
            resolvedHost: resolved.host,
            usedFallback: resolved.usedFallback,
          });
          return;
        }
        const child = spawn(sftpBin, args, {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const onAbort = () => {
          killProcessTree(child, 'nas:cancel-sftp');
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({
              exitCode: 137,
              stdout,
              stderr: `${stderr}\nNAS transfer cancelled by user`.trim(),
              resolvedHost: resolved.host,
              usedFallback: resolved.usedFallback,
            });
          }
        };
        cancelSignal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => {
          killProcessTree(child, 'nas:sftp-timeout');
          if (!settled) {
            settled = true;
            cancelSignal?.removeEventListener('abort', onAbort);
            reject(new Error(`SFTP 传输超时 (${Math.round(timeoutMs / 1000)}s)`));
          }
        }, timeoutMs);

        child.stdout?.on('data', (d: Buffer) => {
          stdout += d.toString('utf8');
        });
        child.stderr?.on('data', (d: Buffer) => {
          stderr += d.toString('utf8');
        });
        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cancelSignal?.removeEventListener('abort', onAbort);
          reject(err);
        });
        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cancelSignal?.removeEventListener('abort', onAbort);
          const exitCode = code ?? 1;
          if (exitCode !== 0 && nas.fallbackHost) {
            this.localHostCache.delete(`${nas.host}|${nas.fallbackHost}|${nas.port}`);
          }
          resolve({
            exitCode,
            stdout,
            stderr,
            resolvedHost: resolved.host,
            usedFallback: resolved.usedFallback,
          });
        });
      });
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  async testConnection(nodeId = 'local'): Promise<NasTestResult> {
    const cleanNodeId = nodeId.trim() || 'local';
    const checkedAt = new Date().toISOString();

    if (cleanNodeId !== 'local') {
      const node = this.store.getComputeNode(cleanNodeId);
      if (!node) {
        return {
          ok: false,
          nodeId: cleanNodeId,
          nodeName: cleanNodeId,
          detail: '未找到指定算力节点',
          checkedAt,
        };
      }
      try {
        const nas = this.getRequiredNasPayload();
        const res = await this.compute.requestNode<{
          ok: boolean;
          resolvedHost?: string;
          usedFallback?: boolean;
          latencyMs?: number;
          uploadMBps?: number;
          directories?: string[];
          detail?: string;
          checkedAt?: string;
        }>(
          cleanNodeId,
          'POST',
          '/nas/test',
          {
            nas: {
              host: nas.host,
              ...(nas.fallbackHost ? { fallbackHost: nas.fallbackHost } : {}),
              port: nas.port,
              username: nas.username,
              authMethod: nas.authMethod,
              privateKeyPem: nas.privateKeyPem,
              password: nas.password,
            },
          },
          70_000,
        );
        return {
          ok: Boolean(res.data.ok),
          nodeId: node.id,
          nodeName: node.name,
          resolvedHost: res.data.resolvedHost,
          usedFallback: res.data.usedFallback,
          latencyMs: res.data.latencyMs,
          uploadMBps: res.data.uploadMBps,
          directories: res.data.directories,
          detail: res.data.detail || (res.data.ok ? '直连 NAS 正常' : '连接失败'),
          checkedAt: res.data.checkedAt || checkedAt,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const detail = /not found|HTTP 404/i.test(msg)
          ? '该算力机 Agent 版本较旧，请先点「一键热升级 Agent」升级至 v1.4.0 后再测试直连 NAS。'
          : msg;
        return {
          ok: false,
          nodeId: node.id,
          nodeName: node.name,
          detail,
          checkedAt,
        };
      }
    }

    // Local PC -> NAS real atomic upload + rename + cleanup speedtest (8 MiB LAN / 1 MiB fallback)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-bench-'));
    try {
      const nas = this.getRequiredNasPayload();
      const probed = await this.resolveLocalHost(nas, true);
      const blobSize = (probed.usedFallback ? 2 : 32) * 1024 * 1024;
      const blobFile = path.join(tmpDir, 'probe.bin');
      fs.writeFileSync(blobFile, randomBytes(blobSize));
      const tag = `.tt_probe_${randomBytes(5).toString('hex')}`;
      const partRemote = `/_staging/${tag}.part`;
      const finalRemote = `/_staging/${tag}.bin`;

      const t0 = Date.now();
      const { exitCode, stdout, stderr, resolvedHost, usedFallback } = await this.runLocalSftpBatch(
        [
          'ls -1 /',
          `put ${sftpQuote(blobFile)} ${sftpQuote(partRemote)}`,
          `rename ${sftpQuote(partRemote)} ${sftpQuote(finalRemote)}`,
          `-rm ${sftpQuote(finalRemote)}`,
        ],
        probed.usedFallback ? 60_000 : 45_000,
      );
      const elapsedMs = Math.max(1, Date.now() - t0);
      if (exitCode !== 0) {
        const tail = (stderr || stdout || `sftp exit ${exitCode}`).trim().split(/\r?\n/).slice(-3).join(' | ');
        const vpnHint = /timed out|unreachable|refused|closed/i.test(tail)
          ? await detectWindowsVpnRouteHint(resolvedHost)
          : undefined;
        return {
          ok: false,
          nodeId: 'local',
          nodeName: '本机设备',
          resolvedHost,
          usedFallback,
          latencyMs: elapsedMs,
          detail: tail,
          vpnRouteHint: vpnHint,
          checkedAt,
        };
      }

      const dirs: string[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        const s = line.trim().replace(/^\/+/, '');
        if ((s === '_inbox' || s === 'projects' || s === '_staging') && !dirs.includes(s)) {
          dirs.push(s);
        }
      }
      const uploadMBps = Math.round(((blobSize / (1024 * 1024)) / Math.max(0.05, elapsedMs / 1000)) * 100) / 100;
      const routeTag = usedFallback ? `备用地址 ${resolvedHost}` : `局域网 ${resolvedHost}`;
      return {
        ok: true,
        nodeId: 'local',
        nodeName: '本机设备',
        resolvedHost,
        usedFallback,
        latencyMs: elapsedMs,
        uploadMBps,
        directories: dirs,
        detail: `本机直连 NAS SFTP 正常（${routeTag} · 实测写入 ${uploadMBps} MB/s，目录：${dirs.join(', ') || '已验证'}）`,
        checkedAt,
      };
    } catch (err) {
      const cfg = this.store.getNasStorageConfig();
      const msg = err instanceof Error ? err.message : String(err);
      const vpnHint = cfg.host ? await detectWindowsVpnRouteHint(cfg.host) : undefined;
      return {
        ok: false,
        nodeId: 'local',
        nodeName: '本机设备',
        detail: msg,
        vpnRouteHint: vpnHint,
        checkedAt,
      };
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  async listEntries(remotePath = '/'): Promise<{ path: string; entries: NasEntry[] }> {
    const safePath = normalizeNasPath(remotePath, true);
    const { exitCode, stdout, stderr } = await this.runLocalSftpBatch(
      [`ls -la ${sftpQuote(safePath)}`],
      30_000,
    );
    if (exitCode !== 0) {
      const msg = (stderr || stdout || `sftp exit ${exitCode}`).trim().split(/\r?\n/).slice(-3).join(' | ');
      throw new Error(`读取 NAS 目录 ${safePath} 失败：${msg}`);
    }
    return {
      path: safePath,
      entries: parseSftpLsLongOutput(stdout, safePath),
    };
  }

  async readManifest(remoteDirPath: string): Promise<Record<string, unknown> | null> {
    const safeDir = normalizeNasPath(remoteDirPath, false);
    const manifestRemote = safeDir.endsWith('/manifest.json') ? safeDir : `${safeDir}/manifest.json`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-mread-'));
    try {
      const localFile = path.join(tmpDir, 'manifest.json');
      const { exitCode } = await this.runLocalSftpBatch(
        [`get ${sftpQuote(manifestRemote)} ${sftpQuote(localFile)}`],
        20_000,
      );
      if (exitCode !== 0 || !fs.existsSync(localFile)) return null;
      return JSON.parse(fs.readFileSync(localFile, 'utf8')) as Record<string, unknown>;
    } catch {
      return null;
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  private resolveDefaultMemberSlug(override?: string): string {
    if (override?.trim()) return sanitizeNasSlug(override, 'user', 24);
    const cfg = this.store.getNasStorageConfig();
    if (cfg.defaultMemberSlug?.trim()) return sanitizeNasSlug(cfg.defaultMemberSlug, 'user', 24);
    const profile = this.store.getUserProfile();
    if (profile.displayName?.trim()) return sanitizeNasSlug(profile.displayName, 'user', 24);
    return sanitizeNasSlug(os.userInfo().username, 'user', 24);
  }

  private async probeLocalRemoteDirSizes(
    remoteDirs: string[],
    cancelSignal?: AbortSignal,
  ): Promise<Map<string, number>> {
    const existing = new Map<string, number>();
    const uniqueDirs = Array.from(new Set(remoteDirs.filter(Boolean))).slice(0, 80);
    for (const dir of uniqueDirs) {
      if (cancelSignal?.aborted) break;
      try {
        const { stdout } = await this.runLocalSftpBatch(
          [`-ls -l ${sftpQuote(dir)}`],
          30_000,
          cancelSignal,
        );
        if (!stdout) continue;
        const parsed = parseSftpLsSizes(stdout);
        for (const [nameOrPath, sz] of parsed.entries()) {
          if (nameOrPath.startsWith('/')) {
            existing.set(nameOrPath, sz);
          } else {
            existing.set(`${dir.replace(/\/+$/, '')}/${nameOrPath}`, sz);
          }
        }
      } catch {
        // best-effort: new remote directories don't exist yet
      }
    }
    return existing;
  }

  async pushToNas(input: NasPushInput): Promise<NasTransferResult> {
    const nodeId = (input.nodeId || 'local').trim();
    const nas = this.getRequiredNasPayload();
    const memberSlug = this.resolveDefaultMemberSlug(input.memberSlug);
    const waitSeconds = Math.max(0, Math.min(90, Number(input.waitSeconds ?? 55)));
    const skipExisting = input.skipExisting !== false;

    if (nodeId !== 'local') {
      const node = this.store.getComputeNode(nodeId);
      if (!node) throw new Error('算力节点不存在');
      const remoteNasDir = input.remoteDir
        ? normalizeNasPath(input.remoteDir, false)
        : buildNasArchiveDir({
            projectName: input.projectName || 'compute',
            memberSlug: node.memberUserId || memberSlug,
            label: input.label || (input.jobId ? `job_${input.jobId.slice(0, 8)}` : 'sync'),
            nodeName: node.name,
          });
      const nasBody = {
        host: nas.host,
        ...(nas.fallbackHost ? { fallbackHost: nas.fallbackHost } : {}),
        port: nas.port,
        username: nas.username,
        authMethod: nas.authMethod,
        privateKeyPem: nas.privateKeyPem,
        password: nas.password,
      };
      try {
        // v1.6.0+ async incremental transfer endpoint (zero 10-min cap + per-file resume + background job)
        const res = await this.compute.requestNode<Omit<NasTransferResult, 'nodeId' | 'nodeName'>>(
          nodeId,
          'POST',
          '/nas/transfers/start',
          {
            direction: 'push',
            nas: nasBody,
            remoteDir: remoteNasDir,
            jobId: input.jobId,
            label: input.label,
            paths: input.paths,
            minFileSizeMb: input.minFileSizeMb ?? 0,
            waitSeconds,
            skipExisting,
          },
          Math.max(45_000, Math.round(waitSeconds * 1000) + 35_000),
        );
        return {
          ...res.data,
          nodeId: node.id,
          nodeName: node.name,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/not found|HTTP 404/i.test(msg)) {
          throw err;
        }
        // Seamless fallback for pre-v1.6.0 agents: auto-chunk explicit paths into <=3 files per legacy POST /nas/push
        const explicitPaths = Array.isArray(input.paths) ? input.paths.filter((p) => p && p.trim()) : [];
        const chunks: Array<string[] | undefined> = [];
        if (explicitPaths.length > 3) {
          for (let i = 0; i < explicitPaths.length; i += 3) {
            chunks.push(explicitPaths.slice(i, i + 3));
          }
        } else {
          chunks.push(explicitPaths.length > 0 ? explicitPaths : undefined);
        }

        const mergedFiles: NasTransferFileRecord[] = [];
        const mergedFailed: Array<{ relPath: string; error: string }> = [];
        let mergedBytes = 0;
        let mergedDurationMs = 0;
        let lastManifestPath: string | undefined;
        let lastError: string | undefined;

        for (const chunk of chunks) {
          try {
            const legacy = await this.compute.requestNode<Omit<NasTransferResult, 'nodeId' | 'nodeName'>>(
              nodeId,
              'POST',
              '/nas/push',
              {
                nas: nasBody,
                remoteDir: remoteNasDir,
                jobId: input.jobId,
                paths: chunk,
                minFileSizeMb: input.minFileSizeMb ?? 0,
              },
              600_000,
            );
            mergedFiles.push(...(legacy.data.transferredFiles ?? []));
            mergedFailed.push(...(legacy.data.failedFiles ?? []));
            mergedBytes += legacy.data.totalBytes ?? 0;
            mergedDurationMs += legacy.data.durationMs ?? 0;
            if (legacy.data.manifestPath) lastManifestPath = legacy.data.manifestPath;
            if (!legacy.data.ok && legacy.data.error) lastError = legacy.data.error;
          } catch (legacyErr) {
            const lmsg = legacyErr instanceof Error ? legacyErr.message : String(legacyErr);
            if (/not found|HTTP 404/i.test(lmsg)) {
              throw new Error(
                `算力机「${node.name}」的 Agent 版本较旧，请先点击「一键热升级 Agent」升至 v1.6.0 后再直推 NAS。`,
              );
            }
            mergedFailed.push({ relPath: chunk ? chunk.join(', ') : '*', error: lmsg });
            lastError = lmsg;
          }
        }
        const avgSpeed =
          mergedBytes > 0
            ? Math.round(((mergedBytes / (1024 * 1024)) / Math.max(0.05, mergedDurationMs / 1000)) * 100) / 100
            : 0;
        return {
          ok: mergedFailed.length === 0 && !lastError,
          direction: 'push',
          nodeId: node.id,
          nodeName: node.name,
          remoteNasDir,
          transferredFiles: mergedFiles,
          failedFiles: mergedFailed,
          totalBytes: mergedBytes,
          durationMs: Math.max(1, mergedDurationMs),
          speedMBps: avgSpeed,
          manifestPath: lastManifestPath,
          ...(lastError ? { error: lastError } : {}),
          message:
            chunks.length > 1
              ? `节点「${node.name}」为旧版 Agent，已自动拆分为 ${chunks.length} 批完成；建议点击「一键热升级 Agent」升至 v1.6.0 启用无上限后台托管与断点跳过。`
              : undefined,
        };
      }
    }

    // Local PC -> NAS incremental background-capable push
    let baseDir = input.localDir?.trim() ? path.resolve(input.localDir.trim()) : '';
    let localJobMeta: { id: string; label: string; kind: string; command: string; status: string; exitCode?: number | null; startedAt: string; finishedAt?: string } | null = null;
    let localJobLogPath: string | null = null;

    if (input.jobId) {
      const jobs = await this.compute.listNodeJobs('local');
      const job = jobs.find((j) => j.id === input.jobId);
      if (!job) throw new Error(`未找到本机任务：${input.jobId}`);
      if (!baseDir && job.cwd) baseDir = path.resolve(job.cwd);
      localJobMeta = {
        id: job.id,
        label: job.label,
        kind: job.kind,
        command: job.command,
        status: job.status,
        exitCode: job.exitCode,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
      };
      const logCandidate = path.join(this.store.dataDir, 'local-jobs', job.id, 'output.log');
      if (fs.existsSync(logCandidate)) localJobLogPath = logCandidate;
    }

    if (!baseDir || !fs.existsSync(baseDir)) {
      throw new Error(`找不到要推送的本地目录：${baseDir || '(未指定)'}`);
    }

    const remoteNasDir = input.remoteDir
      ? normalizeNasPath(input.remoteDir, false)
      : buildNasArchiveDir({
          projectName: input.projectName || path.basename(baseDir) || 'local',
          memberSlug,
          label: input.label || localJobMeta?.label || 'local',
          nodeName: 'local',
        });

    const minBytes = Math.round(Math.max(0, Number(input.minFileSizeMb ?? 0)) * 1024 * 1024);
    const candidates: Array<{ rel: string; abs: string; size: number }> = [];
    const seen = new Set<string>();

    const collectFile = (absPath: string) => {
      try {
        const st = fs.statSync(absPath);
        if (!st.isFile()) return;
        if (minBytes > 0 && st.size < minBytes) return;
        const rel = path.relative(baseDir, absPath).replace(/\\/g, '/');
        if (!rel || rel.startsWith('..') || seen.has(rel)) return;
        seen.add(rel);
        candidates.push({ rel, abs: absPath, size: st.size });
      } catch {
        // skip unreadable file
      }
    };

    const walkDir = (dir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkDir(full);
        } else if (entry.isFile()) {
          collectFile(full);
        }
      }
    };

    if (input.paths && input.paths.length > 0) {
      for (const p of input.paths) {
        const clean = p.trim();
        if (!clean) continue;
        const resolved = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(baseDir, clean);
        if (!fs.existsSync(resolved)) continue;
        const st = fs.statSync(resolved);
        if (st.isFile()) collectFile(resolved);
        else if (st.isDirectory()) walkDir(resolved);
      }
    } else {
      walkDir(baseDir);
    }

    const capped = candidates.slice(0, 5000);
    if (capped.length === 0 && !localJobLogPath) {
      return {
        ok: true,
        direction: 'push',
        nodeId: 'local',
        nodeName: '本机设备',
        remoteNasDir,
        transferredFiles: [],
        skippedFiles: [],
        failedFiles: [],
        totalBytes: 0,
        durationMs: 0,
        speedMBps: 0,
        error: '未找到满足条件的可同步文件',
      };
    }

    const transferJobId = `nas-${randomBytes(5).toString('hex')}`;
    const cancelCtrl = new AbortController();
    const labelText = input.label || localJobMeta?.label || remoteNasDir.split('/').filter(Boolean).pop() || 'local';
    const { logPath } = this.compute.createManagedLocalJob(
      {
        id: transferJobId,
        label: `NAS 归档 · ${labelText}`,
        command: `[NAS push] ${capped.length} files -> ${remoteNasDir}`,
        cwd: baseDir,
      },
      () => cancelCtrl.abort(),
    );

    const appendLog = (msg: string) => {
      const t = new Date().toTimeString().slice(0, 8);
      try {
        fs.appendFileSync(logPath, `[${t}] ${msg}\n`, 'utf8');
      } catch {
        // ignore log write failure
      }
    };

    const totalPlannedBytes =
      capped.reduce((acc, c) => acc + c.size, 0) +
      (localJobLogPath && fs.existsSync(localJobLogPath) ? fs.statSync(localJobLogPath).size : 0);

    const t0 = Date.now();
    const transferredFiles: NasTransferFileRecord[] = [];
    const skippedFiles: NasTransferFileRecord[] = [];
    const failedFiles: Array<{ relPath: string; error: string }> = [];
    let uploadedBytes = 0;
    let currentFile: string | undefined;

    const runPushPromise = (async (): Promise<NasTransferResult> => {
      try {
        appendLog(
          `开始本机 NAS 增量归档：${capped.length} 个文件（共 ${(totalPlannedBytes / (1024 * 1024)).toFixed(1)} MB）-> ${remoteNasDir}`,
        );
        const mkdirLines: string[] = [];
        const seenMkdir = new Set<string>();
        const remoteOutputDirs: string[] = [];
        const registerDir = (d: string) => {
          for (const line of buildSftpMkdirLines(d)) {
            if (!seenMkdir.has(line)) {
              seenMkdir.add(line);
              mkdirLines.push(line);
            }
          }
        };

        registerDir(remoteNasDir);
        const outputsRoot = `${remoteNasDir}/outputs`;
        if (capped.length > 0) registerDir(outputsRoot);
        for (const item of capped) {
          const rf = `${outputsRoot}/${item.rel}`;
          const parentDir = rf.slice(0, rf.lastIndexOf('/'));
          registerDir(parentDir);
          remoteOutputDirs.push(parentDir);
        }

        if (mkdirLines.length > 0) {
          const mkRes = await this.runLocalSftpBatch(mkdirLines, 60_000, cancelCtrl.signal);
          if (cancelCtrl.signal.aborted || mkRes.exitCode === 137) {
            appendLog('传输已被用户终止。');
            this.compute.finishManagedLocalJob(transferJobId, 'killed', 137);
            return {
              ok: false,
              direction: 'push',
              nodeId: 'local',
              nodeName: '本机设备',
              remoteNasDir,
              transferJobId,
              transferredFiles,
              skippedFiles,
              failedFiles: [{ relPath: '*', error: '已取消' }],
              totalBytes: totalPlannedBytes,
              durationMs: Math.max(1, Date.now() - t0),
              speedMBps: 0,
              error: '已取消',
            };
          }
          if (mkRes.exitCode !== 0) {
            const msg = (mkRes.stderr || mkRes.stdout || `sftp mkdir exit ${mkRes.exitCode}`)
              .trim()
              .split(/\r?\n/)
              .slice(-4)
              .join(' | ');
            appendLog(`创建远端目录失败：${msg}`);
            this.compute.finishManagedLocalJob(transferJobId, 'failed', 1);
            return {
              ok: false,
              direction: 'push',
              nodeId: 'local',
              nodeName: '本机设备',
              remoteNasDir,
              transferJobId,
              transferredFiles: [],
              skippedFiles: [],
              failedFiles: [{ relPath: '*', error: msg }],
              totalBytes: 0,
              durationMs: Math.max(1, Date.now() - t0),
              speedMBps: 0,
              error: msg,
            };
          }
        }

        const existingSizes =
          skipExisting && remoteOutputDirs.length > 0
            ? await this.probeLocalRemoteDirSizes(remoteOutputDirs, cancelCtrl.signal)
            : new Map<string, number>();
        if (existingSizes.size > 0) {
          appendLog(`增量检查：目标目录已存在 ${existingSizes.size} 个文件，大小一致将自动跳过。`);
        }

        const allManifestFiles: NasTransferFileRecord[] = [];
        for (let i = 0; i < capped.length; i++) {
          if (cancelCtrl.signal.aborted) {
            appendLog('传输已被用户终止。');
            this.compute.finishManagedLocalJob(transferJobId, 'killed', 137);
            return {
              ok: false,
              direction: 'push',
              nodeId: 'local',
              nodeName: '本机设备',
              remoteNasDir,
              transferJobId,
              transferredFiles: transferredFiles.slice(0, 500),
              skippedFiles: skippedFiles.slice(0, 500),
              failedFiles: [...failedFiles, { relPath: '*', error: '已取消' }],
              totalBytes: totalPlannedBytes,
              durationMs: Math.max(1, Date.now() - t0),
              speedMBps: 0,
              error: '已取消',
            };
          }

          const item = capped[i];
          currentFile = item.rel;
          const remoteFile = `${outputsRoot}/${item.rel}`;

          if (skipExisting && existingSizes.get(remoteFile) === item.size) {
            const rec: NasTransferFileRecord = { relPath: item.rel, size: item.size };
            skippedFiles.push(rec);
            allManifestFiles.push(rec);
            appendLog(`[${i + 1}/${capped.length}] SKIP (已存在同名同大小 ${(item.size / (1024 * 1024)).toFixed(1)} MB): ${item.rel}`);
            continue;
          }

          let sha256: string | undefined;
          if (item.size <= 100 * 1024 * 1024) {
            sha256 = await computeFileSha256(item.abs);
          }
          const partFile = `${remoteFile}.part`;
          const ft0 = Date.now();
          try {
            const putRes = await this.runLocalSftpBatch(
              [
                `put ${sftpQuote(item.abs)} ${sftpQuote(partFile)}`,
                `-rm ${sftpQuote(remoteFile)}`,
                `rename ${sftpQuote(partFile)} ${sftpQuote(remoteFile)}`,
              ],
              computePerFileSftpTimeoutMs(item.size),
              cancelCtrl.signal,
            );
            if (cancelCtrl.signal.aborted || putRes.exitCode === 137) {
              appendLog(`[${i + 1}/${capped.length}] CANCELLED: ${item.rel}`);
              this.compute.finishManagedLocalJob(transferJobId, 'killed', 137);
              return {
                ok: false,
                direction: 'push',
                nodeId: 'local',
                nodeName: '本机设备',
                remoteNasDir,
                transferJobId,
                transferredFiles: transferredFiles.slice(0, 500),
                skippedFiles: skippedFiles.slice(0, 500),
                failedFiles: [...failedFiles, { relPath: item.rel, error: '已取消' }],
                totalBytes: totalPlannedBytes,
                durationMs: Math.max(1, Date.now() - t0),
                speedMBps: 0,
                error: '已取消',
              };
            }
            if (putRes.exitCode !== 0) {
              const msg = (putRes.stderr || putRes.stdout || `sftp exit ${putRes.exitCode}`)
                .trim()
                .split(/\r?\n/)
                .slice(-3)
                .join(' | ');
              failedFiles.push({ relPath: item.rel, error: msg });
              appendLog(`[${i + 1}/${capped.length}] FAIL: ${item.rel} -> ${msg}`);
              continue;
            }
          } catch (fErr) {
            const msg = fErr instanceof Error ? fErr.message : String(fErr);
            failedFiles.push({ relPath: item.rel, error: msg });
            appendLog(`[${i + 1}/${capped.length}] FAIL: ${item.rel} -> ${msg}`);
            continue;
          }

          uploadedBytes += item.size;
          const rec: NasTransferFileRecord = { relPath: item.rel, size: item.size, ...(sha256 ? { sha256 } : {}) };
          transferredFiles.push(rec);
          allManifestFiles.push(rec);
          const fSec = Math.max(0.05, (Date.now() - ft0) / 1000);
          const fSpeed = (item.size / (1024 * 1024)) / fSec;
          appendLog(
            `[${i + 1}/${capped.length}] OK ${(item.size / (1024 * 1024)).toFixed(1)} MB in ${fSec.toFixed(1)}s (${fSpeed.toFixed(1)} MB/s): ${item.rel}`,
          );
        }

        const metaLines: string[] = [];
        const tmpManifestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-manifest-'));
        const manifestPath = `${remoteNasDir}/manifest.json`;
        try {
          if (localJobLogPath && fs.existsSync(localJobLogPath)) {
            const logRemote = `${remoteNasDir}/job.log`;
            metaLines.push(`put ${sftpQuote(localJobLogPath)} ${sftpQuote(`${logRemote}.part`)}`);
            metaLines.push(`-rm ${sftpQuote(logRemote)}`);
            metaLines.push(`rename ${sftpQuote(`${logRemote}.part`)} ${sftpQuote(logRemote)}`);
          }
          const manifestLocal = path.join(tmpManifestDir, 'manifest.json');
          const manifest = {
            schemaVersion: 1,
            archivedAt: new Date().toISOString(),
            sourceHostname: os.hostname(),
            sourcePlatform: process.platform,
            remoteNasDir,
            job: localJobMeta,
            totalBytes: totalPlannedBytes,
            fileCount: allManifestFiles.length,
            skippedCount: skippedFiles.length,
            files: allManifestFiles,
          };
          fs.writeFileSync(manifestLocal, JSON.stringify(manifest, null, 2), 'utf8');
          metaLines.push(`put ${sftpQuote(manifestLocal)} ${sftpQuote(`${manifestPath}.part`)}`);
          metaLines.push(`-rm ${sftpQuote(manifestPath)}`);
          metaLines.push(`rename ${sftpQuote(`${manifestPath}.part`)} ${sftpQuote(manifestPath)}`);
          await this.runLocalSftpBatch(metaLines, 120_000, cancelCtrl.signal);
        } finally {
          try {
            fs.rmSync(tmpManifestDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }

        const durationMs = Math.max(1, Date.now() - t0);
        const speedMBps =
          uploadedBytes > 0
            ? Math.round(((uploadedBytes / (1024 * 1024)) / Math.max(0.05, durationMs / 1000)) * 100) / 100
            : 0;
        const okFinal = failedFiles.length === 0;
        const errSummary = failedFiles.length > 0 ? `${failedFiles.length} 个文件上传失败：${failedFiles[0].relPath} (${failedFiles[0].error})` : undefined;
        appendLog(
          `[NAS DONE] 新传 ${transferredFiles.length} 个，跳过 ${skippedFiles.length} 个，失败 ${failedFiles.length} 个，目标：${remoteNasDir}`,
        );
        this.compute.finishManagedLocalJob(transferJobId, okFinal ? 'completed' : 'failed', okFinal ? 0 : 1);
        return {
          ok: okFinal,
          direction: 'push',
          nodeId: 'local',
          nodeName: '本机设备',
          remoteNasDir,
          transferJobId,
          background: false,
          transferredFiles: transferredFiles.slice(0, 500),
          skippedFiles: skippedFiles.slice(0, 500),
          failedFiles: failedFiles.slice(0, 200),
          totalBytes: totalPlannedBytes,
          durationMs,
          speedMBps,
          manifestPath,
          progress: {
            completedFiles: transferredFiles.length,
            skippedFiles: skippedFiles.length,
            totalFiles: capped.length,
            transferredBytes: uploadedBytes,
            totalBytes: totalPlannedBytes,
          },
          ...(errSummary ? { error: errSummary } : {}),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendLog(`[NAS ERROR] ${msg}`);
        this.compute.finishManagedLocalJob(transferJobId, 'failed', 1);
        return {
          ok: false,
          direction: 'push',
          nodeId: 'local',
          nodeName: '本机设备',
          remoteNasDir,
          transferJobId,
          transferredFiles: transferredFiles.slice(0, 500),
          skippedFiles: skippedFiles.slice(0, 500),
          failedFiles: [...failedFiles, { relPath: '*', error: msg }],
          totalBytes: totalPlannedBytes,
          durationMs: Math.max(1, Date.now() - t0),
          speedMBps: 0,
          error: msg,
        };
      }
    })();

    // Prevent unhandled rejection if caller already returned in background mode
    runPushPromise.catch(() => {});

    if (waitSeconds <= 0) {
      return {
        ok: true,
        direction: 'push',
        nodeId: 'local',
        nodeName: '本机设备',
        remoteNasDir,
        transferJobId,
        background: true,
        transferredFiles: [],
        skippedFiles: [],
        failedFiles: [],
        totalBytes: totalPlannedBytes,
        durationMs: Math.max(1, Date.now() - t0),
        speedMBps: 0,
        progress: {
          completedFiles: 0,
          skippedFiles: 0,
          totalFiles: capped.length,
          transferredBytes: 0,
          totalBytes: totalPlannedBytes,
          currentFile,
        },
      };
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const raced = await Promise.race([
      runPushPromise.then((res) => ({ done: true as const, res })),
      new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), Math.round(waitSeconds * 1000));
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (raced.done) {
      return raced.res;
    }

    const elapsedMs = Math.max(1, Date.now() - t0);
    const curSpeed =
      uploadedBytes > 0
        ? Math.round(((uploadedBytes / (1024 * 1024)) / Math.max(0.05, elapsedMs / 1000)) * 100) / 100
        : 0;
    return {
      ok: true,
      direction: 'push',
      nodeId: 'local',
      nodeName: '本机设备',
      remoteNasDir,
      transferJobId,
      background: true,
      transferredFiles: transferredFiles.slice(0, 500),
      skippedFiles: skippedFiles.slice(0, 500),
      failedFiles: failedFiles.slice(0, 200),
      totalBytes: totalPlannedBytes,
      durationMs: elapsedMs,
      speedMBps: curSpeed,
      progress: {
        completedFiles: transferredFiles.length,
        skippedFiles: skippedFiles.length,
        totalFiles: capped.length,
        transferredBytes: uploadedBytes,
        totalBytes: totalPlannedBytes,
        currentFile,
      },
    };
  }

  async pullFromNas(input: NasPullInput): Promise<NasTransferResult> {
    const safeRemote = normalizeNasPath(input.remotePath, false);
    const nodeId = (input.nodeId || 'local').trim();
    const nas = this.getRequiredNasPayload();
    const waitSeconds = Math.max(0, Math.min(90, Number(input.waitSeconds ?? 55)));

    if (nodeId !== 'local') {
      const node = this.store.getComputeNode(nodeId);
      if (!node) throw new Error('算力节点不存在');
      const nasBody = {
        host: nas.host,
        ...(nas.fallbackHost ? { fallbackHost: nas.fallbackHost } : {}),
        port: nas.port,
        username: nas.username,
        authMethod: nas.authMethod,
        privateKeyPem: nas.privateKeyPem,
        password: nas.password,
      };
      try {
        const res = await this.compute.requestNode<Omit<NasTransferResult, 'nodeId' | 'nodeName'>>(
          nodeId,
          'POST',
          '/nas/transfers/start',
          {
            direction: 'pull',
            nas: nasBody,
            remotePath: safeRemote,
            destSubdir: input.destDir?.trim() || 'datasets/from-nas',
            waitSeconds,
          },
          Math.max(45_000, Math.round(waitSeconds * 1000) + 35_000),
        );
        return {
          ...res.data,
          nodeId: node.id,
          nodeName: node.name,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/not found|HTTP 404/i.test(msg)) {
          throw err;
        }
        try {
          const legacy = await this.compute.requestNode<Omit<NasTransferResult, 'nodeId' | 'nodeName'>>(
            nodeId,
            'POST',
            '/nas/pull',
            {
              nas: nasBody,
              remotePath: safeRemote,
              destSubdir: input.destDir?.trim() || 'datasets/from-nas',
            },
            600_000,
          );
          return {
            ...legacy.data,
            nodeId: node.id,
            nodeName: node.name,
          };
        } catch (legacyErr) {
          const lmsg = legacyErr instanceof Error ? legacyErr.message : String(legacyErr);
          if (/not found|HTTP 404/i.test(lmsg)) {
            throw new Error(
              `算力机「${node.name}」的 Agent 版本较旧，请先点击「一键热升级 Agent」升至 v1.6.0 后再从 NAS 拉取。`,
            );
          }
          throw legacyErr;
        }
      }
    }

    // Local PC background-capable pull from NAS
    const destDir = input.destDir?.trim()
      ? path.resolve(input.destDir.trim())
      : path.join(os.homedir(), 'Downloads', 'TheTeam-NAS');
    fs.mkdirSync(destDir, { recursive: true });

    const transferJobId = `nas-${randomBytes(5).toString('hex')}`;
    const cancelCtrl = new AbortController();
    const leaf = safeRemote.split('/').filter(Boolean).pop() || 'data';
    const { logPath } = this.compute.createManagedLocalJob(
      {
        id: transferJobId,
        label: `NAS 拉取 · ${leaf}`,
        command: `[NAS pull] ${safeRemote} -> ${destDir}`,
        cwd: destDir,
      },
      () => cancelCtrl.abort(),
    );

    const appendLog = (msg: string) => {
      const t = new Date().toTimeString().slice(0, 8);
      try {
        fs.appendFileSync(logPath, `[${t}] ${msg}\n`, 'utf8');
      } catch {
        // ignore
      }
    };

    const t0 = Date.now();
    const runPullPromise = (async (): Promise<NasTransferResult> => {
      try {
        appendLog(`开始从 NAS 拉取：${safeRemote} -> ${destDir}`);
        let res = await this.runLocalSftpBatch(
          [`get -r ${sftpQuote(safeRemote)} ${sftpQuote(destDir)}`],
          14_400_000,
          cancelCtrl.signal,
        );
        if (cancelCtrl.signal.aborted || res.exitCode === 137) {
          appendLog('NAS 拉取已被用户终止。');
          this.compute.finishManagedLocalJob(transferJobId, 'killed', 137);
          return {
            ok: false,
            direction: 'pull',
            nodeId: 'local',
            nodeName: '本机设备',
            remoteNasDir: safeRemote,
            localTargetDir: destDir,
            transferJobId,
            transferredFiles: [],
            failedFiles: [{ relPath: safeRemote, error: '已取消' }],
            totalBytes: 0,
            durationMs: Math.max(1, Date.now() - t0),
            speedMBps: 0,
            error: '已取消',
          };
        }
        if (res.exitCode !== 0) {
          res = await this.runLocalSftpBatch(
            [`get ${sftpQuote(safeRemote)} ${sftpQuote(destDir)}`],
            14_400_000,
            cancelCtrl.signal,
          );
        }
        if (cancelCtrl.signal.aborted || res.exitCode === 137) {
          appendLog('NAS 拉取已被用户终止。');
          this.compute.finishManagedLocalJob(transferJobId, 'killed', 137);
          return {
            ok: false,
            direction: 'pull',
            nodeId: 'local',
            nodeName: '本机设备',
            remoteNasDir: safeRemote,
            localTargetDir: destDir,
            transferJobId,
            transferredFiles: [],
            failedFiles: [{ relPath: safeRemote, error: '已取消' }],
            totalBytes: 0,
            durationMs: Math.max(1, Date.now() - t0),
            speedMBps: 0,
            error: '已取消',
          };
        }
        const durationMs = Math.max(1, Date.now() - t0);
        if (res.exitCode !== 0) {
          const msg = (res.stderr || res.stdout || `sftp exit ${res.exitCode}`).trim().split(/\r?\n/).slice(-4).join(' | ');
          appendLog(`NAS 拉取失败：${msg}`);
          this.compute.finishManagedLocalJob(transferJobId, 'failed', 1);
          return {
            ok: false,
            direction: 'pull',
            nodeId: 'local',
            nodeName: '本机设备',
            remoteNasDir: safeRemote,
            localTargetDir: destDir,
            transferJobId,
            transferredFiles: [],
            failedFiles: [{ relPath: safeRemote, error: msg }],
            totalBytes: 0,
            durationMs,
            speedMBps: 0,
            error: msg,
          };
        }

        const pulledRoot = path.join(destDir, leaf);
        const transferredFiles: NasTransferFileRecord[] = [];
        let totalBytes = 0;

        const scanPulled = (p: string) => {
          if (!fs.existsSync(p)) return;
          const st = fs.statSync(p);
          if (st.isFile()) {
            totalBytes += st.size;
            transferredFiles.push({
              relPath: path.relative(destDir, p).replace(/\\/g, '/'),
              size: st.size,
            });
          } else if (st.isDirectory()) {
            for (const ent of fs.readdirSync(p, { withFileTypes: true })) {
              scanPulled(path.join(p, ent.name));
            }
          }
        };
        scanPulled(pulledRoot);

        const speedMBps = Math.round(((totalBytes / (1024 * 1024)) / Math.max(0.05, durationMs / 1000)) * 100) / 100;
        appendLog(`[NAS DONE] 拉取完成：${transferredFiles.length} 个文件（${(totalBytes / (1024 * 1024)).toFixed(1)} MB，${speedMBps} MB/s）-> ${destDir}`);
        this.compute.finishManagedLocalJob(transferJobId, 'completed', 0);
        return {
          ok: true,
          direction: 'pull',
          nodeId: 'local',
          nodeName: '本机设备',
          remoteNasDir: safeRemote,
          localTargetDir: destDir,
          transferJobId,
          background: false,
          transferredFiles: transferredFiles.slice(0, 500),
          failedFiles: [],
          totalBytes,
          durationMs,
          speedMBps,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendLog(`[NAS ERROR] ${msg}`);
        this.compute.finishManagedLocalJob(transferJobId, 'failed', 1);
        return {
          ok: false,
          direction: 'pull',
          nodeId: 'local',
          nodeName: '本机设备',
          remoteNasDir: safeRemote,
          localTargetDir: destDir,
          transferJobId,
          transferredFiles: [],
          failedFiles: [{ relPath: safeRemote, error: msg }],
          totalBytes: 0,
          durationMs: Math.max(1, Date.now() - t0),
          speedMBps: 0,
          error: msg,
        };
      }
    })();

    runPullPromise.catch(() => {});

    if (waitSeconds <= 0) {
      return {
        ok: true,
        direction: 'pull',
        nodeId: 'local',
        nodeName: '本机设备',
        remoteNasDir: safeRemote,
        localTargetDir: destDir,
        transferJobId,
        background: true,
        transferredFiles: [],
        failedFiles: [],
        totalBytes: 0,
        durationMs: Math.max(1, Date.now() - t0),
        speedMBps: 0,
      };
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const raced = await Promise.race([
      runPullPromise.then((res) => ({ done: true as const, res })),
      new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), Math.round(waitSeconds * 1000));
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (raced.done) {
      return raced.res;
    }

    return {
      ok: true,
      direction: 'pull',
      nodeId: 'local',
      nodeName: '本机设备',
      remoteNasDir: safeRemote,
      localTargetDir: destDir,
      transferJobId,
      background: true,
      transferredFiles: [],
      failedFiles: [],
      totalBytes: 0,
      durationMs: Math.max(1, Date.now() - t0),
      speedMBps: 0,
    };
  }
}
