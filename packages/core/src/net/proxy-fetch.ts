import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ParsedProxyEndpoint {
  host: string;
  port: number;
  authHeader?: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0']);

let winProxyCache: { ts: number; proxy: ParsedProxyEndpoint | null } | null = null;

/**
 * Parses HTTP proxy URL strings from env vars (`http://127.0.0.1:12000`) or
 * Windows WinINET `ProxyServer` strings (`127.0.0.1:12000` or `http=127.0.0.1:7890;https=127.0.0.1:7890`).
 * Returns null for unsupported schemes (e.g. socks5) or malformed values.
 */
export function parseHttpProxyString(raw: string | undefined | null): ParsedProxyEndpoint | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;

  // Handle Windows WinINET multi-protocol syntax: `http=127.0.0.1:7890;https=127.0.0.1:7890`
  let candidate = trimmed;
  if (candidate.includes('=') && !candidate.includes('://')) {
    const parts = candidate.split(';').map((p) => p.trim()).filter(Boolean);
    const httpsEntry = parts.find((p) => /^https=/i.test(p));
    const httpEntry = parts.find((p) => /^http=/i.test(p));
    const picked = httpsEntry ?? httpEntry;
    if (!picked) return null;
    candidate = picked.slice(picked.indexOf('=') + 1).trim();
  }

  if (!candidate) return null;
  if (/^socks/i.test(candidate)) return null;

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) ? candidate : `http://${candidate}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const port = u.port ? Number.parseInt(u.port, 10) : u.protocol === 'https:' ? 443 : 80;
    if (!u.hostname || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
    const authHeader =
      u.username || u.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`
        : undefined;
    return { host: u.hostname, port, authHeader };
  } catch {
    return null;
  }
}

export function shouldBypassProxy(hostname: string, noProxyEnv?: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (!lower || LOOPBACK_HOSTS.has(lower) || lower.endsWith('.local')) return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(lower)) return true;
  const rawList = noProxyEnv ?? process.env.NO_PROXY ?? process.env.no_proxy ?? '';
  if (!rawList.trim()) return false;
  for (const rawRule of rawList.split(',')) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;
    const cleanRule = rule.startsWith('.') ? rule.slice(1) : rule;
    if (lower === cleanRule || lower.endsWith(`.${cleanRule}`)) return true;
  }
  return false;
}

async function detectWindowsSystemHttpProxy(): Promise<ParsedProxyEndpoint | null> {
  if (process.platform !== 'win32') return null;
  const now = Date.now();
  if (winProxyCache && now - winProxyCache.ts < 15_000) {
    return winProxyCache.proxy;
  }
  try {
    const { stdout } = await execFileAsync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 2500, windowsHide: true },
    );
    const enabledM = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout);
    const enabled = enabledM ? Number.parseInt(enabledM[1], 16) !== 0 : false;
    if (!enabled) {
      winProxyCache = { ts: now, proxy: null };
      return null;
    }
    const serverM = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
    const proxy = serverM ? parseHttpProxyString(serverM[1]) : null;
    winProxyCache = { ts: now, proxy };
    return proxy;
  } catch {
    winProxyCache = { ts: now, proxy: null };
    return null;
  }
}

export async function resolveSystemHttpProxy(targetUrl: URL): Promise<ParsedProxyEndpoint | null> {
  if (shouldBypassProxy(targetUrl.hostname)) return null;
  const envRaw =
    targetUrl.protocol === 'https:'
      ? process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
      : process.env.HTTP_PROXY || process.env.http_proxy;
  const fromEnv = parseHttpProxyString(envRaw);
  if (fromEnv) return fromEnv;
  return detectWindowsSystemHttpProxy();
}

export function formatNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const c = cause as { code?: string; message?: string; errno?: string | number };
    const detail = [c.code, c.message].filter(Boolean).join(': ');
    if (detail && !err.message.includes(detail)) {
      return `${err.message} (${detail})`;
    }
  } else if (typeof cause === 'string' && cause.trim()) {
    return `${err.message} (${cause.trim()})`;
  }
  return err.message;
}

async function serializeRequestBody(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === null || body === undefined) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  return Buffer.from(String(body), 'utf8');
}

function normalizeHeadersToRecord(headersInit?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  const h = new Headers(headersInit);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

async function fetchViaHttpProxyOnce(
  targetUrl: URL,
  init: RequestInit | undefined,
  proxy: ParsedProxyEndpoint,
): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const bodyBuf = await serializeRequestBody(init?.body);
  const reqHeaders = normalizeHeadersToRecord(init?.headers);
  reqHeaders['host'] = targetUrl.host;
  if (bodyBuf !== undefined && !reqHeaders['content-length']) {
    reqHeaders['content-length'] = String(bodyBuf.length);
  }
  const signal = init?.signal ?? undefined;

  return await new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('The operation was aborted'));
      return;
    }

    let settled = false;
    let activeSocket: { destroy: () => void } | null = null;
    let activeReq: http.ClientRequest | null = null;

    const cleanupSignal = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      try {
        activeReq?.destroy();
      } catch {
        // ignore
      }
      try {
        activeSocket?.destroy();
      } catch {
        // ignore
      }
      reject(err);
    };
    const onAbort = () => {
      fail(signal?.reason ?? new Error('The operation was aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const handleIncoming = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', fail);
      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, item);
          } else {
            respHeaders.set(k, v);
          }
        }
        const status = res.statusCode ?? 200;
        const bodyBytes = status === 204 || status === 304 || method === 'HEAD' ? null : Buffer.concat(chunks);
        resolve(new Response(bodyBytes, { status, statusText: res.statusMessage ?? '', headers: respHeaders }));
      });
    };

    if (targetUrl.protocol === 'http:') {
      const httpHeaders: Record<string, string> = { ...reqHeaders };
      if (proxy.authHeader) httpHeaders['proxy-authorization'] = proxy.authHeader;
      const req = http.request(
        {
          host: proxy.host,
          port: proxy.port,
          method,
          path: targetUrl.toString(),
          headers: httpHeaders,
        },
        handleIncoming,
      );
      activeReq = req;
      req.on('error', fail);
      if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
      req.end();
      return;
    }

    // HTTPS target: establish HTTP CONNECT tunnel through the local proxy, then run TLS over the socket
    const targetPort = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 443;
    const connectHeaders: Record<string, string> = {
      Host: `${targetUrl.hostname}:${targetPort}`,
    };
    if (proxy.authHeader) connectHeaders['Proxy-Authorization'] = proxy.authHeader;

    const connectReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: `${targetUrl.hostname}:${targetPort}`,
      headers: connectHeaders,
    });
    activeReq = connectReq;

    connectReq.on('connect', (connectRes, socket, head) => {
      activeSocket = socket;
      if (connectRes.statusCode !== 200) {
        fail(new Error(`HTTP proxy CONNECT ${targetUrl.hostname}:${targetPort} failed (HTTP ${connectRes.statusCode ?? 0})`));
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      const tlsSocket = tls.connect({
        socket,
        servername: targetUrl.hostname,
      });
      activeSocket = tlsSocket;
      const req = https.request(
        {
          hostname: targetUrl.hostname,
          port: targetPort,
          method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: reqHeaders,
          createConnection: () => tlsSocket,
        },
        handleIncoming,
      );
      activeReq = req;
      req.on('error', fail);
      if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
      req.end();
    });

    connectReq.on('error', fail);
    connectReq.end();
  });
}

/**
 * Creates a fetch implementation that honors an optional explicit HTTP proxy override,
 * otherwise `HTTPS_PROXY` / `HTTP_PROXY` and Windows WinINET system proxy.
 * Respects `init.redirect === 'manual'` (essential for Google Drive resumable upload HTTP 308).
 */
export function createProxyAwareFetch(proxyUrlOverride?: string): typeof fetch {
  return async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let currentUrl: URL;
    try {
      currentUrl = new URL(urlStr);
    } catch {
      return fetch(input, init);
    }

    const explicitProxy = proxyUrlOverride?.trim() ? parseHttpProxyString(proxyUrlOverride) : null;
    const proxy = explicitProxy ?? (await resolveSystemHttpProxy(currentUrl));
    if (!proxy) {
      return fetch(input, init);
    }

    const manualRedirect = init?.redirect === 'manual';
    try {
      let hops = 0;
      let curInit = init;
      while (hops < 5) {
        const resp = await fetchViaHttpProxyOnce(currentUrl, curInit, proxy);
        const loc = resp.headers.get('location');
        if (
          !manualRedirect &&
          loc &&
          (resp.status === 301 || resp.status === 302 || resp.status === 303 || resp.status === 307 || resp.status === 308)
        ) {
          currentUrl = new URL(loc, currentUrl);
          if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && (curInit?.method ?? 'GET').toUpperCase() === 'POST')) {
            curInit = { ...curInit, method: 'GET', body: undefined };
          }
          hops += 1;
          continue;
        }
        return resp;
      }
      return await fetchViaHttpProxyOnce(currentUrl, curInit, proxy);
    } catch (proxyErr) {
      if (init?.signal?.aborted) {
        throw proxyErr;
      }
      if (explicitProxy) {
        throw proxyErr;
      }
      // Proxy may have just been toggled off — gracefully fall back to direct fetch once
      return fetch(input, init);
    }
  };
}

/**
 * Zero-dependency fetch implementation that honors `HTTPS_PROXY` / `HTTP_PROXY` AND
 * Windows system proxy (WinINET registry, e.g. Clash / iKuuuVPN on `127.0.0.1:12000`),
 * automatically falling back to direct `globalThis.fetch` if the proxy is unreachable.
 */
export const proxyAwareFetch: typeof fetch = createProxyAwareFetch();
