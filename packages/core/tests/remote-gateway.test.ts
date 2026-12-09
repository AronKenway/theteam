import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { HarnessOrchestrator } from '../src/runtime/orchestrator.js';
import { HarnessStore } from '../src/storage/workspace-store.js';
import { startDaemonServer, type RunningDaemonServer } from '../src/server/index.js';

const tempDirs: string[] = [];
const runningServers: RunningDaemonServer[] = [];

function makeTempDir(prefix = 'theteam-remote-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of runningServers.splice(0)) {
    await s.close();
  }
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

async function pickFreePort(): Promise<number> {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

describe('Remote / Mobile Multi-Device Authenticated Gateway', () => {
  it('enforces loopback-only admin, strict HTTP/WS auth, QR & 6-digit pairing, and instant revocation', async () => {
    const dataDir = makeTempDir('theteam-remote-db-');
    const webDir = makeTempDir('theteam-remote-web-');
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>TheTeamSPA</title>');
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'assets', 'app.js'), 'console.log("ok");\n'.repeat(120));

    const store = new HarnessStore(dataDir);
    const orch = new HarnessOrchestrator(store);
    const daemon = await startDaemonServer({
      port: 0,
      orchestrator: orch,
      webDistDir: webDir,
      disableRemoteAutoStart: true,
    });
    runningServers.push(daemon);

    // 1. Loopback auth check is always local trusted mode; remote gateway starts disabled
    const localMe = await fetch(`${daemon.url}/api/remote-auth/me`).then((r) => r.json());
    expect(localMe).toEqual({ authenticated: true, mode: 'local' });

    const initStatusRes = await fetch(`${daemon.url}/api/remote-access/status`).then((r) => r.json());
    expect(initStatusRes.status.enabled).toBe(false);
    expect(initStatusRes.status.running).toBe(false);
    expect(initStatusRes.status.webDistAvailable).toBe(true);

    // 2. Hot-enable remote gateway on a dedicated free port (zero daemon restart)
    const remotePort = await pickFreePort();
    const enableRes = await fetch(`${daemon.url}/api/remote-access/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, port: remotePort }),
    }).then((r) => r.json());
    expect(enableRes.status.running).toBe(true);
    expect(enableRes.status.port).toBe(remotePort);
    expect(enableRes.status.pairingCode?.code).toMatch(/^\d{6}$/);
    expect(enableRes.status.pairingUrl).toContain('?pair=');

    const remoteBase = `http://127.0.0.1:${remotePort}`;

    // 3. Unauthenticated remote requests: static SPA loads, API returns 401, admin returns 403, WS rejected
    const htmlRes = await fetch(`${remoteBase}/`);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('TheTeamSPA');

    const assetRes = await fetch(`${remoteBase}/assets/app.js`, {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('cache-control')).toContain('immutable');
    expect(assetRes.headers.get('content-encoding')).toBe('gzip');
    expect(await assetRes.text()).toContain('console.log("ok")');

    const unauthMe = await fetch(`${remoteBase}/api/remote-auth/me`).then((r) => r.json());
    expect(unauthMe).toEqual({ authenticated: false, mode: 'remote' });

    const unauthApi = await fetch(`${remoteBase}/api/workspaces`);
    expect(unauthApi.status).toBe(401);
    expect((await unauthApi.json()).error).toBe('REMOTE_AUTH_REQUIRED');

    const unauthAdmin = await fetch(`${remoteBase}/api/remote-access/status`);
    expect(unauthAdmin.status).toBe(403);

    // Unauthenticated WebSocket upgrade must fail
    const wsUnauthRejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${remotePort}/ws`);
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode === 401);
      });
      ws.on('error', () => resolve(true));
      ws.on('open', () => {
        ws.close();
        resolve(false);
      });
    });
    expect(wsUnauthRejected).toBe(true);

    // 4. Pair via QR token -> receives HttpOnly session cookie, grants API & WS access, still blocks /api/remote-access/*
    const pairToken = new URL(enableRes.status.pairingUrl).searchParams.get('pair');
    expect(pairToken).toBeTruthy();

    const pairResp = await fetch(`${remoteBase}/api/remote-auth/pair`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1',
      },
      body: JSON.stringify({ pairToken }),
    });
    expect(pairResp.status).toBe(200);
    const setCookie = pairResp.headers.get('set-cookie') || '';
    expect(setCookie).toContain('tt_remote_session=');
    expect(setCookie).toContain('HttpOnly');
    const cookiePair = setCookie.split(';')[0];

    const authedMe = await fetch(`${remoteBase}/api/remote-auth/me`, {
      headers: { Cookie: cookiePair },
    }).then((r) => r.json());
    expect(authedMe.authenticated).toBe(true);
    expect(authedMe.deviceLabel).toContain('iPhone');

    const authedWsApi = await fetch(`${remoteBase}/api/workspaces`, {
      headers: { Cookie: cookiePair },
    });
    expect(authedWsApi.status).toBe(200);

    // Remote authenticated device still CANNOT mutate host remote-access settings
    const authedAdmin = await fetch(`${remoteBase}/api/remote-access/rotate`, {
      method: 'POST',
      headers: { Cookie: cookiePair },
    });
    expect(authedAdmin.status).toBe(403);

    // Authenticated WebSocket connects and stays open until revoked
    const liveWs = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${remotePort}/ws`, {
        headers: { Cookie: cookiePair },
      });
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });

    // 5. Pair a second device with one-time 6-digit code, verify replay fails
    const oneTimeCode = enableRes.status.pairingCode.code;
    const codeResp1 = await fetch(`${remoteBase}/api/remote-auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: oneTimeCode }),
    });
    expect(codeResp1.status).toBe(200);

    const codeRespReplay = await fetch(`${remoteBase}/api/remote-auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: oneTimeCode }),
    });
    expect(codeRespReplay.status).toBe(401);

    // 6. Rotating secret on loopback immediately kicks active remote WS (4401) & invalidates cookies
    const wsClosedCode = new Promise<number>((resolve) => {
      liveWs.once('close', (code) => resolve(code));
    });
    const rotateRes = await fetch(`${daemon.url}/api/remote-access/rotate`, {
      method: 'POST',
    }).then((r) => r.json());
    expect(rotateRes.status.activeSessionCount).toBe(0);
    expect(await wsClosedCode).toBe(4401);

    const revokedApi = await fetch(`${remoteBase}/api/workspaces`, {
      headers: { Cookie: cookiePair },
    });
    expect(revokedApi.status).toBe(401);

    // 7. Hot-disable remote gateway while loopback stays healthy
    const disableRes = await fetch(`${daemon.url}/api/remote-access/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }).then((r) => r.json());
    expect(disableRes.status.running).toBe(false);

    const loopbackHealth = await fetch(`${daemon.url}/api/health`).then((r) => r.json());
    expect(loopbackHealth.ok).toBe(true);
  });

  it('persists SSH/NAS relay config, validates relay port, and supports host=relay selection', async () => {
    const dataDir = makeTempDir('theteam-remote-relay-db-');
    const store = new HarnessStore(dataDir);
    const nasProfile = store.saveVpsProfile({
      name: 'Campus NAS Relay',
      host: '10.101.8.6',
      port: 2222,
      username: 'root',
      authMethod: 'key',
      privateKeyPath: '/tmp/dummy_key',
    });

    const orch = new HarnessOrchestrator(store);
    const daemon = await startDaemonServer({
      port: 0,
      orchestrator: orch,
      disableRemoteAutoStart: true,
    });
    runningServers.push(daemon);

    // 1. Default relay status
    const initRes = await fetch(`${daemon.url}/api/remote-access/status`).then((r) => r.json());
    expect(initRes.status.relay).toMatchObject({
      configured: false,
      state: 'disabled',
      remotePort: 47822,
      publicUrl: null,
    });

    // 2. Configure relay profile & custom port (gateway still disabled so no real SSH process spawns)
    const cfgRes = await fetch(`${daemon.url}/api/remote-access/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relayProfileId: nasProfile.id, relayRemotePort: 47900 }),
    }).then((r) => r.json());
    expect(cfgRes.status.relay).toMatchObject({
      configured: true,
      profileId: nasProfile.id,
      profileName: 'Campus NAS Relay',
      host: '10.101.8.6',
      remotePort: 47900,
      state: 'disabled',
      publicUrl: 'http://10.101.8.6:47900',
    });

    // 3. Explicit host=relay selects the fixed relay URL
    const relayUrlRes = await fetch(`${daemon.url}/api/remote-access/status?host=relay`).then((r) => r.json());
    expect(relayUrlRes.status.primaryUrl).toBe('http://10.101.8.6:47900');

    // 4. Invalid relay port rejected cleanly
    const badPortRes = await fetch(`${daemon.url}/api/remote-access/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relayRemotePort: 80 }),
    });
    expect(badPortRes.status).toBe(500);

    // 5. Clearing relayProfileId disables relay cleanly
    const clearRes = await fetch(`${daemon.url}/api/remote-access/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relayProfileId: null }),
    }).then((r) => r.json());
    expect(clearRes.status.relay.configured).toBe(false);
    expect(clearRes.status.relay.publicUrl).toBeNull();
  });
});
