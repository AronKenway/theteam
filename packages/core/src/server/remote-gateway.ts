import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Duplex } from 'node:stream';
import zlib from 'node:zlib';
import type { WebSocket } from 'ws';
import type {
  RemoteAccessConfig,
  RemoteAccessStatus,
  RemoteDeviceSession,
  RemoteNetworkAddress,
  RemotePairingCodeInfo,
  RemoteRelayStatus,
  VpsProfile,
} from '@theteam/shared';
import { buildSshEnv } from '../bridge/ssh-relay.js';
import type { HarnessStore } from '../storage/workspace-store.js';

export const REMOTE_SESSION_COOKIE = 'tt_remote_session';
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 3600; // 30 days
const PAIR_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes
const PAIR_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = 8;

const VIRTUAL_IFACE_RE =
  /vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|br-|virbr|bluetooth|loopback|isatap|teredo|npcap|tap-|tun/i;

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

const COMPRESSIBLE_STATIC_EXTS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.webmanifest',
  '.svg',
  '.map',
]);

export function resolveWebDistDir(): string | null {
  const candidates: string[] = [];
  if (process.env.THETEAM_WEB_DIST_DIR?.trim()) {
    candidates.push(path.resolve(process.env.THETEAM_WEB_DIST_DIR.trim()));
  }
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const dir = path.dirname(thisFile);
    // Bundled release layout: core/cli.mjs + core/web/
    candidates.push(path.join(dir, 'web'));
    candidates.push(path.resolve(dir, '..', 'web'));
    // Monorepo dev layout: packages/core/dist/server/ -> apps/desktop/dist
    candidates.push(path.resolve(dir, '..', '..', '..', '..', 'apps', 'desktop', 'dist'));
    candidates.push(path.resolve(dir, '..', '..', '..', 'apps', 'desktop', 'dist'));
  } catch {
    // ignore
  }
  candidates.push(path.resolve(process.cwd(), 'apps', 'desktop', 'dist'));
  candidates.push(path.resolve(process.cwd(), 'core', 'web'));

  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'index.html'))) {
        return fs.realpathSync(dir);
      }
    } catch {
      // try next
    }
  }
  return null;
}

export function discoverLanAddresses(port: number): RemoteNetworkAddress[] {
  const ifaces = os.networkInterfaces();
  const out: RemoteNetworkAddress[] = [];
  const seen = new Set<string>();

  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (!info || info.family !== 'IPv4' || info.internal) continue;
      const addr = info.address;
      if (!addr || addr.startsWith('127.') || addr.startsWith('169.254.')) continue;
      if (seen.has(addr)) continue;
      seen.add(addr);
      const isVirtual = VIRTUAL_IFACE_RE.test(name);
      const isPrivateLan =
        addr.startsWith('192.168.') ||
        addr.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(addr);
      out.push({
        name,
        address: addr,
        url: `http://${addr}:${port}`,
        recommended: !isVirtual && isPrivateLan,
      });
    }
  }

  out.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    const score = (item: RemoteNetworkAddress) => {
      if (/wi-?fi|wlan|en0/i.test(item.name)) return 0;
      if (/ethernet|以太网|eth/i.test(item.name)) return 1;
      if (item.address.startsWith('192.168.')) return 2;
      if (item.address.startsWith('10.')) return 3;
      return 4;
    };
    return score(a) - score(b);
  });

  return out;
}

export function describeUserAgent(ua?: string): string {
  const raw = String(ua ?? '');
  let osLabel = '浏览器设备';
  if (/iPhone/i.test(raw)) osLabel = 'iPhone';
  else if (/iPad/i.test(raw)) osLabel = 'iPad';
  else if (/Android/i.test(raw)) osLabel = 'Android 手机';
  else if (/Mac OS X|Macintosh/i.test(raw)) osLabel = 'macOS';
  else if (/Windows/i.test(raw)) osLabel = 'Windows';
  else if (/Linux/i.test(raw)) osLabel = 'Linux';

  let browserLabel = '';
  if (/MicroMessenger/i.test(raw)) browserLabel = '微信';
  else if (/Edg\//i.test(raw)) browserLabel = 'Edge';
  else if (/CriOS|Chrome\//i.test(raw)) browserLabel = 'Chrome';
  else if (/Firefox\//i.test(raw)) browserLabel = 'Firefox';
  else if (/Safari\//i.test(raw)) browserLabel = 'Safari';

  return browserLabel ? `${osLabel} · ${browserLabel}` : osLabel;
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function hmacHex(secretKey: string, payload: string): string {
  return createHmac('sha256', secretKey).update(payload).digest('hex');
}

function safeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

export function extractClientIp(req: http.IncomingMessage): string {
  // Always trust the real TCP socket address (never spoofable X-Forwarded-For / CF headers from untrusted clients).
  const raw = req.socket.remoteAddress || 'unknown';
  return raw.replace(/^::ffff:/, '');
}

export class RemoteGatewayManager {
  private server: http.Server | null = null;
  private runningPort: number | null = null;
  private lastError: string | undefined;
  private activePairingCode: { code: string; expiresAtMs: number; failedAttempts: number } | null = null;
  private readonly failedAttemptsByIp = new Map<string, number[]>();
  private readonly remoteSocketsBySession = new Map<string, Set<WebSocket>>();
  private readonly webDistDirOverride?: string | null;
  private readonly staticGzipCache = new Map<string, { mtimeMs: number; size: number; gz: Buffer }>();

  // Supervised reverse SSH tunnel (e.g. campus fixed-IP NAS 10.101.8.6:47822 or VPS)
  private relayProc: ChildProcess | null = null;
  private relayRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private relayWantRunning = false;
  private relayRetryDelayMs = 3000;
  private relayGeneration = 0;
  private relayState: RemoteRelayStatus['state'] = 'disabled';
  private relayConnectedAt: string | undefined;
  private relayLastError: string | undefined;
  private relayBoundProfile: VpsProfile | null = null;
  private relayBoundRemotePort = 47822;

  constructor(
    private readonly store: HarnessStore,
    private readonly handlers: {
      handleApiRequest: (
        req: http.IncomingMessage,
        res: http.ServerResponse,
        ctx: { isRemote: true; session: RemoteDeviceSession },
      ) => Promise<void>;
      handleWsUpgrade: (
        req: http.IncomingMessage,
        socket: Duplex,
        head: Buffer,
        onConnected: (ws: WebSocket) => void,
      ) => void;
    },
    options?: { webDistDir?: string | null },
  ) {
    this.webDistDirOverride = options?.webDistDir;
  }

  get isRunning(): boolean {
    return this.server !== null && this.runningPort !== null;
  }

  get port(): number {
    return this.runningPort ?? this.store.getRemoteAccessState().port;
  }

  private getWebDistDir(): string | null {
    if (this.webDistDirOverride !== undefined) return this.webDistDirOverride;
    return resolveWebDistDir();
  }

  /** Starts the remote gateway automatically on boot if previously enabled by the user. */
  async autoStartIfEnabled(): Promise<void> {
    const state = this.store.getRemoteAccessState();
    if (!state.enabled) return;
    try {
      await this.start(state.port);
      if (state.relayProfileId) {
        await this.syncRelayTunnel(false);
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  async updateConfig(patch: Partial<RemoteAccessConfig>): Promise<RemoteAccessStatus> {
    const next = this.store.saveRemoteAccessConfig(patch);
    this.lastError = undefined;
    if (!next.enabled) {
      await this.stop();
      return this.getStatus(true);
    }
    const needRestartServer = !this.isRunning || this.runningPort !== next.port;
    if (needRestartServer) {
      await this.stop();
      try {
        await this.start(next.port);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      }
    }
    await this.syncRelayTunnel(true);
    return this.getStatus(true);
  }

  async start(port: number): Promise<void> {
    if (this.server) await this.stop();
    this.lastError = undefined;

    const srv = http.createServer((req, res) => {
      void this.onRemoteHttpRequest(req, res);
    });

    srv.on('clientError', (_err, socket) => {
      try {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
      } catch {
        // ignore
      }
    });

    srv.on('upgrade', (req, socket, head) => {
      socket.on('error', () => {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      });
      const session = this.authenticateRequest(req);
      if (!session) {
        try {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        } catch {
          // ignore
        }
        socket.destroy();
        return;
      }
      this.store.touchRemoteSession(session.id);
      this.handlers.handleWsUpgrade(req, socket, head, (ws) => {
        let set = this.remoteSocketsBySession.get(session.id);
        if (!set) {
          set = new Set();
          this.remoteSocketsBySession.set(session.id, set);
        }
        set.add(ws);
        const cleanup = () => {
          set?.delete(ws);
          if (set && set.size === 0) {
            this.remoteSocketsBySession.delete(session.id);
          }
        };
        ws.on('error', cleanup);
        ws.on('close', cleanup);
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          reject(new Error(`端口 ${port} 已被其他程序占用，请在设置中更换其他远程端口。`));
        } else {
          reject(err);
        }
      };
      srv.once('error', onError);
      srv.listen(port, '0.0.0.0', () => {
        srv.off('error', onError);
        srv.on('error', (err) => {
          console.error('[theteam-core] Remote gateway server error:', err);
        });
        const addr = srv.address();
        this.runningPort = typeof addr === 'object' && addr ? addr.port : port;
        this.server = srv;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    this.stopRelayTunnel();

    for (const set of this.remoteSocketsBySession.values()) {
      for (const ws of set) {
        try {
          ws.close(4401, 'Remote access stopped');
        } catch {
          // ignore
        }
      }
    }
    this.remoteSocketsBySession.clear();

    const srv = this.server;
    this.server = null;
    this.runningPort = null;
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private stopRelayTunnel(): void {
    this.relayWantRunning = false;
    this.relayGeneration += 1;
    if (this.relayRetryTimer) {
      clearTimeout(this.relayRetryTimer);
      this.relayRetryTimer = null;
    }
    if (this.relayProc) {
      const p = this.relayProc;
      this.relayProc = null;
      try {
        p.kill();
      } catch {
        // ignore
      }
    }
    this.relayState = 'disabled';
    this.relayConnectedAt = undefined;
    this.relayLastError = undefined;
    this.relayBoundProfile = null;
  }

  /**
   * Synchronizes the supervised reverse SSH tunnel (`-R 0.0.0.0:<remotePort>:127.0.0.1:<localPort>`)
   * against persisted config. When `waitForConnect` is true, awaits up to ~2.5s so immediate UI
   * toggles return live connected status and NAS/VPS QR code on the first response.
   */
  private async syncRelayTunnel(waitForConnect: boolean): Promise<void> {
    const state = this.store.getRemoteAccessState();
    if (!this.isRunning || !state.enabled || !state.relayProfileId) {
      this.stopRelayTunnel();
      return;
    }
    const profile = this.store.getVpsProfile(state.relayProfileId);
    if (!profile) {
      this.stopRelayTunnel();
      this.relayState = 'error';
      this.relayLastError = '选定的中继服务器配置不存在，请重新选择。';
      return;
    }

    const sameTarget =
      this.relayWantRunning &&
      this.relayBoundProfile?.id === profile.id &&
      this.relayBoundProfile?.host === profile.host &&
      this.relayBoundProfile?.port === profile.port &&
      this.relayBoundRemotePort === state.relayRemotePort &&
      (this.relayState === 'connected' || this.relayState === 'connecting');
    if (sameTarget) return;

    this.stopRelayTunnel();
    this.relayWantRunning = true;
    this.relayRetryDelayMs = 3000;
    this.relayBoundProfile = profile;
    this.relayBoundRemotePort = state.relayRemotePort;
    const gen = this.relayGeneration;

    const launchPromise = this.launchRelayAttempt(profile, state.relayRemotePort, gen);
    if (waitForConnect) {
      await launchPromise;
    }
  }

  private async launchRelayAttempt(
    profile: VpsProfile,
    remotePort: number,
    gen: number,
  ): Promise<void> {
    if (!this.relayWantRunning || gen !== this.relayGeneration || !this.runningPort) return;
    const localPort = this.runningPort;
    this.relayState = this.relayConnectedAt ? 'reconnecting' : 'connecting';
    this.relayLastError = undefined;

    const password = this.store.getVpsProfilePassword(profile.id);
    const usePassword = profile.authMethod === 'password' && Boolean(password);
    const args: string[] = [
      '-N',
      '-p',
      String(profile.port || 22),
      '-l',
      profile.username,
      '-o',
      'IPQoS=none',
      '-o',
      'TCPKeepAlive=yes',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
    ];

    if (usePassword) {
      args.push(
        '-o',
        'PubkeyAuthentication=no',
        '-o',
        'PreferredAuthentications=password,keyboard-interactive',
        '-o',
        'NumberOfPasswordPrompts=1',
      );
    } else {
      args.push('-o', 'BatchMode=yes');
      if (profile.authMethod === 'key' && profile.privateKeyPath) {
        args.push('-i', profile.privateKeyPath, '-o', 'IdentitiesOnly=yes');
      }
    }

    args.push('-R', `0.0.0.0:${remotePort}:127.0.0.1:${localPort}`, '--', profile.host);

    const env = buildSshEnv(profile, password);
    const child = spawn('ssh', args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env,
      windowsHide: true,
    });
    this.relayProc = child;

    let stderrBuf = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 2000) stderrBuf = stderrBuf.slice(-2000);
    });

    let settled = false;
    let resolveInitial!: () => void;
    const initialDone = new Promise<void>((r) => {
      resolveInitial = r;
    });
    const finishInitial = () => {
      if (!settled) {
        settled = true;
        resolveInitial();
      }
    };

    const probeTimer = setTimeout(async () => {
      if (gen !== this.relayGeneration || this.relayProc !== child || child.exitCode !== null) {
        finishInitial();
        return;
      }
      // Verify the remote port actually accepts connections if reachable from this network
      const reachable = await probeTcpReachable(profile.host, remotePort, 1500);
      if (gen !== this.relayGeneration || this.relayProc !== child || child.exitCode !== null) {
        finishInitial();
        return;
      }
      this.relayState = 'connected';
      this.relayConnectedAt = new Date().toISOString();
      this.relayRetryDelayMs = 3000;
      if (!reachable) {
        this.relayLastError = `隧道已建立，但本机探测 ${profile.host}:${remotePort} 超时（请确认中继容器/防火墙已开放端口 ${remotePort}）`;
      } else {
        this.relayLastError = undefined;
      }
      finishInitial();
    }, 1400);

    const handleExit = (reason: string) => {
      clearTimeout(probeTimer);
      if (this.relayProc === child) this.relayProc = null;
      if (gen !== this.relayGeneration || !this.relayWantRunning) {
        finishInitial();
        return;
      }
      const cleanErr = stderrBuf.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
      this.relayLastError = cleanErr || reason;
      this.relayState = 'reconnecting';
      finishInitial();

      const delay = this.relayRetryDelayMs;
      this.relayRetryDelayMs = Math.min(15_000, Math.round(this.relayRetryDelayMs * 1.6));
      this.relayRetryTimer = setTimeout(() => {
        this.relayRetryTimer = null;
        void this.launchRelayAttempt(profile, remotePort, gen);
      }, delay);
    };

    child.once('error', (err) => handleExit(err.message));
    child.once('exit', (code, signal) => {
      handleExit(`SSH 跳板连接断开（exit=${code ?? 'null'}${signal ? `/${signal}` : ''}）`);
    });

    await initialDone;
  }

  private buildRelayStatus(state: ReturnType<HarnessStore['getRemoteAccessState']>): RemoteRelayStatus {
    const profile = state.relayProfileId
      ? this.relayBoundProfile?.id === state.relayProfileId
        ? this.relayBoundProfile
        : this.store.getVpsProfile(state.relayProfileId)
      : null;
    const configured = Boolean(state.relayProfileId && profile);
    const publicUrl =
      configured && profile
        ? `http://${profile.host}:${state.relayRemotePort}`
        : null;
    return {
      configured,
      profileId: profile?.id,
      profileName: profile?.name,
      host: profile?.host,
      remotePort: state.relayRemotePort,
      state: !state.enabled || !configured ? 'disabled' : this.relayState,
      publicUrl,
      connectedAt: this.relayConnectedAt,
      lastError: this.relayLastError,
    };
  }

  generatePairingCode(): RemotePairingCodeInfo {
    const code = String(randomInt(100000, 1000000));
    const expiresAtMs = Date.now() + PAIR_CODE_TTL_MS;
    this.activePairingCode = { code, expiresAtMs, failedAttempts: 0 };
    return {
      code,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  private getOrCreatePairingCode(): RemotePairingCodeInfo {
    if (this.activePairingCode && this.activePairingCode.expiresAtMs - Date.now() > 30_000) {
      return {
        code: this.activePairingCode.code,
        expiresAt: new Date(this.activePairingCode.expiresAtMs).toISOString(),
      };
    }
    return this.generatePairingCode();
  }

  createPairToken(): string {
    const state = this.store.getRemoteAccessState();
    const nonce = randomBytes(12).toString('hex');
    const exp = Math.floor(Date.now() / 1000) + PAIR_TOKEN_TTL_SECONDS;
    const sig = hmacHex(state.secretKey, `pair:${nonce}:${exp}`);
    return `${nonce}.${exp}.${sig}`;
  }

  private verifyPairToken(token: string): boolean {
    const parts = token.trim().split('.');
    if (parts.length !== 3) return false;
    const [nonce, expRaw, sig] = parts;
    const exp = Number(expRaw);
    if (!nonce || !Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
    const state = this.store.getRemoteAccessState();
    const expected = hmacHex(state.secretKey, `pair:${nonce}:${exp}`);
    return safeHexEqual(sig, expected);
  }

  private createSessionToken(sessionId: string): string {
    const state = this.store.getRemoteAccessState();
    const sig = hmacHex(state.secretKey, `session:${sessionId}`);
    return `${sessionId}.${sig}`;
  }

  private verifySessionToken(token: string): RemoteDeviceSession | null {
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const sessionId = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const state = this.store.getRemoteAccessState();
    const expected = hmacHex(state.secretKey, `session:${sessionId}`);
    if (!safeHexEqual(sig, expected)) return null;
    const found = state.sessions.find((s) => s.id === sessionId);
    return found ?? null;
  }

  authenticateRequest(req: http.IncomingMessage): RemoteDeviceSession | null {
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[REMOTE_SESSION_COOKIE];
    if (cookieToken) {
      const s = this.verifySessionToken(cookieToken);
      if (s) return s;
    }
    const authHeader = String(req.headers.authorization ?? '');
    if (authHeader.startsWith('Bearer ')) {
      const bearer = authHeader.slice(7).trim();
      const s = this.verifySessionToken(bearer);
      if (s) return s;
    }
    try {
      const parsedUrl = new URL(req.url || '/', 'http://remote.local');
      const queryToken = parsedUrl.searchParams.get('token')?.trim();
      if (queryToken) {
        const s = this.verifySessionToken(queryToken);
        if (s) return s;
      }
    } catch {
      // ignore malformed URL
    }
    return null;
  }

  rotateSecretAndRevokeAll(): RemoteAccessStatus {
    this.store.rotateRemoteAccessSecret();
    this.activePairingCode = null;
    for (const set of this.remoteSocketsBySession.values()) {
      for (const ws of set) {
        try {
          ws.close(4401, 'Session revoked');
        } catch {
          // ignore
        }
      }
    }
    this.remoteSocketsBySession.clear();
    return this.getStatus(true);
  }

  revokeSingleSession(sessionId: string): RemoteAccessStatus {
    this.store.deleteRemoteSession(sessionId);
    const set = this.remoteSocketsBySession.get(sessionId);
    if (set) {
      for (const ws of set) {
        try {
          ws.close(4401, 'Device removed');
        } catch {
          // ignore
        }
      }
      this.remoteSocketsBySession.delete(sessionId);
    }
    return this.getStatus(true);
  }

  getStatus(includeSecrets: boolean, preferredHost?: string): RemoteAccessStatus {
    const state = this.store.getRemoteAccessState();
    const effectivePort = this.runningPort ?? state.port;
    const addresses = discoverLanAddresses(effectivePort);
    const relay = this.buildRelayStatus(state);

    let chosenUrl: string | null = null;
    if (preferredHost === 'relay' && relay.publicUrl) {
      chosenUrl = relay.publicUrl;
    } else if (preferredHost) {
      chosenUrl = addresses.find((a) => a.address === preferredHost)?.url ?? null;
    }

    // Smart auto-priority: Custom URL > Connected Fixed Relay (e.g. Campus NAS) > Local LAN IP
    const primaryUrl =
      chosenUrl ||
      state.customPublicUrl ||
      (relay.state === 'connected' && relay.publicUrl ? relay.publicUrl : null) ||
      addresses[0]?.url ||
      relay.publicUrl ||
      null;
    const pairingUrl =
      includeSecrets && this.isRunning && primaryUrl
        ? `${primaryUrl}/?pair=${encodeURIComponent(this.createPairToken())}`
        : null;
    const pairingCode =
      includeSecrets && this.isRunning ? this.getOrCreatePairingCode() : null;

    return {
      enabled: state.enabled,
      running: this.isRunning,
      port: effectivePort,
      bindHost: '0.0.0.0',
      webDistAvailable: Boolean(this.getWebDistDir()),
      customPublicUrl: state.customPublicUrl,
      relay,
      addresses,
      primaryUrl,
      pairingUrl,
      pairingCode,
      sessions: state.sessions,
      activeSessionCount: state.sessions.length,
      lastError: this.lastError,
      windowsFirewallCommand: `New-NetFirewallRule -DisplayName "The Team Remote LAN (${effectivePort})" -Direction Inbound -Protocol TCP -LocalPort ${effectivePort} -Action Allow -Profile Private`,
    };
  }

  private checkRateLimit(ip: string): boolean {
    const now = Date.now();
    const prev = (this.failedAttemptsByIp.get(ip) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    this.failedAttemptsByIp.set(ip, prev);
    return prev.length < RATE_LIMIT_MAX_ATTEMPTS;
  }

  private recordFailedAttempt(ip: string): void {
    const now = Date.now();
    const prev = (this.failedAttemptsByIp.get(ip) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    prev.push(now);
    this.failedAttemptsByIp.set(ip, prev);
  }

  private setSessionCookie(req: http.IncomingMessage, res: http.ServerResponse, token: string): void {
    const isHttps =
      String(req.headers['x-forwarded-proto'] ?? '').toLowerCase() === 'https' ||
      Boolean((req.socket as { encrypted?: boolean }).encrypted);
    const parts = [
      `${REMOTE_SESSION_COOKIE}=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
    ];
    if (isHttps) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  private clearSessionCookie(res: http.ServerResponse): void {
    res.setHeader(
      'Set-Cookie',
      `${REMOTE_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
  }

  private async onRemoteHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', 'http://remote.local');
    const pathname = url.pathname;

    // Basic security headers on every remote response
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 1. Public remote authentication endpoints
    if (method === 'GET' && pathname === '/api/remote-auth/me') {
      const session = this.authenticateRequest(req);
      if (session) this.store.touchRemoteSession(session.id);
      sendJson(res, 200, {
        authenticated: Boolean(session),
        mode: 'remote',
        deviceLabel: session?.label,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/remote-auth/pair') {
      const ip = extractClientIp(req);
      if (!this.checkRateLimit(ip)) {
        sendJson(res, 429, { error: '尝试次数过多，请 1 分钟后再试。' });
        return;
      }
      let body: { pairToken?: string; code?: string; deviceLabel?: string; returnToken?: boolean };
      try {
        body = await readSmallJsonBody(req);
      } catch {
        sendJson(res, 400, { error: '无效的请求体' });
        return;
      }

      let authorized = false;
      if (typeof body.pairToken === 'string' && body.pairToken.trim()) {
        authorized = this.verifyPairToken(body.pairToken);
      } else if (typeof body.code === 'string' && body.code.trim()) {
        const cleanCode = body.code.replace(/\s+/g, '');
        if (
          this.activePairingCode &&
          this.activePairingCode.expiresAtMs > Date.now() &&
          safeHexEqual(cleanCode, this.activePairingCode.code)
        ) {
          authorized = true;
          // One-time 6-digit code consumed; rotate automatically for next device
          this.activePairingCode = null;
        } else if (this.activePairingCode) {
          this.activePairingCode.failedAttempts += 1;
          // Invalidate 6-digit pairing code after 5 failed guesses to prevent brute-force enumeration
          if (this.activePairingCode.failedAttempts >= 5) {
            this.activePairingCode = null;
          }
        }
      }

      if (!authorized) {
        this.recordFailedAttempt(ip);
        sendJson(res, 401, { error: '配对码或二维码已过期/无效，请在电脑设置页刷新后重试。' });
        return;
      }

      const now = new Date().toISOString();
      const session: RemoteDeviceSession = {
        id: randomUUID(),
        label: body.deviceLabel?.trim().slice(0, 48) || describeUserAgent(req.headers['user-agent']),
        ip,
        createdAt: now,
        lastSeenAt: now,
      };
      this.store.addRemoteSession(session);
      const token = this.createSessionToken(session.id);
      this.setSessionCookie(req, res, token);
      sendJson(res, 200, body.returnToken ? { ok: true, session, token } : { ok: true, session });
      return;
    }

    if (method === 'POST' && pathname === '/api/remote-auth/logout') {
      const session = this.authenticateRequest(req);
      if (session) {
        this.revokeSingleSession(session.id);
      }
      this.clearSessionCookie(res);
      sendJson(res, 200, { ok: true });
      return;
    }

    // 2. Block host remote-access admin endpoints from remote devices (loopback desktop only!)
    if (pathname.startsWith('/api/remote-access')) {
      sendJson(res, 403, { error: '远程设备不可修改宿主机远程访问配置，请在电脑桌面端操作。' });
      return;
    }

    // 3. Static SPA shell & frontend assets (unauthenticated so phone can render the Pairing screen)
    if (!pathname.startsWith('/api/') && pathname !== '/ws' && !pathname.startsWith('/ws/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      this.serveStaticWebAsset(pathname, req, res);
      return;
    }

    // 4. Every other /api/* route requires a verified session cookie or Bearer token
    const session = this.authenticateRequest(req);
    if (!session) {
      sendJson(res, 401, { error: 'REMOTE_AUTH_REQUIRED' });
      return;
    }
    this.store.touchRemoteSession(session.id);

    try {
      await this.handlers.handleApiRequest(req, res, { isRemote: true, session });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  private serveStaticWebAsset(
    pathname: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const webDir = this.getWebDistDir();
    if (!webDir) {
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><meta charset="utf-8"><title>奇迹小组</title><body style="background:#0b0b0e;color:#e2e8f0;font-family:sans-serif;padding:40px"><h2>前端静态页面尚未构建</h2><p>请在电脑端先执行桌面构建后再访问。</p></body>',
      );
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    let candidate = path.resolve(webDir, rel);
    const insideWebDir = (target: string) => {
      const r = path.relative(webDir, target);
      return !r.startsWith('..') && !path.isAbsolute(r);
    };

    if (!insideWebDir(candidate)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    let isIndexFallback = false;
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      // If requesting a missing asset with extension (e.g. .js/.png/.css), return 404
      if (path.extname(rel)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      candidate = path.join(webDir, 'index.html');
      isIndexFallback = true;
    }

    const stat = fs.statSync(candidate);
    const ext = path.extname(candidate).toLowerCase();
    const mime = STATIC_MIME[ext] ?? 'application/octet-stream';
    const isImmutable = !isIndexFallback && rel.startsWith('assets/');
    const cacheControl = isImmutable
      ? 'public, max-age=31536000, immutable'
      : 'no-store, no-cache, must-revalidate';
    const isHead = req.method === 'HEAD';
    const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));

    if (acceptsGzip && COMPRESSIBLE_STATIC_EXTS.has(ext) && stat.size >= 1024) {
      let cached = this.staticGzipCache.get(candidate);
      if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        const raw = fs.readFileSync(candidate);
        const gz = zlib.gzipSync(raw, { level: 6 });
        if (this.staticGzipCache.size >= 64) {
          const oldest = this.staticGzipCache.keys().next().value;
          if (oldest) this.staticGzipCache.delete(oldest);
        }
        cached = { mtimeMs: stat.mtimeMs, size: stat.size, gz };
        this.staticGzipCache.set(candidate, cached);
      }
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Encoding': 'gzip',
        'Content-Length': cached.gz.length,
        'Cache-Control': cacheControl,
        ...(isImmutable ? {} : { Pragma: 'no-cache' }),
        Vary: 'Accept-Encoding',
      });
      if (isHead) {
        res.end();
      } else {
        res.end(cached.gz);
      }
      return;
    }

    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Cache-Control': cacheControl,
      ...(isImmutable ? {} : { Pragma: 'no-cache' }),
    });
    if (isHead) {
      res.end();
    } else {
      fs.createReadStream(candidate).pipe(res);
    }
  }
}

function probeTcpReachable(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readSmallJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 32 * 1024) throw new Error('Body too large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? (JSON.parse(text) as T) : ({} as T);
}
