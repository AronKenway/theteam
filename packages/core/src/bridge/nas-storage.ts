import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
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

const ALLOWED_NAS_ROOTS = ['/_inbox', '/projects', '/_staging'] as const;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.mypy_cache']);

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

export class NasStorageManager {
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
    const lines = [
      `NAS Shared Transfer Hub "${cfg.name}" is ENABLED via SFTP (${cfg.username}@${cfg.host}:${cfg.port}${smbHint}).`,
      '  - Directory conventions inside chroot:',
      '    * /_inbox/<project>/ : shared input datasets/meshes uploaded for cross-machine access',
      '    * /projects/<project>/<member>/<YYYYMMDD_HHMM>_<label>_<node>/ : archived compute outputs + manifest.json',
      '    * /_staging/ : temporary cross-machine handoff',
      `  - Default member folder: ${cfg.defaultMemberSlug || 'auto'}; large-file auto-archive threshold: ${cfg.largeFileThresholdMb} MB.`,
      '  - Tools: compute_nas_list (browse NAS directories), compute_nas_push (archive local/remote job outputs directly to NAS), compute_nas_pull (download datasets/results from NAS onto local or a compute node).',
      '  - Never pull giant raw datasets into /workspace via compute_sync_pull; keep heavy files on NAS or compute node local SSD and pull only summaries/plots or pull directly to the target node.',
    ];
    return lines.join('\n');
  }

  saveConfig(input: SaveNasStorageInput): NasStorageConfig {
    return this.store.saveNasStorageConfig(input);
  }

  getEffectiveNodeSyncMode(nodeId: string): NasAutoSyncMode {
    const cfg = this.store.getNasStorageConfig();
    if (!cfg.enabled || !cfg.host) return 'off';
    return cfg.nodeSyncModes[nodeId] ?? cfg.autoSyncMode ?? 'off';
  }

  private getRequiredNasPayload(): {
    host: string;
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
      port: cfg.port || 2222,
      username: cfg.username || 'datatransfer',
      authMethod: cfg.authMethod,
      privateKeyPath: cfg.privateKeyPath,
      privateKeyPem: secrets.privateKeyPem,
      password: secrets.password,
    };
  }

  private async runLocalSftpBatch(
    batchLines: string[],
    timeoutMs = 180_000,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const nas = this.getRequiredNasPayload();
    const sftpBin = findLocalSftpBin();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-local-'));

    try {
      const batchFile = path.join(tmpDir, 'batch.txt');
      fs.writeFileSync(batchFile, `${batchLines.join('\n')}\n`, 'utf8');

      const env: NodeJS.ProcessEnv = { ...process.env };
      const args: string[] = [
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
              await execFileAsync(
                'icacls',
                [keyPath, '/inheritance:r', '/grant:r', `${process.env.USERNAME || ''}:(R,W)`],
                { timeout: 6000, windowsHide: true },
              );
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

      args.push('-b', batchFile, `${nas.username}@${nas.host}`);

      return await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(sftpBin, args, {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          killProcessTree(child);
          reject(new Error(`SFTP 传输超时 (${Math.round(timeoutMs / 1000)}s)`));
        }, timeoutMs);

        child.stdout?.on('data', (d: Buffer) => {
          stdout += d.toString('utf8');
        });
        child.stderr?.on('data', (d: Buffer) => {
          stderr += d.toString('utf8');
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ exitCode: code ?? 1, stdout, stderr });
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
              port: nas.port,
              username: nas.username,
              authMethod: nas.authMethod,
              privateKeyPem: nas.privateKeyPem,
              password: nas.password,
            },
          },
          55_000,
        );
        return {
          ok: Boolean(res.data.ok),
          nodeId: node.id,
          nodeName: node.name,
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

    // Local PC -> NAS real 8 MiB atomic upload + rename + cleanup speedtest
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-bench-'));
    try {
      const nas = this.getRequiredNasPayload();
      const blobSize = 8 * 1024 * 1024;
      const blobFile = path.join(tmpDir, 'probe.bin');
      fs.writeFileSync(blobFile, randomBytes(blobSize));
      const tag = `.tt_probe_${randomBytes(5).toString('hex')}`;
      const partRemote = `/_staging/${tag}.part`;
      const finalRemote = `/_staging/${tag}.bin`;

      const t0 = Date.now();
      const { exitCode, stdout, stderr } = await this.runLocalSftpBatch(
        [
          'ls -1 /',
          `put ${sftpQuote(blobFile)} ${sftpQuote(partRemote)}`,
          `rename ${sftpQuote(partRemote)} ${sftpQuote(finalRemote)}`,
          `-rm ${sftpQuote(finalRemote)}`,
        ],
        45_000,
      );
      const elapsedMs = Math.max(1, Date.now() - t0);
      if (exitCode !== 0) {
        const tail = (stderr || stdout || `sftp exit ${exitCode}`).trim().split(/\r?\n/).slice(-3).join(' | ');
        const vpnHint = /timed out|unreachable|refused|closed/i.test(tail)
          ? await detectWindowsVpnRouteHint(nas.host)
          : undefined;
        return {
          ok: false,
          nodeId: 'local',
          nodeName: '本机设备',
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
      return {
        ok: true,
        nodeId: 'local',
        nodeName: '本机设备',
        latencyMs: elapsedMs,
        uploadMBps,
        directories: dirs,
        detail: `本机直连 NAS SFTP 正常（实测写入 ${uploadMBps} MB/s，目录：${dirs.join(', ') || '已验证'}）`,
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

  async pushToNas(input: NasPushInput): Promise<NasTransferResult> {
    const nodeId = (input.nodeId || 'local').trim();
    const nas = this.getRequiredNasPayload();
    const memberSlug = this.resolveDefaultMemberSlug(input.memberSlug);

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
      try {
        const res = await this.compute.requestNode<Omit<NasTransferResult, 'nodeId' | 'nodeName'>>(
          nodeId,
          'POST',
          '/nas/push',
          {
            nas: {
              host: nas.host,
              port: nas.port,
              username: nas.username,
              authMethod: nas.authMethod,
              privateKeyPem: nas.privateKeyPem,
              password: nas.password,
            },
            remoteDir: remoteNasDir,
            jobId: input.jobId,
            paths: input.paths,
            minFileSizeMb: input.minFileSizeMb ?? 0,
          },
          600_000,
        );
        return {
          ...res.data,
          nodeId: node.id,
          nodeName: node.name,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not found|HTTP 404/i.test(msg)) {
          throw new Error(
            `算力机「${node.name}」的 Agent 版本较旧，请先点击「一键热升级 Agent」升至 v1.4.0 后再直推 NAS。`,
          );
        }
        throw err;
      }
    }

    // Local PC -> NAS push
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

    const capped = candidates.slice(0, 500);
    if (capped.length === 0 && !localJobLogPath) {
      return {
        ok: true,
        direction: 'push',
        nodeId: 'local',
        nodeName: '本机设备',
        remoteNasDir,
        transferredFiles: [],
        failedFiles: [],
        totalBytes: 0,
        durationMs: 0,
        speedMBps: 0,
        error: '未找到满足条件的可同步文件',
      };
    }

    const mkdirLines: string[] = [];
    const seenMkdir = new Set<string>();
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

    const transferredFiles: NasTransferFileRecord[] = [];
    const putLines: string[] = [];
    let totalBytes = 0;

    for (const item of capped) {
      let sha256: string | undefined;
      if (item.size <= 100 * 1024 * 1024) {
        sha256 = await computeFileSha256(item.abs);
      }
      transferredFiles.push({ relPath: item.rel, size: item.size, ...(sha256 ? { sha256 } : {}) });
      totalBytes += item.size;
      const remoteFile = `${outputsRoot}/${item.rel}`;
      registerDir(remoteFile.slice(0, remoteFile.lastIndexOf('/')));
      const partFile = `${remoteFile}.part`;
      putLines.push(`put ${sftpQuote(item.abs)} ${sftpQuote(partFile)}`);
      putLines.push(`-rm ${sftpQuote(remoteFile)}`);
      putLines.push(`rename ${sftpQuote(partFile)} ${sftpQuote(remoteFile)}`);
    }

    if (localJobLogPath) {
      totalBytes += fs.statSync(localJobLogPath).size;
      const logRemote = `${remoteNasDir}/job.log`;
      putLines.push(`put ${sftpQuote(localJobLogPath)} ${sftpQuote(`${logRemote}.part`)}`);
      putLines.push(`-rm ${sftpQuote(logRemote)}`);
      putLines.push(`rename ${sftpQuote(`${logRemote}.part`)} ${sftpQuote(logRemote)}`);
    }

    const tmpManifestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-manifest-'));
    try {
      const manifestPath = `${remoteNasDir}/manifest.json`;
      const manifestLocal = path.join(tmpManifestDir, 'manifest.json');
      const manifest = {
        schemaVersion: 1,
        archivedAt: new Date().toISOString(),
        sourceHostname: os.hostname(),
        sourcePlatform: process.platform,
        remoteNasDir,
        job: localJobMeta,
        totalBytes,
        fileCount: transferredFiles.length,
        files: transferredFiles,
      };
      fs.writeFileSync(manifestLocal, JSON.stringify(manifest, null, 2), 'utf8');
      putLines.push(`put ${sftpQuote(manifestLocal)} ${sftpQuote(`${manifestPath}.part`)}`);
      putLines.push(`-rm ${sftpQuote(manifestPath)}`);
      putLines.push(`rename ${sftpQuote(`${manifestPath}.part`)} ${sftpQuote(manifestPath)}`);

      const t0 = Date.now();
      const { exitCode, stdout, stderr } = await this.runLocalSftpBatch(
        [...mkdirLines, ...putLines],
        600_000,
      );
      const durationMs = Math.max(1, Date.now() - t0);
      if (exitCode !== 0) {
        const msg = (stderr || stdout || `sftp exit ${exitCode}`).trim().split(/\r?\n/).slice(-4).join(' | ');
        return {
          ok: false,
          direction: 'push',
          nodeId: 'local',
          nodeName: '本机设备',
          remoteNasDir,
          transferredFiles: [],
          failedFiles: [{ relPath: '*', error: msg }],
          totalBytes: 0,
          durationMs,
          speedMBps: 0,
          error: msg,
        };
      }

      const speedMBps = Math.round(((totalBytes / (1024 * 1024)) / Math.max(0.05, durationMs / 1000)) * 100) / 100;
      return {
        ok: true,
        direction: 'push',
        nodeId: 'local',
        nodeName: '本机设备',
        remoteNasDir,
        transferredFiles,
        failedFiles: [],
        totalBytes,
        durationMs,
        speedMBps,
        manifestPath,
      };
    } finally {
      try {
        fs.rmSync(tmpManifestDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  async pullFromNas(input: NasPullInput): Promise<NasTransferResult> {
    const safeRemote = normalizeNasPath(input.remotePath, false);
    const nodeId = (input.nodeId || 'local').trim();
    const nas = this.getRequiredNasPayload();

    if (nodeId !== 'local') {
      const node = this.store.getComputeNode(nodeId);
      if (!node) throw new Error('算力节点不存在');
      try {
        const res = await this.compute.requestNode<Omit<NasTransferResult, 'nodeId' | 'nodeName'>>(
          nodeId,
          'POST',
          '/nas/pull',
          {
            nas: {
              host: nas.host,
              port: nas.port,
              username: nas.username,
              authMethod: nas.authMethod,
              privateKeyPem: nas.privateKeyPem,
              password: nas.password,
            },
            remotePath: safeRemote,
            destSubdir: input.destDir?.trim() || 'datasets/from-nas',
          },
          600_000,
        );
        return {
          ...res.data,
          nodeId: node.id,
          nodeName: node.name,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not found|HTTP 404/i.test(msg)) {
          throw new Error(
            `算力机「${node.name}」的 Agent 版本较旧，请先点击「一键热升级 Agent」升至 v1.4.0 后再从 NAS 拉取。`,
          );
        }
        throw err;
      }
    }

    // Local PC pull from NAS
    const destDir = input.destDir?.trim()
      ? path.resolve(input.destDir.trim())
      : path.join(os.homedir(), 'Downloads', 'TheTeam-NAS');
    fs.mkdirSync(destDir, { recursive: true });

    const t0 = Date.now();
    let res = await this.runLocalSftpBatch(
      [`get -r ${sftpQuote(safeRemote)} ${sftpQuote(destDir)}`],
      600_000,
    );
    if (res.exitCode !== 0) {
      res = await this.runLocalSftpBatch(
        [`get ${sftpQuote(safeRemote)} ${sftpQuote(destDir)}`],
        600_000,
      );
    }
    const durationMs = Math.max(1, Date.now() - t0);
    if (res.exitCode !== 0) {
      const msg = (res.stderr || res.stdout || `sftp exit ${res.exitCode}`).trim().split(/\r?\n/).slice(-4).join(' | ');
      return {
        ok: false,
        direction: 'pull',
        nodeId: 'local',
        nodeName: '本机设备',
        remoteNasDir: safeRemote,
        localTargetDir: destDir,
        transferredFiles: [],
        failedFiles: [{ relPath: safeRemote, error: msg }],
        totalBytes: 0,
        durationMs,
        speedMBps: 0,
        error: msg,
      };
    }

    const leaf = safeRemote.split('/').filter(Boolean).pop() || '';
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
    return {
      ok: true,
      direction: 'pull',
      nodeId: 'local',
      nodeName: '本机设备',
      remoteNasDir: safeRemote,
      localTargetDir: destDir,
      transferredFiles: transferredFiles.slice(0, 500),
      failedFiles: [],
      totalBytes,
      durationMs,
      speedMBps,
    };
  }
}
