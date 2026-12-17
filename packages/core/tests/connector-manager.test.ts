import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConnectorManager,
  generatePkcePair,
  parseMcpHttpPayload,
} from '../src/bridge/connector-manager.js';
import {
  formatNetworkError,
  parseHttpProxyString,
  shouldBypassProxy,
} from '../src/net/proxy-fetch.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import { HarnessStore } from '../src/storage/workspace-store.js';
import { startDaemonServer } from '../src/server/index.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore on Windows lock
    }
  }
});

describe('ConnectorManager protocol parsing & PKCE', () => {
  it('parses both plain JSON and Streamable-HTTP SSE frames from official MCP servers', () => {
    const jsonRes = parseMcpHttpPayload('{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}');
    expect(jsonRes.id).toBe(1);

    const sseBody = [
      'event: message',
      'data: {"jsonrpc":"2.0","id":2,"result":{"serverInfo":{"name":"github-mcp-server"}}}',
      '',
    ].join('\n');
    const sseRes = parseMcpHttpPayload(sseBody);
    expect(sseRes.id).toBe(2);
    expect((sseRes.result as { serverInfo: { name: string } }).serverInfo.name).toBe('github-mcp-server');
  });

  it('generates URL-safe PKCE S256 verifier and challenge pair', () => {
    const { codeVerifier, codeChallenge } = generatePkcePair();
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(codeChallenge.length).toBeGreaterThanOrEqual(43);
    expect(codeVerifier).not.toContain('=');
    expect(codeChallenge).not.toContain('=');
    expect(codeChallenge).not.toBe(codeVerifier);
  });
});

describe('ConnectorManager OAuth 2.1 PKCE, token refresh, encrypted storage & prompt guidance', () => {
  it('completes Cloudflare OAuth 2.1 + Dynamic Registration, encrypts tokens at rest, and auto-refreshes on 401', async () => {
    const dataDir = makeTempDir('theteam-conn-oauth-');
    const store = new HarnessStore(dataDir);

    let currentValidAccessToken = 'cf_access_token_v1';
    let refreshCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return new Response(
          JSON.stringify({
            issuer: 'https://mcp.cloudflare.com',
            authorization_endpoint: 'https://mcp.cloudflare.com/authorize',
            token_endpoint: 'https://mcp.cloudflare.com/token',
            registration_endpoint: 'https://mcp.cloudflare.com/register',
            code_challenge_methods_supported: ['S256'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://mcp.cloudflare.com/register') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { redirect_uris?: string[] };
        expect(body.redirect_uris?.[0]).toBe('http://127.0.0.1:47821/api/connectors/oauth/callback');
        return new Response(
          JSON.stringify({
            client_id: 'dyn_cf_client_123',
            client_secret: 'dyn_cf_secret_xyz',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === 'https://mcp.cloudflare.com/token') {
        const params = new URLSearchParams(String(init?.body ?? ''));
        const grantType = params.get('grant_type');
        if (grantType === 'authorization_code') {
          expect(params.get('code')).toBe('auth_code_999');
          expect(params.get('client_id')).toBe('dyn_cf_client_123');
          expect(params.get('code_verifier')).toBeTruthy();
          return new Response(
            JSON.stringify({
              access_token: 'cf_access_token_v1',
              refresh_token: 'cf_refresh_token_v1',
              expires_in: 3600,
              token_type: 'Bearer',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (grantType === 'refresh_token') {
          refreshCount += 1;
          expect(params.get('refresh_token')).toBe('cf_refresh_token_v1');
          currentValidAccessToken = 'cf_access_token_v2';
          return new Response(
            JSON.stringify({
              access_token: 'cf_access_token_v2',
              refresh_token: 'cf_refresh_token_v2',
              expires_in: 3600,
              token_type: 'Bearer',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }

      if (url === 'https://mcp.cloudflare.com/mcp') {
        const headers = new Headers(init?.headers);
        const auth = headers.get('Authorization');
        if (auth !== `Bearer ${currentValidAccessToken}`) {
          return new Response('Unauthorized', { status: 401 });
        }
        const rpc = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (rpc.method === 'initialize') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json', 'mcp-session-id': 'cf-sess-1' },
            },
          );
        }
        if (rpc.method === 'notifications/initialized') {
          return new Response('', { status: 202 });
        }
        if (rpc.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                tools: [
                  { name: 'whoami', description: 'Show current Cloudflare account email' },
                  { name: 'dns_records_list', description: 'List DNS records for a zone' },
                  { name: 'workers_list', description: 'List Cloudflare Workers scripts' },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (rpc.method === 'tools/call') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [{ type: 'text', text: 'Signed in as aron@cjlu.edu.cn' }],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }

      return new Response('Not Found', { status: 404 });
    };

    const manager = new ConnectorManager(store, { fetchImpl: mockFetch });

    // 1. Start OAuth flow
    const started = await manager.startOAuthFlow('cloudflare', 'http://127.0.0.1:47821');
    expect(started.ok).toBe(true);
    expect(started.authUrl).toBeTruthy();
    const authUrl = new URL(started.authUrl!);
    expect(authUrl.origin + authUrl.pathname).toBe('https://mcp.cloudflare.com/authorize');
    expect(authUrl.searchParams.get('client_id')).toBe('dyn_cf_client_123');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const state = authUrl.searchParams.get('state');
    expect(state).toBeTruthy();

    // 2. Callback exchanges code -> persists encrypted credentials
    const cb = await manager.handleOAuthCallback({ code: 'auth_code_999', state });
    expect(cb.ok).toBe(true);
    expect(cb.connectorId).toBe('cloudflare');

    // Verify raw persisted setting does NOT contain plaintext tokens
    const rawStored = JSON.stringify(store.getAppSetting('connectors_state_v1'));
    expect(rawStored).not.toContain('cf_access_token_v1');
    expect(rawStored).not.toContain('cf_refresh_token_v1');
    expect(rawStored).not.toContain('dyn_cf_secret_xyz');

    // Verify decrypted record works and accountLabel was populated via whoami
    const statusList = await manager.listConnectors();
    const cf = statusList.find((c) => c.id === 'cloudflare');
    expect(cf?.connected).toBe(true);
    expect(cf?.enabled).toBe(true);
    expect(cf?.authMode).toBe('oauth2');
    expect(cf?.toolsCount).toBe(3);
    expect(cf?.accountLabel).toBe('aron@cjlu.edu.cn');

    // 3. Query-filtered tool discovery
    const dnsTools = await manager.listTools('cloudflare', { query: 'dns' });
    expect(dnsTools.map((t) => t.name)).toEqual(['dns_records_list']);

    // 4. Simulate token expiration on server -> automatic refresh & retry on 401
    currentValidAccessToken = 'cf_access_token_v2';
    const callRes = await manager.callTool('cloudflare', 'whoami', {});
    expect(callRes.ok).toBe(true);
    expect(refreshCount).toBe(1);
    expect(JSON.stringify(callRes.content)).toContain('aron@cjlu.edu.cn');

    // 5. Prompt guidance splits connected (Cloudflare) vs unconnected (GitHub)
    const claudePrompt = manager.buildPromptGuidance({ provider: 'claude-vps', daemonPort: 47821 });
    expect(claudePrompt).toContain('connector_list_tools');
    expect(claudePrompt).toContain('cloudflare');
    expect(claudePrompt).toContain('```connector-card');
    expect(claudePrompt).toContain('`github`');

    const geminiPrompt = manager.buildPromptGuidance({ provider: 'gemini-local', daemonPort: 47821 });
    expect(geminiPrompt).toContain('http://127.0.0.1:47821/api/connectors/<id>/tools');
    expect(geminiPrompt).toContain('http://127.0.0.1:47821/api/connectors/<id>/call');

    // 6. Disconnect clears tokens but preserves RFC 7591 client_id so immediate reconnect skips /register
    manager.disconnect('cloudflare');
    const afterDisc = (await manager.listConnectors()).find((c) => c.id === 'cloudflare');
    expect(afterDisc?.connected).toBe(false);
    expect(store.getConnectorRecord('cloudflare')?.accessToken).toBeUndefined();
    expect(store.getConnectorRecord('cloudflare')?.oauthClientId).toBe('dyn_cf_client_123');

    store.close();
  });

  it('retries transient socket fetch failures during OAuth token exchange and parses Windows proxy formats', async () => {
    expect(parseHttpProxyString('127.0.0.1:12000')).toEqual({ host: '127.0.0.1', port: 12000, authHeader: undefined });
    expect(parseHttpProxyString('http=127.0.0.1:7890;https=127.0.0.1:7891')).toEqual({
      host: '127.0.0.1',
      port: 7891,
      authHeader: undefined,
    });
    expect(parseHttpProxyString('socks5://127.0.0.1:1080')).toBeNull();
    expect(shouldBypassProxy('127.0.0.1')).toBe(true);
    expect(shouldBypassProxy('mcp.cloudflare.com')).toBe(false);

    const errWithCause = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNRESET', message: 'socket hang up' },
    });
    expect(formatNetworkError(errWithCause)).toContain('ECONNRESET');

    const dataDir = makeTempDir('theteam-conn-retry-');
    const store = new HarnessStore(dataDir);
    let tokenAttempts = 0;

    const flakyFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        return new Response(
          JSON.stringify({
            authorization_endpoint: 'https://mcp.cloudflare.com/authorize',
            token_endpoint: 'https://mcp.cloudflare.com/token',
            registration_endpoint: 'https://mcp.cloudflare.com/register',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://mcp.cloudflare.com/register') {
        return new Response(JSON.stringify({ client_id: 'retry_client_1' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://mcp.cloudflare.com/token') {
        tokenAttempts += 1;
        if (tokenAttempts === 1) {
          throw errWithCause;
        }
        return new Response(
          JSON.stringify({ access_token: 'tok_after_retry', refresh_token: 'ref_1', expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://mcp.cloudflare.com/mcp') {
        const rpc = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
        if (rpc.method === 'initialize') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'mcp-session-id': 's-retry' },
          });
        }
        if (rpc.method === 'notifications/initialized') return new Response('', { status: 202 });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const mgr = new ConnectorManager(store, { fetchImpl: flakyFetch });
    const started = await mgr.startOAuthFlow('cloudflare', 'http://127.0.0.1:47821');
    expect(started.ok).toBe(true);
    const state = new URL(started.authUrl!).searchParams.get('state');
    const cb = await mgr.handleOAuthCallback({ code: 'one_time_code', state });
    expect(cb.ok).toBe(true);
    expect(tokenAttempts).toBe(2);
    store.close();
  });

  it('connects GitHub with PAT against SSE Streamable-HTTP MCP and cleanly disconnects', async () => {
    const dataDir = makeTempDir('theteam-conn-gh-');
    const store = new HarnessStore(dataDir);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.githubcopilot.com/mcp/') {
        const headers = new Headers(init?.headers);
        if (headers.get('Authorization') !== 'Bearer github_pat_good') {
          return new Response('Unauthorized', { status: 401 });
        }
        const rpc = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
        if (rpc.method === 'initialize') {
          return new Response(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } })}\n\n`,
            {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream', 'mcp-session-id': 'gh-sess-1' },
            },
          );
        }
        if (rpc.method === 'notifications/initialized') {
          return new Response('', { status: 202 });
        }
        if (rpc.method === 'tools/list') {
          return new Response(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                tools: [
                  { name: 'get_me', description: 'Get authenticated GitHub user' },
                  { name: 'list_issues', description: 'List repository issues' },
                ],
              },
            })}\n\n`,
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        if (rpc.method === 'tools/call') {
          return new Response(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: '{"login":"AronKenway"}' }] },
            })}\n\n`,
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
      }
      return new Response('Not Found', { status: 404 });
    };

    const manager = new ConnectorManager(store, { fetchImpl: mockFetch });
    const badRes = await manager.connectWithToken('github', 'wrong_token');
    expect(badRes.ok).toBe(false);
    expect(manager.getEnabledConnectorIds()).toEqual([]);

    const okRes = await manager.connectWithToken('github', 'github_pat_good');
    expect(okRes.ok).toBe(true);
    expect(okRes.tools).toHaveLength(2);
    expect(okRes.accountLabel).toBe('@AronKenway');
    expect(manager.getEnabledConnectorIds()).toEqual(['github']);

    manager.setEnabled('github', false);
    expect(manager.getEnabledConnectorIds()).toEqual([]);

    manager.disconnect('github');
    const items = await manager.listConnectors();
    expect(items.find((c) => c.id === 'github')?.connected).toBe(false);

    store.close();
  });
});

describe('LocalMcpBridgeHandler connector tools & read-only guard', () => {
  it('hides connector tools when disabled and enforces read-only guard on mutating connector calls', async () => {
    const wsDir = makeTempDir('theteam-conn-mcp-');

    const hiddenHandler = new LocalMcpBridgeHandler({
      runId: 'run-no-conn',
      provider: 'claude-vps',
      workspaceRoot: wsDir,
      permission: 'auto',
      emit: () => {},
      requestApproval: async () => 'allow-once',
    });
    expect(hiddenHandler.getVisibleTools().some((t) => t.name.startsWith('connector_'))).toBe(false);

    const calls: Array<{ connectorId: string; toolName: string; args: Record<string, unknown> }> = [];
    const bridge = {
      listTools: async (req: { connectorId: 'github' | 'cloudflare'; query?: string }) =>
        JSON.stringify({ connectorId: req.connectorId, query: req.query ?? null, tools: ['whoami', 'create_issue'] }),
      callTool: async (req: {
        connectorId: 'github' | 'cloudflare';
        toolName: string;
        arguments?: Record<string, unknown>;
      }) => {
        calls.push({ connectorId: req.connectorId, toolName: req.toolName, args: req.arguments ?? {} });
        return JSON.stringify({ ok: true, tool: req.toolName });
      },
    };

    const roHandler = new LocalMcpBridgeHandler({
      runId: 'run-ro',
      provider: 'claude-vps',
      workspaceRoot: wsDir,
      permission: 'read-only',
      emit: () => {},
      requestApproval: async () => 'allow-once',
      connectorBridge: bridge,
    });

    expect(roHandler.getVisibleTools().map((t) => t.name)).toContain('connector_list_tools');
    expect(roHandler.getVisibleTools().map((t) => t.name)).toContain('connector_call');

    // Read-only tool allowed
    const whoRes = await roHandler.executeToolBlocks('connector_call', {
      connectorId: 'cloudflare',
      toolName: 'whoami',
      arguments: {},
    });
    expect(String(whoRes[0].text)).toContain('"ok":true');

    // Mutating tool blocked in read-only mode
    await expect(
      roHandler.executeToolBlocks('connector_call', {
        connectorId: 'github',
        toolName: 'create_issue',
        arguments: { title: 'Test' },
      }),
    ).rejects.toThrow(/blocked in read-only mode/i);

    // Mutating tool allowed in auto mode
    const autoHandler = new LocalMcpBridgeHandler({
      runId: 'run-auto',
      provider: 'claude-vps',
      workspaceRoot: wsDir,
      permission: 'auto',
      emit: () => {},
      requestApproval: async () => 'allow-once',
      connectorBridge: bridge,
    });
    const listRes = await autoHandler.executeToolBlocks('connector_list_tools', {
      connectorId: 'github',
      query: 'issue',
    });
    expect(String(listRes[0].text)).toContain('create_issue');

    const createRes = await autoHandler.executeToolBlocks('connector_call', {
      connectorId: 'github',
      toolName: 'create_issue',
      arguments: { title: 'Bug' },
    });
    expect(String(createRes[0].text)).toContain('"tool":"create_issue"');
    expect(calls).toHaveLength(2);
  });
});

describe('Daemon HTTP /api/connectors routes', () => {
  it('refuses to open production user DB in tests without explicit dataDir and isolates startDaemonServer(dataDir)', async () => {
    expect(() => new HarnessStore()).toThrow(/explicit temporary dataDir/i);

    const dataDir = makeTempDir('theteam-conn-http-');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      disableRemoteAutoStart: true,
    });
    expect(daemon.orchestrator.store.dataDir).toBe(path.resolve(dataDir));
    try {
      const listResp = await fetch(`${daemon.url}/api/connectors`);
      expect(listResp.status).toBe(200);
      const listJson = (await listResp.json()) as { connectors: Array<{ id: string }> };
      expect(listJson.connectors.map((c) => c.id)).toEqual(['github', 'cloudflare']);

      const cbResp = await fetch(
        `${daemon.url}/api/connectors/oauth/callback?state=expired&error=<script>alert(1)</script>`,
      );
      expect(cbResp.status).toBe(400);
      expect(cbResp.headers.get('content-type')).toContain('text/html');
      const html = await cbResp.text();
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('授权未完成');
    } finally {
      await daemon.close();
    }
  });
});
