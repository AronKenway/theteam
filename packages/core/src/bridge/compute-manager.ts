import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  COLAB_COMPUTE_NODE_ID,
  type ComputeAgentUpgradeResult,
  type ComputeDeployBundle,
  type ComputeGpuMetric,
  type ComputeInvitePayload,
  type ComputeInviteResult,
  type ComputeJobLogsResult,
  type ComputeJobRecord,
  type ComputeMemberRecord,
  type ComputeNode,
  type ComputeNodeMetrics,
  type ComputePolicy,
  type ComputeRelayProvisionResult,
  type ComputeSyncPullResult,
  type ComputeSyncPushResult,
  type ProviderId,
  type RunComputeJobInput,
  type VpsProfile,
} from '@theteam/shared';
import { killProcessTree, logProcessKillAudit, resolveSshBinary } from '../process-utils.js';
import type { HarnessStore } from '../storage/workspace-store.js';
import { ColabComputeDriver } from './colab-driver.js';
import { buildSshBaseArgs, buildSshEnv } from './ssh-relay.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadComputeAgentSource(): string {
  const candidates = [
    path.join(__dirname, 'compute-agent.py'),
    path.join(__dirname, '../../src/bridge/compute-agent.py'),
    path.join(__dirname, 'bridge/compute-agent.py'),
    path.join(process.cwd(), 'packages/core/src/bridge/compute-agent.py'),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return fs.readFileSync(cand, 'utf8');
    }
  }
  throw new Error('Missing compute-agent.py asset in core bundle');
}

export function getBundledComputeAgentVersion(): string {
  try {
    const src = loadComputeAgentSource();
    const m = src.match(/^AGENT_VERSION\s*=\s*"([^"]+)"/m);
    return m?.[1] || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function pickFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate local port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

const MISSING_SSH_CLIENT_MESSAGE =
  '本机未找到 OpenSSH 客户端 (ssh.exe)，无法建立加密中继隧道。请在 Windows「设置 → 系统 → 可选功能」中安装「OpenSSH 客户端」（或安装 Git for Windows）后重试。';

let cachedWindowsUserSid: string | null | undefined;

async function resolveCurrentWindowsUserSid(): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  if (cachedWindowsUserSid !== undefined) return cachedWindowsUserSid;
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const whoamiBin = fs.existsSync(path.join(sysRoot, 'System32', 'whoami.exe'))
    ? path.join(sysRoot, 'System32', 'whoami.exe')
    : 'whoami';
  try {
    const { stdout } = await execFileAsync(whoamiBin, ['/user', '/fo', 'csv', '/nh'], {
      timeout: 4_000,
      windowsHide: true,
    });
    const m = stdout.match(/S-1-5-[\d-]+/i);
    cachedWindowsUserSid = m ? m[0] : null;
  } catch {
    cachedWindowsUserSid = null;
  }
  return cachedWindowsUserSid;
}

async function lockDownWindowsKeyFile(keyPath: string): Promise<void> {
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      // ignore
    }
    return;
  }
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const icaclsBin = fs.existsSync(path.join(sysRoot, 'System32', 'icacls.exe'))
    ? path.join(sysRoot, 'System32', 'icacls.exe')
    : 'icacls';
  const sid = await resolveCurrentWindowsUserSid();
  const principal = sid ? `*${sid}` : os.userInfo().username;
  try {
    await execFileAsync(icaclsBin, [keyPath, '/inheritance:r', '/grant:r', `${principal}:(R,W)`], {
      timeout: 5_000,
      windowsHide: true,
    });
  } catch {
    if (sid) {
      // Fallback to username if SID grant fails on unusual environments
      try {
        await execFileAsync(
          icaclsBin,
          [keyPath, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(R,W)`],
          { timeout: 5_000, windowsHide: true },
        );
      } catch {
        // best effort
      }
    }
  }
}

async function waitForLocalTcpPort(
  port: number,
  timeoutMs: number,
  shouldAbort?: () => boolean,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shouldAbort?.()) return false;
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      const done = (v: boolean) => {
        sock.removeAllListeners();
        sock.destroy();
        resolve(v);
      };
      sock.setTimeout(350);
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
      sock.once('timeout', () => done(false));
    });
    if (ok) return true;
    if (shouldAbort?.()) return false;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function runSshWithStdin(params: {
  profile: VpsProfile;
  password: string | null;
  remoteCommand: string;
  stdinText?: string;
  timeoutMs: number;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const sshBin = resolveSshBinary();
  if (!sshBin) {
    return Promise.reject(new Error(MISSING_SSH_CLIENT_MESSAGE));
  }
  const sshArgs = buildSshBaseArgs(params.profile);
  const sshEnv = buildSshEnv(params.profile, params.password);
  return new Promise((resolve, reject) => {
    const child = spawn(sshBin, [...sshArgs, params.remoteCommand], {
      env: sshEnv,
      stdio: [params.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      killProcessTree(child);
      reject(new Error(`VPS SSH 操作超时 (${Math.round(params.timeoutMs / 1000)}s)`));
    }, params.timeoutMs);

    if (params.stdinText !== undefined && child.stdin) {
      child.stdin.write(params.stdinText, 'utf8');
      child.stdin.end();
    }
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      err += d.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout: out, stderr: err, exitCode: code ?? 1 });
    });
  });
}

function httpJsonRequest<T>(params: {
  host: string;
  port: number;
  method: 'GET' | 'POST';
  urlPath: string;
  token: string;
  deviceId?: string;
  body?: unknown;
  timeoutMs: number;
}): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const payload = params.body !== undefined ? Buffer.from(JSON.stringify(params.body), 'utf8') : null;
    const req = http.request(
      {
        hostname: params.host,
        port: params.port,
        path: params.urlPath,
        method: params.method,
        headers: {
          Authorization: `Bearer ${params.token}`,
          ...(params.deviceId ? { 'X-Compute-Device-Id': params.deviceId } : {}),
          Accept: 'application/json',
          ...(payload
            ? {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': String(payload.length),
              }
            : {}),
        },
        timeout: params.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('error', reject);
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          try {
            const parsed = JSON.parse(text || '{}') as T;
            resolve({ status, data: parsed });
          } catch {
            reject(new Error(`Agent 返回非 JSON 响应 (HTTP ${status}): ${text.slice(0, 200)}`));
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`连接算力节点超时 (${params.timeoutMs}ms)`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function queryLocalNvidiaGpus(): Promise<ComputeGpuMetric[]> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      [
        '--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu,driver_version',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 4000, windowsHide: true },
    );
    const gpus: ComputeGpuMetric[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const parts = rawLine.split(',').map((s) => s.trim());
      if (parts.length < 5) continue;
      const index = Number(parts[0]);
      const memoryUsedMiB = Math.round(Number(parts[2]));
      const memoryTotalMiB = Math.round(Number(parts[3]));
      const utilizationPct = Math.round(Number(parts[4]));
      if (!Number.isFinite(index) || !Number.isFinite(memoryTotalMiB)) continue;
      gpus.push({
        index,
        name: parts[1],
        memoryUsedMiB,
        memoryTotalMiB,
        utilizationPct: Number.isFinite(utilizationPct) ? utilizationPct : 0,
        temperatureC: parts[5] && Number.isFinite(Number(parts[5])) ? Math.round(Number(parts[5])) : undefined,
        driverVersion: parts[6] || undefined,
      });
    }
    return gpus;
  } catch {
    return [];
  }
}

async function probeLocalRuntimes(): Promise<ComputeNodeMetrics['runtimes']> {
  const runtimes: ComputeNodeMetrics['runtimes'] = {
    node: `${process.version} (${process.execPath})`,
  };
  const whereBin = process.platform === 'win32' ? 'where.exe' : 'which';
  const tryCmd = async (bin: string, args: string[]): Promise<string | undefined> => {
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 2500, windowsHide: true });
      return (stdout || stderr).trim().split(/\r?\n/)[0]?.trim() || undefined;
    } catch {
      return undefined;
    }
  };
  const [pyVer, matlabPath] = await Promise.all([
    tryCmd(process.platform === 'win32' ? 'python' : 'python3', ['--version']),
    tryCmd(whereBin, ['matlab']),
  ]);
  if (pyVer) runtimes.python = pyVer;
  if (matlabPath) runtimes.matlab = matlabPath;
  return runtimes;
}

/**
 * Generates an Ed25519 keypair in an ephemeral temp directory and returns PEM + pub line,
 * leaving zero key files behind on disk (the private key is encrypted inside SQLite).
 */
async function generateEphemeralEd25519KeyPair(comment: string): Promise<{
  privateKeyPem: string;
  publicKeyLine: string;
  fingerprint?: string;
}> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-compute-key-'));
  const keyPath = path.join(tmpDir, 'id_ed25519');
  const pubPath = `${keyPath}.pub`;
  try {
    const keygenBin = process.platform === 'win32' ? 'ssh-keygen.exe' : 'ssh-keygen';
    await execFileAsync(keygenBin, ['-t', 'ed25519', '-N', '', '-C', comment, '-f', keyPath, '-q'], {
      timeout: 15_000,
      windowsHide: true,
    });
    const privateKeyPem = fs.readFileSync(keyPath, 'utf8');
    const publicKeyLine = fs.readFileSync(pubPath, 'utf8').trim();
    if (!publicKeyLine.startsWith('ssh-ed25519 ')) {
      throw new Error('生成的 Ed25519 公钥格式无效');
    }
    let fingerprint: string | undefined;
    try {
      const { stdout } = await execFileAsync(keygenBin, ['-lf', pubPath], {
        timeout: 5_000,
        windowsHide: true,
      });
      fingerprint = stdout.trim().split(/\s+/)[1];
    } catch {
      // optional
    }
    return { privateKeyPem, publicKeyLine, fingerprint };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Builds an idempotent, strictly isolated VPS setup script that creates a nologin
 * SSH-forwarding-only account (`theteam-tunnel`) completely separate from `claudeweb`.
 * The authorized_keys entry restricts the compute host key to ONLY binding loopback
 * `127.0.0.1:<relayPort>` — zero shell access, zero PTY, zero access to Claude files.
 */
export function buildVpsRelayProvisionScript(params: {
  tunnelUser: string;
  relayPort: number;
  nodeId: string;
}): string {
  const safeUser = params.tunnelUser.replace(/[^a-zA-Z0-9_-]/g, '') || 'theteam-tunnel';
  const safeTag = params.nodeId.replace(/[^a-zA-Z0-9_-]/g, '') || 'node';
  const marker = `theteam-compute:${safeTag}`;
  const port = Math.round(params.relayPort);

  return [
    'set -e',
    'export PATH="/usr/sbin:/sbin:/usr/local/sbin:$PATH"',
    'KEY=$(cat)',
    '[ -n "$KEY" ] || { echo "EMPTY_KEY" >&2; exit 2; }',
    `TUSER="${safeUser}"`,
    'if ! id -u "$TUSER" >/dev/null 2>&1; then',
    '  NOLOGIN=$(command -v nologin || echo /usr/sbin/nologin)',
    '  [ -x "$NOLOGIN" ] || NOLOGIN=/bin/false',
    '  if command -v useradd >/dev/null 2>&1; then',
    '    useradd -m -s "$NOLOGIN" "$TUSER"',
    '  else',
    '    adduser --disabled-password --gecos "" --shell "$NOLOGIN" "$TUSER"',
    '  fi',
    'fi',
    '# Debian/Ubuntu useradd leaves account locked ("!") in /etc/shadow, which makes OpenSSH reject pubkey auth.',
    '# Setting password hash to "*" keeps password login disabled while allowing SSH key authentication.',
    'if command -v usermod >/dev/null 2>&1; then',
    '  usermod -p "*" "$TUSER" 2>/dev/null || true',
    'fi',
    'THOME=$(getent passwd "$TUSER" | cut -d: -f6)',
    '[ -n "$THOME" ] || THOME="/home/$TUSER"',
    'chmod 755 "$THOME" 2>/dev/null || true',
    'mkdir -p "$THOME/.ssh"',
    'chmod 700 "$THOME/.ssh"',
    'AK="$THOME/.ssh/authorized_keys"',
    'touch "$AK"',
    'chmod 600 "$AK"',
    `OPTS='no-pty,no-X11-forwarding,no-agent-forwarding,permitlisten="127.0.0.1:${port}"'`,
    `LINE="$OPTS $KEY"`,
    `(grep -Fv "${marker}" "$AK" || true; printf '%s\\n' "$LINE") > "$AK.theteam.tmp"`,
    'mv "$AK.theteam.tmp" "$AK"',
    'chmod 600 "$AK"',
    'chown -R "$TUSER:$TUSER" "$THOME/.ssh"',
    // Ensure sshd allows loopback TCP forwarding for this isolated tunnel user without touching global config
    'if [ -d /etc/ssh/sshd_config.d ]; then',
    '  CONF="/etc/ssh/sshd_config.d/99-theteam-tunnel.conf"',
    '  cat > "$CONF" <<EOF',
    `Match User ${safeUser}`,
    '    PubkeyAuthentication yes',
    '    PasswordAuthentication no',
    '    AllowTcpForwarding yes',
    '    GatewayPorts no',
    '    X11Forwarding no',
    '    AllowAgentForwarding no',
    '    PermitTTY no',
    '    ClientAliveInterval 15',
    '    ClientAliveCountMax 2',
    'EOF',
    '  chmod 644 "$CONF"',
    '  if sshd -t 2>/dev/null; then',
    '    (systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || service ssh reload 2>/dev/null || service sshd reload 2>/dev/null || ([ -r /run/sshd.pid ] && kill -HUP "$(cat /run/sshd.pid)" 2>/dev/null) || ([ "$(cat /proc/1/comm 2>/dev/null)" = "sshd" ] && kill -HUP 1 2>/dev/null) || true)',
    '  else',
    '    rm -f "$CONF"',
    '  fi',
    'fi',
    'echo "RELAY_PROVISION_OK"',
  ].join('\n');
}

/**
 * Provisions a restricted client-only SSH key for `tunnelUser` allowing ONLY
 * `-L` local port forwarding (`permitopen="127.0.0.1:<relayPort>"`) — zero shell,
 * zero PTY, zero `-R` listen hijack, zero access to admin/Claude accounts.
 */
export function buildVpsRelayClientKeyProvisionScript(params: {
  tunnelUser: string;
  relayPort: number;
  nodeId: string;
}): string {
  const safeUser = params.tunnelUser.replace(/[^a-zA-Z0-9_-]/g, '') || 'theteam-tunnel';
  const safeTag = params.nodeId.replace(/[^a-zA-Z0-9_-]/g, '') || 'node';
  const marker = `theteam-compute-client:${safeTag}`;
  const port = Math.round(params.relayPort);

  return [
    'set -e',
    'KEY=$(cat)',
    '[ -n "$KEY" ] || { echo "EMPTY_KEY" >&2; exit 2; }',
    `TUSER="${safeUser}"`,
    'THOME=$(getent passwd "$TUSER" | cut -d: -f6)',
    '[ -n "$THOME" ] || THOME="/home/$TUSER"',
    'mkdir -p "$THOME/.ssh"',
    'chmod 700 "$THOME/.ssh"',
    'AK="$THOME/.ssh/authorized_keys"',
    'touch "$AK"',
    'chmod 600 "$AK"',
    `OPTS='no-pty,no-X11-forwarding,no-agent-forwarding,permitopen="127.0.0.1:${port}"'`,
    `LINE="$OPTS $KEY"`,
    `(grep -Fv "${marker}" "$AK" || true; printf '%s\\n' "$LINE") > "$AK.theteam.client.tmp"`,
    'mv "$AK.theteam.client.tmp" "$AK"',
    'chmod 600 "$AK"',
    'chown -R "$TUSER:$TUSER" "$THOME/.ssh" 2>/dev/null || true',
    'echo "CLIENT_RELAY_PROVISION_OK"',
  ].join('\n');
}

const INVITE_PREFIX_V1 = 'theteam-compute://v1/';
const INVITE_PREFIX_V2 = 'theteam-compute://v2/';

export function encodeComputeInviteCode(payload: ComputeInvitePayload): string {
  const prefix = payload.v === 2 ? INVITE_PREFIX_V2 : INVITE_PREFIX_V1;
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  return `${prefix}${gz.toString('base64url')}`;
}

export function decodeComputeInviteCode(raw: string): ComputeInvitePayload {
  const cleaned = (raw || '').trim().replace(/\s+/g, '');
  if (!cleaned) {
    throw new Error('请输入算力邀请码');
  }
  const encoded = cleaned.startsWith(INVITE_PREFIX_V2)
    ? cleaned.slice(INVITE_PREFIX_V2.length)
    : cleaned.startsWith(INVITE_PREFIX_V1)
      ? cleaned.slice(INVITE_PREFIX_V1.length)
      : cleaned;
  let jsonText: string;
  try {
    const buf = Buffer.from(encoded, 'base64url');
    // Check gzip magic header 0x1f 0x8b
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      jsonText = zlib.gunzipSync(buf).toString('utf8');
    } else {
      jsonText = buf.toString('utf8');
    }
  } catch {
    throw new Error('邀请码格式无效或已截断，请完整复制整段邀请码（以 theteam-compute://v2/ 或 v1/ 开头）');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('邀请码内容解析失败，请向管理员重新获取');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('邀请码结构无效');
  }
  const obj = parsed as Record<string, unknown>;
  const version: 1 | 2 = obj.v === 2 || typeof obj.claimToken === 'string' ? 2 : 1;
  const token = typeof obj.token === 'string' ? obj.token.trim() : '';
  const claimToken = typeof obj.claimToken === 'string' ? obj.claimToken.trim() : '';
  const claimExpiresAt =
    typeof obj.claimExpiresAt === 'string' && obj.claimExpiresAt.trim() ? obj.claimExpiresAt.trim() : undefined;
  const accessTtlDays =
    typeof obj.accessTtlDays === 'number' && Number.isFinite(obj.accessTtlDays) && obj.accessTtlDays > 0
      ? Math.round(obj.accessTtlDays)
      : null;
  const userId = typeof obj.userId === 'string' ? obj.userId.trim() : '';
  const nodeName = typeof obj.nodeName === 'string' ? obj.nodeName.trim() : '实验室算力机';
  const connectionMode = obj.connectionMode === 'direct' ? 'direct' : 'vps-relay';
  const osHint = obj.osHint === 'linux' || obj.osHint === 'macos' ? obj.osHint : 'windows';
  const directHost = typeof obj.directHost === 'string' && obj.directHost.trim() ? obj.directHost.trim() : undefined;
  const agentPort = typeof obj.agentPort === 'number' && obj.agentPort >= 1024 && obj.agentPort <= 65535
    ? Math.round(obj.agentPort)
    : 47921;
  const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : userId || 'member';

  if (version === 2) {
    if (!claimToken || !userId) {
      throw new Error('一次性邀请码缺少成员身份或兑换凭证');
    }
  } else if (!token || !userId) {
    throw new Error('邀请码缺少成员身份或鉴权密钥');
  }

  let relay: ComputeInvitePayload['relay'];
  if (obj.relay && typeof obj.relay === 'object') {
    const r = obj.relay as Record<string, unknown>;
    const host = typeof r.host === 'string' ? r.host.trim() : '';
    const tunnelUser = typeof r.tunnelUser === 'string' ? r.tunnelUser.trim() : 'theteam-tunnel';
    const clientPrivateKey = typeof r.clientPrivateKey === 'string' ? r.clientPrivateKey : '';
    const sshPort = typeof r.sshPort === 'number' && r.sshPort >= 1 && r.sshPort <= 65535 ? Math.round(r.sshPort) : 22;
    const relayPort =
      typeof r.relayPort === 'number' && r.relayPort >= 1024 && r.relayPort <= 65535
        ? Math.round(r.relayPort)
        : 17921;
    if (host && clientPrivateKey) {
      relay = { host, sshPort, tunnelUser, relayPort, clientPrivateKey };
    }
  }

  let nas: ComputeInvitePayload['nas'];
  if (version === 1 && obj.nas && typeof obj.nas === 'object') {
    const n = obj.nas as Record<string, unknown>;
    const host = typeof n.host === 'string' ? n.host.trim() : '';
    if (host) {
      nas = {
        name: typeof n.name === 'string' && n.name.trim() ? n.name.trim() : '实验室 NAS 中转',
        host,
        ...(typeof n.fallbackHost === 'string' && n.fallbackHost.trim()
          ? { fallbackHost: n.fallbackHost.trim() }
          : {}),
        port: typeof n.port === 'number' && n.port >= 1 && n.port <= 65535 ? Math.round(n.port) : 2222,
        username: typeof n.username === 'string' && n.username.trim() ? n.username.trim() : 'datatransfer',
        authMethod: n.authMethod === 'password' ? 'password' : 'key',
        ...(typeof n.privateKeyPem === 'string' && n.privateKeyPem ? { privateKeyPem: n.privateKeyPem } : {}),
        ...(typeof n.password === 'string' && n.password ? { password: n.password } : {}),
        ...(typeof n.smbBrowsePath === 'string' && n.smbBrowsePath ? { smbBrowsePath: n.smbBrowsePath } : {}),
        ...(typeof n.largeFileThresholdMb === 'number' ? { largeFileThresholdMb: n.largeFileThresholdMb } : {}),
      };
    }
  }

  if (connectionMode === 'direct' && !directHost) {
    throw new Error('直连邀请码缺少算力机 IP 或域名');
  }
  if (connectionMode === 'vps-relay' && !relay && !directHost) {
    throw new Error('邀请码既无直连地址也无中继配置，无法建立连接');
  }

  return version === 2
    ? {
        v: 2,
        nodeName,
        osHint,
        connectionMode: relay ? 'vps-relay' : 'direct',
        directHost,
        agentPort,
        userId,
        label,
        claimToken,
        claimExpiresAt,
        accessTtlDays,
        relay,
      }
    : {
        v: 1,
        nodeName,
        osHint,
        connectionMode: relay ? 'vps-relay' : 'direct',
        directHost,
        agentPort,
        userId,
        label,
        token,
        relay,
        nas,
      };
}

interface ActiveForwardTunnel {
  nodeId: string;
  vpsProfileId: string;
  relayKeySignature?: string;
  relayPort: number;
  localPort: number;
  child: ChildProcess;
  closed: boolean;
}

const SYNC_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'target',
  '.myharness',
  '__pycache__',
  '.venv',
  'venv',
  'datasets',
  'compute_outputs',
  '.idea',
  '.vscode',
  '.next',
]);

/** Source/script/config extensions prioritized first during workspace sync so large output folders never crowd out runnable scripts. */
const SYNC_PRIORITY_EXTS = new Set([
  '.ps1',
  '.psm1',
  '.m',
  '.py',
  '.sh',
  '.bat',
  '.cmd',
  '.cu',
  '.cuh',
  '.c',
  '.cpp',
  '.cc',
  '.h',
  '.hpp',
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.txt',
  '.md',
]);

export function computeWorkspaceSubdir(workspaceId: string, workspaceName: string): string {
  const slug = workspaceName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const shortId = workspaceId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'default';
  return `workspaces/${slug ? `${slug}-${shortId}` : shortId}`;
}

function sanitizeRuntimeLabel(kind: 'matlab' | 'python' | 'node', raw?: string): string | null {
  if (!raw) return null;
  if (kind === 'matlab') {
    const verMatch = raw.match(/R\d{4}[ab]/i);
    return verMatch ? `MATLAB ${verMatch[0].toUpperCase()}` : 'MATLAB';
  }
  if (kind === 'python') {
    const verMatch = raw.match(/Python\s+[\d.]+/i);
    return verMatch ? verMatch[0] : 'Python';
  }
  const verMatch = raw.match(/v[\d.]+/);
  return verMatch ? `Node ${verMatch[0]}` : 'Node';
}

export function decodeMixedBuffer(buf: Buffer): string {
  if (!buf.length) return '';
  const utf8Fatal = new TextDecoder('utf-8', { fatal: true });
  try {
    return utf8Fatal.decode(buf);
  } catch {
    // Mixed-encoding output (e.g., UTF-8 lines + GB18030/CP936 Windows MATLAB stdout)
  }
  const gbDecoder = new TextDecoder('gb18030', { fatal: false });
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i <= buf.length; i += 1) {
    if (i === buf.length || buf[i] === 0x0a) {
      const end = i < buf.length ? i + 1 : i;
      if (end > start) {
        const slice = buf.subarray(start, end);
        try {
          parts.push(utf8Fatal.decode(slice));
        } catch {
          parts.push(gbDecoder.decode(slice));
        }
      }
      start = end;
    }
  }
  return parts.join('');
}

export class ComputeManager {
  readonly colab: ColabComputeDriver;
  private readonly store: HarnessStore;
  private readonly tunnels = new Map<string, ActiveForwardTunnel>();
  private readonly tunnelOpenLocks = new Map<string, Promise<ActiveForwardTunnel>>();
  private readonly directRouteCache = new Map<string, { route: 'direct' | 'vps-relay'; checkedAt: number }>();
  private readonly metricsCache = new Map<string, { ts: number; metrics: ComputeNodeMetrics }>();
  private readonly localJobProcs = new Map<string, ChildProcess>();
  private readonly localManagedActiveJobs = new Set<string>();
  private readonly localManagedKillHandlers = new Map<string, () => void>();
  private readonly localJobExitListeners = new Set<(jobId: string) => void>();
  private readonly staleLocalJobIds = new Set<string>();
  private detachedJobTimer: ReturnType<typeof setInterval> | null = null;
  private detachedPollRunning = false;
  private lastPidIdentityCheckTs = 0;
  private localRuntimesCache: { ts: number; runtimes: ComputeNodeMetrics['runtimes'] } | null = null;
  private lastLocalCpuSample: {
    idle: number;
    total: number;
    cores: Array<{ idle: number; total: number }>;
  } | null = null;

  constructor(store: HarnessStore) {
    this.store = store;
    this.colab = new ColabComputeDriver(store);
  }

  onLocalJobExit(listener: (jobId: string) => void): () => void {
    this.localJobExitListeners.add(listener);
    return () => {
      this.localJobExitListeners.delete(listener);
    };
  }

  /**
   * Registers a daemon-managed background local job (e.g. unlimited background NAS transfer)
   * so ComputeWatchdog, compute_job_logs, compute_kill_job, and the Compute Nodes panel track it natively.
   */
  createManagedLocalJob(
    input: { id: string; label: string; command: string; cwd: string },
    onKill?: () => void,
  ): { job: ComputeJobRecord; logPath: string } {
    const jobDir = this.getLocalJobDir(input.id);
    fs.mkdirSync(jobDir, { recursive: true });
    const logPath = path.join(jobDir, 'output.log');
    if (!fs.existsSync(logPath)) {
      fs.writeFileSync(logPath, '', 'utf8');
    }
    const job: ComputeJobRecord = {
      id: input.id,
      nodeId: 'local',
      label: input.label,
      kind: 'shell',
      command: input.command,
      cwd: input.cwd,
      status: 'running',
      startedAt: new Date().toISOString(),
    };
    this.localManagedActiveJobs.add(input.id);
    if (onKill) {
      this.localManagedKillHandlers.set(input.id, onKill);
    }
    this.writeLocalJobMeta(job);
    return { job, logPath };
  }

  finishManagedLocalJob(
    jobId: string,
    status: 'completed' | 'failed' | 'killed',
    exitCode: number,
  ): ComputeJobRecord | null {
    this.localManagedActiveJobs.delete(jobId);
    this.localManagedKillHandlers.delete(jobId);
    const existing = this.readLocalJobMeta(jobId);
    if (!existing) return null;
    const finalized: ComputeJobRecord = {
      ...existing,
      status: existing.status === 'killed' ? 'killed' : status,
      exitCode: existing.status === 'killed' ? (existing.exitCode ?? 137) : exitCode,
      finishedAt: existing.finishedAt ?? new Date().toISOString(),
    };
    this.writeLocalJobMeta(finalized);
    for (const listener of this.localJobExitListeners) {
      try {
        listener(jobId);
      } catch {
        // ignore
      }
    }
    return finalized;
  }

  private getLocalJobsDir(): string {
    const dir = path.join(this.store.dataDir, 'local-jobs');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getLocalJobDir(jobId: string): string {
    if (!/^[a-zA-Z0-9_-]{4,64}$/.test(jobId)) {
      throw new Error(`Invalid local jobId: ${jobId}`);
    }
    return path.join(this.getLocalJobsDir(), jobId);
  }

  private isPidAlive(pid?: number): boolean {
    if (!pid || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return code === 'EPERM';
    }
  }

  private writeLocalJobMeta(job: ComputeJobRecord): void {
    const dir = this.getLocalJobDir(job.id);
    fs.mkdirSync(dir, { recursive: true });
    const metaPath = path.join(dir, 'meta.json');
    const tmpPath = `${metaPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(job, null, 2), 'utf8');
    fs.renameSync(tmpPath, metaPath);
  }

  private readWorkerPidFile(jobDir: string): { pid: number; createdAt?: string } | null {
    try {
      const workerFile = path.join(jobDir, 'worker.pid');
      if (!fs.existsSync(workerFile)) return null;
      const raw = fs.readFileSync(workerFile, 'utf8').trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown };
      const pid = Number(parsed.pid);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      const createdAt = typeof parsed.createdAt === 'string' && parsed.createdAt.trim()
        ? parsed.createdAt.trim()
        : undefined;
      return { pid, createdAt };
    } catch {
      return null;
    }
  }

  private async launchDetachedWindowsCmd(
    runnerCmd: string,
    cwd: string,
  ): Promise<{ pid: number; createdAt?: string } | null> {
    if (process.platform !== 'win32') return null;
    const cmdLine = `cmd.exe /d /c "${runnerCmd}"`;
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      '$cmdLine = $env:THETEAM_LAUNCH_CMD',
      '$workDir = $env:THETEAM_LAUNCH_CWD',
      "$startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()",
      '$startup.ShowWindow = 0',
      "$res = ([wmiclass]'Win32_Process').Create($cmdLine, $workDir, $startup)",
      'if (-not $res -or $res.ReturnValue -ne 0 -or -not $res.ProcessId) { throw "WMI Create failed (rc=$($res.ReturnValue))" }',
      '$pidVal = [int]$res.ProcessId',
      "$created = ''",
      "try { $created = (Get-Process -Id $pidVal -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o') } catch {}",
      'Write-Output ("$pidVal|$created")',
    ].join('; ');
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          env: {
            ...process.env,
            THETEAM_LAUNCH_CMD: cmdLine,
            THETEAM_LAUNCH_CWD: cwd,
          },
          timeout: 6_000,
          windowsHide: true,
        },
      );
      const lastLine = stdout.trim().split(/\r?\n/).pop()?.trim() ?? '';
      const [pidStr, createdRaw] = lastLine.split('|');
      const pid = Number.parseInt(pidStr ?? '', 10);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return { pid, createdAt: createdRaw?.trim() || undefined };
    } catch {
      return null;
    }
  }

  private async probeWindowsPidStartTimes(pids: number[]): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    if (process.platform !== 'win32' || pids.length === 0) return out;
    const unique = Array.from(new Set(pids.filter((p) => Number.isInteger(p) && p > 0)));
    if (unique.length === 0) return out;
    const script = [
      `$ids = @(${unique.join(',')})`,
      'foreach ($id in $ids) {',
      '  try {',
      '    $p = Get-Process -Id $id -ErrorAction Stop',
      "    Write-Output (\"$id|\" + $p.StartTime.ToUniversalTime().ToString('o'))",
      '  } catch {}',
      '}',
    ].join('\n');
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 5_000, windowsHide: true },
      );
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const [pidStr, iso] = line.split('|');
        const pid = Number.parseInt(pidStr ?? '', 10);
        const ms = Date.parse(iso ?? '');
        if (Number.isInteger(pid) && Number.isFinite(ms)) {
          out.set(pid, ms);
        }
      }
    } catch {
      // ignore probe failure; retry on next poll
    }
    return out;
  }

  private ensureDetachedLocalJobWatcher(): void {
    if (this.detachedJobTimer) return;
    this.detachedJobTimer = setInterval(() => {
      void this.pollDetachedLocalJobsOnce();
    }, 1_500);
    this.detachedJobTimer.unref?.();
  }

  private stopDetachedLocalJobWatcher(): void {
    if (!this.detachedJobTimer) return;
    clearInterval(this.detachedJobTimer);
    this.detachedJobTimer = null;
  }

  private async pollDetachedLocalJobsOnce(): Promise<void> {
    if (this.detachedPollRunning) return;
    this.detachedPollRunning = true;
    try {
      const dir = this.getLocalJobsDir();
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        this.stopDetachedLocalJobWatcher();
        return;
      }

      const detachedRunning: ComputeJobRecord[] = [];
      const newlyFinishedIds: string[] = [];

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const jobId = entry.name;
        if (this.localJobProcs.has(jobId) || this.localManagedActiveJobs.has(jobId)) continue;
        const metaPath = path.join(dir, jobId, 'meta.json');
        if (!fs.existsSync(metaPath)) continue;
        let prevStatus: ComputeJobRecord['status'] | null = null;
        try {
          prevStatus = (JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ComputeJobRecord).status;
        } catch {
          continue;
        }
        if (prevStatus !== 'running') continue;
        const reconciled = this.readLocalJobMeta(jobId);
        if (!reconciled) continue;
        if (reconciled.status !== 'running') {
          newlyFinishedIds.push(jobId);
        } else {
          detachedRunning.push(reconciled);
        }
      }

      // Periodically verify Windows PID creation timestamps to guard against OS PID reuse after hard crashes
      const now = Date.now();
      if (
        process.platform === 'win32' &&
        detachedRunning.length > 0 &&
        now - this.lastPidIdentityCheckTs >= 15_000
      ) {
        this.lastPidIdentityCheckTs = now;
        const pidsToCheck: number[] = [];
        for (const j of detachedRunning) {
          if (j.pid && j.pidCreatedAt) pidsToCheck.push(j.pid);
          if (j.workerPid && j.workerPidCreatedAt) pidsToCheck.push(j.workerPid);
        }
        if (pidsToCheck.length > 0) {
          const liveStartMap = await this.probeWindowsPidStartTimes(pidsToCheck);
          const PID_DRIFT_TOLERANCE_MS = 30_000;
          for (const j of detachedRunning) {
            const checkMatches = (pid?: number, expectedIso?: string): boolean => {
              if (!pid) return false;
              if (!this.isPidAlive(pid)) return false;
              if (!expectedIso) return true;
              const expectedMs = Date.parse(expectedIso);
              const actualMs = liveStartMap.get(pid);
              if (!Number.isFinite(expectedMs) || actualMs === undefined) return true;
              return Math.abs(actualMs - expectedMs) <= PID_DRIFT_TOLERANCE_MS;
            };
            const wrapperOk = checkMatches(j.pid, j.pidCreatedAt);
            const workerOk = j.workerPid ? checkMatches(j.workerPid, j.workerPidCreatedAt) : false;
            if (!wrapperOk && !workerOk) {
              this.staleLocalJobIds.add(j.id);
              const after = this.readLocalJobMeta(j.id);
              if (after && after.status !== 'running') {
                newlyFinishedIds.push(j.id);
              }
            }
          }
        }
      }

      for (const finishedId of newlyFinishedIds) {
        for (const listener of this.localJobExitListeners) {
          try {
            listener(finishedId);
          } catch {
            // ignore
          }
        }
      }

      const stillRunningCount = detachedRunning.filter((j) => !newlyFinishedIds.includes(j.id)).length;
      if (stillRunningCount === 0) {
        this.stopDetachedLocalJobWatcher();
      }
    } finally {
      this.detachedPollRunning = false;
    }
  }

  private readLocalJobMeta(jobId: string): ComputeJobRecord | null {
    try {
      const jobDir = this.getLocalJobDir(jobId);
      const metaPath = path.join(jobDir, 'meta.json');
      if (!fs.existsSync(metaPath)) return null;
      let job = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ComputeJobRecord;
      const workerInfo = this.readWorkerPidFile(jobDir);
      if (workerInfo && (job.workerPid !== workerInfo.pid || job.workerPidCreatedAt !== workerInfo.createdAt)) {
        job = {
          ...job,
          workerPid: workerInfo.pid,
          workerPidCreatedAt: workerInfo.createdAt ?? job.workerPidCreatedAt,
        };
        try {
          this.writeLocalJobMeta(job);
        } catch {
          // ignore best-effort hydration write
        }
      }
      if (job.status === 'running' && !this.localJobProcs.has(job.id) && !this.localManagedActiveJobs.has(job.id)) {
        const exitFile = path.join(jobDir, 'exit.code');
        const tryReadExitFile = (): { code: number; finishedAt: string } | null => {
          try {
            if (!fs.existsSync(exitFile)) return null;
            const raw = fs.readFileSync(exitFile, 'utf8').trim();
            const parsed = Number.parseInt(raw, 10);
            if (!Number.isFinite(parsed)) return null;
            const st = fs.statSync(exitFile);
            return { code: parsed, finishedAt: st.mtime.toISOString() };
          } catch {
            return null;
          }
        };

        const recorded = tryReadExitFile();
        if (recorded) {
          this.staleLocalJobIds.delete(job.id);
          const reconciled: ComputeJobRecord = {
            ...job,
            status: recorded.code === 0 ? 'completed' : 'failed',
            exitCode: recorded.code,
            finishedAt: job.finishedAt ?? recorded.finishedAt,
          };
          try {
            this.writeLocalJobMeta(reconciled);
          } catch {
            // ignore write error
          }
          return { ...reconciled, nodeId: 'local' };
        }

        const isAlive =
          !this.staleLocalJobIds.has(job.id) &&
          (this.isPidAlive(job.pid) || (job.workerPid ? this.isPidAlive(job.workerPid) : false));

        if (!isAlive) {
          this.staleLocalJobIds.delete(job.id);
          // Re-check exit.code once in case the wrapper wrote it right before exiting
          const late = tryReadExitFile();
          const reconciled: ComputeJobRecord = late
            ? {
                ...job,
                status: late.code === 0 ? 'completed' : 'failed',
                exitCode: late.code,
                finishedAt: job.finishedAt ?? late.finishedAt,
              }
            : {
                ...job,
                status: 'failed',
                exitCode: job.exitCode ?? -1,
                finishedAt: job.finishedAt ?? new Date().toISOString(),
              };
          try {
            this.writeLocalJobMeta(reconciled);
          } catch {
            // ignore write error
          }
          return { ...reconciled, nodeId: 'local' };
        }

        // Still running and detached (e.g. WMI launch or survived a daemon restart) — ensure watcher tracks its exit!
        this.ensureDetachedLocalJobWatcher();
      }
      return { ...job, nodeId: 'local' };
    } catch {
      return null;
    }
  }

  private listLocalJobsSync(): ComputeJobRecord[] {
    const dir = this.getLocalJobsDir();
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const jobs: ComputeJobRecord[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const meta = this.readLocalJobMeta(entry.name);
      if (meta) jobs.push(meta);
    }
    jobs.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));
    return jobs.slice(0, 120);
  }

  private countActiveLocalJobs(): number {
    return this.listLocalJobsSync().filter((j) => j.status === 'running').length;
  }

  private buildLocalSpawnSpec(kind: RunComputeJobInput['kind'], cmdText: string): { bin: string; args: string[] } {
    if (kind === 'matlab') {
      return {
        bin: process.platform === 'win32' ? 'matlab.exe' : 'matlab',
        args: ['-batch', cmdText],
      };
    }
    if (kind === 'python') {
      const bin = process.platform === 'win32' ? 'python' : 'python3';
      if (cmdText.endsWith('.py') || cmdText.includes('.py ')) {
        const parts = cmdText.split(/\s+/).filter(Boolean);
        if (['python', 'python3', 'py', 'python.exe'].includes(parts[0]?.toLowerCase() ?? '')) {
          parts.shift();
        }
        return { bin, args: ['-u', ...parts] };
      }
      return { bin, args: ['-u', '-c', cmdText] };
    }
    if (process.platform === 'win32') {
      return {
        bin: 'powershell.exe',
        args: [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${cmdText}`,
        ],
      };
    }
    return { bin: '/bin/bash', args: ['-lc', cmdText] };
  }

  private async startLocalBackgroundJob(input: RunComputeJobInput): Promise<ComputeJobRecord> {
    const cmdText = input.command.trim();
    if (!cmdText) throw new Error('command 不能为空');
    const jobId = `loc-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const jobDir = this.getLocalJobDir(jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const logPath = path.join(jobDir, 'output.log');

    let cwd = os.homedir();
    if (input.subdir?.trim()) {
      const candidate = path.resolve(input.subdir.trim());
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
        throw new Error(
          `指定的工作目录不存在或不是有效文件夹：${candidate}（拒绝静默回退到用户主目录，请检查项目根目录绑定）。`,
        );
      }
      cwd = candidate;
    }

    const { bin, args } = this.buildLocalSpawnSpec(input.kind, cmdText);
    const startedAt = new Date().toISOString();
    const record: ComputeJobRecord = {
      id: jobId,
      nodeId: 'local',
      kind: input.kind,
      command: cmdText,
      label: (input.label?.trim() || cmdText).slice(0, 80),
      cwd,
      status: 'running',
      startedAt,
      exitCode: null,
    };

    // Spawn with ZERO Node in-memory stdio pipes: all stdout/stderr goes directly to output.log on disk
    // via OS file redirection, and exact exit code is persisted to exit.code.
    // On Windows we prefer WMI Win32_Process.Create (ShowWindow=0) so the job starts completely outside
    // The Team's process tree and Job Object (survives restarts/crashes cleanly), with an automatic fallback
    // to direct hidden cmd.exe spawn if WMI is unavailable on a locked-down machine.
    const exitPath = path.join(jobDir, 'exit.code');
    const workerPidPath = path.join(jobDir, 'worker.pid');
    const envPath = path.join(jobDir, 'env.json');
    let spawnBin = bin;
    let spawnArgs = args;
    let runnerCmdPath: string | null = null;
    let useDirectFd = false;
    if (process.platform === 'win32') {
      const quoteWinArg = (arg: string): string => {
        if (!arg) return '""';
        if (!/[\s"&|<>^()]/.test(arg)) return arg;
        return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
      };
      const specPath = path.join(jobDir, 'spec.json');
      const runnerPs1 = path.join(jobDir, 'run-job.ps1');
      const runnerCmd = path.join(jobDir, 'run-job.cmd');
      runnerCmdPath = runnerCmd;

      // Persist inherited PATH + custom env overrides so WMI-detached jobs see the exact same runtimes
      const envPayload: Record<string, string> = {
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
      };
      const curPath = process.env.PATH || process.env.Path || '';
      if (curPath) envPayload.PATH = curPath;
      if (input.env) {
        for (const [k, v] of Object.entries(input.env)) {
          if (k && typeof v === 'string') envPayload[k] = v;
        }
      }
      fs.writeFileSync(envPath, JSON.stringify(envPayload), 'utf8');

      const applyEnvBlock = [
        'try {',
        '  if ($EnvPath -and (Test-Path -LiteralPath $EnvPath)) {',
        '    $envMap = Get-Content -LiteralPath $EnvPath -Raw -Encoding UTF8 | ConvertFrom-Json',
        '    foreach ($prop in $envMap.PSObject.Properties) {',
        '      if ($prop.Name -ieq "PATH") { $env:Path = [string]$prop.Value }',
        '      else { [System.Environment]::SetEnvironmentVariable($prop.Name, [string]$prop.Value, "Process") }',
        '    }',
        '  }',
        '} catch {}',
      ];

      if (input.kind === 'shell') {
        // Write user PowerShell script with UTF-8 BOM so Windows PowerShell 5.1 preserves CJK cleanly
        const userPs1 = path.join(jobDir, 'user-cmd.ps1');
        const userBody = [
          'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}',
          "$env:PYTHONUTF8 = '1'",
          "$env:PYTHONIOENCODING = 'utf-8'",
          cmdText,
          '',
        ].join('\r\n');
        fs.writeFileSync(userPs1, `\uFEFF${userBody}`, 'utf8');
        const psRunner = [
          'param([string]$UserScript, [string]$ExitPath, [string]$WorkerPidPath, [string]$EnvPath)',
          "$ErrorActionPreference = 'Continue'",
          'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}',
          ...applyEnvBlock,
          'try {',
          "  $selfCreated = (Get-Process -Id $PID -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')",
          '  $wpJson = (@{ pid = [int]$PID; createdAt = $selfCreated } | ConvertTo-Json -Compress)',
          '  [System.IO.File]::WriteAllText($WorkerPidPath, $wpJson, [System.Text.UTF8Encoding]::new($false))',
          '} catch {}',
          '$global:LASTEXITCODE = 0',
          '$code = 0',
          'try {',
          '  & $UserScript',
          '  if ($null -ne $LASTEXITCODE) { $code = [int]$LASTEXITCODE }',
          '} catch {',
          '  [Console]::Error.WriteLine("[Local Compute Error] $($_.Exception.Message)")',
          '  $code = 1',
          '}',
          'try { [System.IO.File]::WriteAllText($ExitPath, "$code", [System.Text.UTF8Encoding]::new($false)) } catch {}',
          'exit $code',
          '',
        ].join('\r\n');
        fs.writeFileSync(runnerPs1, psRunner, 'utf8');
        const bat = [
          '@echo off',
          `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${runnerPs1}" -UserScript "${userPs1}" -ExitPath "${exitPath}" -WorkerPidPath "${workerPidPath}" -EnvPath "${envPath}" >> "${logPath}" 2>&1`,
          'exit /b %errorlevel%',
          '',
        ].join('\r\n');
        fs.writeFileSync(runnerCmd, bat, 'utf8');
      } else {
        const argLine = args.map(quoteWinArg).join(' ');
        fs.writeFileSync(specPath, JSON.stringify({ bin, argLine }), 'utf8');
        const psRunner = [
          'param([string]$SpecPath, [string]$ExitPath, [string]$WorkerPidPath, [string]$EnvPath)',
          "$ErrorActionPreference = 'Stop'",
          'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}',
          ...applyEnvBlock,
          "$env:PYTHONUTF8 = '1'",
          "$env:PYTHONIOENCODING = 'utf-8'",
          '$code = 1',
          'try {',
          '  $spec = Get-Content -LiteralPath $SpecPath -Raw -Encoding UTF8 | ConvertFrom-Json',
          '  $resolvedBin = $spec.bin',
          '  $cmdInfo = Get-Command $resolvedBin -ErrorAction SilentlyContinue | Select-Object -First 1',
          '  if ($cmdInfo -and $cmdInfo.Source) { $resolvedBin = $cmdInfo.Source }',
          '  $psi = [System.Diagnostics.ProcessStartInfo]::new($resolvedBin)',
          '  $psi.Arguments = [string]$spec.argLine',
          '  $psi.UseShellExecute = $false',
          '  $psi.CreateNoWindow = $false',
          '  $psi.WorkingDirectory = (Get-Location).Path',
          '  $proc = [System.Diagnostics.Process]::Start($psi)',
          '  try {',
          "    $wCreated = $proc.StartTime.ToUniversalTime().ToString('o')",
          '    $wpJson = (@{ pid = [int]$proc.Id; createdAt = $wCreated } | ConvertTo-Json -Compress)',
          '    [System.IO.File]::WriteAllText($WorkerPidPath, $wpJson, [System.Text.UTF8Encoding]::new($false))',
          '  } catch {}',
          '  $proc.WaitForExit()',
          '  $code = [int]$proc.ExitCode',
          '} catch {',
          '  [Console]::Error.WriteLine("[Local Compute Error] $($_.Exception.Message)")',
          '  $code = 1',
          '}',
          'try { [System.IO.File]::WriteAllText($ExitPath, "$code", [System.Text.UTF8Encoding]::new($false)) } catch {}',
          'exit $code',
          '',
        ].join('\r\n');
        fs.writeFileSync(runnerPs1, psRunner, 'utf8');
        const bat = [
          '@echo off',
          `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${runnerPs1}" -SpecPath "${specPath}" -ExitPath "${exitPath}" -WorkerPidPath "${workerPidPath}" -EnvPath "${envPath}" >> "${logPath}" 2>&1`,
          'exit /b %errorlevel%',
          '',
        ].join('\r\n');
        fs.writeFileSync(runnerCmd, bat, 'utf8');
      }
      spawnBin = 'cmd.exe';
      spawnArgs = ['/d', '/c', runnerCmd];
    } else {
      useDirectFd = true;
      const runnerPath = path.join(jobDir, 'run-job.sh');
      const shRunner = [
        '#!/bin/sh',
        'EXIT_PATH="$1"',
        'shift',
        '"$@"',
        'code=$?',
        'printf "%s" "$code" > "$EXIT_PATH"',
        'exit "$code"',
        '',
      ].join('\n');
      fs.writeFileSync(runnerPath, shRunner, { encoding: 'utf8', mode: 0o755 });
      spawnBin = '/bin/sh';
      spawnArgs = [runnerPath, exitPath, bin, ...args];
    }

    // Prefer true WMI process-tree / Job Object breakaway on Windows
    if (process.platform === 'win32' && runnerCmdPath) {
      const wmiStarted = await this.launchDetachedWindowsCmd(runnerCmdPath, cwd);
      if (wmiStarted) {
        record.pid = wmiStarted.pid;
        record.pidCreatedAt = wmiStarted.createdAt ?? startedAt;
        record.detachedMode = 'wmi';
        this.writeLocalJobMeta(record);
        this.ensureDetachedLocalJobWatcher();
        return this.readLocalJobMeta(jobId) ?? record;
      }
    }

    let child: ChildProcess;
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      ...(input.env ?? {}),
    };
    if (useDirectFd) {
      const logFd = fs.openSync(logPath, 'a');
      try {
        child = spawn(spawnBin, spawnArgs, {
          cwd,
          env: childEnv,
          stdio: ['ignore', logFd, logFd],
          windowsHide: true,
          detached: true,
        });
      } finally {
        try {
          fs.closeSync(logFd);
        } catch {
          // ignore
        }
      }
      child.unref();
    } else {
      child = spawn(spawnBin, spawnArgs, {
        cwd,
        env: childEnv,
        stdio: 'ignore',
        windowsHide: true,
        detached: false,
      });
      child.unref();
    }

    record.pid = child.pid;
    record.pidCreatedAt = startedAt;
    record.detachedMode = 'spawn';
    this.localJobProcs.set(jobId, child);
    this.writeLocalJobMeta(record);

    let finalized = false;
    const finalize = (code: number | null, errMsg?: string) => {
      if (finalized) return;
      finalized = true;
      this.localJobProcs.delete(jobId);
      if (errMsg) {
        try {
          fs.appendFileSync(logPath, `\n[Local Compute Error] ${errMsg}\n`, 'utf8');
        } catch {
          // ignore
        }
      }
      let effectiveCode = code;
      if (effectiveCode === null) {
        try {
          if (fs.existsSync(exitPath)) {
            const parsed = Number.parseInt(fs.readFileSync(exitPath, 'utf8').trim(), 10);
            if (Number.isFinite(parsed)) effectiveCode = parsed;
          }
        } catch {
          // ignore
        }
      }
      const cur = this.readLocalJobMeta(jobId) ?? record;
      const nextStatus: ComputeJobRecord['status'] =
        cur.status === 'killed' ? 'killed' : effectiveCode === 0 ? 'completed' : 'failed';
      const updated: ComputeJobRecord = {
        ...cur,
        status: nextStatus,
        exitCode: cur.status === 'killed' ? (cur.exitCode ?? 137) : (effectiveCode ?? 1),
        finishedAt: cur.finishedAt ?? new Date().toISOString(),
      };
      try {
        this.writeLocalJobMeta(updated);
      } catch {
        // ignore
      }
      for (const listener of this.localJobExitListeners) {
        try {
          listener(jobId);
        } catch {
          // ignore
        }
      }
    };

    child.on('error', (err) => finalize(1, err.message));
    child.on('close', (code) => finalize(code));
    return record;
  }

  private getLocalJobLogsSync(
    jobId: string,
    offset = 0,
    opts?: { tailBytes?: number },
  ): ComputeJobLogsResult {
    const job = this.readLocalJobMeta(jobId);
    if (!job) throw new Error(`未找到本机作业 #${jobId}`);
    const logPath = path.join(this.getLocalJobDir(jobId), 'output.log');
    const safeOffset = Math.max(0, Math.floor(offset));
    const maxChunk = 128 * 1024;
    if (!fs.existsSync(logPath)) {
      return { job, offset: safeOffset, nextOffset: safeOffset, content: '', truncated: false };
    }
    const stat = fs.statSync(logPath);
    const total = stat.size;
    const tailLimit =
      opts?.tailBytes && opts.tailBytes > 0
        ? Math.min(256 * 1024, Math.max(1024, Math.floor(opts.tailBytes)))
        : 0;
    if (tailLimit > 0) {
      const start = Math.max(0, total - tailLimit);
      const readLen = total - start;
      if (readLen <= 0) {
        return { job, offset: start, nextOffset: total, content: '', truncated: false };
      }
      const buf = Buffer.allocUnsafe(readLen);
      const fd = fs.openSync(logPath, 'r');
      try {
        fs.readSync(fd, buf, 0, readLen, start);
      } finally {
        fs.closeSync(fd);
      }
      let slice = buf;
      let actualStart = start;
      if (start > 0) {
        const firstNl = buf.indexOf(0x0a);
        if (firstNl >= 0 && firstNl < Math.floor(buf.length / 2)) {
          actualStart = start + firstNl + 1;
          slice = buf.subarray(firstNl + 1);
        }
      }
      return {
        job,
        offset: actualStart,
        nextOffset: actualStart + slice.length,
        content: decodeMixedBuffer(slice),
        truncated: false,
      };
    }
    if (safeOffset >= total) {
      return { job, offset: safeOffset, nextOffset: total, content: '', truncated: false };
    }
    const readLen = Math.min(maxChunk, total - safeOffset);
    const buf = Buffer.allocUnsafe(readLen);
    const fd = fs.openSync(logPath, 'r');
    try {
      fs.readSync(fd, buf, 0, readLen, safeOffset);
    } finally {
      fs.closeSync(fd);
    }
    const nextOffset = safeOffset + readLen;
    return {
      job,
      offset: safeOffset,
      nextOffset,
      content: decodeMixedBuffer(buf),
      truncated: nextOffset < total,
    };
  }

  private async killLocalJob(jobId: string): Promise<ComputeJobRecord> {
    const job = this.readLocalJobMeta(jobId);
    if (!job) throw new Error(`未找到本机作业 #${jobId}`);
    const nowIso = new Date().toISOString();
    const killed: ComputeJobRecord = {
      ...job,
      status: 'killed',
      exitCode: job.exitCode ?? 137,
      finishedAt: job.finishedAt ?? nowIso,
    };
    this.writeLocalJobMeta(killed);

    const managedKill = this.localManagedKillHandlers.get(jobId);
    if (managedKill) {
      this.localManagedKillHandlers.delete(jobId);
      this.localManagedActiveJobs.delete(jobId);
      try {
        managedKill();
      } catch {
        // ignore
      }
    }

    const child = this.localJobProcs.get(jobId);
    const pidsToKill = Array.from(
      new Set(
        [job.workerPid, job.pid].filter((p): p is number => typeof p === 'number' && p > 0),
      ),
    );
    if (child) {
      killProcessTree(child, `compute:killLocalJob:${jobId}`);
    }
    for (const targetPid of pidsToKill) {
      if (child?.pid === targetPid) continue;
      if (!this.isPidAlive(targetPid)) continue;
      if (process.platform === 'win32') {
        logProcessKillAudit({
          pid: targetPid,
          method: 'taskkill/T/F',
          reason: `compute:killLocalJob:${jobId}`,
          command: job.command,
        });
        await execFileAsync('taskkill', ['/PID', String(targetPid), '/T', '/F'], {
          timeout: 5000,
          windowsHide: true,
        }).catch(() => {});
      } else {
        logProcessKillAudit({
          pid: targetPid,
          method: 'SIGTERM',
          reason: `compute:killLocalJob:${jobId}`,
          command: job.command,
        });
        try {
          process.kill(-targetPid, 'SIGTERM');
        } catch {
          try {
            process.kill(targetPid, 'SIGTERM');
          } catch {
            // already exited
          }
        }
      }
    }
    for (const listener of this.localJobExitListeners) {
      try {
        listener(jobId);
      } catch {
        // ignore
      }
    }
    return killed;
  }

  private deleteLocalJob(jobId: string): { ok: boolean; deletedJobId: string } {
    const job = this.readLocalJobMeta(jobId);
    if (!job) throw new Error(`未找到本机作业 #${jobId}`);
    if (job.status === 'running') {
      throw new Error('作业正在运行中，请先点击终止后再删除记录。');
    }
    fs.rmSync(this.getLocalJobDir(jobId), { recursive: true, force: true });
    return { ok: true, deletedJobId: jobId };
  }

  private cleanupLocalJobs(opts?: {
    statuses?: Array<'failed' | 'killed' | 'completed'>;
    jobIds?: string[];
  }): { ok: boolean; deletedIds: string[]; deletedCount: number } {
    const jobs = this.listLocalJobsSync();
    const allowedStatuses = new Set(opts?.statuses ?? ['failed', 'killed']);
    const idFilter = opts?.jobIds?.length ? new Set(opts.jobIds) : null;
    const deletedIds: string[] = [];
    for (const j of jobs) {
      if (j.status === 'running') continue;
      if (idFilter ? !idFilter.has(j.id) : !allowedStatuses.has(j.status)) continue;
      try {
        fs.rmSync(this.getLocalJobDir(j.id), { recursive: true, force: true });
        deletedIds.push(j.id);
      } catch {
        // ignore
      }
    }
    return { ok: true, deletedIds, deletedCount: deletedIds.length };
  }

  closeNodeTunnel(nodeId: string): void {
    this.directRouteCache.delete(nodeId);
    const existing = this.tunnels.get(nodeId);
    if (!existing) return;
    existing.closed = true;
    this.tunnels.delete(nodeId);
    killProcessTree(existing.child, `compute:closeTunnel:${nodeId}`);
  }

  closeAll(): void {
    this.stopDetachedLocalJobWatcher();
    this.colab.dispose();
    for (const nodeId of Array.from(this.tunnels.keys())) {
      this.closeNodeTunnel(nodeId);
    }
  }

  private sampleLocalCpuSnapshot(): {
    idle: number;
    total: number;
    cores: Array<{ idle: number; total: number }>;
  } {
    let idle = 0;
    let total = 0;
    const cores: Array<{ idle: number; total: number }> = [];
    for (const cpu of os.cpus()) {
      const cIdle = cpu.times.idle;
      const cTotal = cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
      idle += cIdle;
      total += cTotal;
      cores.push({ idle: cIdle, total: cTotal });
    }
    return { idle, total, cores };
  }

  private async sampleLocalCpuUsage(): Promise<{
    cpuPercent?: number;
    cpuPerCorePercent?: number[];
  }> {
    let prev = this.lastLocalCpuSample;
    if (!prev) {
      prev = this.sampleLocalCpuSnapshot();
      await new Promise((r) => setTimeout(r, 120));
    }
    const next = this.sampleLocalCpuSnapshot();
    this.lastLocalCpuSample = next;
    const totalDelta = next.total - prev.total;
    const idleDelta = next.idle - prev.idle;
    const cpuPercent =
      totalDelta > 0
        ? Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 1000) / 10))
        : undefined;
    let cpuPerCorePercent: number[] | undefined;
    if (prev.cores.length === next.cores.length && next.cores.length > 0) {
      cpuPerCorePercent = next.cores.map((cur, idx) => {
        const prv = prev!.cores[idx];
        const td = cur.total - prv.total;
        const id = cur.idle - prv.idle;
        if (td <= 0) return 0;
        return Math.max(0, Math.min(100, Math.round((1 - id / td) * 1000) / 10));
      });
    }
    return { cpuPercent, cpuPerCorePercent };
  }

  async getLocalMetrics(): Promise<ComputeNodeMetrics> {
    const totalMemMB = Math.round(os.totalmem() / (1024 * 1024));
    const freeMemMB = Math.round(os.freemem() / (1024 * 1024));
    const usedMemMB = Math.max(0, totalMemMB - freeMemMB);

    if (!this.localRuntimesCache || Date.now() - this.localRuntimesCache.ts > 300_000) {
      const runtimes = await probeLocalRuntimes();
      this.localRuntimesCache = { ts: Date.now(), runtimes };
    }
    const cpus = os.cpus();
    const firstCpu = cpus[0];
    const cpuModel = firstCpu?.model ? firstCpu.model.replace(/\s+/g, ' ').trim() : undefined;
    const cpuSpeedGHz =
      firstCpu?.speed && Number.isFinite(firstCpu.speed) && firstCpu.speed > 0
        ? Math.round((firstCpu.speed / 1000) * 100) / 100
        : undefined;
    const [gpus, cpuUsage] = await Promise.all([
      queryLocalNvidiaGpus(),
      this.sampleLocalCpuUsage(),
    ]);
    return {
      nodeId: 'local',
      name: '本机设备',
      online: true,
      route: 'local',
      latencyMs: 0,
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()} (${os.arch()})`,
      cpuCores: cpus.length,
      cpuPercent: cpuUsage.cpuPercent,
      cpuModel,
      cpuSpeedGHz,
      cpuPerCorePercent: cpuUsage.cpuPerCorePercent,
      uptimeSeconds: Math.floor(os.uptime()),
      memoryUsedMB: usedMemMB,
      memoryTotalMB: totalMemMB,
      gpus,
      runtimes: this.localRuntimesCache.runtimes,
      activeJobsCount: this.countActiveLocalJobs(),
      checkedAt: new Date().toISOString(),
    };
  }

  async provisionVpsRelay(nodeId: string): Promise<ComputeRelayProvisionResult> {
    const node = this.store.getComputeNode(nodeId);
    if (!node) throw new Error('算力节点不存在');
    if (node.connectionMode !== 'vps-relay') {
      throw new Error('该节点当前为直连模式，无需配置 VPS 中继');
    }
    if (!node.vpsProfileId) {
      throw new Error('请先为该算力节点选择一个 VPS 配置');
    }
    const vps = this.store.getVpsProfile(node.vpsProfileId);
    if (!vps) {
      throw new Error('关联的 VPS 配置不存在，请重新选择');
    }
    const vpsPassword = this.store.getVpsProfilePassword(vps.id);
    if (vps.authMethod === 'password' && !vpsPassword) {
      throw new Error('当前 VPS 配置尚未保存 SSH 密码');
    }

    const safeTag = node.id.replace(/[^a-zA-Z0-9_-]/g, '');
    const comment = `theteam-compute:${safeTag}`;
    const generated = await generateEphemeralEd25519KeyPair(comment);
    const script = buildVpsRelayProvisionScript({
      tunnelUser: node.tunnelUser,
      relayPort: node.relayPort,
      nodeId: node.id,
    });
    const scriptB64 = Buffer.from(script, 'utf8').toString('base64');
    const execRes = await runSshWithStdin({
      profile: vps,
      password: vpsPassword,
      remoteCommand: `sh -c 'S=$(printf "%s" "${scriptB64}" | base64 -d); eval "$S"'`,
      stdinText: `${generated.publicKeyLine}\n`,
      timeoutMs: 25_000,
    });

    if (execRes.exitCode !== 0 || !execRes.stdout.includes('RELAY_PROVISION_OK')) {
      const detail = (execRes.stderr || execRes.stdout || `exit=${execRes.exitCode}`).trim().slice(0, 400);
      throw new Error(`初始化 VPS 隔离中继账号失败：${detail}`);
    }

    this.store.saveComputeNodeTunnelKeys(node.id, {
      privateKeyPem: generated.privateKeyPem,
      publicKeyLine: generated.publicKeyLine,
    });
    this.closeNodeTunnel(node.id);

    return {
      ok: true,
      vpsProfileId: vps.id,
      tunnelUser: node.tunnelUser,
      relayPort: node.relayPort,
      publicKeyFingerprint: generated.fingerprint,
      message: `已在 VPS (${vps.host}) 上配置好无 Shell 隔离转发账号 ${node.tunnelUser}（仅限回环端口 127.0.0.1:${node.relayPort}，与 Claude 账号完全隔离）。`,
    };
  }

  generateDeployBundle(nodeId: string): ComputeDeployBundle {
    const node = this.store.getComputeNode(nodeId);
    if (!node) throw new Error('算力节点不存在');
    const secrets = this.store.getComputeNodeSecrets(nodeId);
    if (!secrets) throw new Error('无法读取节点认证凭据');

    const vps = node.vpsProfileId ? this.store.getVpsProfile(node.vpsProfileId) : null;
    const vpsRelayReady =
      node.connectionMode === 'direct' || Boolean(vps && secrets.tunnelPrivateKey && node.relayProvisionedAt);

    const agentSource = loadComputeAgentSource();
    const agentGzB64 = zlib.gzipSync(Buffer.from(agentSource, 'utf8')).toString('base64');
    const keyB64 = secrets.tunnelPrivateKey
      ? Buffer.from(secrets.tunnelPrivateKey, 'utf8').toString('base64')
      : '';
    const bindHost = node.connectionMode === 'direct' || Boolean(node.directHost) ? '0.0.0.0' : '127.0.0.1';

    const winWorkRoot = node.workRoot.replace(/\//g, '\\');
    const winLines: string[] = [
      '# ============================================================',
      `# 奇迹小组 · The Team 算力节点一键部署脚本 (${node.name})`,
      '# 要求：Python 3.9+（零第三方依赖），Windows 10/11 自带 ssh.exe',
      ...(node.connectionMode === 'vps-relay' && vps
        ? [`# VPS 隔离中继：${node.tunnelUser}@${vps.host}:${vps.port} -> 127.0.0.1:${node.relayPort}`]
        : [`# 直连监听：${bindHost}:${node.agentPort}`]),
      '# ============================================================',
      '$ErrorActionPreference = "Stop"',
      `$WorkRoot = "${winWorkRoot.replace(/"/g, '`"')}"`,
      '$AgentDir = Join-Path $WorkRoot "agent"',
      'New-Item -ItemType Directory -Force -Path $AgentDir | Out-Null',
      'New-Item -ItemType Directory -Force -Path (Join-Path $WorkRoot "workspaces") | Out-Null',
      'New-Item -ItemType Directory -Force -Path (Join-Path $WorkRoot "datasets") | Out-Null',
      '',
      '# 1. 释放零依赖 compute-agent.py',
      `$AgentGzB64 = "${agentGzB64}"`,
      '$ms = New-Object System.IO.MemoryStream(,[Convert]::FromBase64String($AgentGzB64))',
      '$gz = New-Object System.IO.Compression.GzipStream($ms, [System.IO.Compression.CompressionMode]::Decompress)',
      '$sr = New-Object System.IO.StreamReader($gz, [System.Text.Encoding]::UTF8)',
      '$AgentPy = Join-Path $AgentDir "compute-agent.py"',
      '[System.IO.File]::WriteAllText($AgentPy, $sr.ReadToEnd(), (New-Object System.Text.UTF8Encoding($false)))',
      '$sr.Dispose(); $gz.Dispose(); $ms.Dispose()',
      '',
      '# 2. 写入专属随机 Bearer Token（仅当前用户可读）',
      '$TokenFile = Join-Path $AgentDir "agent-token.txt"',
      `[System.IO.File]::WriteAllText($TokenFile, "${secrets.authToken}", (New-Object System.Text.UTF8Encoding($false)))`,
      'icacls $TokenFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null',
    ];

    const safeNodeTag = node.id.replace(/[^a-zA-Z0-9_-]/g, '') || 'node';
    const shortTag = safeNodeTag.slice(0, 8);
    const taskName = `TheTeamComputeAgent_${shortTag}`;

    if (node.connectionMode === 'vps-relay' && vps && keyB64) {
      winLines.push(
        '',
        '# 3. 写入隔离转发专用私钥到系统盘用户目录（确保 NTFS 权限被 ssh.exe 认可，不依赖 F:/D: 盘文件系统）',
        '$KeyDir = Join-Path $env:USERPROFILE ".theteam-compute"',
        'New-Item -ItemType Directory -Force -Path $KeyDir | Out-Null',
        `$KeyFile = Join-Path $KeyDir "${safeNodeTag}_ed25519"`,
        `$KeyB64 = "${keyB64}"`,
        '[System.IO.File]::WriteAllBytes($KeyFile, [Convert]::FromBase64String($KeyB64))',
        'icacls $KeyFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null',
      );
    }

    const runnerScriptLines: string[] = [
      '$ErrorActionPreference = "Continue"',
      `$WorkRoot = "${winWorkRoot.replace(/"/g, '`"')}"`,
      '$AgentDir = Join-Path $WorkRoot "agent"',
      '$AgentPy = Join-Path $AgentDir "compute-agent.py"',
      '$TokenFile = Join-Path $AgentDir "agent-token.txt"',
      '$LogFile = Join-Path $AgentDir "agent-service.log"',
      `$BindHost = "${bindHost}"`,
      `$AgentPort = ${node.agentPort}`,
      'function Write-AgentLog([string]$msg) {',
      '  try {',
      '    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 2MB) { Clear-Content $LogFile -ErrorAction SilentlyContinue }',
      '    Add-Content -Path $LogFile -Value ("[" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "] " + $msg) -Encoding UTF8',
      '  } catch {}',
      '}',
      '$PyBin = (Get-Command python.exe -ErrorAction SilentlyContinue).Source',
      'if (-not $PyBin) { $PyBin = (Get-Command python -ErrorAction SilentlyContinue).Source }',
      'if (-not $PyBin) {',
      '  $PyBin = @(',
      '    (Get-Command py.exe -ErrorAction SilentlyContinue | ForEach-Object { & $_.Source -3 -c "import sys; print(sys.executable)" 2>$null }),',
      '    "$env:LOCALAPPDATA\\Programs\\Python\\Python3*\\python.exe",',
      '    "C:\\Program Files\\Python3*\\python.exe",',
      '    "C:\\Python3*\\python.exe",',
      '    "$env:USERPROFILE\\anaconda3\\python.exe",',
      '    "$env:USERPROFILE\\miniconda3\\python.exe",',
      '    "C:\\ProgramData\\anaconda3\\python.exe",',
      '    "C:\\ProgramData\\miniconda3\\python.exe",',
      '    "D:\\anaconda3\\python.exe",',
      '    "D:\\miniconda3\\python.exe"',
      '  ) | ForEach-Object { if ($_) { Get-Item $_ -ErrorAction SilentlyContinue } } | Select-Object -First 1 -ExpandProperty FullName',
      '}',
      'if (-not $PyBin) { $PyBin = "python.exe" }',
      'if ($PyBin -and (Test-Path $PyBin)) {',
      '  $PyDir = Split-Path $PyBin -Parent',
      '  $env:Path = "$PyDir;$PyDir\\Library\\bin;$PyDir\\Scripts;" + $env:Path',
      '}',
      '$SshBin = "$env:WINDIR\\System32\\OpenSSH\\ssh.exe"',
      'if (-not (Test-Path $SshBin)) { $SshBin = "ssh.exe" }',
      'function Test-AgentPortListening([int]$port) {',
      '  try {',
      '    $tcp = New-Object System.Net.Sockets.TcpClient',
      '    $iar = $tcp.BeginConnect("127.0.0.1", $port, $null, $null)',
      '    $ok = $iar.AsyncWaitHandle.WaitOne(500, $false)',
      '    if ($ok -and $tcp.Connected) { $tcp.EndConnect($iar); $tcp.Close(); return $true }',
      '    $tcp.Close()',
      '  } catch {}',
      '  return $false',
      '}',
      'function Ensure-AgentRunning([ref]$procRef) {',
      '  if (Test-AgentPortListening $AgentPort) { return }',
      '  if (-not $procRef.Value -or $procRef.Value.HasExited) {',
      '    Write-AgentLog "Starting compute-agent.py on ${BindHost}:${AgentPort} (workRoot=$WorkRoot)"',
      '    $procRef.Value = Start-Process -FilePath $PyBin -ArgumentList @("-u", $AgentPy, "--host", $BindHost, "--port", "$AgentPort", "--work-root", $WorkRoot, "--token-file", $TokenFile) -WindowStyle Hidden -PassThru',
      '  }',
      '}',
      '$agentProc = $null',
      'Ensure-AgentRunning ([ref]$agentProc)',
    ];

    if (node.connectionMode === 'vps-relay' && vps && keyB64) {
      runnerScriptLines.push(
        `$KeyFile = Join-Path (Join-Path $env:USERPROFILE ".theteam-compute") "${safeNodeTag}_ed25519"`,
        'try {',
        '  while ($true) {',
        '    Ensure-AgentRunning ([ref]$agentProc)',
        `    Write-AgentLog "Connecting encrypted VPS reverse tunnel -> ${vps.host}:${vps.port} (127.0.0.1:${node.relayPort})..."`,
        `    $sshProc = Start-Process -FilePath $SshBin -ArgumentList @("-N", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=25", "-o", "ServerAliveCountMax=3", "-o", "StrictHostKeyChecking=accept-new", "-i", $KeyFile, "-p", "${vps.port}", "-R", "127.0.0.1:${node.relayPort}:127.0.0.1:${node.agentPort}", "${node.tunnelUser}@${vps.host}") -WindowStyle Hidden -PassThru`,
        '    Wait-Process -Id $sshProc.Id -ErrorAction SilentlyContinue',
        '    Write-AgentLog "Tunnel exited, reconnecting in 4s..."',
        '    Start-Sleep -Seconds 4',
        '  }',
        '} finally {',
        '  if ($agentProc -and -not $agentProc.HasExited) { Stop-Process -Id $agentProc.Id -Force -ErrorAction SilentlyContinue }',
        '}',
      );
    } else {
      runnerScriptLines.push(
        'while ($true) {',
        '  Ensure-AgentRunning ([ref]$agentProc)',
        '  Start-Sleep -Seconds 5',
        '}',
      );
    }

    const uninstallScriptLines: string[] = [
      `Unregister-ScheduledTask -TaskName "${taskName}" -Confirm:$false -ErrorAction SilentlyContinue`,
      'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match "compute-agent\\.py|start-compute-agent\\.ps1|theteam-tunnel" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
      'Write-Host "[The Team Compute] 已停止并移除开机自启后台服务。" -ForegroundColor Yellow',
    ];

    const runnerB64 = Buffer.from(runnerScriptLines.join('\r\n'), 'utf8').toString('base64');
    const uninstallB64 = Buffer.from(uninstallScriptLines.join('\r\n'), 'utf8').toString('base64');

    winLines.push(
      '',
      '# 4. 停止旧实例，生成后台无窗口守护脚本、卸载脚本与开机自启计划任务',
      `Stop-ScheduledTask -TaskName "${taskName}" -ErrorAction SilentlyContinue`,
      'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match "compute-agent\\.py|start-compute-agent\\.ps1" -or ($_.Name -eq "ssh.exe" -and $_.CommandLine -match "127\\.0\\.0\\.1:' +
        String(node.relayPort) +
        '") } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
      'Start-Sleep -Milliseconds 600',
      '$RunnerFile = Join-Path $AgentDir "start-compute-agent.ps1"',
      `[System.IO.File]::WriteAllText($RunnerFile, [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${runnerB64}")), (New-Object System.Text.UTF8Encoding($false)))`,
      '$UninstallFile = Join-Path $AgentDir "uninstall-service.ps1"',
      `[System.IO.File]::WriteAllText($UninstallFile, [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${uninstallB64}")), (New-Object System.Text.UTF8Encoding($false)))`,
      '$VbsFile = Join-Path $AgentDir "launch-hidden.vbs"',
      '$VbsCode = "Set WshShell = CreateObject(""WScript.Shell"")" + "`r`n" + "WshShell.Run ""powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """"" + $RunnerFile + """"""", 0, False"',
      '[System.IO.File]::WriteAllText($VbsFile, $VbsCode, (New-Object System.Text.UTF8Encoding($false)))',
      '',
      '# 5. 注册登录自动后台启动（无黑框），并立即在后台拉起',
      '$TaskRegistered = $false',
      'try {',
      '  $action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$VbsFile`""',
      '  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME',
      '  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)',
      `  Register-ScheduledTask -TaskName "${taskName}" -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null`,
      `  Start-ScheduledTask -TaskName "${taskName}"`,
      '  $TaskRegistered = $true',
      '} catch {',
      '  Start-Process -FilePath "wscript.exe" -ArgumentList "`"$VbsFile`""',
      '}',
      'Start-Sleep -Seconds 2',
      ...(node.connectionMode === 'direct' || Boolean(node.directHost)
        ? [
            'try {',
            `  Remove-NetFirewallRule -DisplayName "TheTeam Compute Agent ${node.agentPort}" -ErrorAction SilentlyContinue`,
            `  New-NetFirewallRule -DisplayName "TheTeam Compute Agent ${node.agentPort}" -Direction Inbound -Protocol TCP -LocalPort ${node.agentPort} -Action Allow -Profile Any | Out-Null`,
            '} catch {}',
          ]
        : []),
      'Write-Host "============================================================" -ForegroundColor Green',
      'if ($TaskRegistered) {',
      `  Write-Host "部署成功！已注册开机/登录后台静默自启服务 (${taskName}) 并立即启动！" -ForegroundColor Green`,
      '} else {',
      '  Write-Host "部署成功！已在后台无窗口模式启动（未注册计划任务，可能缺少权限）。" -ForegroundColor Green',
      '}',
      'Write-Host "你现在可以直接关掉这个 PowerShell 窗口和 ToDesk，回到奇迹小组随时直连！" -ForegroundColor Cyan',
      'Write-Host "运行日志：$AgentDir\\agent-service.log" -ForegroundColor Gray',
      'Write-Host "如需停用卸载：powershell -ExecutionPolicy Bypass -File `"$UninstallFile`"" -ForegroundColor Gray',
      'Write-Host "============================================================" -ForegroundColor Green',
    );

    const posixWorkRoot = node.workRoot.replace(/\\/g, '/');
    const posixLines: string[] = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `# 奇迹小组 · The Team 算力节点后台常驻部署脚本 (${node.name})`,
      `WORK_ROOT="${posixWorkRoot.replace(/"/g, '\\"')}"`,
      'WORK_ROOT="${WORK_ROOT/#\\~/$HOME}"',
      'AGENT_DIR="$WORK_ROOT/agent"',
      'mkdir -p "$AGENT_DIR" "$WORK_ROOT/workspaces" "$WORK_ROOT/datasets"',
      `echo "${agentGzB64}" | base64 -d | gunzip > "$AGENT_DIR/compute-agent.py"`,
      'chmod +x "$AGENT_DIR/compute-agent.py"',
      `printf '%s' "${secrets.authToken}" > "$AGENT_DIR/agent-token.txt"`,
      'chmod 600 "$AGENT_DIR/agent-token.txt"',
    ];
    if (node.connectionMode === 'vps-relay' && vps && keyB64) {
      posixLines.push(
        `echo "${keyB64}" | base64 -d > "$AGENT_DIR/tunnel_ed25519"`,
        'chmod 600 "$AGENT_DIR/tunnel_ed25519"',
        'cat > "$AGENT_DIR/run-daemon.sh" <<\'THETEAM_DAEMON_EOF\'',
        '#!/usr/bin/env bash',
        `WORK_ROOT="${posixWorkRoot.replace(/"/g, '\\"')}"`,
        'WORK_ROOT="${WORK_ROOT/#\\~/$HOME}"',
        'AGENT_DIR="$WORK_ROOT/agent"',
        `python3 -u "$AGENT_DIR/compute-agent.py" --host "${bindHost}" --port ${node.agentPort} --work-root "$WORK_ROOT" --token-file "$AGENT_DIR/agent-token.txt" &`,
        'AGENT_PID=$!',
        'trap "kill $AGENT_PID 2>/dev/null || true" EXIT INT TERM',
        'while kill -0 "$AGENT_PID" 2>/dev/null; do',
        `  ssh -N -o BatchMode=yes -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=25 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new -i "$AGENT_DIR/tunnel_ed25519" -p ${vps.port} -R 127.0.0.1:${node.relayPort}:127.0.0.1:${node.agentPort} ${node.tunnelUser}@${vps.host} || true`,
        '  sleep 4',
        'done',
        'THETEAM_DAEMON_EOF',
        'chmod +x "$AGENT_DIR/run-daemon.sh"',
        'pkill -f "$AGENT_DIR/run-daemon.sh" 2>/dev/null || true',
        'pkill -f "$AGENT_DIR/compute-agent.py" 2>/dev/null || true',
        'nohup "$AGENT_DIR/run-daemon.sh" > "$AGENT_DIR/agent-service.log" 2>&1 < /dev/null &',
        'echo "部署成功！已在后台守护运行，可直接关闭终端。日志：$AGENT_DIR/agent-service.log"',
      );
    } else {
      posixLines.push(
        'pkill -f "$AGENT_DIR/compute-agent.py" 2>/dev/null || true',
        `nohup python3 -u "$AGENT_DIR/compute-agent.py" --host "${bindHost}" --port ${node.agentPort} --work-root "$WORK_ROOT" --token-file "$AGENT_DIR/agent-token.txt" > "$AGENT_DIR/agent-service.log" 2>&1 < /dev/null &`,
        'echo "部署成功！已在后台守护运行，可直接关闭终端。日志：$AGENT_DIR/agent-service.log"',
      );
    }

    const notes: string[] = [];
    if (node.connectionMode === 'vps-relay') {
      if (!vps) {
        notes.push('请先为该算力节点绑定一个 VPS，然后点击「一键初始化 VPS 中继账号」。');
      } else if (!vpsRelayReady) {
        notes.push('尚未在 VPS 上初始化隔离转发账号，请先点击上方「初始化 VPS 隔离中继」按钮，再复制脚本！');
      } else {
        notes.push(`已就绪：脚本会自动注册后台无窗口自启服务，仅绑定 VPS (${vps.host}) 本地回环端口 127.0.0.1:${node.relayPort}；部署完即可关掉 PowerShell 和 ToDesk，永久自动在线！`);
      }
    } else {
      notes.push(`直连模式：脚本会自动注册后台无窗口自启服务，部署完即可关闭终端；请确保本机可访问 ${node.directHost || '<服务器IP>'}:${node.agentPort}。`);
    }
    notes.push(`所有同步代码会放在 ${node.workRoot}\\workspaces，大数据集可长期放在 ${node.workRoot}\\datasets（绝不自动往回拖）。`);

    return {
      nodeId: node.id,
      nodeName: node.name,
      connectionMode: node.connectionMode,
      osHint: node.osHint,
      vpsHost: vps?.host,
      vpsPort: vps?.port,
      tunnelUser: node.tunnelUser,
      relayPort: node.relayPort,
      agentPort: node.agentPort,
      workRoot: node.workRoot,
      vpsRelayReady,
      windowsInstallScript: winLines.join('\r\n'),
      posixInstallScript: posixLines.join('\n'),
      notes,
    };
  }

  private async ensureInlineRelayKeyFile(nodeId: string, privateKeyPem: string): Promise<string> {
    const dir = path.join(this.store.dataDir, 'relay-keys');
    fs.mkdirSync(dir, { recursive: true });
    const safeTag = nodeId.replace(/[^a-zA-Z0-9_-]/g, '') || 'node';
    const keyPath = path.join(dir, `${safeTag}_client_ed25519`);
    const normalizedPem = privateKeyPem.endsWith('\n') ? privateKeyPem : `${privateKeyPem}\n`;
    const existing = fs.existsSync(keyPath) ? fs.readFileSync(keyPath, 'utf8') : null;
    if (existing !== normalizedPem) {
      fs.writeFileSync(keyPath, normalizedPem, { encoding: 'utf8', mode: 0o600 });
      await lockDownWindowsKeyFile(keyPath);
    }
    return keyPath;
  }

  private async ensureRelayTunnel(node: ComputeNode): Promise<ActiveForwardTunnel> {
    const relaySig = node.vpsProfileId
      ? `vps:${node.vpsProfileId}`
      : `inline:${node.relayHost || ''}:${node.relaySshPort || 22}:${node.tunnelUser}`;
    const existing = this.tunnels.get(node.id);
    if (
      existing &&
      !existing.closed &&
      existing.relayKeySignature === relaySig &&
      existing.relayPort === node.relayPort &&
      existing.child.exitCode === null
    ) {
      return existing;
    }
    if (existing) {
      this.closeNodeTunnel(node.id);
    }

    const pending = this.tunnelOpenLocks.get(node.id);
    if (pending) return pending;

    const promise = (async () => {
      const localPort = await pickFreeLocalPort();
      let tunnelArgs: string[];
      let spawnEnv: NodeJS.ProcessEnv = process.env;
      let vpsProfileIdUsed = node.vpsProfileId ?? '';

      if (node.vpsProfileId) {
        const vps = this.store.getVpsProfile(node.vpsProfileId);
        if (!vps) {
          throw new Error('关联的 VPS 配置不存在');
        }
        const password = this.store.getVpsProfilePassword(vps.id);
        if (vps.authMethod === 'password' && !password) {
          throw new Error('关联的 VPS 尚未保存密码');
        }
        const baseArgs = buildSshBaseArgs(vps);
        const dashDashIdx = baseArgs.lastIndexOf('--');
        tunnelArgs = [
          ...baseArgs.slice(0, dashDashIdx),
          '-N',
          '-L',
          `127.0.0.1:${localPort}:127.0.0.1:${node.relayPort}`,
          ...baseArgs.slice(dashDashIdx),
        ];
        spawnEnv = buildSshEnv(vps, password);
        vpsProfileIdUsed = vps.id;
      } else {
        const secrets = this.store.getComputeNodeSecrets(node.id);
        if (!node.relayHost || !secrets?.inlineRelayPrivateKey) {
          throw new Error('算力节点未绑定中继服务器配置或缺少受限转发密钥');
        }
        const keyPath = await this.ensureInlineRelayKeyFile(node.id, secrets.inlineRelayPrivateKey);
        const knownHostsPath = path.join(path.dirname(keyPath), 'known_hosts');
        const sshPort = node.relaySshPort || 22;
        tunnelArgs = [
          '-N',
          '-o',
          'BatchMode=yes',
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'ExitOnForwardFailure=yes',
          '-o',
          'ServerAliveInterval=25',
          '-o',
          'ServerAliveCountMax=3',
          '-o',
          'StrictHostKeyChecking=accept-new',
          '-o',
          `UserKnownHostsFile=${knownHostsPath}`,
          '-i',
          keyPath,
          '-p',
          String(sshPort),
          '-L',
          `127.0.0.1:${localPort}:127.0.0.1:${node.relayPort}`,
          '--',
          `${node.tunnelUser || 'theteam-tunnel'}@${node.relayHost}`,
        ];
      }

      const sshBin = resolveSshBinary();
      if (!sshBin) {
        throw new Error(MISSING_SSH_CLIENT_MESSAGE);
      }

      const spawnTunnelWithArgs = async (
        argsToUse: string[],
      ): Promise<
        | { ok: true; entry: ActiveForwardTunnel }
        | { ok: false; errs: string[]; spawnErr: Error | null }
      > => {
        const child = spawn(sshBin, argsToUse, {
          env: spawnEnv,
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });
        const errs: string[] = [];
        let spawnErr: Error | null = null;
        let childExited = false;
        child.on('error', (err) => {
          spawnErr = err;
          childExited = true;
          errs.push(err.message);
        });
        child.stderr?.on('data', (d: Buffer) => {
          const s = d.toString('utf8').trim();
          if (s) errs.push(s);
        });

        const entry: ActiveForwardTunnel = {
          nodeId: node.id,
          vpsProfileId: vpsProfileIdUsed,
          relayKeySignature: relaySig,
          relayPort: node.relayPort,
          localPort,
          child,
          closed: false,
        };
        child.once('close', () => {
          childExited = true;
          entry.closed = true;
          if (this.tunnels.get(node.id) === entry) {
            this.tunnels.delete(node.id);
          }
        });

        const ready = await waitForLocalTcpPort(localPort, 10_000, () => childExited || Boolean(spawnErr));
        if (!ready) {
          entry.closed = true;
          killProcessTree(child, `compute:ensureRelayTunnel:not-ready:${node.id}`);
          return { ok: false as const, errs, spawnErr };
        }
        return { ok: true as const, entry };
      };

      let attempt = await spawnTunnelWithArgs(tunnelArgs);
      if (
        !attempt.ok &&
        !attempt.spawnErr &&
        /bad configuration option|unsupported.*accept-new|StrictHostKeyChecking/i.test(attempt.errs.join(' '))
      ) {
        const legacyArgs = tunnelArgs.map((a) =>
          a === 'StrictHostKeyChecking=accept-new' ? 'StrictHostKeyChecking=no' : a,
        );
        attempt = await spawnTunnelWithArgs(legacyArgs);
      }
      if (!attempt.ok) {
        if (attempt.spawnErr && (attempt.spawnErr as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(MISSING_SSH_CLIENT_MESSAGE);
        }
        throw new Error(
          `建立加密转发隧道失败${attempt.errs.length ? `：${attempt.errs.slice(-3).join(' ')}` : ''}`,
        );
      }
      this.tunnels.set(node.id, attempt.entry);
      return attempt.entry;
    })();

    this.tunnelOpenLocks.set(node.id, promise);
    try {
      return await promise;
    } finally {
      this.tunnelOpenLocks.delete(node.id);
    }
  }

  async requestNode<T>(
    nodeId: string,
    method: 'GET' | 'POST',
    urlPath: string,
    body?: unknown,
    timeoutMs = 15_000,
  ): Promise<{ route: 'direct' | 'vps-relay'; latencyMs: number; data: T }> {
    return await this.callNode<T>(nodeId, method, urlPath, body, timeoutMs);
  }

  private async callNode<T>(
    nodeId: string,
    method: 'GET' | 'POST',
    urlPath: string,
    body?: unknown,
    timeoutMs = 8_000,
  ): Promise<{ route: 'direct' | 'vps-relay'; latencyMs: number; data: T }> {
    const node = this.store.getComputeNode(nodeId);
    if (!node) throw new Error('算力节点不存在');
    const secrets = this.store.getComputeNodeSecrets(nodeId);
    if (!secrets?.authToken) throw new Error('节点认证 Token 缺失');

    // 1. Optional direct path first.
    // For dual-mode (`vps-relay` + `directHost`) nodes, probe idempotent `GET /health` with a
    // short 1.2s timeout and cache the result (120s positive / 60s negative) so:
    //  a) off-campus callers never waste 1.5s per request retrying an unreachable LAN IP, AND
    //  b) non-idempotent POSTs (like /jobs/run or /nas/transfers/start) are NEVER blindly replayed
    //     over the VPS relay after a mid-flight direct timeout.
    const localDeviceId = this.getOrCreateLocalDeviceId();
    const isDirectConnectRefusal = (err: unknown): boolean => {
      const code = (err as NodeJS.ErrnoException)?.code ?? '';
      if (/^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND)$/i.test(code)) return true;
      const msg = err instanceof Error ? err.message : String(err);
      return /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND/i.test(msg);
    };

    if (node.directHost) {
      let useDirect = node.connectionMode === 'direct';
      if (!useDirect && node.connectionMode === 'vps-relay') {
        const cached = this.directRouteCache.get(nodeId);
        const now = Date.now();
        if (cached) {
          const ttl = cached.route === 'direct' ? 120_000 : 60_000;
          if (now - cached.checkedAt < ttl) {
            useDirect = cached.route === 'direct';
          }
        }
        if (!cached || Date.now() - cached.checkedAt >= (cached.route === 'direct' ? 120_000 : 60_000)) {
          try {
            const probe = await httpJsonRequest<{ ok?: boolean }>({
              host: node.directHost,
              port: node.agentPort,
              method: 'GET',
              urlPath: '/health',
              token: secrets.authToken,
              deviceId: localDeviceId,
              timeoutMs: 1200,
            });
            useDirect = probe.status >= 200 && probe.status < 300;
          } catch {
            useDirect = false;
          }
          this.directRouteCache.set(nodeId, {
            route: useDirect ? 'direct' : 'vps-relay',
            checkedAt: Date.now(),
          });
        }
      }

      if (useDirect) {
        const t0 = Date.now();
        try {
          const res = await httpJsonRequest<T & { error?: string }>({
            host: node.directHost,
            port: node.agentPort,
            method,
            urlPath,
            token: secrets.authToken,
            deviceId: localDeviceId,
            body,
            timeoutMs,
          });
          if (res.status >= 200 && res.status < 300) {
            return { route: 'direct', latencyMs: Date.now() - t0, data: res.data };
          }
          if (res.status === 401) {
            const detail =
              res.data?.error && res.data.error !== 'Invalid token' && res.data.error !== 'Unauthorized'
                ? `${res.data.error}（HTTP 401）`
                : '算力机认证 Token 不匹配（HTTP 401）';
            throw new Error(detail);
          }
          // Non-2xx application error from a live direct agent: do NOT replay non-idempotent POST on relay!
          if (node.connectionMode === 'direct' || method !== 'GET' || (res.status >= 400 && res.status < 500)) {
            throw new Error(res.data?.error || `算力机返回 HTTP ${res.status}`);
          }
          this.directRouteCache.set(nodeId, { route: 'vps-relay', checkedAt: Date.now() });
        } catch (err) {
          if (node.connectionMode === 'direct') {
            throw err;
          }
          if (err instanceof Error && /HTTP 401|认证 Token|算力机返回 HTTP 4\d\d/.test(err.message)) {
            throw err;
          }
          this.directRouteCache.set(nodeId, { route: 'vps-relay', checkedAt: Date.now() });
          // Only fall back to VPS relay if the request is idempotent GET OR direct connect was refused before sending
          if (method !== 'GET' && !isDirectConnectRefusal(err)) {
            throw err;
          }
        }
      }
    }

    if (node.connectionMode !== 'vps-relay') {
      throw new Error('请填写算力机的直连 IP/域名');
    }

    // 2. VPS encrypted loopback relay tunnel
    const tunnel = await this.ensureRelayTunnel(node);
    const t0 = Date.now();
    try {
      const res = await httpJsonRequest<T & { error?: string }>({
        host: '127.0.0.1',
        port: tunnel.localPort,
        method,
        urlPath,
        token: secrets.authToken,
        deviceId: localDeviceId,
        body,
        timeoutMs,
      });
      if (res.status >= 200 && res.status < 300) {
        return { route: 'vps-relay', latencyMs: Date.now() - t0, data: res.data };
      }
      if (res.status === 401) {
        throw new Error('算力机认证 Token 不匹配（HTTP 401）');
      }
      throw new Error(res.data?.error || `算力机返回 HTTP ${res.status}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/ECONNRESET|ECONNREFUSED|socket hang up|empty/i.test(msg)) {
        throw new Error(
          `VPS 隧道已连上，但算力机端尚未上线（请在算力机上运行部署脚本启动 Agent 与反向隧道）`,
        );
      }
      throw err;
    }
  }

  async getNodeMetrics(nodeId: string): Promise<ComputeNodeMetrics> {
    if (nodeId === COLAB_COMPUTE_NODE_ID) {
      const metrics = await this.colab.getMetrics();
      this.metricsCache.set(COLAB_COMPUTE_NODE_ID, { ts: Date.now(), metrics });
      return metrics;
    }
    const node = this.store.getComputeNode(nodeId);
    if (!node) throw new Error('算力节点不存在');
    const bundledAgentVersion = getBundledComputeAgentVersion();
    try {
      const res = await this.callNode<Partial<ComputeNodeMetrics>>(nodeId, 'GET', '/metrics', undefined, 8_000);
      const metrics: ComputeNodeMetrics = {
        nodeId: node.id,
        name: node.name,
        online: true,
        agentVersion: typeof res.data.agentVersion === 'string' ? res.data.agentVersion : undefined,
        bundledAgentVersion,
        role: res.data.role === 'member' ? 'member' : res.data.role === 'admin' ? 'admin' : node.role,
        userId: typeof res.data.userId === 'string' ? res.data.userId : node.memberUserId,
        route: res.route,
        latencyMs: res.latencyMs,
        hostname: res.data.hostname,
        platform: res.data.platform,
        cpuCores: res.data.cpuCores,
        cpuPercent: res.data.cpuPercent,
        cpuModel: typeof res.data.cpuModel === 'string' ? res.data.cpuModel : undefined,
        cpuSpeedGHz: typeof res.data.cpuSpeedGHz === 'number' ? res.data.cpuSpeedGHz : undefined,
        cpuPerCorePercent: Array.isArray(res.data.cpuPerCorePercent)
          ? res.data.cpuPerCorePercent.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
          : undefined,
        uptimeSeconds: typeof res.data.uptimeSeconds === 'number' ? res.data.uptimeSeconds : undefined,
        memoryUsedMB: res.data.memoryUsedMB,
        memoryTotalMB: res.data.memoryTotalMB,
        diskFreeGB: res.data.diskFreeGB,
        diskTotalGB: res.data.diskTotalGB,
        workRoot: res.data.workRoot ?? node.workRoot,
        gpus: Array.isArray(res.data.gpus) ? res.data.gpus : [],
        runtimes: res.data.runtimes ?? {},
        activeJobsCount: Number(res.data.activeJobsCount ?? 0),
        myActiveJobsCount:
          typeof res.data.myActiveJobsCount === 'number' ? res.data.myActiveJobsCount : undefined,
        checkedAt: res.data.checkedAt || new Date().toISOString(),
      };
      this.metricsCache.set(node.id, { ts: Date.now(), metrics });
      return metrics;
    } catch (err) {
      const metrics: ComputeNodeMetrics = {
        nodeId: node.id,
        name: node.name,
        online: false,
        bundledAgentVersion,
        route: 'offline',
        gpus: [],
        runtimes: {},
        activeJobsCount: 0,
        error: err instanceof Error ? err.message : String(err),
        checkedAt: new Date().toISOString(),
      };
      this.metricsCache.set(node.id, { ts: Date.now(), metrics });
      return metrics;
    }
  }

  async getCachedOrFreshMetrics(nodeId: string, maxAgeMs = 45_000): Promise<ComputeNodeMetrics> {
    const cached = this.metricsCache.get(nodeId);
    if (cached && Date.now() - cached.ts <= maxAgeMs) {
      return cached.metrics;
    }
    return this.getNodeMetrics(nodeId);
  }

  /**
   * Produces a STRICTLY SANITIZED compute overview for AI context injection.
   * NEVER includes IP addresses, SSH hosts/users/ports, hostnames, real disk paths, or credentials.
   */
  async buildSanitizedComputeSummary(params: {
    policy: ComputePolicy;
    preferredNodeId?: string;
    provider: ProviderId;
    daemonPort?: number;
    runId?: string;
    workspaceId?: string;
    /** Compact mode for resumed turns: omits static multi-line Guidelines manual, keeps live nodes + endpoint. */
    compact?: boolean;
  }): Promise<string | null> {
    const nodes = params.policy === 'local-only' ? [] : this.store.listComputeNodes();
    const localPrefs = this.store.getLocalComputePreferences();
    const local = await this.getLocalMetrics();
    const localGpuStr =
      local.gpus.length > 0
        ? local.gpus
            .map(
              (g) =>
                `${g.name} (${((g.memoryTotalMiB - g.memoryUsedMiB) / 1024).toFixed(1)}/${(g.memoryTotalMiB / 1024).toFixed(0)}GB VRAM free)`,
            )
            .join(', ')
        : 'no dedicated NVIDIA GPU';
    const localRuntimes = [
      sanitizeRuntimeLabel('matlab', local.runtimes.matlab),
      sanitizeRuntimeLabel('python', local.runtimes.python),
    ]
      .filter(Boolean)
      .join(', ');

    const remoteLines: string[] = [];
    for (const node of nodes) {
      const cached = this.metricsCache.get(node.id)?.metrics;
      const isPref = node.id === params.preferredNodeId || (!params.preferredNodeId && nodes[0]?.id === node.id);
      const tag = isPref ? ' [preferred]' : '';
      if (cached?.online) {
        const gpuDesc =
          cached.gpus.length > 0
            ? cached.gpus
                .map(
                  (g) =>
                    `${g.name} (${((g.memoryTotalMiB - g.memoryUsedMiB) / 1024).toFixed(1)}/${(g.memoryTotalMiB / 1024).toFixed(0)}GB VRAM free, util ${g.utilizationPct}%)`,
                )
                .join('; ')
            : 'CPU-only';
        const memFreeGb =
          cached.memoryTotalMB && cached.memoryUsedMB !== undefined
            ? `${((cached.memoryTotalMB - cached.memoryUsedMB) / 1024).toFixed(1)}/${(cached.memoryTotalMB / 1024).toFixed(0)}GB RAM free`
            : 'RAM ok';
        const runtimes = [
          sanitizeRuntimeLabel('matlab', cached.runtimes.matlab),
          sanitizeRuntimeLabel('python', cached.runtimes.python),
        ]
          .filter(Boolean)
          .join(', ');
        remoteLines.push(
          `- nodeId="${node.id}" name="${node.name}"${tag} (${node.osHint}, ONLINE): ${cached.cpuCores ?? '?'} CPU cores (${cached.cpuPercent ?? '?'}% busy), ${memFreeGb}, GPU: ${gpuDesc}${runtimes ? `, runtimes: ${runtimes}` : ''}, activeJobs=${cached.activeJobsCount}`,
        );
      } else {
        remoteLines.push(
          `- nodeId="${node.id}" name="${node.name}"${tag} (${node.osHint}, status=${cached ? 'offline' : 'unprobed — call compute_status to check live hardware'})`,
        );
      }
    }

    const colabPrefs = this.colab.getPreferences();
    let colabEnabledOnline = false;
    if (params.policy !== 'local-only' && colabPrefs.enabled) {
      // NEVER block chat turns waiting 8s for a cold Colab CLI probe — use cached telemetry and warm in background!
      const colabMetrics = this.metricsCache.get(COLAB_COMPUTE_NODE_ID)?.metrics ?? null;
      if (!colabMetrics) {
        void this.getNodeMetrics(COLAB_COMPUTE_NODE_ID).catch(() => {});
      }
      const isPref = params.preferredNodeId === COLAB_COMPUTE_NODE_ID;
      const tag = isPref ? ' [preferred]' : '';
      if (colabMetrics?.online) {
        colabEnabledOnline = true;
        const balStr =
          colabMetrics.colab?.balanceUnits !== undefined
            ? `${colabMetrics.colab.balanceUnits.toFixed(2)} CCU`
            : 'authenticated';
        const rateStr =
          colabMetrics.colab?.usageRateHourly !== undefined && colabMetrics.colab.usageRateHourly > 0
            ? `, burn=${colabMetrics.colab.usageRateHourly.toFixed(2)}/hr`
            : '';
        remoteLines.push(
          `- nodeId="colab" name="Google Colab 云端 GPU"${tag} (linux cloud, ONLINE): default=${colabPrefs.defaultAccelerator}${colabPrefs.highMem ? ' high-mem' : ''}, balance=${balStr}${rateStr}, activeSessions=${colabMetrics.colab?.sessions.length ?? 0}, runtimes: Python/CUDA/Shell (NO commercial MATLAB; VM auto-stops on completion; ALWAYS requires manual user confirmation card)`,
        );
      } else if (!colabMetrics) {
        colabEnabledOnline = true;
        remoteLines.push(
          `- nodeId="colab" name="Google Colab 云端 GPU"${tag} (linux cloud, enabled — default=${colabPrefs.defaultAccelerator}${colabPrefs.highMem ? ' high-mem' : ''}, runtimes: Python/CUDA/Shell, NO commercial MATLAB; call compute_status to inspect live CCU balance; ALWAYS requires manual user confirmation card)`,
        );
      } else {
        remoteLines.push(
          `- nodeId="colab" name="Google Colab 云端 GPU"${tag} (linux cloud, status=${colabMetrics.error || 'not signed in'})`,
        );
      }
    }

    const hasAnyRemote = nodes.length > 0 || colabEnabledOnline;
    const syncWait = localPrefs.syncWaitSeconds ?? 60;
    const policyDesc =
      params.policy === 'local-only' || !hasAnyRemote
        ? `local-only (local jobs estimated < 30 min run quietly in the background with ZERO card/popup; local jobs estimated >= 30 min show a card recommending local with 40s auto-confirm)`
        : params.policy === 'prefer-remote'
          ? `prefer-remote (auto-dispatch compute_run to preferred remote compute node; pass recommendedTarget="local" with estimatedMinutes < 30 to run quietly on local; nodeId="colab" always requires manual confirmation)`
          : `ask (local jobs estimated < 30 min with recommendedTarget="local" run quietly with ZERO card/popup; jobs estimated >= 30 min or targeting remote show an inline Compute Routing Card highlighting your recommendedTarget with a 40s auto-confirm countdown; nodeId="colab" always requires manual confirmation)`;

    const localLine = `- nodeId="local" name="本机设备": ${local.cpuCores ?? '?'} CPU cores (${local.cpuPercent ?? '?'}% busy), ${local.memoryTotalMB && local.memoryUsedMB !== undefined ? `${((local.memoryTotalMB - local.memoryUsedMB) / 1024).toFixed(1)}/${(local.memoryTotalMB / 1024).toFixed(0)}GB RAM free` : ''}, GPU: ${localGpuStr}${localRuntimes ? `, runtimes: ${localRuntimes}` : ''}, activeJobs=${local.activeJobsCount}.`;

    if (params.compact) {
      const compactLines = [
        '<compute_nodes>',
        `Routing policy: ${params.policy === 'local-only' || !hasAnyRemote ? 'local-only' : params.policy}.`,
        localLine,
        ...remoteLines,
      ];
      if (params.provider !== 'claude-vps') {
        const apiBase = `http://127.0.0.1:${params.daemonPort ?? 47821}`;
        compactLines.push(
          `Dispatch endpoint (this turn): POST ${apiBase}/api/compute/ai-dispatch with runId="${params.runId ?? ''}", workspaceId="${params.workspaceId ?? ''}", waitSeconds=${syncWait}.`,
        );
      }
      compactLines.push('</compute_nodes>');
      return compactLines.join('\n');
    }

    const lines = [
      '<compute_nodes>',
      `Routing policy: ${policyDesc}.`,
      localLine,
      ...remoteLines,
      'Guidelines:',
      '1. Keep code editing, reading, git, and quick 1–5s dev checks in workspace_shell.',
      '2. For MATLAB (-batch), Python simulations, training, or parameter sweeps, use compute_run and ALWAYS set `estimatedMinutes` and `recommendedTarget` ("local" or "remote") honestly:',
      '   - Local compute_run launches fully detached from The Team\'s process tree with disk-file logging (zero pipes) and automatically re-attaches across app restarts — do NOT use WMI / Start-Process workarounds inside workspace_shell.',
      '   - Local tasks < 30 min (`recommendedTarget="local"`, `estimatedMinutes < 30`): run silently with zero approval card or popup.',
      '   - Heavy tasks >= 30 min (local or remote) or remote compute jobs: pop the Compute Routing Card with your recommended device highlighted and 40s auto-confirm.',
      ...(colabEnabledOnline
        ? [
            '   - Google Colab (`nodeId="colab"`, optional `colabAccelerator`: CPU/T4/L4/A100/H100, `colabHighMem`): on-demand Linux cloud GPU for Python/PyTorch/CuPy/CUDA/Shell (NO commercial MATLAB). Always declare `pullPaths` for result files because the VM auto-stops immediately after the job ends to save Compute Units. For heavy MATLAB numerical sweeps, proactively offer to rewrite the compute kernel in GPU Python, cross-check numerical equivalence against original MATLAB on small cases locally, run the full sweep on Colab/local GPU, and export `.mat` via `scipy.io.savemat` for existing MATLAB plotting scripts.',
          ]
        : []),
      '3. Supply a concise `label`, optional `recommendationReason`, `onCompletePrompt` for long jobs, and `pullPaths` for expected plots/CSVs.',
    ];

    if (params.provider === 'claude-vps') {
      lines.push(
        '4. Invoke these MCP tools directly: mcp__myharness__compute_status, mcp__myharness__compute_run, mcp__myharness__compute_job_logs, mcp__myharness__compute_kill_job, mcp__myharness__compute_sync_pull.',
      );
    } else {
      const apiBase = `http://127.0.0.1:${params.daemonPort ?? 47821}`;
      lines.push(
        `4. To dispatch or monitor local/remote compute jobs from this local session, POST JSON to ${apiBase}/api/compute/ai-dispatch with { "runId": "${params.runId ?? ''}", "workspaceId": "${params.workspaceId ?? ''}", "nodeId": "${nodes.length > 0 ? '<nodeId or local>' : 'local'}", "kind": "matlab"|"python"|"shell", "command": "...", "label": "...", "onCompletePrompt": "...", "syncWorkspace": true, "waitSeconds": ${syncWait} }, or poll GET ${apiBase}/api/compute/nodes/<nodeId>/jobs/<jobId>/logs.`,
      );
    }

    lines.push('</compute_nodes>');
    return lines.join('\n');
  }

  /**
   * Incrementally syncs modified/new source code files (<= maxFileBytes) from the local workspace
   * to the remote compute node's sandboxed workspaces/<slug> directory via SHA-256 diff.
   */
  async pushWorkspaceToNode(
    nodeId: string,
    localWorkspaceRoot: string,
    remoteSubdir: string,
    options?: { maxFileBytes?: number; maxFiles?: number },
  ): Promise<ComputeSyncPushResult> {
    if (nodeId === COLAB_COMPUTE_NODE_ID) {
      return {
        nodeId: COLAB_COMPUTE_NODE_ID,
        remoteSubdir: '/content/workspace',
        uploadedFiles: [],
        skippedUnchangedCount: 0,
        skippedLargeCount: 0,
        totalBytesUploaded: 0,
      };
    }
    const maxFileBytes = options?.maxFileBytes ?? 5 * 1024 * 1024;
    const maxFiles = options?.maxFiles ?? 1200;
    const maxScanEntries = Math.max(20_000, maxFiles * 10);
    const rootAbs = path.resolve(localWorkspaceRoot);

    const manifestRes = await this.callNode<{
      files?: Record<string, { sha256?: string | null; size?: number }>;
    }>(nodeId, 'POST', '/sync/manifest', { subdir: remoteSubdir }, 20_000);
    const remoteFiles = manifestRes.data.files ?? {};

    const toUpload: Array<{ rel: string; raw: Buffer }> = [];
    let skippedUnchangedCount = 0;
    let skippedLargeCount = 0;
    let scannedEntries = 0;
    const eligible: Array<{ rel: string; full: string; priority: number }> = [];

    const walk = (dir: string) => {
      if (scannedEntries >= maxScanEntries) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (scannedEntries >= maxScanEntries) break;
        if (SYNC_SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        scannedEntries += 1;
        let st: fs.Stats;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (st.size > maxFileBytes) {
          skippedLargeCount += 1;
          continue;
        }
        const rel = path.relative(rootAbs, full).replace(/\\/g, '/');
        const ext = path.extname(entry.name).toLowerCase();
        eligible.push({ rel, full, priority: SYNC_PRIORITY_EXTS.has(ext) ? 0 : 1 });
      }
    };
    walk(rootAbs);

    // Always prioritize runnable scripts & source code ahead of auxiliary small data files
    eligible.sort((a, b) => a.priority - b.priority || a.rel.localeCompare(b.rel));
    for (const item of eligible.slice(0, maxFiles)) {
      let raw: Buffer;
      try {
        raw = fs.readFileSync(item.full);
      } catch {
        continue;
      }
      const sha = createHash('sha256').update(raw).digest('hex');
      if (remoteFiles[item.rel]?.sha256 === sha) {
        skippedUnchangedCount += 1;
        continue;
      }
      toUpload.push({ rel: item.rel, raw });
    }

    const uploadedFiles: string[] = [];
    let totalBytesUploaded = 0;
    let batch: Array<{ path: string; contentBase64: string }> = [];
    let batchBytes = 0;

    const flushBatch = async () => {
      if (batch.length === 0) return;
      await this.callNode<{ ok: boolean }>(
        nodeId,
        'POST',
        '/sync/push',
        { subdir: remoteSubdir, files: batch },
        60_000,
      );
      for (const item of batch) uploadedFiles.push(item.path);
      batch = [];
      batchBytes = 0;
    };

    for (const item of toUpload) {
      if (batchBytes > 0 && batchBytes + item.raw.length > 4 * 1024 * 1024) {
        await flushBatch();
      }
      batch.push({ path: item.rel, contentBase64: item.raw.toString('base64') });
      batchBytes += item.raw.length;
      totalBytesUploaded += item.raw.length;
    }
    await flushBatch();

    return {
      nodeId,
      remoteSubdir,
      uploadedFiles,
      skippedUnchangedCount,
      skippedLargeCount,
      totalBytesUploaded,
    };
  }

  /**
   * Pulls specific small result files (plots, CSVs, summaries, <= 25MB each) from the remote compute
   * workspace back into the local workspace (default under `compute_outputs/`).
   */
  async pullFilesFromNode(
    nodeId: string,
    localWorkspaceRoot: string,
    remoteSubdir: string,
    remotePaths: string[],
    destSubdir = 'compute_outputs',
  ): Promise<ComputeSyncPullResult & { localHostPaths: string[] }> {
    if (nodeId === COLAB_COMPUTE_NODE_ID) {
      return this.colab.pullFilesFromSession(localWorkspaceRoot, remotePaths, destSubdir);
    }
    const cleanPaths = remotePaths
      .map((p) => p.replace(/\\/g, '/').replace(/^\/+/, '').trim())
      .filter(Boolean);
    if (cleanPaths.length === 0) {
      return { nodeId, remoteSubdir, pulledFiles: [], failedFiles: [], localHostPaths: [] };
    }

    const res = await this.callNode<{
      files?: Array<{ path: string; ok: boolean; size?: number; contentBase64?: string; error?: string }>;
    }>(nodeId, 'POST', '/sync/pull', { subdir: remoteSubdir, paths: cleanPaths }, 60_000);

    const rootAbs = path.resolve(localWorkspaceRoot);
    const cleanDest = destSubdir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || 'compute_outputs';
    const destBase = path.resolve(rootAbs, cleanDest);
    if (!destBase.startsWith(rootAbs)) {
      throw new Error(`Invalid destSubdir outside workspace: ${destSubdir}`);
    }

    const pulledFiles: ComputeSyncPullResult['pulledFiles'] = [];
    const failedFiles: ComputeSyncPullResult['failedFiles'] = [];
    const localHostPaths: string[] = [];

    for (const item of res.data.files ?? []) {
      if (!item.ok || !item.contentBase64) {
        failedFiles.push({ remotePath: item.path, error: item.error || 'pull_failed' });
        continue;
      }
      const safeRel = item.path.replace(/\\/g, '/').replace(/^\/+/, '');
      const targetAbs = path.resolve(destBase, safeRel);
      if (!targetAbs.startsWith(destBase)) {
        failedFiles.push({ remotePath: item.path, error: 'path_escape' });
        continue;
      }
      fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
      const buf = Buffer.from(item.contentBase64, 'base64');
      fs.writeFileSync(targetAbs, buf);
      const localVirtualPath = `/workspace/${path.relative(rootAbs, targetAbs).replace(/\\/g, '/')}`;
      pulledFiles.push({ remotePath: item.path, localVirtualPath, size: buf.length });
      localHostPaths.push(targetAbs);
    }

    return { nodeId, remoteSubdir, pulledFiles, failedFiles, localHostPaths };
  }

  /**
   * Executes a compute job locally inside `workspaceRoot` when the user chooses "仅在本机跑"
   * on the Local vs Remote confirmation card.
   */
  async runLocalComputeJob(
    workspaceRoot: string,
    input: { kind: RunComputeJobInput['kind']; command: string; timeoutMs?: number },
    abortSignal?: AbortSignal,
  ): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string; durationMs: number }> {
    const t0 = Date.now();
    const timeoutMs = Math.min(300_000, Math.max(5_000, input.timeoutMs ?? 120_000));
    const cmdText = input.command.trim();

    let bin: string;
    let args: string[];
    if (input.kind === 'matlab') {
      bin = process.platform === 'win32' ? 'matlab.exe' : 'matlab';
      args = ['-batch', cmdText];
    } else if (input.kind === 'python') {
      bin = process.platform === 'win32' ? 'python' : 'python3';
      if (cmdText.endsWith('.py') || cmdText.includes('.py ')) {
        const parts = cmdText.split(/\s+/).filter(Boolean);
        if (['python', 'python3', 'py', 'python.exe'].includes(parts[0]?.toLowerCase() ?? '')) {
          parts.shift();
        }
        args = ['-u', ...parts];
      } else {
        args = ['-u', '-c', cmdText];
      }
    } else {
      if (process.platform === 'win32') {
        bin = 'powershell.exe';
        args = [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${cmdText}`,
        ];
      } else {
        bin = '/bin/bash';
        args = ['-lc', cmdText];
      }
    }

    return new Promise((resolve) => {
      const child = spawn(bin, args, {
        cwd: workspaceRoot,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
        const stdout = decodeMixedBuffer(Buffer.concat(stdoutChunks));
        const stderr = decodeMixedBuffer(Buffer.concat(stderrChunks));
        resolve({
          ok: exitCode === 0,
          exitCode,
          stdout: stdout.slice(-24_000),
          stderr: stderr.slice(-8_000),
          durationMs: Date.now() - t0,
        });
      };
      const onAbort = () => {
        killProcessTree(child);
        finish(130);
      };
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        killProcessTree(child);
        stderrChunks.push(Buffer.from(`\n[Timeout after ${Math.round(timeoutMs / 1000)}s]`, 'utf8'));
        finish(124);
      }, timeoutMs);

      child.stdout?.on('data', (d: Buffer) => {
        stdoutChunks.push(d);
      });
      child.stderr?.on('data', (d: Buffer) => {
        stderrChunks.push(d);
      });
      child.on('error', (err) => {
        stderrChunks.push(Buffer.from(`\n${err.message}`, 'utf8'));
        finish(1);
      });
      child.on('close', (code) => finish(code ?? 1));
    });
  }

  async listNodeJobs(nodeId: string): Promise<ComputeJobRecord[]> {
    if (nodeId === 'local') {
      return this.listLocalJobsSync();
    }
    if (nodeId === COLAB_COMPUTE_NODE_ID) {
      return this.colab.listJobs();
    }
    const res = await this.callNode<{ jobs: Array<Omit<ComputeJobRecord, 'nodeId'>> }>(
      nodeId,
      'GET',
      '/jobs',
      undefined,
      8_000,
    );
    return (res.data.jobs ?? []).map((j) => ({ ...j, nodeId }));
  }

  async runNodeJob(nodeId: string, input: RunComputeJobInput): Promise<ComputeJobRecord> {
    if (nodeId === 'local') {
      return this.startLocalBackgroundJob(input);
    }
    if (nodeId === COLAB_COMPUTE_NODE_ID) {
      return this.colab.startJob(input);
    }
    const res = await this.callNode<{ job: Omit<ComputeJobRecord, 'nodeId'> }>(
      nodeId,
      'POST',
      '/jobs/run',
      input,
      12_000,
    );
    return { ...res.data.job, nodeId };
  }

  async getNodeJobLogs(
    nodeId: string,
    jobId: string,
    offset = 0,
    opts?: { tailBytes?: number },
  ): Promise<ComputeJobLogsResult> {
    if (nodeId === 'local') {
      return this.getLocalJobLogsSync(jobId, offset, opts);
    }
    if (nodeId === COLAB_COMPUTE_NODE_ID) {
      return this.colab.getJobLogs(jobId, offset, opts);
    }
    const safeOffset = Math.max(0, Math.floor(offset));
    const tailLimit =
      opts?.tailBytes && opts.tailBytes > 0
        ? Math.min(256 * 1024, Math.max(1024, Math.floor(opts.tailBytes)))
        : 0;
    const qs =
      tailLimit > 0
        ? `offset=0&tail=1&limit=${tailLimit}`
        : `offset=${safeOffset}`;
    const res = await this.callNode<{
      job: Omit<ComputeJobRecord, 'nodeId'>;
      offset: number;
      nextOffset: number;
      content: string;
      truncated?: boolean;
    }>(nodeId, 'GET', `/jobs/${encodeURIComponent(jobId)}/logs?${qs}`, undefined, 8_000);
    return {
      job: { ...res.data.job, nodeId },
      offset: res.data.offset,
      nextOffset: res.data.nextOffset,
      content: res.data.content,
      truncated: res.data.truncated,
    };
  }

  async killNodeJob(nodeId: string, jobId: string): Promise<ComputeJobRecord> {
    if (nodeId === 'local') {
      return this.killLocalJob(jobId);
    }
    if (nodeId === COLAB_COMPUTE_NODE_ID) {
      return this.colab.killJob(jobId);
    }
    const res = await this.callNode<{ job: Omit<ComputeJobRecord, 'nodeId'> }>(
      nodeId,
      'POST',
      `/jobs/${encodeURIComponent(jobId)}/kill`,
      {},
      10_000,
    );
    return { ...res.data.job, nodeId };
  }

  async deleteNodeJob(nodeId: string, jobId: string): Promise<{ ok: boolean; deletedJobId: string }> {
    if (nodeId === 'local') {
      return this.deleteLocalJob(jobId);
    }
    if (nodeId === COLAB_COMPUTE_NODE_ID) {
      return this.colab.deleteJob(jobId);
    }
    try {
      const res = await this.callNode<{ ok: boolean; deletedJobId: string }>(
        nodeId,
        'POST',
        `/jobs/${encodeURIComponent(jobId)}/delete`,
        {},
        10_000,
      );
      return { ok: Boolean(res.data.ok), deletedJobId: res.data.deletedJobId || jobId };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.trim().toLowerCase() === 'not found') {
        throw new Error(
          `远程算力机 Agent 版本较旧，暂不支持删除作业记录；请先点击上方「一键热升级 Agent」升级到 v${getBundledComputeAgentVersion()} 后重试。`,
        );
      }
      throw err;
    }
  }

  async cleanupNodeJobs(
    nodeId: string,
    opts?: { statuses?: Array<'failed' | 'killed' | 'completed'>; jobIds?: string[]; ownerScope?: string },
  ): Promise<{ ok: boolean; deletedIds: string[]; deletedCount: number }> {
    if (nodeId === 'local') {
      return this.cleanupLocalJobs(opts);
    }
    if (nodeId === COLAB_COMPUTE_NODE_ID) {
      return this.colab.cleanupJobs(opts);
    }
    try {
      const res = await this.callNode<{ ok: boolean; deletedIds: string[]; deletedCount: number }>(
        nodeId,
        'POST',
        '/jobs/cleanup',
        {
          ...(opts?.statuses ? { statuses: opts.statuses } : {}),
          ...(opts?.jobIds ? { jobIds: opts.jobIds } : {}),
          ...(opts?.ownerScope ? { ownerScope: opts.ownerScope } : {}),
        },
        12_000,
      );
      const deletedIds = Array.isArray(res.data.deletedIds) ? res.data.deletedIds : [];
      return {
        ok: Boolean(res.data.ok),
        deletedIds,
        deletedCount: typeof res.data.deletedCount === 'number' ? res.data.deletedCount : deletedIds.length,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.trim().toLowerCase() === 'not found') {
        throw new Error(
          `远程算力机 Agent 版本较旧，暂不支持批量清理作业记录；请先点击上方「一键热升级 Agent」升级到 v${getBundledComputeAgentVersion()} 后重试。`,
        );
      }
      throw err;
    }
  }

  /**
   * Zero-downtime remote hot-upgrade of compute-agent.py on the target compute node.
   * - Uses native POST /agent/upgrade on v1.1.0+ agents.
   * - Seamlessly falls back to a safe non-destructive bootstrap on legacy v1.0.0 agents
   *   (replaces compute-agent.py atomically, kills ONLY the old agent PID without /T so
   *   detached MATLAB/Python jobs and the SSH tunnel remain 100% untouched!).
   */
  async upgradeNodeAgent(nodeId: string, force = false): Promise<ComputeAgentUpgradeResult> {
    const node = this.store.getComputeNode(nodeId);
    if (!node) throw new Error('算力节点不存在');
    const secrets = this.store.getComputeNodeSecrets(nodeId);
    if (!secrets) throw new Error('缺少算力节点鉴权凭据');

    const agentSource = loadComputeAgentSource();
    const rawBytes = Buffer.from(agentSource, 'utf8');
    const sha256 = createHash('sha256').update(rawBytes).digest('hex');
    const sourceBase64 = rawBytes.toString('base64');
    const bundledVersion = getBundledComputeAgentVersion();

    const healthBefore = await this.callNode<{ ok: boolean; agentVersion?: string }>(
      nodeId,
      'GET',
      '/health',
      undefined,
      8_000,
    );
    const previousVersion = healthBefore.data.agentVersion || '1.0.0';
    if (!force && previousVersion === bundledVersion) {
      return {
        ok: true,
        previousVersion,
        currentVersion: previousVersion,
        bundledVersion,
        method: 'already-latest',
        message: `远程算力机已是最新 Agent (v${bundledVersion})，无需升级。`,
      };
    }

    let method: 'native' | 'legacy-bootstrap' = 'native';
    try {
      await this.callNode<{ ok: boolean }>(
        nodeId,
        'POST',
        '/agent/upgrade',
        { sourceBase64, sha256 },
        20_000,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/404|not found/i.test(msg)) {
        throw err;
      }
      // Legacy v1.0.0 agent: push verified compute-agent.py to staging workspace and run non-destructive swap
      method = 'legacy-bootstrap';
      const stagingSubdir = 'workspaces/_agent_upgrade';
      await this.callNode(
        nodeId,
        'POST',
        '/sync/push',
        {
          subdir: stagingSubdir,
          files: [{ path: 'compute-agent.py', contentBase64: sourceBase64 }],
        },
        30_000,
      );

      const bindHost = node.connectionMode === 'vps-relay' ? '127.0.0.1' : '0.0.0.0';
      const restarterCode = [
        'import os, socket, subprocess, sys, time',
        'old_pid = int(sys.argv[1])',
        'agent_py = sys.argv[2]',
        'bind_host = sys.argv[3]',
        'port = int(sys.argv[4])',
        'work_root = sys.argv[5]',
        'token_file = sys.argv[6]',
        'staging_py = sys.argv[7]',
        'time.sleep(0.8)',
        'if os.name == "nt":',
        '  subprocess.run(["taskkill", "/PID", str(old_pid), "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=0x08000000)',
        'else:',
        '  import signal',
        '  try: os.kill(old_pid, signal.SIGTERM)',
        '  except OSError: pass',
        'for _ in range(25):',
        '  s = socket.socket()',
        '  s.settimeout(0.2)',
        '  try:',
        '    s.connect(("127.0.0.1", port))',
        '    s.close()',
        '    time.sleep(0.2)',
        '  except OSError:',
        '    s.close()',
        '    break',
        'argv = [sys.executable, "-u", agent_py, "--host", bind_host, "--port", str(port), "--work-root", work_root]',
        'if os.path.isfile(token_file): argv.extend(["--token-file", token_file])',
        'log_path = os.path.join(os.path.dirname(agent_py), "agent-service.log")',
        'log_fh = open(log_path, "ab")',
        'kw = {"cwd": os.path.dirname(agent_py), "stdin": subprocess.DEVNULL, "stdout": log_fh, "stderr": subprocess.STDOUT, "close_fds": True}',
        'if os.name == "nt": kw["creationflags"] = 0x08000000 | 0x00000200',
        'else: kw["start_new_session"] = True',
        'subprocess.Popen(argv, **kw)',
        'log_fh.close()',
        'try: os.remove(staging_py)',
        'except OSError: pass',
      ].join('\n');
      const restarterB64 = Buffer.from(restarterCode, 'utf8').toString('base64');

      const bootstrapCmd = [
        'import base64, hashlib, os, subprocess, sys',
        'from pathlib import Path',
        'staging = Path("compute-agent.py").resolve()',
        'raw = staging.read_bytes()',
        `assert hashlib.sha256(raw).hexdigest().lower() == "${sha256}", "sha256 mismatch"`,
        'compile(raw.decode("utf-8"), "compute-agent.py", "exec")',
        'work_root = Path(os.environ["THETEAM_WORK_ROOT"]).resolve()',
        'agent_dir = work_root / "agent"',
        'agent_dir.mkdir(parents=True, exist_ok=True)',
        'agent_py = agent_dir / "compute-agent.py"',
        'tmp_py = agent_dir / "compute-agent.py.new"',
        'tmp_py.write_bytes(raw)',
        'os.replace(tmp_py, agent_py)',
        'token_file = agent_dir / "agent-token.txt"',
        `restarter = base64.b64decode("${restarterB64}").decode("utf-8")`,
        'kw = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "close_fds": True}',
        'kw.update({"creationflags": 0x08000000 | 0x00000200} if os.name == "nt" else {"start_new_session": True})',
        `subprocess.Popen([sys.executable, "-c", restarter, os.environ.get("THETEAM_AGENT_PID") or str(os.getppid()), str(agent_py), "${bindHost}", "${node.agentPort}", str(work_root), str(token_file), str(staging)], **kw)`,
        'print("UPGRADE_TRIGGERED_OK")',
      ].join('\n');

      await this.callNode(
        nodeId,
        'POST',
        '/jobs/run',
        {
          kind: 'python',
          command: bootstrapCmd,
          label: `热升级 Compute Agent -> v${bundledVersion}`,
          subdir: stagingSubdir,
          env: { THETEAM_AGENT_TOKEN: secrets.authToken },
        },
        15_000,
      );
    }

    // Poll /health until upgraded agent comes back online (up to 18s)
    const deadline = Date.now() + 18_000;
    let currentVersion: string | undefined;
    await new Promise((r) => setTimeout(r, 1200));
    while (Date.now() < deadline) {
      try {
        const h = await this.callNode<{ ok: boolean; agentVersion?: string }>(
          nodeId,
          'GET',
          '/health',
          undefined,
          4_000,
        );
        if (h.data.ok) {
          currentVersion = h.data.agentVersion;
          if (currentVersion === bundledVersion) {
            break;
          }
        }
      } catch {
        // agent is restarting; wait and retry
      }
      await new Promise((r) => setTimeout(r, 600));
    }

    this.metricsCache.delete(nodeId);
    if (currentVersion === bundledVersion) {
      return {
        ok: true,
        previousVersion,
        currentVersion,
        bundledVersion,
        method,
        message: `远程 Agent 已无损热升级：v${previousVersion} → v${currentVersion}（后台运行中的计算任务未受影响）`,
      };
    }
    return {
      ok: false,
      previousVersion,
      currentVersion,
      bundledVersion,
      method,
      message: currentVersion
        ? `热升级已触发，但当前探测版本仍为 v${currentVersion}（预期 v${bundledVersion}），请稍候点「刷新全部」或查看算力机日志。`
        : '热升级已触发，远程 Agent 正在重启恢复中，请稍等几秒后点「检测连接」确认。',
    };
  }

  // ---- Multi-User Member Management & Invite Codes (v1.2.0+) ----

  async listNodeUsers(nodeId: string): Promise<ComputeMemberRecord[]> {
    try {
      const res = await this.callNode<{ users?: ComputeMemberRecord[] }>(nodeId, 'GET', '/users', undefined, 8_000);
      return Array.isArray(res.data.users) ? res.data.users : [];
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not found/i.test(msg)) {
        throw new Error(
          `远程算力机 Agent 版本较旧，暂不支持多人隔离与邀请码；请先点击上方「热升级 Agent」升级至 v${getBundledComputeAgentVersion()}。`,
        );
      }
      throw err;
    }
  }

  async revokeNodeUser(nodeId: string, userId: string): Promise<{ ok: boolean; revokedUserId: string }> {
    const res = await this.callNode<{ ok: boolean; revokedUserId: string }>(
      nodeId,
      'POST',
      `/users/${encodeURIComponent(userId)}/revoke`,
      {},
      8_000,
    );
    return { ok: Boolean(res.data.ok), revokedUserId: res.data.revokedUserId || userId };
  }

  async extendNodeUser(
    nodeId: string,
    userId: string,
    accessTtlDays: number | null,
  ): Promise<{ ok: boolean; user?: ComputeMemberRecord }> {
    const res = await this.callNode<{ ok: boolean; user?: ComputeMemberRecord }>(
      nodeId,
      'POST',
      `/users/${encodeURIComponent(userId)}/extend`,
      { accessTtlDays },
      8_000,
    );
    return { ok: Boolean(res.data.ok), user: res.data.user };
  }

  private getOrCreateLocalDeviceId(): string {
    const idPath = path.join(this.store.dataDir, 'compute-device-id.txt');
    try {
      if (fs.existsSync(idPath)) {
        const existing = fs.readFileSync(idPath, 'utf8').trim();
        if (existing.length >= 8) return existing;
      }
    } catch {
      // fall through
    }
    const fresh = `dev-${randomBytes(8).toString('hex')}`;
    try {
      fs.mkdirSync(this.store.dataDir, { recursive: true });
      fs.writeFileSync(idPath, fresh, 'utf8');
    } catch {
      // non-fatal
    }
    return fresh;
  }

  private async ensureClientRelayKeyForInvite(node: ComputeNode): Promise<{
    relay?: ComputeInvitePayload['relay'];
    warning?: string;
  }> {
    if (node.connectionMode !== 'vps-relay' || !node.vpsProfileId) {
      return {};
    }
    const vps = this.store.getVpsProfile(node.vpsProfileId);
    if (!vps) {
      return { warning: '未找到关联的中继服务器配置，邀请码仅包含直连地址。' };
    }
    const existingSecrets = this.store.getComputeNodeSecrets(node.id);
    if (existingSecrets?.clientRelayPrivateKey) {
      return {
        relay: {
          host: vps.host,
          sshPort: vps.port || 22,
          tunnelUser: node.tunnelUser || 'theteam-tunnel',
          relayPort: node.relayPort,
          clientPrivateKey: existingSecrets.clientRelayPrivateKey,
        },
      };
    }

    const vpsPassword = this.store.getVpsProfilePassword(vps.id);
    if (vps.authMethod === 'password' && !vpsPassword) {
      return { warning: '中继服务器尚未保存密码，无法自动下发受限客户端转发密钥。' };
    }

    const safeTag = node.id.replace(/[^a-zA-Z0-9_-]/g, '');
    const generated = await generateEphemeralEd25519KeyPair(`theteam-compute-client:${safeTag}`);
    const script = buildVpsRelayClientKeyProvisionScript({
      tunnelUser: node.tunnelUser || 'theteam-tunnel',
      relayPort: node.relayPort,
      nodeId: node.id,
    });
    const scriptB64 = Buffer.from(script, 'utf8').toString('base64');
    const execRes = await runSshWithStdin({
      profile: vps,
      password: vpsPassword,
      remoteCommand: `sh -c 'S=$(printf "%s" "${scriptB64}" | base64 -d); eval "$S"'`,
      stdinText: `${generated.publicKeyLine}\n`,
      timeoutMs: 25_000,
    });
    if (execRes.exitCode !== 0 || !execRes.stdout.includes('CLIENT_RELAY_PROVISION_OK')) {
      const detail = (execRes.stderr || execRes.stdout || `exit=${execRes.exitCode}`).trim().slice(0, 260);
      return { warning: `配置受限中继客户端密钥失败：${detail}` };
    }
    this.store.saveComputeNodeClientRelayKeys(node.id, {
      privateKeyPem: generated.privateKeyPem,
      publicKeyLine: generated.publicKeyLine,
    });
    return {
      relay: {
        host: vps.host,
        sshPort: vps.port || 22,
        tunnelUser: node.tunnelUser || 'theteam-tunnel',
        relayPort: node.relayPort,
        clientPrivateKey: generated.privateKeyPem,
      },
    };
  }

  /**
   * Creates (or rotates) a scoped member token on the compute agent and bundles ONLY the
   * compute server endpoint + member token (+ optional permitopen-only relay client key)
   * into a copy-pasteable invite code. NEVER contains any info about the admin's personal PC.
   */
  async createMemberInvite(
    nodeId: string,
    input: {
      userId: string;
      label?: string;
      rotate?: boolean;
      preferDirectOnly?: boolean;
      includeNas?: boolean;
      claimTtlMinutes?: number;
      claimTtlSeconds?: number;
      accessTtlDays?: number | null;
      accessTtlSeconds?: number;
    },
  ): Promise<ComputeInviteResult> {
    const node = this.store.getComputeNode(nodeId);
    if (!node) throw new Error('算力节点不存在');
    if (node.role === 'member') {
      throw new Error('只有算力机管理员才能签发成员邀请码');
    }

    let relay: ComputeInvitePayload['relay'];
    let relayWarning: string | undefined;
    if (node.connectionMode === 'vps-relay' && !input.preferDirectOnly) {
      const relayRes = await this.ensureClientRelayKeyForInvite(node);
      relay = relayRes.relay;
      relayWarning = relayRes.warning;
      if (!relay && !node.directHost) {
        throw new Error(relayWarning || '无法为中继模式生成受限客户端密钥，请先确认中继服务器在线或填写直连 IP。');
      }
    } else if (input.preferDirectOnly && !node.directHost) {
      throw new Error('该节点尚未配置直连 IP/域名，请先在编辑中填写算力机局域网 IP，或取消勾选「仅局域网直连」。');
    }

    let nasBlock: ComputeInvitePayload['nas'];
    if (input.includeNas) {
      const nasCfg = this.store.getNasStorageConfig();
      const nasSecrets = this.store.getNasStorageSecrets();
      if (nasCfg.enabled && nasCfg.host) {
        nasBlock = {
          name: nasCfg.name,
          host: nasCfg.host,
          ...(nasCfg.fallbackHost ? { fallbackHost: nasCfg.fallbackHost } : {}),
          port: nasCfg.port,
          username: nasCfg.username,
          authMethod: nasCfg.authMethod,
          ...(nasCfg.authMethod === 'key' && nasSecrets.privateKeyPem
            ? { privateKeyPem: nasSecrets.privateKeyPem }
            : {}),
          ...(nasCfg.authMethod === 'password' && nasSecrets.password
            ? { password: nasSecrets.password }
            : {}),
          ...(nasCfg.smbBrowsePath ? { smbBrowsePath: nasCfg.smbBrowsePath } : {}),
          largeFileThresholdMb: nasCfg.largeFileThresholdMb,
        };
      }
    }

    const claimTtlMinutes =
      typeof input.claimTtlMinutes === 'number' && Number.isFinite(input.claimTtlMinutes)
        ? Math.max(1, Math.min(1440, Math.round(input.claimTtlMinutes)))
        : 30;
    const accessTtlDays =
      typeof input.accessTtlDays === 'number' && Number.isFinite(input.accessTtlDays) && input.accessTtlDays > 0
        ? Math.max(1, Math.min(3650, Math.round(input.accessTtlDays)))
        : null;

    let agentRes: {
      data: {
        ok: boolean;
        user: { userId: string; label: string; createdAt: string };
        claimToken: string;
        claimExpiresAt: string;
        claimTtlMinutes: number;
        accessTtlDays: number | null;
        includesNas?: boolean;
        rotated?: boolean;
      };
    };
    try {
      agentRes = await this.callNode(
        nodeId,
        'POST',
        '/users/invites',
        {
          userId: input.userId,
          label: input.label || input.userId,
          rotate: Boolean(input.rotate),
          claimTtlMinutes,
          ...(input.claimTtlSeconds !== undefined ? { claimTtlSeconds: input.claimTtlSeconds } : {}),
          accessTtlDays,
          ...(input.accessTtlSeconds !== undefined ? { accessTtlSeconds: input.accessTtlSeconds } : {}),
          ...(nasBlock ? { nas: nasBlock } : {}),
        },
        10_000,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not found/i.test(msg)) {
        throw new Error(
          `远程算力机 Agent 版本较旧，暂不支持一次性防转发邀请码；请先点击上方「热升级 Agent」升级至 v${getBundledComputeAgentVersion()} 再签发。`,
        );
      }
      throw err;
    }

    const payload: ComputeInvitePayload = {
      v: 2,
      nodeName: node.name,
      osHint: node.osHint,
      connectionMode: relay ? 'vps-relay' : 'direct',
      directHost: node.directHost || undefined,
      agentPort: node.agentPort,
      userId: agentRes.data.user.userId,
      label: agentRes.data.user.label,
      claimToken: agentRes.data.claimToken,
      claimExpiresAt: agentRes.data.claimExpiresAt,
      accessTtlDays: agentRes.data.accessTtlDays ?? accessTtlDays,
      ...(relay ? { relay } : {}),
    };

    const inviteCode = encodeComputeInviteCode(payload);
    const parts: string[] = [];
    if (payload.directHost) parts.push(`直连 ${payload.directHost}:${payload.agentPort}`);
    if (payload.relay) parts.push(`受限加密中继 ${payload.relay.host}:${payload.relay.relayPort}`);
    parts.push(`一次性兑换（${agentRes.data.claimTtlMinutes || claimTtlMinutes} 分钟有效）`);
    parts.push(accessTtlDays ? `绑定后 ${accessTtlDays} 天权限` : '绑定后长期权限');
    if (nasBlock) parts.push('兑换时自动安全下发 NAS');

    return {
      ok: true,
      nodeId: node.id,
      nodeName: node.name,
      userId: payload.userId,
      label: payload.label,
      rotated: Boolean(agentRes.data.rotated),
      inviteCode,
      connectionSummary: parts.join(' · '),
      includesRelay: Boolean(payload.relay),
      relayWarning,
      inviteVersion: 2,
      claimExpiresAt: agentRes.data.claimExpiresAt,
      claimTtlMinutes: agentRes.data.claimTtlMinutes || claimTtlMinutes,
      accessTtlDays: agentRes.data.accessTtlDays ?? accessTtlDays,
      includesNas: Boolean(nasBlock),
    };
  }

  private async claimV2InviteOnAgent(
    payload: ComputeInvitePayload,
  ): Promise<{
    token: string;
    userId: string;
    label: string;
    accessExpiresAt?: string | null;
    nas?: ComputeInvitePayload['nas'];
  }> {
    // Do NOT reject client-side based on local PC clock vs remote server claimExpiresAt:
    // cross-machine clock skew must never falsely block a valid invite; let the agent judge authoritatively.
    const claimBody = {
      userId: payload.userId,
      claimToken: payload.claimToken,
      deviceId: this.getOrCreateLocalDeviceId(),
      deviceName: os.hostname() || 'TheTeam-Client',
    };

    const tryHttpClaim = async (host: string, port: number, timeoutMs: number) => {
      const res = await httpJsonRequest<{
        ok?: boolean;
        token?: string;
        userId?: string;
        label?: string;
        accessExpiresAt?: string | null;
        nas?: ComputeInvitePayload['nas'];
        error?: string;
      }>({
        host,
        port,
        method: 'POST',
        urlPath: '/users/claim',
        token: '',
        body: claimBody,
        timeoutMs,
      });
      if (res.status >= 200 && res.status < 300 && res.data?.ok && res.data.token) {
        return {
          token: res.data.token,
          userId: res.data.userId || payload.userId,
          label: res.data.label || payload.label,
          accessExpiresAt: res.data.accessExpiresAt ?? null,
          nas: res.data.nas,
        };
      }
      if (res.status === 410 || res.status === 401 || res.status === 403 || res.status === 400) {
        throw new Error(res.data?.error || '该邀请码已被使用或已失效，请联系管理员重新签发');
      }
      throw new Error(res.data?.error || `兑换邀请码失败 (HTTP ${res.status})`);
    };

    if (payload.directHost) {
      try {
        return await tryHttpClaim(
          payload.directHost,
          payload.agentPort,
          payload.connectionMode === 'direct' ? 10_000 : 1800,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/已使用|已被使用|已失效|已超过有效期|不匹配/.test(msg) || payload.connectionMode === 'direct') {
          throw err;
        }
      }
    }

    if (!payload.relay) {
      throw new Error('无法连接算力机完成邀请码兑换，请检查网络与算力机在线状态');
    }

    const sshBin = resolveSshBinary();
    if (!sshBin) {
      throw new Error(MISSING_SSH_CLIENT_MESSAGE);
    }

    const localPort = await pickFreeLocalPort();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-claim-'));
    const keyPath = path.join(tmpDir, 'relay_key');
    const knownHostsPath = path.join(tmpDir, 'known_hosts');
    let child: ChildProcess | null = null;
    try {
      const normalized = payload.relay.clientPrivateKey.endsWith('\n')
        ? payload.relay.clientPrivateKey
        : `${payload.relay.clientPrivateKey}\n`;
      fs.writeFileSync(keyPath, normalized, { encoding: 'utf8', mode: 0o600 });
      await lockDownWindowsKeyFile(keyPath);

      const buildClaimArgs = (strictHostKeyChecking: 'accept-new' | 'no') => [
        '-N',
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'ExitOnForwardFailure=yes',
        '-o',
        'ConnectTimeout=10',
        '-o',
        `StrictHostKeyChecking=${strictHostKeyChecking}`,
        '-o',
        `UserKnownHostsFile=${knownHostsPath}`,
        '-i',
        keyPath,
        '-p',
        String(payload.relay!.sshPort || 22),
        '-L',
        `127.0.0.1:${localPort}:127.0.0.1:${payload.relay!.relayPort}`,
        '--',
        `${payload.relay!.tunnelUser || 'theteam-tunnel'}@${payload.relay!.host}`,
      ];

      const openClaimTunnel = async (
        strictMode: 'accept-new' | 'no',
      ): Promise<{ ready: boolean; errs: string[]; spawnErr: Error | null }> => {
        const proc = spawn(sshBin, buildClaimArgs(strictMode), {
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });
        child = proc;
        const errs: string[] = [];
        let spawnErr: Error | null = null;
        let childExited = false;
        proc.on('error', (err) => {
          spawnErr = err;
          childExited = true;
          errs.push(err.message);
        });
        proc.once('exit', () => {
          childExited = true;
        });
        proc.stderr?.on('data', (d: Buffer) => {
          const s = d.toString('utf8').trim();
          if (s) errs.push(s);
        });
        const ready = await waitForLocalTcpPort(localPort, 10_000, () => childExited || Boolean(spawnErr));
        return { ready, errs, spawnErr };
      };

      let tunnelRes = await openClaimTunnel('accept-new');
      if (
        !tunnelRes.ready &&
        !tunnelRes.spawnErr &&
        /bad configuration option|unsupported.*accept-new|StrictHostKeyChecking/i.test(tunnelRes.errs.join(' '))
      ) {
        if (child) killProcessTree(child, 'compute:claimV2Invite:legacy-ssh-retry');
        child = null;
        tunnelRes = await openClaimTunnel('no');
      }

      if (!tunnelRes.ready) {
        if (tunnelRes.spawnErr && (tunnelRes.spawnErr as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(MISSING_SSH_CLIENT_MESSAGE);
        }
        throw new Error(
          `建立中继隧道失败${tunnelRes.errs.length ? `：${tunnelRes.errs.slice(-2).join(' ')}` : ''}`,
        );
      }
      return await tryHttpClaim('127.0.0.1', localPort, 10_000);
    } finally {
      if (child) killProcessTree(child, 'compute:claimV2Invite:cleanup');
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }

  /**
   * Imports a member invite code into local SQLite and immediately probes the compute node.
   * Works identically inside The Team desktop AND standalone The Team Compute client!
   */
  async importInviteCode(
    code: string,
    customName?: string,
  ): Promise<{ node: ComputeNode; metrics: ComputeNodeMetrics }> {
    const payload = decodeComputeInviteCode(code);

    let permanentToken = payload.token || '';
    let deliveredNas = payload.nas;
    let resolvedUserId = payload.userId;

    if (payload.v === 2) {
      const claimed = await this.claimV2InviteOnAgent(payload);
      permanentToken = claimed.token;
      resolvedUserId = claimed.userId || payload.userId;
      if (claimed.nas) {
        deliveredNas = claimed.nas;
      }
    }

    const existing = this.store.listComputeNodes().find(
      (n) =>
        n.role === 'member' &&
        n.memberUserId === resolvedUserId &&
        ((payload.directHost && n.directHost === payload.directHost && n.agentPort === payload.agentPort) ||
          (payload.relay && n.relayHost === payload.relay.host && n.relayPort === payload.relay.relayPort)),
    );

    const saved = this.store.saveComputeNode({
      id: existing?.id,
      name: customName?.trim() || payload.nodeName,
      connectionMode: payload.relay ? 'vps-relay' : 'direct',
      vpsProfileId: null,
      relayHost: payload.relay?.host,
      relaySshPort: payload.relay?.sshPort,
      tunnelUser: payload.relay?.tunnelUser || 'theteam-tunnel',
      relayPort: payload.relay?.relayPort || 17921,
      directHost: payload.directHost,
      agentPort: payload.agentPort,
      workRoot: `workspaces/u_${resolvedUserId}`,
      osHint: payload.osHint,
      role: 'member',
      memberUserId: resolvedUserId,
      authToken: permanentToken,
      inlineRelayPrivateKey: payload.relay?.clientPrivateKey ?? '',
    });

    if (deliveredNas && deliveredNas.host) {
      const existingNas = this.store.getNasStorageConfig();
      this.store.saveNasStorageConfig({
        enabled: true,
        name: deliveredNas.name || existingNas.name,
        host: deliveredNas.host,
        ...(deliveredNas.fallbackHost ? { fallbackHost: deliveredNas.fallbackHost } : {}),
        port: deliveredNas.port || 2222,
        username: deliveredNas.username || 'datatransfer',
        authMethod: deliveredNas.authMethod === 'password' ? 'password' : 'key',
        privateKeyPem: deliveredNas.privateKeyPem,
        password: deliveredNas.password,
        smbBrowsePath: deliveredNas.smbBrowsePath,
        defaultMemberSlug: resolvedUserId || existingNas.defaultMemberSlug,
        largeFileThresholdMb: deliveredNas.largeFileThresholdMb ?? existingNas.largeFileThresholdMb,
      });
    }

    this.closeNodeTunnel(saved.id);
    this.metricsCache.delete(saved.id);
    const metrics = await this.getNodeMetrics(saved.id);
    return { node: saved, metrics };
  }
}
