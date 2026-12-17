import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import type {
  ConnectorAuthMode,
  ConnectorCallResult,
  ConnectorId,
  ConnectorOAuthStartResult,
  ConnectorStatusItem,
  ConnectorTestResult,
  ConnectorToolSummary,
  ProviderId,
} from '@theteam/shared';
import { formatNetworkError, proxyAwareFetch } from '../net/proxy-fetch.js';
import type { HarnessStore } from '../storage/workspace-store.js';

const execFileAsync = promisify(execFile);

export interface ConnectorCatalogSpec {
  id: ConnectorId;
  name: string;
  tagline: string;
  description: string;
  category: 'code' | 'cloud' | 'docs' | 'productivity';
  mcpUrl: string;
  oauthMetadataUrl?: string;
  oauthScopes?: string[];
  docsUrl: string;
  tokenCreateUrl: string;
  tokenPlaceholder: string;
  accentColor: string;
  supportedAuthModes: ConnectorAuthMode[];
  triggerHints: string;
}

export const CONNECTOR_CATALOG: ConnectorCatalogSpec[] = [
  {
    id: 'github',
    name: 'GitHub',
    tagline: '代码仓库 · PR / Issue · Actions · Release',
    description:
      '接入 GitHub 官方远程 MCP，让 Claude / Gemini / Codex 直接查仓库代码、创建或审阅 PR、排查 GitHub Actions 日志、管理 Issue 与 Release。支持一键复用本机已登录的 gh 账号，零配置秒通。',
    category: 'code',
    mcpUrl: 'https://api.githubcopilot.com/mcp/',
    docsUrl: 'https://github.com/github/github-mcp-server',
    tokenCreateUrl:
      'https://github.com/settings/tokens/new?scopes=repo,read:org,workflow&description=The+Team+Connector',
    tokenPlaceholder: '粘贴 GitHub Personal Access Token (ghp_... / github_pat_...)',
    accentColor: '#58A6FF',
    supportedAuthModes: ['local-cli', 'token'],
    triggerHints: 'GitHub 仓库、PR、Issue、Actions CI 报错、Release 或跨仓库代码检索',
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    tagline: '域名 DNS · Pages 官网部署 · Workers · Tunnel',
    description:
      '接入 Cloudflare 官方远程 MCP（支持浏览器 OAuth 2.1 一键授权），直接查询与配置域名 DNS、Pages 静态站点部署、Workers、R2/D1 与远程访问 Tunnel，免去手动截后台图。',
    category: 'cloud',
    mcpUrl: 'https://mcp.cloudflare.com/mcp',
    oauthMetadataUrl: 'https://mcp.cloudflare.com/.well-known/oauth-authorization-server',
    oauthScopes: [
      'offline_access',
      'user:read',
      'account:read',
      'zone.read',
      'zone.write',
      'dns.read',
      'dns.write',
      'page.read',
      'page.write',
      'pages.metadata_read',
      'argotunnel.read',
      'argotunnel.write',
      'workers-scripts.read',
      'workers-scripts.write',
      'workers-routes.read',
      'workers-routes.write',
      'workers-kv-storage.read',
      'workers-kv-storage.write',
      'workers-r2.read',
      'workers-r2.write',
      'd1.read',
      'd1.write',
      'logs.read',
      'analytics.read',
    ],
    docsUrl: 'https://developers.cloudflare.com/agents/model-context-protocol/',
    tokenCreateUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    tokenPlaceholder: '粘贴 Cloudflare API Token（或直接点击上方浏览器一键 OAuth 授权）',
    accentColor: '#F6821F',
    supportedAuthModes: ['oauth2', 'token'],
    triggerHints: 'Cloudflare 域名 DNS、Pages 网站部署、Workers、R2、D1 或 Tunnel 隧道配置',
  },
];

const CATALOG_BY_ID = new Map<ConnectorId, ConnectorCatalogSpec>(
  CONNECTOR_CATALOG.map((spec) => [spec.id, spec]),
);

export function isConnectorId(raw: string): raw is ConnectorId {
  return CATALOG_BY_ID.has(raw as ConnectorId);
}

interface PendingOAuthSession {
  connectorId: ConnectorId;
  state: string;
  codeVerifier: string;
  redirectUri: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  authUrl: string;
  startedAt: string;
  expiresAtMs: number;
}

interface OAuthMetadataDoc {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
}

interface CachedMcpSession {
  sessionId: string | null;
  tools?: ConnectorToolSummary[];
  toolsCachedAt?: number;
}

/**
 * Parses a Streamable HTTP MCP response body, handling BOTH plain JSON (`application/json`)
 * and Server-Sent Events (`text/event-stream` lines like `event: message\ndata: {...}` used by GitHub MCP).
 */
export function parseMcpHttpPayload(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  const dataLines: string[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (payload && payload !== '[DONE]') {
        dataLines.push(payload);
      }
    }
  }
  // Prefer the last valid JSON-RPC response frame in an SSE stream
  for (let i = dataLines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(dataLines[i]) as Record<string, unknown>;
    } catch {
      // continue scanning earlier frames
    }
  }
  throw new Error(`无法解析远程 MCP 响应：${trimmed.slice(0, 180)}`);
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = base64UrlEncode(randomBytes(32));
  const codeChallenge = base64UrlEncode(createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

export interface ConnectorManagerOptions {
  /** Optional catalog URL overrides for unit tests against a local mock HTTP server. */
  specOverrides?: Partial<Record<ConnectorId, Partial<ConnectorCatalogSpec>>>;
  /** Optional custom fetch implementation for tests. */
  fetchImpl?: typeof fetch;
}

/**
 * Manages Official Connectors (GitHub, Cloudflare, and future catalog entries):
 * - Encrypted OAuth 2.1 (PKCE + RFC 7591 Dynamic Client Registration + refresh) & PAT / local `gh` CLI credentials
 * - Authenticated Streamable-HTTP MCP client shared uniformly across Claude (VPS), Gemini, and Codex
 * - Lightweight `<connectors_capabilities>` prompt & inline `connector-card` recommendation bridge
 */
export class ConnectorManager {
  private readonly pendingOAuth = new Map<string, PendingOAuthSession>();
  private readonly mcpSessions = new Map<ConnectorId, CachedMcpSession>();
  private ghCliCache: { ts: number; available: boolean; account?: string } | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly specOverrides: Partial<Record<ConnectorId, Partial<ConnectorCatalogSpec>>>;

  constructor(
    private readonly store: HarnessStore,
    opts?: ConnectorManagerOptions,
  ) {
    this.fetchFn = opts?.fetchImpl ?? proxyAwareFetch;
    this.specOverrides = opts?.specOverrides ?? {};
  }

  /**
   * Executes a fetch with automatic retry on transient socket/TLS resets (e.g. VPN flicker
   * or campus firewall RST) so one-time OAuth codes & MCP requests don't fail on a single hiccup.
   */
  private async fetchWithRetry(
    url: string,
    init?: RequestInit,
    maxAttempts = 3,
  ): Promise<Response> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.fetchFn(url, init);
      } catch (err) {
        lastErr = err;
        if (init?.signal?.aborted || attempt >= maxAttempts) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 350 * attempt));
      }
    }
    throw lastErr;
  }

  private getSpec(id: ConnectorId): ConnectorCatalogSpec {
    const base = CATALOG_BY_ID.get(id);
    if (!base) throw new Error(`未知的连接器：${id}`);
    const ov = this.specOverrides[id];
    return ov ? { ...base, ...ov } : base;
  }

  private pruneExpiredOAuth(): void {
    const now = Date.now();
    for (const [state, sess] of this.pendingOAuth.entries()) {
      if (sess.expiresAtMs <= now) {
        this.pendingOAuth.delete(state);
      }
    }
  }

  private findPendingOAuthByConnector(id: ConnectorId): PendingOAuthSession | null {
    this.pruneExpiredOAuth();
    for (const sess of this.pendingOAuth.values()) {
      if (sess.connectorId === id) return sess;
    }
    return null;
  }

  async detectLocalGhCli(force = false): Promise<{ available: boolean; account?: string; token?: string }> {
    if (!force && this.ghCliCache && Date.now() - this.ghCliCache.ts < 60_000) {
      return { available: this.ghCliCache.available, account: this.ghCliCache.account };
    }
    try {
      const { stdout: tokenOut } = await execFileAsync('gh', ['auth', 'token'], {
        timeout: 5_000,
        windowsHide: true,
      });
      const token = tokenOut.trim();
      if (!token) {
        this.ghCliCache = { ts: Date.now(), available: false };
        return { available: false };
      }
      let account: string | undefined;
      try {
        const { stdout: userOut } = await execFileAsync('gh', ['api', 'user', '--jq', '.login'], {
          timeout: 6_000,
          windowsHide: true,
        });
        const login = userOut.trim();
        if (login) account = `@${login}`;
      } catch {
        // fallback: still valid token even if user lookup timed out
      }
      this.ghCliCache = { ts: Date.now(), available: true, account };
      return { available: true, account, token };
    } catch {
      this.ghCliCache = { ts: Date.now(), available: false };
      return { available: false };
    }
  }

  async listConnectors(opts?: { probeLocalCli?: boolean }): Promise<ConnectorStatusItem[]> {
    this.pruneExpiredOAuth();
    let ghProbe: { available: boolean; account?: string } | null = null;
    if (opts?.probeLocalCli) {
      ghProbe = await this.detectLocalGhCli(false);
    } else if (this.ghCliCache) {
      ghProbe = { available: this.ghCliCache.available, account: this.ghCliCache.account };
    }

    return CONNECTOR_CATALOG.map((rawSpec) => {
      const spec = this.getSpec(rawSpec.id);
      const rec = this.store.getConnectorRecord(spec.id);
      const pending = this.findPendingOAuthByConnector(spec.id);
      return {
        id: spec.id,
        name: spec.name,
        tagline: spec.tagline,
        description: spec.description,
        category: spec.category,
        mcpUrl: spec.mcpUrl,
        docsUrl: spec.docsUrl,
        tokenCreateUrl: spec.tokenCreateUrl,
        tokenPlaceholder: spec.tokenPlaceholder,
        accentColor: spec.accentColor,
        supportedAuthModes: spec.supportedAuthModes,
        connected: Boolean(rec?.connected && rec?.accessToken),
        enabled: Boolean(rec?.connected && rec?.enabled),
        authMode: rec?.authMode,
        accountLabel: rec?.accountLabel,
        ...(spec.id === 'github' && ghProbe
          ? { localCliAvailable: ghProbe.available, localCliAccount: ghProbe.account }
          : {}),
        oauthPending: pending
          ? { state: pending.state, authUrl: pending.authUrl, startedAt: pending.startedAt }
          : null,
        toolsCount: rec?.toolsCount,
        lastVerifiedAt: rec?.lastVerifiedAt,
        lastError: rec?.lastError,
        expiresAt: rec?.expiresAt,
      };
    });
  }

  getEnabledConnectorIds(): ConnectorId[] {
    const out: ConnectorId[] = [];
    for (const spec of CONNECTOR_CATALOG) {
      const rec = this.store.getConnectorRecord(spec.id);
      if (rec?.connected && rec?.enabled && rec.accessToken) {
        out.push(spec.id);
      }
    }
    return out;
  }

  setEnabled(id: ConnectorId, enabled: boolean): void {
    this.getSpec(id);
    const rec = this.store.getConnectorRecord(id);
    if (!rec?.connected) {
      throw new Error(`请先完成 ${id} 授权连接后再启用`);
    }
    this.store.saveConnectorRecord(id, { enabled });
  }

  disconnect(id: ConnectorId): void {
    this.getSpec(id);
    this.cancelOAuthFlow(id);
    this.mcpSessions.delete(id);
    const existing = this.store.getConnectorRecord(id);
    if (existing?.oauthClientId) {
      // Wipe all access/refresh credentials cleanly while preserving the non-secret RFC 7591 client_id
      // so re-connecting immediately doesn't hit upstream dynamic registration rate limits.
      this.store.saveConnectorRecord(id, {
        connected: false,
        enabled: false,
        accountLabel: null,
        accessToken: null,
        refreshToken: null,
        expiresAt: null,
        toolsCount: null,
        lastVerifiedAt: null,
        lastError: null,
      });
    } else {
      this.store.deleteConnectorRecord(id);
    }
  }

  cancelOAuthFlow(id: ConnectorId): void {
    for (const [state, sess] of this.pendingOAuth.entries()) {
      if (sess.connectorId === id) {
        this.pendingOAuth.delete(state);
      }
    }
  }

  /**
   * 1-click connect GitHub by reusing the user's already-authenticated local `gh` CLI token.
   */
  async connectViaLocalCli(id: ConnectorId): Promise<ConnectorTestResult> {
    if (id !== 'github') {
      throw new Error(`${id} 暂不支持本机 CLI 自动复用，请使用 OAuth 或 Token 连接`);
    }
    const gh = await this.detectLocalGhCli(true);
    if (!gh.available || !gh.token) {
      throw new Error('未检测到已登录的本机 gh CLI，请先运行 `gh auth login` 或直接粘贴 GitHub Token 连接。');
    }
    this.store.saveConnectorRecord(id, {
      connected: true,
      enabled: true,
      authMode: 'local-cli',
      accountLabel: gh.account ?? 'GitHub CLI',
      accessToken: gh.token,
      refreshToken: null,
      expiresAt: null,
      lastError: null,
    });
    this.mcpSessions.delete(id);
    const test = await this.testConnector(id);
    if (!test.ok) {
      this.store.saveConnectorRecord(id, { lastError: test.error ?? '连接校验失败' });
    }
    return test;
  }

  /**
   * Connects a connector with a user-supplied Personal Access Token / API Token and verifies it live.
   */
  async connectWithToken(id: ConnectorId, rawToken: string): Promise<ConnectorTestResult> {
    this.getSpec(id);
    const token = rawToken.trim();
    if (!token) {
      return { ok: false, tools: [], latencyMs: 0, error: 'Token 不能为空' };
    }
    const accountLabel = await this.probeRestAccountIdentity(id, token);
    this.store.saveConnectorRecord(id, {
      connected: true,
      enabled: true,
      authMode: 'token',
      accountLabel: accountLabel ?? (id === 'github' ? 'GitHub Token' : 'Cloudflare API Token'),
      accessToken: token,
      refreshToken: null,
      expiresAt: null,
      lastError: null,
    });
    this.mcpSessions.delete(id);
    const test = await this.testConnector(id);
    if (!test.ok) {
      // Roll back invalid token so the user gets immediate clear feedback
      this.store.deleteConnectorRecord(id);
      this.mcpSessions.delete(id);
      return {
        ...test,
        ok: false,
        error: test.error || 'Token 校验失败，请检查权限范围或网络连接。',
      };
    }
    return test;
  }

  private async probeRestAccountIdentity(id: ConnectorId, token: string): Promise<string | undefined> {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 7_000);
      try {
        if (id === 'github') {
          const r = await this.fetchFn('https://api.github.com/user', {
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/vnd.github+json',
              'User-Agent': 'TheTeam-Connector',
            },
            signal: ctrl.signal,
          });
          if (r.ok) {
            const j = (await r.json()) as { login?: string };
            if (j.login) return `@${j.login}`;
          }
        } else if (id === 'cloudflare') {
          const r = await this.fetchFn('https://api.cloudflare.com/client/v4/user', {
            headers: { Authorization: `Bearer ${token}` },
            signal: ctrl.signal,
          });
          if (r.ok) {
            const j = (await r.json()) as { result?: { email?: string; username?: string } };
            if (j.result?.email) return j.result.email;
            if (j.result?.username) return j.result.username;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // non-fatal; MCP probe will also verify identity
    }
    return undefined;
  }

  /**
   * Starts a standards-compliant MCP OAuth 2.1 + PKCE + RFC 7591 Dynamic Client Registration flow
   * (e.g. Cloudflare official MCP `https://mcp.cloudflare.com/mcp`).
   */
  async startOAuthFlow(id: ConnectorId, daemonBaseUrl: string): Promise<ConnectorOAuthStartResult> {
    const spec = this.getSpec(id);
    if (!spec.oauthMetadataUrl) {
      return { ok: false, error: `${spec.name} 暂不支持浏览器 OAuth2，请使用本机 CLI 复用或 Token 连接。` };
    }
    this.cancelOAuthFlow(id);

    const cleanBase = daemonBaseUrl.replace(/\/+$/, '');
    const redirectUri = `${cleanBase}/api/connectors/oauth/callback`;

    try {
      const metaResp = await this.fetchWithRetry(spec.oauthMetadataUrl, {
        headers: { Accept: 'application/json' },
      });
      if (!metaResp.ok) {
        return { ok: false, error: `读取 ${spec.name} OAuth 元数据失败 (HTTP ${metaResp.status})` };
      }
      const meta = (await metaResp.json()) as OAuthMetadataDoc;
      if (!meta.authorization_endpoint || !meta.token_endpoint) {
        return { ok: false, error: `${spec.name} OAuth 元数据缺少必要端点` };
      }

      // Reuse previously registered dynamic client if redirectUri matches; otherwise register fresh via RFC 7591
      const existing = this.store.getConnectorRecord(id);
      let clientId =
        existing?.oauthClientId && existing.oauthRedirectUri === redirectUri
          ? existing.oauthClientId
          : undefined;
      let clientSecret =
        clientId && existing?.oauthClientSecret ? existing.oauthClientSecret : undefined;

      if (!clientId) {
        if (!meta.registration_endpoint) {
          return { ok: false, error: `${spec.name} 不支持动态客户端注册` };
        }
        const regResp = await this.fetchWithRetry(meta.registration_endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            client_name: 'The Team Desktop (奇迹小组)',
            redirect_uris: [redirectUri],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
        });
        if (!regResp.ok) {
          const errTxt = (await regResp.text().catch(() => '')).slice(0, 200);
          return {
            ok: false,
            error: `向 ${spec.name} 注册本地 OAuth 客户端失败 (HTTP ${regResp.status}): ${errTxt}`,
          };
        }
        const regJson = (await regResp.json()) as { client_id?: string; client_secret?: string };
        if (!regJson.client_id) {
          return { ok: false, error: `${spec.name} 未返回 client_id` };
        }
        clientId = regJson.client_id;
        clientSecret = regJson.client_secret;
        this.store.saveConnectorRecord(id, {
          oauthClientId: clientId,
          oauthClientSecret: clientSecret ?? null,
          oauthRedirectUri: redirectUri,
        });
      }

      const { codeVerifier, codeChallenge } = generatePkcePair();
      const state = base64UrlEncode(randomBytes(24));

      // Filter desired scopes against server-advertised scopes when provided
      const supportedSet = meta.scopes_supported ? new Set(meta.scopes_supported) : null;
      const requestedScopes = (spec.oauthScopes ?? ['offline_access']).filter(
        (s) => !supportedSet || supportedSet.has(s),
      );

      const authUrlObj = new URL(meta.authorization_endpoint);
      authUrlObj.searchParams.set('response_type', 'code');
      authUrlObj.searchParams.set('client_id', clientId);
      authUrlObj.searchParams.set('redirect_uri', redirectUri);
      authUrlObj.searchParams.set('state', state);
      authUrlObj.searchParams.set('code_challenge', codeChallenge);
      authUrlObj.searchParams.set('code_challenge_method', 'S256');
      if (requestedScopes.length > 0) {
        authUrlObj.searchParams.set('scope', requestedScopes.join(' '));
      }

      const authUrl = authUrlObj.toString();
      this.pendingOAuth.set(state, {
        connectorId: id,
        state,
        codeVerifier,
        redirectUri,
        tokenEndpoint: meta.token_endpoint,
        clientId,
        clientSecret,
        authUrl,
        startedAt: new Date().toISOString(),
        expiresAtMs: Date.now() + 10 * 60 * 1000,
      });

      return { ok: true, state, authUrl };
    } catch (err) {
      return {
        ok: false,
        error: `启动 ${spec.name} OAuth 授权失败：${formatNetworkError(err)}`,
      };
    }
  }

  /**
   * Handles the browser redirect back to `GET /api/connectors/oauth/callback`.
   */
  async handleOAuthCallback(params: {
    code?: string | null;
    state?: string | null;
    error?: string | null;
    errorDescription?: string | null;
  }): Promise<{ ok: boolean; connectorId?: ConnectorId; connectorName?: string; message: string }> {
    this.pruneExpiredOAuth();
    const state = params.state?.trim() ?? '';
    const session = state ? this.pendingOAuth.get(state) : undefined;
    if (!session) {
      return {
        ok: false,
        message: '授权会话已过期或无效，请回到奇迹小组重新点击「一键授权连接」。',
      };
    }
    this.pendingOAuth.delete(state);
    const spec = this.getSpec(session.connectorId);

    if (params.error) {
      const reason = params.errorDescription || params.error;
      this.store.saveConnectorRecord(session.connectorId, { lastError: `OAuth 授权未完成：${reason}` });
      return {
        ok: false,
        connectorId: session.connectorId,
        connectorName: spec.name,
        message: `授权未完成：${reason}`,
      };
    }

    const code = params.code?.trim();
    if (!code) {
      return {
        ok: false,
        connectorId: session.connectorId,
        connectorName: spec.name,
        message: '回调缺少授权码 (code)。',
      };
    }

    try {
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: session.redirectUri,
        client_id: session.clientId,
        code_verifier: session.codeVerifier,
      });
      if (session.clientSecret) {
        form.set('client_secret', session.clientSecret);
      }

      const tokenResp = await this.fetchWithRetry(session.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
      });
      if (!tokenResp.ok) {
        const errBody = (await tokenResp.text().catch(() => '')).slice(0, 240);
        if (/invalid_client/i.test(errBody)) {
          // Cached dynamic client expired upstream -> clear it so next attempt re-registers cleanly
          this.store.saveConnectorRecord(session.connectorId, {
            oauthClientId: null,
            oauthClientSecret: null,
            oauthRedirectUri: null,
          });
        }
        this.store.saveConnectorRecord(session.connectorId, {
          lastError: `换取访问令牌失败 (HTTP ${tokenResp.status})`,
        });
        return {
          ok: false,
          connectorId: session.connectorId,
          connectorName: spec.name,
          message: `换取令牌失败 (HTTP ${tokenResp.status})：${errBody}`,
        };
      }

      const tokenJson = (await tokenResp.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (!tokenJson.access_token) {
        return {
          ok: false,
          connectorId: session.connectorId,
          connectorName: spec.name,
          message: '服务器未返回 access_token。',
        };
      }

      const expiresAt =
        typeof tokenJson.expires_in === 'number' && Number.isFinite(tokenJson.expires_in)
          ? new Date(Date.now() + tokenJson.expires_in * 1000).toISOString()
          : null;

      this.store.saveConnectorRecord(session.connectorId, {
        connected: true,
        enabled: true,
        authMode: 'oauth2',
        accessToken: tokenJson.access_token,
        refreshToken: tokenJson.refresh_token ?? null,
        expiresAt,
        oauthClientId: session.clientId,
        oauthClientSecret: session.clientSecret ?? null,
        oauthRedirectUri: session.redirectUri,
        lastError: null,
      });
      this.mcpSessions.delete(session.connectorId);

      // Run a live test to capture account identity (`whoami`) and tool count
      const test = await this.testConnector(session.connectorId);
      return {
        ok: true,
        connectorId: session.connectorId,
        connectorName: spec.name,
        message: test.ok
          ? `${spec.name} 已成功绑定${test.accountLabel ? `（${test.accountLabel}）` : ''}，发现 ${test.tools.length} 个官方工具，三家模型已可直接使用！`
          : `${spec.name} 授权成功，但连通性测试遇到提示：${test.error ?? '请稍后重试'}`,
      };
    } catch (err) {
      const msg = formatNetworkError(err);
      this.store.saveConnectorRecord(session.connectorId, { lastError: msg });
      return {
        ok: false,
        connectorId: session.connectorId,
        connectorName: spec.name,
        message: `令牌交换异常：${msg}`,
      };
    }
  }

  /**
   * Returns a valid access token for the connector, transparently refreshing an expired OAuth2 token
   * via `refresh_token` (or re-reading `gh auth token` when authMode === 'local-cli').
   */
  private async getValidAccessToken(id: ConnectorId, forceRefresh = false): Promise<string> {
    const rec = this.store.getConnectorRecord(id);
    if (!rec?.connected || !rec.accessToken) {
      throw new Error(`连接器 ${id} 尚未绑定授权`);
    }

    const needsRefresh =
      forceRefresh ||
      (rec.expiresAt ? Date.parse(rec.expiresAt) <= Date.now() + 60_000 : false);

    if (!needsRefresh) {
      return rec.accessToken;
    }

    // Refresh local `gh` CLI token on 401
    if (rec.authMode === 'local-cli' && id === 'github') {
      const gh = await this.detectLocalGhCli(true);
      if (gh.available && gh.token) {
        this.store.saveConnectorRecord(id, {
          accessToken: gh.token,
          ...(gh.account ? { accountLabel: gh.account } : {}),
        });
        return gh.token;
      }
      return rec.accessToken;
    }

    // Refresh OAuth2 token when refresh_token is available
    if (rec.authMode === 'oauth2' && rec.refreshToken) {
      const spec = this.getSpec(id);
      if (spec.oauthMetadataUrl && rec.oauthClientId) {
        try {
          const metaResp = await this.fetchWithRetry(spec.oauthMetadataUrl, {
            headers: { Accept: 'application/json' },
          });
          if (metaResp.ok) {
            const meta = (await metaResp.json()) as OAuthMetadataDoc;
            const form = new URLSearchParams({
              grant_type: 'refresh_token',
              refresh_token: rec.refreshToken,
              client_id: rec.oauthClientId,
            });
            if (rec.oauthClientSecret) form.set('client_secret', rec.oauthClientSecret);
            const resp = await this.fetchWithRetry(meta.token_endpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json',
              },
              body: form.toString(),
            });
            if (resp.ok) {
              const tj = (await resp.json()) as {
                access_token?: string;
                refresh_token?: string;
                expires_in?: number;
              };
              if (tj.access_token) {
                const nextExp =
                  typeof tj.expires_in === 'number' && Number.isFinite(tj.expires_in)
                    ? new Date(Date.now() + tj.expires_in * 1000).toISOString()
                    : null;
                this.store.saveConnectorRecord(id, {
                  accessToken: tj.access_token,
                  ...(tj.refresh_token ? { refreshToken: tj.refresh_token } : {}),
                  expiresAt: nextExp,
                  lastError: null,
                });
                return tj.access_token;
              }
            }
          }
        } catch {
          // fall through to existing token or error on retry
        }
      }
    }

    return rec.accessToken;
  }

  private async initializeMcpSession(id: ConnectorId, token: string): Promise<string | null> {
    const spec = this.getSpec(id);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 18_000);
    try {
      const resp = await this.fetchWithRetry(spec.mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'theteam', version: '0.1.45' },
          },
        }),
        signal: ctrl.signal,
      });
      if (resp.status === 401) {
        const err = new Error('UNAUTHORIZED_401');
        (err as Error & { status?: number }).status = 401;
        throw err;
      }
      if (!resp.ok) {
        const body = (await resp.text().catch(() => '')).slice(0, 220);
        throw new Error(`HTTP ${resp.status}: ${body || resp.statusText}`);
      }
      const sid = resp.headers.get('mcp-session-id');
      await resp.text().catch(() => '');
      // Send notifications/initialized best-effort (required by strict Streamable HTTP servers)
      void this.fetchFn(spec.mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
          ...(sid ? { 'mcp-session-id': sid } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }).catch(() => {});

      const prev = this.mcpSessions.get(id);
      this.mcpSessions.set(id, { ...prev, sessionId: sid });
      return sid;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Executes an authenticated JSON-RPC 2.0 request against the official remote MCP server,
   * automatically initializing sessions and refreshing expired OAuth2 tokens once on 401.
   */
  async sendMcpRpc(
    id: ConnectorId,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<Record<string, unknown>> {
    const spec = this.getSpec(id);
    let token = await this.getValidAccessToken(id, false);
    let retriedAuth = false;
    let retriedSession = false;

    while (true) {
      try {
        let cached = this.mcpSessions.get(id);
        if (!cached) {
          await this.initializeMcpSession(id, token);
          cached = this.mcpSessions.get(id);
        }

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        let resp: Response;
        try {
          resp = await this.fetchFn(spec.mcpUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              Authorization: `Bearer ${token}`,
              ...(cached?.sessionId ? { 'mcp-session-id': cached.sessionId } : {}),
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: Date.now(),
              method,
              params,
            }),
            signal: ctrl.signal,
          });
        } finally {
          clearTimeout(timer);
        }

        if (resp.status === 401 && !retriedAuth) {
          retriedAuth = true;
          this.mcpSessions.delete(id);
          token = await this.getValidAccessToken(id, true);
          continue;
        }
        if ((resp.status === 404 || resp.status === 400) && cached?.sessionId && !retriedSession) {
          retriedSession = true;
          this.mcpSessions.delete(id);
          continue;
        }
        if (!resp.ok) {
          const errText = (await resp.text().catch(() => '')).slice(0, 260);
          throw new Error(`HTTP ${resp.status}: ${errText || resp.statusText}`);
        }
        const nextSid = resp.headers.get('mcp-session-id');
        if (nextSid && cached && nextSid !== cached.sessionId) {
          cached.sessionId = nextSid;
        }
        const text = await resp.text();
        return parseMcpHttpPayload(text);
      } catch (err) {
        if ((err as { status?: number })?.status === 401 && !retriedAuth) {
          retriedAuth = true;
          this.mcpSessions.delete(id);
          token = await this.getValidAccessToken(id, true);
          continue;
        }
        throw err;
      }
    }
  }

  async listTools(
    id: ConnectorId,
    opts?: { query?: string; forceRefresh?: boolean },
  ): Promise<ConnectorToolSummary[]> {
    const cached = this.mcpSessions.get(id);
    let tools: ConnectorToolSummary[];
    if (
      !opts?.forceRefresh &&
      cached?.tools &&
      cached.toolsCachedAt &&
      Date.now() - cached.toolsCachedAt < 5 * 60_000
    ) {
      tools = cached.tools;
    } else {
      const rpc = await this.sendMcpRpc(id, 'tools/list', {}, 25_000);
      if (rpc.error) {
        throw new Error(String((rpc.error as { message?: string }).message ?? 'tools/list failed'));
      }
      const rawTools = ((rpc.result as { tools?: unknown[] } | undefined)?.tools ?? []) as Array<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
      }>;
      tools = rawTools.map((t) => ({
        name: String(t.name),
        description: typeof t.description === 'string' ? t.description : undefined,
        inputSchema: t.inputSchema,
      }));
      const cur = this.mcpSessions.get(id) ?? { sessionId: null };
      cur.tools = tools;
      cur.toolsCachedAt = Date.now();
      this.mcpSessions.set(id, cur);
      this.store.saveConnectorRecord(id, { toolsCount: tools.length });
    }

    const q = opts?.query?.trim().toLowerCase();
    if (!q) return tools;
    return tools.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        (t.description?.toLowerCase().includes(q) ?? false),
    );
  }

  async callTool(
    id: ConnectorId,
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<ConnectorCallResult> {
    try {
      const rec = this.store.getConnectorRecord(id);
      if (!rec?.connected || !rec.enabled) {
        return {
          ok: false,
          connectorId: id,
          toolName,
          content: null,
          isError: true,
          error: `连接器 ${id} 未连接或未启用，请先在对话卡片或「设置 → 连接器与 MCP」中连接。`,
        };
      }
      const rpc = await this.sendMcpRpc(
        id,
        'tools/call',
        { name: toolName, arguments: args },
        45_000,
      );
      if (rpc.error) {
        return {
          ok: false,
          connectorId: id,
          toolName,
          content: null,
          isError: true,
          error: String((rpc.error as { message?: string }).message ?? JSON.stringify(rpc.error)),
        };
      }
      const res = (rpc.result ?? {}) as { content?: unknown; isError?: boolean };
      return {
        ok: !res.isError,
        connectorId: id,
        toolName,
        content: res.content ?? res,
        isError: Boolean(res.isError),
      };
    } catch (err) {
      return {
        ok: false,
        connectorId: id,
        toolName,
        content: null,
        isError: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async testConnector(id: ConnectorId): Promise<ConnectorTestResult> {
    const start = Date.now();
    try {
      const tools = await this.listTools(id, { forceRefresh: true });
      let accountLabel = this.store.getConnectorRecord(id)?.accountLabel;

      // Best-effort account identity check via official `whoami` (Cloudflare) or `get_me` (GitHub)
      const flattenMcpText = (content: unknown): string => {
        if (Array.isArray(content)) {
          return content
            .map((item) => {
              if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
                return (item as { text: string }).text;
              }
              return JSON.stringify(item);
            })
            .join('\n');
        }
        return typeof content === 'string' ? content : JSON.stringify(content);
      };
      if (!accountLabel || accountLabel === 'Cloudflare API Token' || accountLabel === 'GitHub Token') {
        if (id === 'cloudflare' && tools.some((t) => t.name === 'whoami')) {
          const who = await this.callTool(id, 'whoami', {});
          if (who.ok) {
            const raw = flattenMcpText(who.content);
            const emailM = raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
            if (emailM) accountLabel = emailM[0];
          }
        } else if (id === 'github' && tools.some((t) => t.name === 'get_me')) {
          const me = await this.callTool(id, 'get_me', {});
          if (me.ok) {
            const raw = flattenMcpText(me.content);
            const loginM = raw.match(/"login"\s*:\s*"([^"]+)"/);
            if (loginM) accountLabel = `@${loginM[1]}`;
          }
        }
      }

      this.store.saveConnectorRecord(id, {
        ...(accountLabel ? { accountLabel } : {}),
        toolsCount: tools.length,
        lastVerifiedAt: new Date().toISOString(),
        lastError: null,
      });

      return {
        ok: true,
        accountLabel,
        tools,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.store.saveConnectorRecord(id, { lastError: msg });
      return {
        ok: false,
        tools: [],
        latencyMs: Date.now() - start,
        error: msg,
      };
    }
  }

  /**
   * Builds a compact, zero-secret `<connectors_capabilities>` block injected into Claude / Gemini / Codex
   * so models know BOTH:
   * 1. Which official connectors are already connected & how to invoke them right now.
   * 2. Which unconnected official connectors can be suggested inline via a ```connector-card``` block
   *    (replicating Antigravity's seamless inline plugin card experience!).
   */
  buildPromptGuidance(params: { provider: ProviderId; daemonPort?: number }): string {
    const enabledItems: Array<{ spec: ConnectorCatalogSpec; account?: string; toolsCount?: number }> = [];
    const unconnectedItems: ConnectorCatalogSpec[] = [];

    for (const rawSpec of CONNECTOR_CATALOG) {
      const spec = this.getSpec(rawSpec.id);
      const rec = this.store.getConnectorRecord(spec.id);
      if (rec?.connected && rec.enabled && rec.accessToken) {
        enabledItems.push({ spec, account: rec.accountLabel, toolsCount: rec.toolsCount });
      } else {
        unconnectedItems.push(spec);
      }
    }

    const lines: string[] = ['<connectors_capabilities>'];

    if (enabledItems.length > 0) {
      lines.push('【已授权启用的官方连接器（可直接调用，令牌由本机安全托管）】');
      for (const item of enabledItems) {
        lines.push(
          `- \`${item.spec.id}\` (${item.spec.name}${item.account ? ` · ${item.account}` : ''}${
            item.toolsCount ? ` · ${item.toolsCount} 工具` : ''
          })：${item.spec.tagline}`,
        );
      }
      if (params.provider === 'claude-vps') {
        lines.push(
          '调用方式：先用 MCP 工具 `connector_list_tools(connectorId, query?)` 按关键词查找具体工具名与参数，再用 `connector_call(connectorId, toolName, arguments)` 直接执行（例如 `connector_call("cloudflare", "whoami", {})` 或先查 `connector_list_tools("github", "issue")`）。',
        );
      } else {
        const port = params.daemonPort ?? 47821;
        lines.push(
          `调用方式（无需手动处理任何 API Key / OAuth 令牌，本机网关自动代鉴权与续期）：`,
          `- 查工具清单：\`GET http://127.0.0.1:${port}/api/connectors/<id>/tools?query=<关键词>\``,
          `- 调用工具：\`POST http://127.0.0.1:${port}/api/connectors/<id>/call\`，JSON Body \`{"toolName":"...","arguments":{...}}\``,
        );
      }
    }

    if (unconnectedItems.length > 0) {
      lines.push('【可按需在对话中推荐一键绑定的官方连接器（未连接时零工具开销）】');
      for (const spec of unconnectedItems) {
        lines.push(`- \`${spec.id}\`（${spec.name}）：适用于 ${spec.triggerHints}`);
      }
      lines.push(
        '当且仅当用户当前任务确实涉及上述尚未绑定的服务（且能免去用户手工截图/配密钥/查后台）时，在回复中用如下围栏块弹出一张一键连接卡片（每个服务最多发 1 张，不要刷屏；用户未提及这些服务时绝不主动推荐）：',
        '```connector-card',
        '{"id":"cloudflare","reason":"一句话说明绑定后能直接帮用户省掉哪些手工操作"}',
        '```',
      );
    }

    lines.push('</connectors_capabilities>');
    return lines.join('\n');
  }
}
