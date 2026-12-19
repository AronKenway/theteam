import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  COLAB_COMPUTE_NODE_ID,
  type ComputeNode,
  type GDriveAuthStartResult,
  type GDriveAuthState,
  type GDriveStorageConfig,
  type NasAutoSyncMode,
  type NasEntry,
  type NasPullInput,
  type NasPushInput,
  type NasStorageConfig,
  type NasTestResult,
  type NasTransferFileRecord,
  type NasTransferResult,
  type SaveGDriveStorageInput,
  type SharedStorageBackend,
  type SharedStorageSelector,
} from '@theteam/shared';
import { createProxyAwareFetch, formatNetworkError, resolveSystemHttpProxy } from '../net/proxy-fetch.js';
import { killProcessTree } from '../process-utils.js';
import type { HarnessStore } from '../storage/workspace-store.js';
import type { ComputeManager } from './compute-manager.js';
import { ALLOWED_NAS_ROOTS, buildNasArchiveDir, normalizeNasPath, sanitizeNasSlug } from './nas-storage.js';

const execFileAsync = promisify(execFile);

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const CHUNK_SIZE_BYTES = 16 * 1024 * 1024; // 16 MiB (multiple of 256 KiB required by Google Drive)
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.mypy_cache']);

export interface GDriveStorageOptions {
  apiBaseUrl?: string;
  uploadBaseUrl?: string;
  authUrl?: string;
  tokenUrl?: string;
  retryBaseDelayMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
}

export function isRetryableDriveError(status: number, bodyText: string): boolean {
  if (status === 429 || status >= 500) return true;
  if (
    status === 403 &&
    /quota exceeded|rateLimitExceeded|userRateLimitExceeded|sharingRateLimitExceeded|backendError/i.test(bodyText)
  ) {
    return true;
  }
  return false;
}

export function formatDriveErrorDetail(status: number, bodyText: string): string {
  if (
    status === 403 &&
    /202264815644/.test(bodyText) &&
    /quota exceeded|rateLimitExceeded|userRateLimitExceeded/i.test(bodyText)
  ) {
    return 'rclone 公共 OAuth 配额池（202264815644）当前全球限流拥堵。请展开下方「高级：自定义 Google Cloud OAuth Client ID」填入个人免费桌面端 Client ID 和 Secret，保存后点「重新授权」即可独享 12,000 次/分钟配额。';
  }
  return `Google Drive API HTTP ${status}: ${bodyText.slice(0, 300)}`;
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) throw new Error('已取消');
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('已取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderOAuthResultHtml(ok: boolean, title: string, detail: string): string {
  const accent = ok ? '#10b981' : '#f43f5e';
  const badge = ok ? '✓' : '✕';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>` +
    `<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1020;color:#e5e7eb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">` +
    `<div style="max-width:460px;padding:28px 32px;border-radius:16px;background:#111827;border:1px solid rgba(255,255,255,0.1);text-align:center;box-shadow:0 20px 60px rgba(0,0,0,0.5);">` +
    `<div style="width:48px;height:48px;border-radius:999px;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;background:${accent}22;color:${accent};font-size:24px;font-weight:700;">${badge}</div>` +
    `<h2 style="margin:0 0 8px;font-size:18px;color:#fff;">${escapeHtml(title)}</h2>` +
    `<p style="margin:0;font-size:13px;line-height:1.6;color:#9ca3af;">${escapeHtml(detail)}</p>` +
    `</div></body></html>`;
}

interface RcloneTokenPayload {
  access_token: string;
  token_type?: string;
  refresh_token?: string;
  expiry?: string;
}

interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  md5Checksum?: string;
}

/**
 * Parses `rclone authorize "drive"` stdout/stderr for either the local browser OAuth URL
 * or the final JSON token block emitted after authorization succeeds.
 */
export function parseRcloneAuthorizeOutput(raw: string): { authUrl?: string; tokenJson?: string } {
  const urlMatch = /https?:\/\/127\.0\.0\.1:\d+\/auth\?[^\s"'<>]+/i.exec(raw);
  const authUrl = urlMatch ? urlMatch[0].trim() : undefined;

  let tokenJson: string | undefined;
  const pasteMatch = /Paste the following into your remote machine --->\s*([\s\S]*?)\s*--->End paste/i.exec(raw);
  const candidate = pasteMatch ? pasteMatch[1].trim() : raw;
  const jsonBlocks = candidate.match(/\{[^{}]*"access_token"[^{}]*\}/g);
  if (jsonBlocks) {
    for (const block of jsonBlocks) {
      try {
        const parsed = JSON.parse(block) as Partial<RcloneTokenPayload>;
        if (typeof parsed.access_token === 'string' && parsed.access_token.trim()) {
          tokenJson = JSON.stringify(parsed);
          break;
        }
      } catch {
        // ignore partial/invalid blocks
      }
    }
  }
  return { authUrl, tokenJson };
}

/**
 * Extracts the updated `token = {...}` JSON line written back into a temporary `rclone.conf`
 * after rclone transparently refreshes an expired OAuth access token.
 */
export function parseRcloneConfToken(confText: string): string | null {
  for (const rawLine of confText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^token\s*=/i.test(line)) continue;
    const eq = line.indexOf('=');
    const val = line.slice(eq + 1).trim();
    if (!val.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(val) as Partial<RcloneTokenPayload>;
      if (typeof parsed.access_token === 'string' && parsed.access_token.trim()) {
        return JSON.stringify(parsed);
      }
    } catch {
      // ignore malformed
    }
  }
  return null;
}

/**
 * Checks whether a host string looks like a campus/private RFC1918 LAN IP (10.x / 192.168.x / 172.16-31.x).
 */
function isRfc1918Host(host?: string): boolean {
  return Boolean(host && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(host.trim()));
}

/**
 * Checks whether a host string looks like a Tailscale / CGNAT overlay IP (100.64.0.0/10).
 */
function isTailscaleCgnatHost(host?: string): boolean {
  if (!host) return false;
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(host.trim());
  if (!m) return false;
  const second = Number.parseInt(m[1], 10);
  return second >= 64 && second <= 127;
}

/**
 * Pure routing policy that selects which shared storage relay ('nas' or 'gdrive') should serve a node.
 * Explicit caller/node selection always wins; 'auto' picks Google Drive for Colab and off-campus overlay
 * machines (e.g. Tailscale 100.x.x.x private GPUs) while keeping campus LAN machines on high-speed NAS.
 */
export function resolveSharedStorageBackend(params: {
  explicit?: SharedStorageSelector;
  nodeId: string;
  node?: ComputeNode | null;
  nasConfig: Pick<NasStorageConfig, 'enabled' | 'host' | 'fallbackHost'>;
  gdriveConfig: Pick<GDriveStorageConfig, 'enabled' | 'authenticated' | 'nodePreferredStorage'>;
}): SharedStorageBackend | null {
  const nasReady = Boolean(params.nasConfig.enabled && params.nasConfig.host?.trim());
  const gdriveReady = Boolean(params.gdriveConfig.enabled && params.gdriveConfig.authenticated);

  if (params.explicit === 'nas') return nasReady ? 'nas' : null;
  if (params.explicit === 'gdrive') return gdriveReady ? 'gdrive' : null;

  const perNode = params.gdriveConfig.nodePreferredStorage?.[params.nodeId];
  if (perNode === 'nas' && nasReady) return 'nas';
  if (perNode === 'gdrive' && gdriveReady) return 'gdrive';

  // Smart 'auto' routing
  if (params.nodeId === COLAB_COMPUTE_NODE_ID) {
    if (gdriveReady) return 'gdrive';
    return nasReady ? 'nas' : null;
  }

  // Private off-campus compute node (Tailscale 100.x direct host while NAS is campus-only RFC1918
  // with NO external/Tailscale fallbackHost configured)
  if (
    gdriveReady &&
    params.node &&
    params.node.connectionMode === 'direct' &&
    isTailscaleCgnatHost(params.node.directHost) &&
    isRfc1918Host(params.nasConfig.host) &&
    !params.nasConfig.fallbackHost?.trim()
  ) {
    return 'gdrive';
  }

  if (nasReady) return 'nas';
  if (gdriveReady) return 'gdrive';
  return null;
}

export function resolveRcloneBinaryPath(dataDir: string): string | null {
  const exe = process.platform === 'win32' ? 'rclone.exe' : 'rclone';
  const managed = path.join(dataDir, 'bin', exe);
  if (fs.existsSync(managed)) return managed;

  const home = os.homedir();
  const extraCandidates =
    process.platform === 'win32'
      ? [
          path.join(home, 'scoop', 'shims', 'rclone.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'rclone.exe'),
          'C:\\Program Files\\rclone\\rclone.exe',
        ]
      : ['/opt/homebrew/bin/rclone', '/usr/local/bin/rclone', '/usr/bin/rclone', path.join(home, '.local', 'bin', 'rclone')];

  for (const p of extraCandidates) {
    if (p && fs.existsSync(p)) return p;
  }

  const pathEnv = process.env.PATH || process.env.Path || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    const clean = dir.trim().replace(/^"|"$/g, '');
    if (!clean) continue;
    const candidate = path.join(clean, exe);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function escapeDriveQuery(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function formatBytesHuman(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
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

export class GDriveStorageManager {
  private authProc: ChildProcess | null = null;
  private authServer: http.Server | null = null;
  private authServerTimer: ReturnType<typeof setTimeout> | null = null;
  private authState: GDriveAuthState = { status: 'idle' };
  private refreshInFlight: Promise<string> | null = null;
  private readonly apiBase: string;
  private readonly uploadBase: string;
  private readonly googleAuthUrl: string;
  private readonly googleTokenUrl: string;
  private readonly retryBaseDelayMs: number;
  private readonly maxRetries: number;
  private readonly customFetchImpl?: typeof fetch;

  constructor(
    private readonly store: HarnessStore,
    private readonly compute: ComputeManager,
    opts?: GDriveStorageOptions,
  ) {
    this.apiBase = (opts?.apiBaseUrl || DRIVE_API_BASE).replace(/\/+$/, '');
    this.uploadBase = (opts?.uploadBaseUrl || DRIVE_UPLOAD_BASE).replace(/\/+$/, '');
    this.googleAuthUrl = opts?.authUrl || GOOGLE_AUTH_URL;
    this.googleTokenUrl = opts?.tokenUrl || GOOGLE_TOKEN_URL;
    this.retryBaseDelayMs = opts?.retryBaseDelayMs ?? 900;
    this.maxRetries = opts?.maxRetries ?? 4;
    this.customFetchImpl = opts?.fetchImpl;
  }

  getConfig(): GDriveStorageConfig {
    const cfg = this.store.getGDriveStorageConfig();
    const rclonePath = resolveRcloneBinaryPath(this.store.dataDir);
    return {
      ...cfg,
      rcloneInstalled: Boolean(rclonePath),
      rclonePath: rclonePath ?? undefined,
    };
  }

  saveConfig(input: SaveGDriveStorageInput): GDriveStorageConfig {
    this.store.saveGDriveStorageConfig(input);
    return this.getConfig();
  }

  getAuthState(): GDriveAuthState {
    return {
      ...this.authState,
      config: this.getConfig(),
    };
  }

  getEffectiveNodeSyncMode(nodeId: string): NasAutoSyncMode {
    const cfg = this.store.getGDriveStorageConfig();
    if (!cfg.enabled || !cfg.authenticated) return 'off';
    return cfg.nodeSyncModes[nodeId] ?? cfg.autoSyncMode ?? 'off';
  }

  resolveBackendForNode(nodeId: string, explicit?: SharedStorageSelector): SharedStorageBackend | null {
    const nasConfig = this.store.getNasStorageConfig();
    const gdriveConfig = this.store.getGDriveStorageConfig();
    const node = nodeId !== 'local' && nodeId !== COLAB_COMPUTE_NODE_ID ? this.store.getComputeNode(nodeId) : null;
    return resolveSharedStorageBackend({ explicit, nodeId, node, nasConfig, gdriveConfig });
  }

  buildSanitizedPromptSummary(nodes: ComputeNode[], nasEnabled: boolean): string | null {
    const cfg = this.store.getGDriveStorageConfig();
    if (!cfg.enabled || !cfg.authenticated) return null;
    const nasCfg = this.store.getNasStorageConfig();

    const freeBytes =
      cfg.storageTotalBytes !== undefined && cfg.storageUsedBytes !== undefined
        ? Math.max(0, cfg.storageTotalBytes - cfg.storageUsedBytes)
        : undefined;
    const quotaHint =
      cfg.storageTotalBytes !== undefined
        ? ` (remaining ${formatBytesHuman(freeBytes)} / ${formatBytesHuman(cfg.storageTotalBytes)})`
        : '';

    const routes: string[] = [];
    for (const n of nodes) {
      const target = resolveSharedStorageBackend({
        nodeId: n.id,
        node: n,
        nasConfig: nasCfg,
        gdriveConfig: cfg,
      });
      if (target) {
        routes.push(`${n.name} -> ${target === 'gdrive' ? 'Google Drive' : 'NAS'}`);
      }
    }

    const lines = [
      `Google Drive Shared Transfer Hub "${cfg.name}" is ENABLED (account: ${cfg.accountEmail || 'connected'}, sandbox folder: /${cfg.rootFolderName}${quotaHint}).`,
      '  - Uses the EXACT same virtual directory conventions (/_inbox, /projects, /_staging) and MCP tools (`compute_nas_list`, `compute_nas_push`, `compute_nas_pull`) with optional `storage: "auto" | "nas" | "gdrive"`.',
      nasEnabled
        ? '  - Both Lab NAS and Google Drive are enabled: pass `storage: "auto"` (default) to automatically follow each node\'s preferred route, or pass `storage: "gdrive"` / `storage: "nas"` explicitly.'
        : '  - Google Drive is the active shared storage relay (works across off-campus private GPUs, Google Colab, and local PCs).',
      ...(routes.length > 0 ? [`  - Active per-node default routes: ${routes.join(' | ')}.`] : []),
    ];
    return lines.join('\n');
  }

  private getFetchFn(proxyUrlOverride?: string): typeof fetch {
    if (this.customFetchImpl) return this.customFetchImpl;
    const cfg = this.store.getGDriveStorageConfig();
    return createProxyAwareFetch(proxyUrlOverride ?? cfg.proxyUrl);
  }

  private async buildProxyEnv(proxyUrlOverride?: string): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    const cfg = this.store.getGDriveStorageConfig();
    const explicit = (proxyUrlOverride ?? cfg.proxyUrl)?.trim();
    if (explicit) {
      env.HTTPS_PROXY = explicit;
      env.HTTP_PROXY = explicit;
      env.https_proxy = explicit;
      env.http_proxy = explicit;
      return env;
    }
    if (!env.HTTPS_PROXY && !env.https_proxy && !env.HTTP_PROXY && !env.http_proxy) {
      const sysProxy = await resolveSystemHttpProxy(new URL('https://www.googleapis.com'));
      if (sysProxy) {
        const url = `http://${sysProxy.host}:${sysProxy.port}`;
        env.HTTPS_PROXY = url;
        env.HTTP_PROXY = url;
        env.https_proxy = url;
        env.http_proxy = url;
      }
    }
    return env;
  }

  /**
   * Ensures a runnable `rclone` binary is available, downloading the official single-file
   * release into `<dataDir>/bin/` on first use if not already installed.
   */
  async ensureRcloneBinary(): Promise<string> {
    const existing = resolveRcloneBinaryPath(this.store.dataDir);
    if (existing) return existing;

    const binDir = path.join(this.store.dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const isWin = process.platform === 'win32';
    const isMac = process.platform === 'darwin';
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const osSlug = isWin ? 'windows' : isMac ? 'osx' : 'linux';
    const zipName = `rclone-current-${osSlug}-${arch}.zip`;
    const downloadUrl = `https://downloads.rclone.org/${zipName}`;

    const fetchFn = this.getFetchFn();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-rclone-dl-'));
    try {
      const resp = await fetchFn(downloadUrl, {
        headers: { 'User-Agent': 'TheTeam-GDrive-Bootstrap/1.0' },
        signal: AbortSignal.timeout(120_000),
      });
      if (!resp.ok) {
        throw new Error(`下载 rclone 失败（HTTP ${resp.status}）`);
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      const zipPath = path.join(tmpDir, zipName);
      const extractDir = path.join(tmpDir, 'out');
      fs.writeFileSync(zipPath, buf);
      fs.mkdirSync(extractDir, { recursive: true });

      if (isWin) {
        await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
          ],
          { timeout: 60_000, windowsHide: true },
        );
      } else {
        await execFileAsync('unzip', ['-o', zipPath, '-d', extractDir], { timeout: 60_000 });
      }

      const exeName = isWin ? 'rclone.exe' : 'rclone';
      const findExe = (dir: string): string | null => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isFile() && ent.name.toLowerCase() === exeName) return full;
          if (ent.isDirectory()) {
            const nested = findExe(full);
            if (nested) return nested;
          }
        }
        return null;
      };
      const found = findExe(extractDir);
      if (!found) {
        throw new Error('下载包内未找到 rclone 可执行文件');
      }
      const destPath = path.join(binDir, exeName);
      fs.copyFileSync(found, destPath);
      if (!isWin) {
        fs.chmodSync(destPath, 0o755);
      }
      return destPath;
    } catch (err) {
      throw new Error(`自动下载 rclone 失败（请检查网络代理是否可访问 downloads.rclone.org）：${formatNetworkError(err)}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  private closeAuthServer(): void {
    if (this.authServerTimer) {
      clearTimeout(this.authServerTimer);
      this.authServerTimer = null;
    }
    if (this.authServer) {
      const srv = this.authServer;
      this.authServer = null;
      try {
        srv.close();
      } catch {
        // ignore close errors
      }
    }
  }

  cancelAuth(): GDriveAuthState {
    if (this.authProc) {
      const p = this.authProc;
      this.authProc = null;
      killProcessTree(p, 'gdrive-auth-cancel');
    }
    this.closeAuthServer();
    this.authState = { status: 'idle' };
    return this.getAuthState();
  }

  disconnect(): GDriveStorageConfig {
    this.cancelAuth();
    this.store.clearGDriveAuthToken();
    return this.getConfig();
  }

  /**
   * Native pure-Node loopback OAuth 2.0 + PKCE flow for user-supplied Google Cloud Desktop App
   * credentials. Completely avoids rclone download, fixed port 53682 conflicts, and rclone's
   * shared public OAuth quota pool (project_number:202264815644).
   */
  private async startNativeCustomOAuth(clientId: string, clientSecret: string): Promise<GDriveAuthStartResult> {
    const state = randomBytes(16).toString('hex');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

    let redirectUri = '';
    const server = http.createServer((req, res) => {
      const rawUrl = req.url || '/';
      const parsed = new URL(rawUrl, 'http://127.0.0.1');
      if (parsed.pathname !== '/oauth2callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const returnedState = parsed.searchParams.get('state') || '';
      const errorParam = parsed.searchParams.get('error') || '';
      const errorDesc = parsed.searchParams.get('error_description') || '';
      const code = parsed.searchParams.get('code') || '';

      if (returnedState !== state) {
        const msg = 'Google OAuth state 校验失败，请重新点击「重新授权」。';
        this.authState = { status: 'error', error: msg };
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderOAuthResultHtml(false, 'Google Drive 授权校验失败', msg));
        this.closeAuthServer();
        return;
      }

      if (errorParam || !code) {
        const msg =
          errorParam === 'access_denied'
            ? '授权已拒绝或当前 Google 账号未添加到测试用户列表（请在 Google Cloud「目标对象 → 测试用户」中添加该 Gmail 后重试）。'
            : `Google 授权未完成：${errorDesc || errorParam || '未收到授权码'}`;
        this.authState = { status: 'error', error: msg };
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderOAuthResultHtml(false, 'Google Drive 授权未完成', msg));
        this.closeAuthServer();
        return;
      }

      void (async () => {
        try {
          const fetchFn = this.getFetchFn();
          const body = new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            code,
            code_verifier: codeVerifier,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
          });
          const tokenResp = await fetchFn(this.googleTokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
            signal: AbortSignal.timeout(25_000),
          });
          if (!tokenResp.ok) {
            const errTxt = await tokenResp.text().catch(() => '');
            throw new Error(`换取 Google 令牌失败（HTTP ${tokenResp.status}）：${errTxt.slice(0, 260)}`);
          }
          const tokenData = (await tokenResp.json()) as {
            access_token?: string;
            refresh_token?: string;
            expires_in?: number;
            token_type?: string;
          };
          if (!tokenData.access_token) {
            throw new Error('Google OAuth 返回缺少 access_token，请检查 Client ID / Secret。');
          }

          const payload: RcloneTokenPayload = {
            access_token: tokenData.access_token,
            token_type: tokenData.token_type || 'Bearer',
            ...(tokenData.refresh_token ? { refresh_token: tokenData.refresh_token } : {}),
            expiry: new Date(Date.now() + Math.max(600, (tokenData.expires_in ?? 3600) - 60) * 1000).toISOString(),
          };
          this.store.saveGDriveAuthState({ tokenJson: JSON.stringify(payload), enabled: true });

          try {
            await this.hydrateAccountAndSandbox(payload.access_token);
          } catch (initErr) {
            const initMsg = `授权令牌已获取并保存，但初始化 Google Drive 目录失败：${formatNetworkError(initErr)}`;
            this.authState = { status: 'error', error: initMsg };
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderOAuthResultHtml(false, '令牌已保存，初始化目录失败', initMsg));
            this.closeAuthServer();
            return;
          }

          const okMsg = 'Google Drive 授权成功（专属 OAuth 客户端）！已自动初始化隔离目录并开启共享中转。';
          this.authState = { status: 'completed', message: okMsg };
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderOAuthResultHtml(true, 'Google Drive 授权成功', '您可以关闭此标签页，返回「奇迹小组」进行测速与文件同步。'));
        } catch (err) {
          const msg = formatNetworkError(err);
          this.authState = { status: 'error', error: msg };
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderOAuthResultHtml(false, 'Google Drive 授权失败', msg));
        } finally {
          this.closeAuthServer();
        }
      })();
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
    } catch (err) {
      const msg = `启动本地 Google OAuth 回调服务失败：${err instanceof Error ? err.message : String(err)}`;
      this.authState = { status: 'error', error: msg };
      return { ok: false, status: 'error', message: msg, error: msg };
    }

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      const msg = '未能获取本地 OAuth 回调监听端口';
      this.authState = { status: 'error', error: msg };
      return { ok: false, status: 'error', message: msg, error: msg };
    }

    redirectUri = `http://127.0.0.1:${addr.port}/oauth2callback`;
    this.authServer = server;
    this.authServerTimer = setTimeout(() => {
      if (this.authServer === server) {
        this.closeAuthServer();
        if (this.authState.status === 'waiting_browser') {
          this.authState = { status: 'error', error: '等待浏览器 Google 授权超时（10 分钟），请重试。' };
        }
      }
    }, 10 * 60 * 1000);
    this.authServerTimer.unref?.();

    const authParams = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: DRIVE_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    const authUrl = `${this.googleAuthUrl}?${authParams.toString()}`;
    const message = '请在弹出的浏览器中登录 Google 账号并点击「允许」（若提示未验证应用，请点左下角「高级 → 继续前往」）。';
    this.authState = {
      status: 'waiting_browser',
      authUrl,
      message,
    };
    return {
      ok: true,
      status: 'waiting_browser',
      authUrl,
      message,
    };
  }

  /**
   * Starts interactive Google Drive OAuth.
   * - When user-supplied Google Cloud Desktop Client ID + Secret are present: runs native pure-Node
   *   loopback OAuth 2.0 + PKCE directly (zero rclone dependency, zero public quota contention).
   * - Otherwise: falls back to managed `rclone authorize "drive"`.
   */
  async startAuth(opts?: { customClientId?: string; customClientSecret?: string }): Promise<GDriveAuthStartResult> {
    this.cancelAuth();

    if (opts?.customClientId !== undefined || opts?.customClientSecret !== undefined) {
      this.store.saveGDriveStorageConfig({
        ...(opts.customClientId !== undefined ? { customClientId: opts.customClientId } : {}),
        ...(opts.customClientSecret !== undefined ? { customClientSecret: opts.customClientSecret } : {}),
      });
    }

    const secrets = this.store.getGDriveStorageSecrets();
    if (secrets.customClientId && secrets.customClientSecret) {
      return await this.startNativeCustomOAuth(secrets.customClientId, secrets.customClientSecret);
    }

    let rclonePath = resolveRcloneBinaryPath(this.store.dataDir);
    if (!rclonePath) {
      this.authState = {
        status: 'installing_rclone',
        message: '首次授权正在后台自动下载绿色单文件 rclone (~20 MB)...',
      };
      try {
        rclonePath = await this.ensureRcloneBinary();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.authState = { status: 'error', error: msg };
        return { ok: false, status: 'error', message: msg, error: msg };
      }
    }

    const args = ['authorize', 'drive'];
    if (secrets.customClientId && secrets.customClientSecret) {
      args.push(secrets.customClientId, secrets.customClientSecret);
    }
    args.push('--auth-no-open-browser');

    const env = await this.buildProxyEnv();
    const child = spawn(rclonePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      windowsHide: true,
    });
    this.authProc = child;
    this.authState = {
      status: 'waiting_browser',
      message: '正在启动本地 Google OAuth 回调服务...',
    };

    let combined = '';
    let resolvedInitial = false;
    let resolveInitial!: (r: GDriveAuthStartResult) => void;
    const initialPromise = new Promise<GDriveAuthStartResult>((resolve) => {
      resolveInitial = resolve;
    });

    const finishInitial = (res: GDriveAuthStartResult) => {
      if (!resolvedInitial) {
        resolvedInitial = true;
        resolveInitial(res);
      }
    };

    const onChunk = (buf: Buffer) => {
      combined += buf.toString('utf8');
      if (combined.length > 32_000) combined = combined.slice(-32_000);
      const parsed = parseRcloneAuthorizeOutput(combined);
      if (parsed.authUrl && !this.authState.authUrl) {
        this.authState = {
          status: 'waiting_browser',
          authUrl: parsed.authUrl,
          message: '请在弹出的浏览器中登录 Google 账号并点击「允许」，授权完成后将自动同步状态。',
        };
        finishInitial({
          ok: true,
          status: 'waiting_browser',
          authUrl: parsed.authUrl,
          rclonePath: rclonePath ?? undefined,
          message: this.authState.message!,
        });
      }
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);

    child.once('error', (err) => {
      if (this.authProc === child) this.authProc = null;
      const msg = `启动 rclone 授权失败：${err.message}`;
      this.authState = { status: 'error', error: msg };
      finishInitial({ ok: false, status: 'error', message: msg, error: msg });
    });

    child.once('exit', (code) => {
      if (this.authProc === child) this.authProc = null;
      const parsed = parseRcloneAuthorizeOutput(combined);
      if (parsed.tokenJson) {
        void (async () => {
          try {
            this.store.saveGDriveAuthState({ tokenJson: parsed.tokenJson, enabled: true });
            const token = JSON.parse(parsed.tokenJson!) as RcloneTokenPayload;
            await this.hydrateAccountAndSandbox(token.access_token);
            this.authState = {
              status: 'completed',
              message: 'Google Drive 授权成功！已自动创建隔离目录 TheTeamTransfer 并开启共享中转。',
            };
            finishInitial({
              ok: true,
              status: 'completed',
              rclonePath: rclonePath ?? undefined,
              message: this.authState.message!,
            });
          } catch (err) {
            const detail = formatNetworkError(err);
            const msg = /202264815644|配额池/.test(detail)
              ? `授权令牌已获取，但初始化目录受限：${detail}`
              : `授权令牌已获取，但初始化 Google Drive 目录失败（请确认代理可访问 googleapis.com）：${detail}`;
            this.authState = { status: 'error', error: msg };
            finishInitial({ ok: false, status: 'error', message: msg, error: msg });
          }
        })();
        return;
      }
      if (this.authState.status !== 'idle') {
        const tail = combined.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
        const msg =
          code === 0
            ? '授权进程已结束，但未解析到 Google OAuth 令牌，请重试。'
            : `Google 授权未完成（exit=${code ?? 'null'}）：${tail || '可能已取消或本地 53682 端口被占用'}`;
        this.authState = { status: 'error', error: msg };
        finishInitial({ ok: false, status: 'error', message: msg, error: msg });
      }
    });

    const timeout = setTimeout(() => {
      if (!resolvedInitial) {
        const tail = combined.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
        const msg = `等待 rclone 启动本地授权页超时（${tail || '请检查 53682 端口或杀毒软件拦截'}）`;
        this.authState = { status: 'error', error: msg };
        finishInitial({ ok: false, status: 'error', message: msg, error: msg });
      }
    }, 12_000);
    timeout.unref?.();

    const result = await initialPromise;
    clearTimeout(timeout);
    return result;
  }

  /**
   * Returns a valid short-lived Google OAuth access_token (~1 hour validity).
   * Automatically refreshes via custom OAuth client or transient temp `rclone.conf` when expired,
   * saving the updated encrypted token back to SQLite without leaving any plaintext on disk.
   */
  async getFreshAccessToken(forceRefresh = false): Promise<string> {
    const secrets = this.store.getGDriveStorageSecrets();
    if (!secrets.tokenJson) {
      throw new Error('尚未连接 Google Drive 账号，请先点击「一键授权 Google Drive」。');
    }

    let parsed: RcloneTokenPayload;
    try {
      parsed = JSON.parse(secrets.tokenJson) as RcloneTokenPayload;
    } catch {
      throw new Error('本地保存的 Google Drive 令牌格式损坏，请重新授权。');
    }

    const expiryMs = parsed.expiry ? Date.parse(parsed.expiry) : 0;
    if (!forceRefresh && parsed.access_token && Number.isFinite(expiryMs) && expiryMs - Date.now() > 5 * 60 * 1000) {
      return parsed.access_token;
    }

    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const doRefresh = async (): Promise<string> => {
      // Path A: Direct refresh when user supplied custom Google Cloud OAuth Client ID/Secret
      if (secrets.customClientId && secrets.customClientSecret && parsed.refresh_token) {
        const fetchFn = this.getFetchFn();
        const body = new URLSearchParams({
          client_id: secrets.customClientId,
          client_secret: secrets.customClientSecret,
          refresh_token: parsed.refresh_token,
          grant_type: 'refresh_token',
        });
        const resp = await fetchFn(this.googleTokenUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
          signal: AbortSignal.timeout(20_000),
        });
        if (!resp.ok) {
          const text = await resp.text().catch(() => '');
          if (/unauthorized_client/i.test(text)) {
            throw new Error('当前保存的旧授权令牌与新填的 Client ID 不匹配，请点击顶部「重新授权」完成切换。');
          }
          if (/invalid_grant/i.test(text)) {
            throw new Error('Google Drive 授权已过期或被撤销（测试模式凭证有效期为 7 天），请点击顶部「重新授权」。');
          }
          throw new Error(`刷新 Google Drive 令牌失败（HTTP ${resp.status}）：${text.slice(0, 200)}`);
        }
        const data = (await resp.json()) as { access_token?: string; expires_in?: number; token_type?: string };
        if (!data.access_token) {
          throw new Error('Google OAuth 返回缺少 access_token，请重新授权。');
        }
        const updated: RcloneTokenPayload = {
          ...parsed,
          access_token: data.access_token,
          token_type: data.token_type || parsed.token_type || 'Bearer',
          expiry: new Date(Date.now() + Math.max(600, (data.expires_in ?? 3600) - 60) * 1000).toISOString(),
        };
        this.store.saveGDriveAuthState({ tokenJson: JSON.stringify(updated) });
        return updated.access_token;
      }

      // Path B: Refresh transparently via managed `rclone` using an ephemeral temp config file
      const rclonePath = await this.ensureRcloneBinary();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-rclone-ref-'));
      try {
        const confPath = path.join(tmpDir, 'rclone.conf');
        const confLines = ['[gdrive]', 'type = drive', 'scope = drive', `token = ${JSON.stringify(parsed)}`];
        if (secrets.customClientId) confLines.push(`client_id = ${secrets.customClientId}`);
        if (secrets.customClientSecret) confLines.push(`client_secret = ${secrets.customClientSecret}`);
        fs.writeFileSync(confPath, `${confLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });

        const env = await this.buildProxyEnv();
        await execFileAsync(rclonePath, ['--config', confPath, 'about', 'gdrive:', '--json'], {
          env,
          timeout: 30_000,
          windowsHide: true,
        });

        const updatedConf = fs.readFileSync(confPath, 'utf8');
        const refreshedJson = parseRcloneConfToken(updatedConf);
        if (!refreshedJson) {
          if (parsed.access_token) return parsed.access_token;
          throw new Error('未能从 rclone 读取刷新后的 Google 令牌，请重新授权。');
        }
        const updated = JSON.parse(refreshedJson) as RcloneTokenPayload;
        this.store.saveGDriveAuthState({ tokenJson: refreshedJson });
        return updated.access_token;
      } catch (err) {
        throw new Error(`刷新 Google Drive 授权失败（请检查代理网络或重新授权）：${formatNetworkError(err)}`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    this.refreshInFlight = doRefresh().finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  private async driveJsonRequest<T>(
    accessToken: string,
    url: string,
    init?: RequestInit,
    proxyUrlOverride?: string,
  ): Promise<T> {
    const fetchFn = this.getFetchFn(proxyUrlOverride);
    let lastError: Error | null = null;
    const totalAttempts = Math.max(1, this.maxRetries + 1);

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${accessToken}`);
      const resp = await fetchFn(url, {
        ...init,
        headers,
        signal: init?.signal ?? AbortSignal.timeout(30_000),
      });
      if (resp.ok) {
        if (resp.status === 204) return undefined as T;
        return (await resp.json()) as T;
      }
      const errText = await resp.text().catch(() => '');
      lastError = new Error(formatDriveErrorDetail(resp.status, errText));
      if (!isRetryableDriveError(resp.status, errText) || attempt + 1 >= totalAttempts) {
        throw lastError;
      }
      const jitter = Math.floor(Math.random() * Math.max(50, Math.round(this.retryBaseDelayMs * 0.4)));
      const waitMs = Math.min(8_000, this.retryBaseDelayMs * 2 ** attempt) + jitter;
      await sleepWithSignal(waitMs, init?.signal ?? undefined);
    }
    throw lastError ?? new Error('Google Drive API 请求失败');
  }

  private async findOrCreateChildFolder(
    accessToken: string,
    parentId: string,
    folderName: string,
    createMissing: boolean,
  ): Promise<string | null> {
    const q = `name = '${escapeDriveQuery(folderName)}' and '${escapeDriveQuery(parentId)}' in parents and mimeType = '${DRIVE_FOLDER_MIME}' and trashed = false`;
    const listUrl = `${this.apiBase}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true`;
    const listed = await this.driveJsonRequest<{ files?: Array<{ id: string; name: string }> }>(accessToken, listUrl);
    if (listed.files && listed.files.length > 0) {
      return listed.files[0].id;
    }
    if (!createMissing) return null;

    const created = await this.driveJsonRequest<{ id: string }>(accessToken, `${this.apiBase}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: folderName,
        mimeType: DRIVE_FOLDER_MIME,
        parents: [parentId],
      }),
    });
    return created.id;
  }

  private async hydrateAccountAndSandbox(accessToken: string): Promise<{
    rootFolderId: string;
    stagingFolderId: string;
  }> {
    const about = await this.driveJsonRequest<{
      user?: { emailAddress?: string; displayName?: string };
      storageQuota?: { limit?: string; usage?: string };
    }>(accessToken, `${this.apiBase}/about?fields=user(emailAddress,displayName),storageQuota(limit,usage)`);

    const cfg = this.store.getGDriveStorageConfig();
    let rootFolderId = cfg.rootFolderId;
    if (rootFolderId) {
      // Verify cached root folder still exists and isn't trashed
      try {
        const meta = await this.driveJsonRequest<{ id: string; trashed?: boolean }>(
          accessToken,
          `${this.apiBase}/files/${encodeURIComponent(rootFolderId)}?fields=id,trashed`,
        );
        if (meta.trashed) rootFolderId = undefined;
      } catch {
        rootFolderId = undefined;
      }
    }
    if (!rootFolderId) {
      rootFolderId = (await this.findOrCreateChildFolder(accessToken, 'root', cfg.rootFolderName, true))!;
    }

    // Batch-check existing child folders in one API call to minimize quota pressure
    const existingChildren = await this.listChildrenRaw(accessToken, rootFolderId);
    const childFolderMap = new Map<string, string>();
    for (const child of existingChildren) {
      if (child.mimeType === DRIVE_FOLDER_MIME && !childFolderMap.has(child.name)) {
        childFolderMap.set(child.name, child.id);
      }
    }
    const ensureSub = async (name: string): Promise<string> => {
      const hit = childFolderMap.get(name);
      if (hit) return hit;
      const created = await this.driveJsonRequest<{ id: string }>(accessToken, `${this.apiBase}/files?fields=id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          mimeType: DRIVE_FOLDER_MIME,
          parents: [rootFolderId],
        }),
      });
      childFolderMap.set(name, created.id);
      return created.id;
    };

    await ensureSub('_inbox');
    await ensureSub('projects');
    const stagingId = await ensureSub('_staging');

    const totalBytes = about.storageQuota?.limit ? Number(about.storageQuota.limit) : undefined;
    const usedBytes = about.storageQuota?.usage ? Number(about.storageQuota.usage) : undefined;

    this.store.saveGDriveAuthState({
      accountEmail: about.user?.emailAddress,
      accountName: about.user?.displayName,
      rootFolderId,
      storageTotalBytes: Number.isFinite(totalBytes) ? totalBytes : undefined,
      storageUsedBytes: Number.isFinite(usedBytes) ? usedBytes : undefined,
    });

    return { rootFolderId, stagingFolderId: stagingId };
  }

  private async resolveVirtualDirId(
    accessToken: string,
    virtualPath: string,
    createMissing: boolean,
  ): Promise<{ folderId: string | null; rootFolderId: string }> {
    const safe = normalizeNasPath(virtualPath, true);
    let cfg = this.store.getGDriveStorageConfig();
    let rootFolderId = cfg.rootFolderId;
    if (!rootFolderId) {
      const init = await this.hydrateAccountAndSandbox(accessToken);
      rootFolderId = init.rootFolderId;
      cfg = this.store.getGDriveStorageConfig();
    }
    if (safe === '/') {
      return { folderId: rootFolderId, rootFolderId };
    }
    const parts = safe.split('/').filter(Boolean);
    let curId: string | null = rootFolderId;
    for (const part of parts) {
      curId = await this.findOrCreateChildFolder(accessToken, curId, part, createMissing);
      if (!curId) return { folderId: null, rootFolderId };
    }
    return { folderId: curId, rootFolderId };
  }

  private async listChildrenRaw(accessToken: string, parentId: string): Promise<DriveFileItem[]> {
    const out: DriveFileItem[] = [];
    let pageToken: string | undefined;
    do {
      const q = `'${escapeDriveQuery(parentId)}' in parents and trashed = false`;
      const url = `${this.apiBase}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum)&pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const res = await this.driveJsonRequest<{ nextPageToken?: string; files?: DriveFileItem[] }>(accessToken, url);
      if (res.files) out.push(...res.files);
      pageToken = res.nextPageToken;
    } while (pageToken && out.length < 2000);
    return out;
  }

  async listEntries(remotePath = '/'): Promise<{ path: string; entries: NasEntry[] }> {
    const safe = normalizeNasPath(remotePath, true);
    const accessToken = await this.getFreshAccessToken();
    const { folderId } = await this.resolveVirtualDirId(accessToken, safe, safe === '/');
    if (!folderId) {
      return { path: safe, entries: [] };
    }
    const items = await this.listChildrenRaw(accessToken, folderId);
    const base = safe === '/' ? '' : safe.replace(/\/+$/, '');
    const entries: NasEntry[] = items
      .filter((it) => {
        if (safe === '/') {
          return ALLOWED_NAS_ROOTS.includes(`/${it.name}` as (typeof ALLOWED_NAS_ROOTS)[number]);
        }
        return !it.name.endsWith('.part');
      })
      .map((it) => ({
        name: it.name,
        path: `${base}/${it.name}`,
        isDir: it.mimeType === DRIVE_FOLDER_MIME,
        size: it.size ? Number(it.size) || 0 : 0,
        mtime: it.modifiedTime ? it.modifiedTime.replace('T', ' ').slice(0, 16) : undefined,
      }));
    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    return { path: safe, entries };
  }

  async readManifest(remotePath: string): Promise<Record<string, unknown> | null> {
    try {
      const safe = normalizeNasPath(remotePath, false);
      const accessToken = await this.getFreshAccessToken();
      const { folderId } = await this.resolveVirtualDirId(accessToken, safe, false);
      if (!folderId) return null;
      const children = await this.listChildrenRaw(accessToken, folderId);
      const mf = children.find((c) => c.name === 'manifest.json' && c.mimeType !== DRIVE_FOLDER_MIME);
      if (!mf) return null;
      const fetchFn = this.getFetchFn();
      const resp = await fetchFn(`${this.apiBase}/files/${encodeURIComponent(mf.id)}?alt=media`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(20_000),
      });
      if (!resp.ok) return null;
      return (await resp.json()) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private async uploadLocalFileResumable(params: {
    accessToken: string;
    parentFolderId: string;
    fileName: string;
    localFilePath: string;
    existingFileId?: string;
    cancelSignal?: AbortSignal;
    onChunkBytes?: (delta: number) => void;
  }): Promise<{ fileId: string; bytes: number }> {
    const fetchFn = this.getFetchFn();
    const stat = fs.statSync(params.localFilePath);
    const totalSize = stat.size;

    const initUrl = params.existingFileId
      ? `${this.uploadBase}/files/${encodeURIComponent(params.existingFileId)}?uploadType=resumable`
      : `${this.uploadBase}/files?uploadType=resumable`;
    const initMethod = params.existingFileId ? 'PATCH' : 'POST';
    const metadata = params.existingFileId
      ? { name: params.fileName }
      : { name: params.fileName, parents: [params.parentFolderId] };

    let uploadUrl: string | null = null;
    const totalInitAttempts = Math.max(1, this.maxRetries + 1);
    for (let attempt = 0; attempt < totalInitAttempts; attempt++) {
      const initResp = await fetchFn(initUrl, {
        method: initMethod,
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Length': String(totalSize),
          'X-Upload-Content-Type': 'application/octet-stream',
        },
        body: JSON.stringify(metadata),
        signal: params.cancelSignal ?? AbortSignal.timeout(30_000),
      });
      if (initResp.ok) {
        uploadUrl = initResp.headers.get('location');
        break;
      }
      const txt = await initResp.text().catch(() => '');
      const err = new Error(`初始化 Google Drive 上传失败：${formatDriveErrorDetail(initResp.status, txt)}`);
      if (!isRetryableDriveError(initResp.status, txt) || attempt + 1 >= totalInitAttempts) {
        throw err;
      }
      const waitMs = Math.min(8_000, this.retryBaseDelayMs * 2 ** attempt);
      await sleepWithSignal(waitMs, params.cancelSignal);
    }
    if (!uploadUrl) {
      throw new Error('Google Drive 未返回 resumable upload URL');
    }

    if (totalSize === 0) {
      const emptyResp = await fetchFn(uploadUrl, {
        method: 'PUT',
        redirect: 'manual',
        headers: {
          'Content-Length': '0',
          'Content-Type': 'application/octet-stream',
        },
        body: Buffer.alloc(0),
        signal: params.cancelSignal ?? AbortSignal.timeout(30_000),
      });
      if (!emptyResp.ok) {
        throw new Error(`上传空文件失败（HTTP ${emptyResp.status}）`);
      }
      const data = (await emptyResp.json()) as { id: string };
      return { fileId: data.id, bytes: 0 };
    }

    const fd = fs.openSync(params.localFilePath, 'r');
    try {
      let offset = 0;
      while (offset < totalSize) {
        if (params.cancelSignal?.aborted) {
          throw new Error('已取消');
        }
        const chunkLen = Math.min(CHUNK_SIZE_BYTES, totalSize - offset);
        const buf = Buffer.allocUnsafe(chunkLen);
        const bytesRead = fs.readSync(fd, buf, 0, chunkLen, offset);
        const slice = bytesRead === chunkLen ? buf : buf.subarray(0, bytesRead);
        const endByte = offset + bytesRead - 1;

        let lastErr: Error | null = null;
        let completedId: string | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const resp = await fetchFn(uploadUrl, {
              method: 'PUT',
              redirect: 'manual',
              headers: {
                'Content-Length': String(slice.length),
                'Content-Range': `bytes ${offset}-${endByte}/${totalSize}`,
                'Content-Type': 'application/octet-stream',
              },
              body: slice,
              signal: params.cancelSignal ?? AbortSignal.timeout(180_000),
            });
            if (resp.status === 200 || resp.status === 201) {
              const data = (await resp.json()) as { id: string };
              completedId = data.id;
              lastErr = null;
              break;
            }
            if (resp.status === 308) {
              lastErr = null;
              break;
            }
            const txt = await resp.text().catch(() => '');
            lastErr = new Error(`分块上传返回 ${formatDriveErrorDetail(resp.status, txt)}`);
            if (!isRetryableDriveError(resp.status, txt)) {
              throw lastErr;
            }
          } catch (err) {
            if (params.cancelSignal?.aborted) throw err;
            lastErr = err instanceof Error ? err : new Error(String(err));
          }
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
        if (lastErr) throw lastErr;
        offset += bytesRead;
        params.onChunkBytes?.(bytesRead);
        if (completedId) {
          return { fileId: completedId, bytes: totalSize };
        }
      }
      throw new Error('上传循环结束但未收到完成响应');
    } finally {
      fs.closeSync(fd);
    }
  }

  private async downloadFileToDisk(
    accessToken: string,
    fileId: string,
    destFilePath: string,
    cancelSignal?: AbortSignal,
  ): Promise<number> {
    fs.mkdirSync(path.dirname(destFilePath), { recursive: true });
    const fetchFn = this.getFetchFn();
    const totalAttempts = Math.max(1, this.maxRetries + 1);
    let resp: Response | null = null;
    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      const r = await fetchFn(`${this.apiBase}/files/${encodeURIComponent(fileId)}?alt=media`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: cancelSignal ?? AbortSignal.timeout(300_000),
      });
      if (r.ok) {
        resp = r;
        break;
      }
      const txt = await r.text().catch(() => '');
      const err = new Error(`下载失败：${formatDriveErrorDetail(r.status, txt)}`);
      if (!isRetryableDriveError(r.status, txt) || attempt + 1 >= totalAttempts) {
        throw err;
      }
      const waitMs = Math.min(8_000, this.retryBaseDelayMs * 2 ** attempt);
      await sleepWithSignal(waitMs, cancelSignal);
    }
    if (!resp) {
      throw new Error('下载失败');
    }
    const partPath = `${destFilePath}.part`;
    const buf = Buffer.from(await resp.arrayBuffer());
    fs.writeFileSync(partPath, buf);
    fs.renameSync(partPath, destFilePath);
    return buf.length;
  }

  async testConnection(nodeId = 'local'): Promise<NasTestResult> {
    const checkedAt = new Date().toISOString();
    const cfg = this.store.getGDriveStorageConfig();

    if (nodeId !== 'local') {
      const node = this.store.getComputeNode(nodeId);
      if (!node) {
        return { ok: false, nodeId, nodeName: nodeId, detail: `未找到算力节点 ${nodeId}`, checkedAt };
      }
      try {
        const accessToken = await this.getFreshAccessToken();
        const { rootFolderId, stagingFolderId } = await this.hydrateAccountAndSandbox(accessToken);
        const res = await this.compute.requestNode<{
          ok: boolean;
          latencyMs?: number;
          uploadMBps?: number;
          directories?: string[];
          detail: string;
        }>(
          nodeId,
          'POST',
          '/gdrive/test',
          {
            accessToken,
            rootFolderId,
            stagingFolderId,
            proxyUrl: cfg.nodeProxyUrls[nodeId] || undefined,
          },
          45_000,
        );
        if (res.data.ok && this.authState.status === 'error') {
          this.authState = { status: 'idle' };
        }
        return {
          ok: Boolean(res.data.ok),
          nodeId: node.id,
          nodeName: node.name,
          latencyMs: res.data.latencyMs,
          uploadMBps: res.data.uploadMBps,
          directories: res.data.directories,
          detail: res.data.detail,
          checkedAt,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const hint = /not found|HTTP 404/i.test(msg)
          ? `算力机「${node.name}」的 Agent 版本较旧，请先点击「一键热升级 Agent」升至 v1.7.0 后再测 Google Drive 中转。`
          : msg;
        return { ok: false, nodeId: node.id, nodeName: node.name, detail: hint, checkedAt };
      }
    }

    const t0 = Date.now();
    try {
      const accessToken = await this.getFreshAccessToken();
      const { stagingFolderId } = await this.hydrateAccountAndSandbox(accessToken);
      const latencyMs = Math.max(1, Date.now() - t0);

      // Measure real 4 MB upload + cleanup in /_staging (256 KB was dominated by TLS/init RTT)
      const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-gdrive-probe-'));
      let uploadMBps = 0;
      try {
        const probeSizeMb = 4;
        const probeFile = path.join(probeDir, 'probe.bin');
        fs.writeFileSync(probeFile, randomBytes(probeSizeMb * 1024 * 1024));
        const up0 = Date.now();
        const { fileId } = await this.uploadLocalFileResumable({
          accessToken,
          parentFolderId: stagingFolderId,
          fileName: `.theteam_probe_${Date.now()}.bin`,
          localFilePath: probeFile,
        });
        const upSec = Math.max(0.05, (Date.now() - up0) / 1000);
        uploadMBps = Math.round((probeSizeMb / upSec) * 100) / 100;
        await this.driveJsonRequest(accessToken, `${this.apiBase}/files/${encodeURIComponent(fileId)}`, {
          method: 'DELETE',
        }).catch(() => {});
      } finally {
        fs.rmSync(probeDir, { recursive: true, force: true });
      }

      if (this.authState.status === 'error') {
        this.authState = { status: 'idle' };
      }

      const freshCfg = this.store.getGDriveStorageConfig();
      const freeBytes =
        freshCfg.storageTotalBytes !== undefined && freshCfg.storageUsedBytes !== undefined
          ? Math.max(0, freshCfg.storageTotalBytes - freshCfg.storageUsedBytes)
          : undefined;
      return {
        ok: true,
        nodeId: 'local',
        nodeName: '本机设备',
        latencyMs,
        uploadMBps,
        directories: [...ALLOWED_NAS_ROOTS],
        detail: `Google Drive 连通正常（${freshCfg.accountEmail || '已登录'} · /${freshCfg.rootFolderName}${freeBytes !== undefined ? ` · 剩余 ${formatBytesHuman(freeBytes)}` : ''} · 实测上传 ${uploadMBps} MB/s）`,
        checkedAt,
      };
    } catch (err) {
      return {
        ok: false,
        nodeId: 'local',
        nodeName: '本机设备',
        detail: `Google Drive 连接失败：${formatNetworkError(err)}`,
        checkedAt,
      };
    }
  }

  async pushToGDrive(input: NasPushInput): Promise<NasTransferResult> {
    const cfg = this.store.getGDriveStorageConfig();
    const nodeId = input.nodeId || 'local';
    const waitSeconds =
      typeof input.waitSeconds === 'number' && Number.isFinite(input.waitSeconds)
        ? Math.max(0, Math.min(300, input.waitSeconds))
        : 55;
    const skipExisting = input.skipExisting !== false;

    const accessToken = await this.getFreshAccessToken();
    const { rootFolderId } = await this.hydrateAccountAndSandbox(accessToken);

    if (nodeId !== 'local') {
      const node = this.store.getComputeNode(nodeId);
      if (!node) {
        throw new Error(`未找到远程算力节点：${nodeId}`);
      }
      const remoteDir = input.remoteDir
        ? normalizeNasPath(input.remoteDir, false)
        : buildNasArchiveDir({
            projectName: input.projectName,
            memberSlug: input.memberSlug || cfg.defaultMemberSlug,
            label: input.label || input.jobId || 'job',
            nodeName: node.name,
          });
      try {
        const res = await this.compute.requestNode<Omit<NasTransferResult, 'nodeId' | 'nodeName'>>(
          nodeId,
          'POST',
          '/gdrive/push-async',
          {
            accessToken,
            rootFolderId,
            proxyUrl: cfg.nodeProxyUrls[nodeId] || undefined,
            jobId: input.jobId,
            paths: input.paths,
            remoteDir,
            minFileSizeMb: input.minFileSizeMb ?? 0,
            skipExisting,
            waitSeconds,
            projectName: input.projectName || 'general',
            memberSlug: sanitizeNasSlug(input.memberSlug || cfg.defaultMemberSlug, 'user', 24),
            nodeName: node.name,
            label: input.label || input.jobId || 'job',
          },
          Math.max(120_000, (waitSeconds + 30) * 1000),
        );
        return {
          ...res.data,
          nodeId: node.id,
          nodeName: node.name,
          storageBackend: 'gdrive',
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not found|HTTP 404/i.test(msg)) {
          throw new Error(
            `算力机「${node.name}」的 Agent 版本较旧，请先点击「一键热升级 Agent」升至 v1.7.0 后再推送到 Google Drive。`,
          );
        }
        throw err;
      }
    }

    // Local PC push to Google Drive with background handoff
    const remoteDir = input.remoteDir
      ? normalizeNasPath(input.remoteDir, false)
      : buildNasArchiveDir({
          projectName: input.projectName,
          memberSlug: input.memberSlug || cfg.defaultMemberSlug,
          label: input.label || 'local',
          nodeName: 'local',
        });

    const minBytes = Math.max(0, Number(input.minFileSizeMb ?? 0)) * 1024 * 1024;
    const filesToSend: Array<{ absPath: string; relPath: string; size: number }> = [];
    const baseDir = input.localDir ? path.resolve(input.localDir) : '';

    const collectPath = (targetPath: string, relBase: string) => {
      if (!fs.existsSync(targetPath)) return;
      const st = fs.statSync(targetPath);
      if (st.isFile()) {
        if (st.size >= minBytes) {
          filesToSend.push({
            absPath: targetPath,
            relPath: relBase.replace(/\\/g, '/').replace(/^\/+/, ''),
            size: st.size,
          });
        }
        return;
      }
      if (st.isDirectory()) {
        for (const ent of fs.readdirSync(targetPath, { withFileTypes: true })) {
          if (SKIP_DIRS.has(ent.name)) continue;
          collectPath(path.join(targetPath, ent.name), relBase ? `${relBase}/${ent.name}` : ent.name);
        }
      }
    };

    if (input.paths && input.paths.length > 0) {
      for (const p of input.paths) {
        const abs = path.isAbsolute(p) ? path.resolve(p) : baseDir ? path.resolve(baseDir, p) : path.resolve(p);
        const rel = baseDir && abs.startsWith(baseDir) ? path.relative(baseDir, abs) : path.basename(abs);
        collectPath(abs, rel);
      }
    } else if (baseDir) {
      collectPath(baseDir, '');
    }

    if (filesToSend.length === 0) {
      return {
        ok: false,
        direction: 'push',
        nodeId: 'local',
        nodeName: '本机设备',
        remoteNasDir: remoteDir,
        storageBackend: 'gdrive',
        transferredFiles: [],
        failedFiles: [],
        totalBytes: 0,
        durationMs: 0,
        speedMBps: 0,
        error: '没有找到可上传到 Google Drive 的匹配文件。',
      };
    }

    const totalPlannedBytes = filesToSend.reduce((s, f) => s + f.size, 0);
    const transferJobId = `gdrive-${randomBytes(5).toString('hex')}`;
    const cancelCtrl = new AbortController();
    const { logPath } = this.compute.createManagedLocalJob(
      {
        id: transferJobId,
        label: `Drive 推送 · ${input.label || path.basename(remoteDir)}`,
        command: `[GDrive push] ${filesToSend.length} files (${(totalPlannedBytes / (1024 * 1024)).toFixed(1)} MB) -> ${remoteDir}`,
        cwd: baseDir || path.dirname(filesToSend[0].absPath),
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
    const runTransferPromise = (async (): Promise<NasTransferResult> => {
      const transferredFiles: NasTransferFileRecord[] = [];
      const skippedFiles: NasTransferFileRecord[] = [];
      const failedFiles: Array<{ relPath: string; error: string }> = [];
      let uploadedBytes = 0;

      try {
        appendLog(`开始推送 ${filesToSend.length} 个文件（共 ${(totalPlannedBytes / (1024 * 1024)).toFixed(1)} MB）至 Google Drive: ${remoteDir}`);
        let token = await this.getFreshAccessToken();
        const { folderId: destRootId } = await this.resolveVirtualDirId(token, remoteDir, true);
        if (!destRootId) throw new Error(`无法创建目标目录 ${remoteDir}`);

        const dirIdCache = new Map<string, string>([['', destRootId]]);
        const dirChildrenCache = new Map<string, Map<string, DriveFileItem>>();

        const ensureRelDirId = async (relDir: string): Promise<string> => {
          const clean = relDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
          if (dirIdCache.has(clean)) return dirIdCache.get(clean)!;
          const parts = clean.split('/').filter(Boolean);
          let curKey = '';
          let curId = destRootId;
          for (const part of parts) {
            curKey = curKey ? `${curKey}/${part}` : part;
            const cached = dirIdCache.get(curKey);
            if (cached) {
              curId = cached;
            } else {
              curId = (await this.findOrCreateChildFolder(token, curId, part, true))!;
              dirIdCache.set(curKey, curId);
            }
          }
          return curId;
        };

        const getChildrenMap = async (folderId: string): Promise<Map<string, DriveFileItem>> => {
          if (dirChildrenCache.has(folderId)) return dirChildrenCache.get(folderId)!;
          const list = await this.listChildrenRaw(token, folderId);
          const map = new Map<string, DriveFileItem>();
          for (const item of list) {
            if (item.mimeType !== DRIVE_FOLDER_MIME) map.set(item.name, item);
          }
          dirChildrenCache.set(folderId, map);
          return map;
        };

        for (let idx = 0; idx < filesToSend.length; idx++) {
          if (cancelCtrl.signal.aborted) {
            failedFiles.push({ relPath: filesToSend[idx].relPath, error: '已取消' });
            break;
          }
          token = await this.getFreshAccessToken();
          const f = filesToSend[idx];
          const relDir = path.posix.dirname(f.relPath) === '.' ? '' : path.posix.dirname(f.relPath);
          const fileName = path.posix.basename(f.relPath);

          try {
            const parentId = await ensureRelDirId(relDir);
            const siblings = await getChildrenMap(parentId);
            const existing = siblings.get(fileName);
            if (skipExisting && existing && Number(existing.size ?? -1) === f.size) {
              skippedFiles.push({ relPath: f.relPath, size: f.size });
              appendLog(`[${idx + 1}/${filesToSend.length}] 跳过已存在（大小一致）：${f.relPath}`);
              continue;
            }
            const fStart = Date.now();
            appendLog(`[${idx + 1}/${filesToSend.length}] 上传中：${f.relPath} (${(f.size / (1024 * 1024)).toFixed(1)} MB)`);
            const { fileId } = await this.uploadLocalFileResumable({
              accessToken: token,
              parentFolderId: parentId,
              fileName,
              localFilePath: f.absPath,
              existingFileId: existing?.id,
              cancelSignal: cancelCtrl.signal,
            });
            siblings.set(fileName, { id: fileId, name: fileName, mimeType: 'application/octet-stream', size: String(f.size) });
            const sha256 = f.size <= 50 * 1024 * 1024 ? await computeFileSha256(f.absPath).catch(() => undefined) : undefined;
            transferredFiles.push({ relPath: f.relPath, size: f.size, ...(sha256 ? { sha256 } : {}) });
            uploadedBytes += f.size;
            const sec = Math.max(0.05, (Date.now() - fStart) / 1000);
            appendLog(`[${idx + 1}/${filesToSend.length}] 完成：${f.relPath} (${((f.size / (1024 * 1024)) / sec).toFixed(2)} MB/s)`);
          } catch (err) {
            const msg = formatNetworkError(err);
            failedFiles.push({ relPath: f.relPath, error: msg });
            appendLog(`[${idx + 1}/${filesToSend.length}] 失败：${f.relPath} — ${msg}`);
          }
        }

        // Upload manifest.json when at least one file succeeded or skipped
        let manifestPath: string | undefined;
        if (!cancelCtrl.signal.aborted && (transferredFiles.length > 0 || skippedFiles.length > 0)) {
          const tmpMfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-gdrive-mf-'));
          try {
            const mfFile = path.join(tmpMfDir, 'manifest.json');
            const manifestObj = {
              schemaVersion: 1,
              storageBackend: 'gdrive',
              createdAt: new Date().toISOString(),
              nodeId: 'local',
              nodeName: '本机设备',
              projectName: input.projectName || 'general',
              label: input.label || 'local',
              remoteNasDir: remoteDir,
              totalFiles: transferredFiles.length + skippedFiles.length,
              uploadedFiles: transferredFiles.length,
              skippedFiles: skippedFiles.length,
              totalBytes: transferredFiles.reduce((s, x) => s + x.size, 0) + skippedFiles.reduce((s, x) => s + x.size, 0),
              files: [...transferredFiles, ...skippedFiles],
            };
            fs.writeFileSync(mfFile, JSON.stringify(manifestObj, null, 2), 'utf8');
            const siblings = await getChildrenMap(destRootId);
            await this.uploadLocalFileResumable({
              accessToken: token,
              parentFolderId: destRootId,
              fileName: 'manifest.json',
              localFilePath: mfFile,
              existingFileId: siblings.get('manifest.json')?.id,
            });
            manifestPath = `${remoteDir}/manifest.json`;
          } catch {
            // non-fatal manifest error
          } finally {
            fs.rmSync(tmpMfDir, { recursive: true, force: true });
          }
        }

        const durationMs = Math.max(1, Date.now() - t0);
        const speedMBps = Math.round(((uploadedBytes / (1024 * 1024)) / Math.max(0.05, durationMs / 1000)) * 100) / 100;
        const ok = !cancelCtrl.signal.aborted && failedFiles.length === 0;
        appendLog(
          ok
            ? `[GDRIVE DONE] 全部完成：上传 ${transferredFiles.length} 个、跳过 ${skippedFiles.length} 个（${speedMBps} MB/s）-> ${remoteDir}`
            : `[GDRIVE END] 已结束：上传 ${transferredFiles.length}、跳过 ${skippedFiles.length}、失败 ${failedFiles.length}`,
        );
        this.compute.finishManagedLocalJob(
          transferJobId,
          cancelCtrl.signal.aborted ? 'killed' : ok ? 'completed' : 'failed',
          cancelCtrl.signal.aborted ? 137 : ok ? 0 : 1,
        );
        return {
          ok,
          direction: 'push',
          nodeId: 'local',
          nodeName: '本机设备',
          remoteNasDir: remoteDir,
          storageBackend: 'gdrive',
          transferJobId,
          background: false,
          transferredFiles,
          skippedFiles,
          failedFiles,
          totalBytes: uploadedBytes,
          durationMs,
          speedMBps,
          manifestPath,
          progress: {
            completedFiles: transferredFiles.length,
            skippedFiles: skippedFiles.length,
            totalFiles: filesToSend.length,
            transferredBytes: uploadedBytes,
            totalBytes: totalPlannedBytes,
          },
          ...(failedFiles.length > 0 ? { error: failedFiles[0].error } : {}),
        };
      } catch (err) {
        const msg = formatNetworkError(err);
        appendLog(`[GDRIVE ERROR] ${msg}`);
        this.compute.finishManagedLocalJob(transferJobId, 'failed', 1);
        return {
          ok: false,
          direction: 'push',
          nodeId: 'local',
          nodeName: '本机设备',
          remoteNasDir: remoteDir,
          storageBackend: 'gdrive',
          transferJobId,
          transferredFiles,
          skippedFiles,
          failedFiles: [...failedFiles, { relPath: remoteDir, error: msg }],
          totalBytes: uploadedBytes,
          durationMs: Math.max(1, Date.now() - t0),
          speedMBps: 0,
          error: msg,
        };
      }
    })();

    runTransferPromise.catch(() => {});

    if (waitSeconds <= 0) {
      return {
        ok: true,
        direction: 'push',
        nodeId: 'local',
        nodeName: '本机设备',
        remoteNasDir: remoteDir,
        storageBackend: 'gdrive',
        transferJobId,
        background: true,
        transferredFiles: [],
        failedFiles: [],
        totalBytes: 0,
        durationMs: Math.max(1, Date.now() - t0),
        speedMBps: 0,
        progress: {
          completedFiles: 0,
          skippedFiles: 0,
          totalFiles: filesToSend.length,
          transferredBytes: 0,
          totalBytes: totalPlannedBytes,
        },
      };
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const raced = await Promise.race([
      runTransferPromise.then((res) => ({ done: true as const, res })),
      new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), Math.round(waitSeconds * 1000));
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (raced.done) return raced.res;

    return {
      ok: true,
      direction: 'push',
      nodeId: 'local',
      nodeName: '本机设备',
      remoteNasDir: remoteDir,
      storageBackend: 'gdrive',
      transferJobId,
      background: true,
      transferredFiles: [],
      failedFiles: [],
      totalBytes: 0,
      durationMs: Math.max(1, Date.now() - t0),
      speedMBps: 0,
      progress: {
        completedFiles: 0,
        skippedFiles: 0,
        totalFiles: filesToSend.length,
        transferredBytes: 0,
        totalBytes: totalPlannedBytes,
      },
    };
  }

  async pullFromGDrive(input: NasPullInput): Promise<NasTransferResult> {
    const cfg = this.store.getGDriveStorageConfig();
    const safeRemote = normalizeNasPath(input.remotePath, false);
    const nodeId = input.nodeId || 'local';
    const waitSeconds =
      typeof input.waitSeconds === 'number' && Number.isFinite(input.waitSeconds)
        ? Math.max(0, Math.min(300, input.waitSeconds))
        : 55;

    const accessToken = await this.getFreshAccessToken();
    const { rootFolderId } = await this.hydrateAccountAndSandbox(accessToken);

    if (nodeId !== 'local') {
      const node = this.store.getComputeNode(nodeId);
      if (!node) {
        throw new Error(`未找到远程算力节点：${nodeId}`);
      }
      try {
        const res = await this.compute.requestNode<Omit<NasTransferResult, 'nodeId' | 'nodeName'>>(
          nodeId,
          'POST',
          '/gdrive/pull-async',
          {
            accessToken,
            rootFolderId,
            proxyUrl: cfg.nodeProxyUrls[nodeId] || undefined,
            remotePath: safeRemote,
            destSubdir: input.destDir?.trim() || 'datasets/from-gdrive',
            waitSeconds,
          },
          Math.max(120_000, (waitSeconds + 30) * 1000),
        );
        return {
          ...res.data,
          nodeId: node.id,
          nodeName: node.name,
          storageBackend: 'gdrive',
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not found|HTTP 404/i.test(msg)) {
          throw new Error(
            `算力机「${node.name}」的 Agent 版本较旧，请先点击「一键热升级 Agent」升至 v1.7.0 后再从 Google Drive 拉取。`,
          );
        }
        throw err;
      }
    }

    // Local PC background-capable pull from Google Drive
    const destDir = input.destDir?.trim()
      ? path.resolve(input.destDir.trim())
      : path.join(os.homedir(), 'Downloads', 'TheTeam-GDrive');
    fs.mkdirSync(destDir, { recursive: true });

    const transferJobId = `gdrive-${randomBytes(5).toString('hex')}`;
    const cancelCtrl = new AbortController();
    const leaf = safeRemote.split('/').filter(Boolean).pop() || 'data';
    const { logPath } = this.compute.createManagedLocalJob(
      {
        id: transferJobId,
        label: `Drive 拉取 · ${leaf}`,
        command: `[GDrive pull] ${safeRemote} -> ${destDir}`,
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
      const transferredFiles: NasTransferFileRecord[] = [];
      const skippedFiles: NasTransferFileRecord[] = [];
      const failedFiles: Array<{ relPath: string; error: string }> = [];
      let totalBytes = 0;
      try {
        let token = await this.getFreshAccessToken();
        appendLog(`开始从 Google Drive 拉取：${safeRemote} -> ${destDir}`);

        const parts = safeRemote.split('/').filter(Boolean);
        const parentPath = parts.length > 1 ? `/${parts.slice(0, -1).join('/')}` : '/';
        const targetName = parts[parts.length - 1];
        const { folderId: parentId } = await this.resolveVirtualDirId(token, parentPath, false);
        if (!parentId) throw new Error(`Google Drive 中不存在目录：${parentPath}`);
        const siblings = await this.listChildrenRaw(token, parentId);
        const targetItem = siblings.find((it) => it.name === targetName);
        if (!targetItem) throw new Error(`Google Drive 中未找到路径：${safeRemote}`);

        const walkDownload = async (item: DriveFileItem, localRel: string) => {
          if (cancelCtrl.signal.aborted) throw new Error('已取消');
          token = await this.getFreshAccessToken();
          if (item.mimeType === DRIVE_FOLDER_MIME) {
            const subDir = path.join(destDir, localRel);
            fs.mkdirSync(subDir, { recursive: true });
            const kids = await this.listChildrenRaw(token, item.id);
            for (const kid of kids) {
              await walkDownload(kid, path.join(localRel, kid.name));
            }
            return;
          }
          const destFile = path.join(destDir, localRel);
          const expectedSize = item.size ? Number(item.size) : -1;
          if (expectedSize >= 0 && fs.existsSync(destFile) && fs.statSync(destFile).size === expectedSize) {
            skippedFiles.push({ relPath: localRel.replace(/\\/g, '/'), size: expectedSize });
            appendLog(`跳过已存在（大小一致）：${localRel}`);
            return;
          }
          appendLog(`下载中：${localRel}`);
          const bytes = await this.downloadFileToDisk(token, item.id, destFile, cancelCtrl.signal);
          totalBytes += bytes;
          transferredFiles.push({ relPath: localRel.replace(/\\/g, '/'), size: bytes });
        };

        await walkDownload(targetItem, targetItem.name);

        const durationMs = Math.max(1, Date.now() - t0);
        const speedMBps = Math.round(((totalBytes / (1024 * 1024)) / Math.max(0.05, durationMs / 1000)) * 100) / 100;
        appendLog(`[GDRIVE DONE] 拉取完成：下载 ${transferredFiles.length} 个、跳过 ${skippedFiles.length} 个（${speedMBps} MB/s）-> ${destDir}`);
        this.compute.finishManagedLocalJob(transferJobId, 'completed', 0);
        return {
          ok: true,
          direction: 'pull',
          nodeId: 'local',
          nodeName: '本机设备',
          remoteNasDir: safeRemote,
          localTargetDir: destDir,
          storageBackend: 'gdrive',
          transferJobId,
          background: false,
          transferredFiles: transferredFiles.slice(0, 500),
          skippedFiles: skippedFiles.slice(0, 500),
          failedFiles,
          totalBytes,
          durationMs,
          speedMBps,
        };
      } catch (err) {
        const msg = formatNetworkError(err);
        appendLog(`[GDRIVE ERROR] ${msg}`);
        this.compute.finishManagedLocalJob(
          transferJobId,
          cancelCtrl.signal.aborted ? 'killed' : 'failed',
          cancelCtrl.signal.aborted ? 137 : 1,
        );
        return {
          ok: false,
          direction: 'pull',
          nodeId: 'local',
          nodeName: '本机设备',
          remoteNasDir: safeRemote,
          localTargetDir: destDir,
          storageBackend: 'gdrive',
          transferJobId,
          transferredFiles,
          skippedFiles,
          failedFiles: [{ relPath: safeRemote, error: msg }],
          totalBytes,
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
        storageBackend: 'gdrive',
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
    if (raced.done) return raced.res;

    return {
      ok: true,
      direction: 'pull',
      nodeId: 'local',
      nodeName: '本机设备',
      remoteNasDir: safeRemote,
      localTargetDir: destDir,
      storageBackend: 'gdrive',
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
