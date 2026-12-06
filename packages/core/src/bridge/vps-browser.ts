import { randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import type { WebSocket } from 'ws';
import type { VpsBrowserSessionInfo, VpsProfile } from '@theteam/shared';
import { buildSshBaseArgs, buildSshEnv, shellQuote } from './ssh-relay.js';
import { killProcessTree } from '../process-utils.js';

const IDLE_CLOSE_MS = 10 * 60_000;

export function loadRemoteBrowserHostSource(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    path.join(dir, 'remote-browser-host.py'),
    path.resolve(dir, '..', '..', 'src', 'bridge', 'remote-browser-host.py'),
  ]) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, 'utf8');
    }
  }
  throw new Error('Missing remote-browser-host.py asset');
}

function wrapRemoteRunAs(runAsUser: string | undefined, innerScript: string): string {
  if (runAsUser) {
    return (
      `if [ "$(id -u)" = 0 ]; then ` +
      `MH_HOME=$(getent passwd ${shellQuote(runAsUser)} | cut -d: -f6); ` +
      `exec runuser -u ${shellQuote(runAsUser)} -- env -i HOME="$MH_HOME" USER=${shellQuote(runAsUser)} PATH="$MH_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8 sh -c ${shellQuote(innerScript)}; ` +
      `else sh -c ${shellQuote(innerScript)}; fi`
    );
  }
  return `sh -c ${shellQuote(innerScript)}`;
}

function pickFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('Failed to pick free local port'));
      });
    });
  });
}

async function waitForLocalTcpPort(port: number, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      const t = setTimeout(() => {
        sock.destroy();
        resolve(false);
      }, 300);
      sock.once('connect', () => {
        clearTimeout(t);
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => {
        clearTimeout(t);
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

interface ActiveBrowserSession {
  info: VpsBrowserSessionInfo;
  controlChild: ChildProcess;
  tunnelChild?: ChildProcess;
  localForwardPort?: number;
  remoteVncPort?: number;
  sockets: Set<WebSocket>;
  idleTimer?: NodeJS.Timeout;
  closed: boolean;
}

export class VpsBrowserManager {
  private readonly sessions = new Map<string, ActiveBrowserSession>();
  private readonly byProfile = new Map<string, string>();

  listSessions(): VpsBrowserSessionInfo[] {
    return Array.from(this.sessions.values())
      .filter((s) => !s.closed)
      .map((s) => ({ ...s.info }));
  }

  getSessionForProfile(vpsProfileId: string): VpsBrowserSessionInfo | null {
    const sid = this.byProfile.get(vpsProfileId);
    if (!sid) return null;
    const active = this.sessions.get(sid);
    if (!active || active.closed) return null;
    return { ...active.info };
  }

  async startOrReuseSession(params: {
    profile: VpsProfile;
    password?: string | null;
    url?: string;
    width?: number;
    height?: number;
    restart?: boolean;
  }): Promise<VpsBrowserSessionInfo> {
    const { profile, password, restart } = params;
    const width = Math.max(640, Math.min(1920, Math.round(params.width ?? 1280)));
    const height = Math.max(480, Math.min(1200, Math.round(params.height ?? 800)));
    const targetUrl = params.url?.trim() || 'https://claude.ai';

    const existingId = this.byProfile.get(profile.id);
    if (existingId) {
      const existing = this.sessions.get(existingId);
      if (existing && !existing.closed && existing.info.status === 'ready') {
        if (restart) {
          this.closeSession(existingId);
        } else {
          if (params.url?.trim()) {
            this.openUrl(existingId, params.url.trim());
          }
          return { ...existing.info };
        }
      } else {
        this.closeSession(existingId);
      }
    }

    const sessionId = randomUUID();
    const vncPassword = randomBytes(4).toString('hex'); // 8 chars (VNC standard max)
    const runAsUser = profile.runAsUser?.trim() || (profile.username === 'root' ? 'theteam' : profile.username);

    const hostSource = loadRemoteBrowserHostSource();
    const compressedB64 = zlib.deflateSync(Buffer.from(hostSource, 'utf8')).toString('base64');
    const bootstrapPy = `import base64,zlib;exec(compile(zlib.decompress(base64.b64decode("${compressedB64}")),"remote-browser-host.py","exec"),{"__name__":"__main__"})`;
    const remoteCmd = wrapRemoteRunAs(
      profile.username === 'root' ? runAsUser : undefined,
      `exec python3 -I -B -u -c ${shellQuote(bootstrapPy)}`,
    );

    const sshArgs = buildSshBaseArgs(profile);
    const sshEnv = buildSshEnv(profile, password);

    const controlChild = spawn('ssh', [...sshArgs, remoteCmd], {
      env: sshEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const session: ActiveBrowserSession = {
      info: {
        sessionId,
        vpsProfileId: profile.id,
        runAsUser,
        status: 'starting',
        wsPath: `/ws/vps-browser/${sessionId}`,
        vncPassword,
        width,
        height,
        initialUrl: targetUrl,
        startedAt: new Date().toISOString(),
      },
      controlChild,
      sockets: new Set(),
      closed: false,
    };

    this.sessions.set(sessionId, session);
    this.byProfile.set(profile.id, sessionId);

    const stderrChunks: string[] = [];
    controlChild.stderr?.on('data', (d: Buffer) => {
      const s = d.toString('utf8').trim();
      if (s) stderrChunks.push(s);
    });

    // Send initial launch config line (keep stdin open for open_url / close commands!)
    if (controlChild.stdin) {
      controlChild.stdin.write(
        `${JSON.stringify({ width, height, url: targetUrl, vncPassword })}\n`,
        'utf8',
      );
    }

    const readyResult = await new Promise<{ vncPort: number; useAuth: boolean }>((resolve, reject) => {
      let buf = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`启动 VPS 浏览器超时 (20s)${stderrChunks.length ? `: ${stderrChunks.slice(-3).join(' ')}` : ''}`));
        }
      }, 20_000);

      const onData = (d: Buffer) => {
        buf += d.toString('utf8');
        let idx: number;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (typeof msg.ready === 'boolean') {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                if (msg.ready === true && typeof msg.vncPort === 'number') {
                  resolve({ vncPort: msg.vncPort, useAuth: Boolean(msg.useAuth) });
                } else {
                  reject(new Error(String(msg.error ?? 'VPS 浏览器启动失败')));
                }
              }
            }
          } catch {
            // ignore non-json stdout noise
          }
        }
      };

      controlChild.stdout?.on('data', onData);
      controlChild.once('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      controlChild.once('close', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const detail = stderrChunks.slice(-4).join(' ') || `SSH exit ${code ?? 1}`;
          reject(new Error(`VPS 浏览器启动中止：${detail}`));
        } else {
          this.closeSession(sessionId);
        }
      });
    }).catch((err) => {
      this.closeSession(sessionId);
      throw err;
    });

    session.remoteVncPort = readyResult.vncPort;
    if (!readyResult.useAuth) {
      session.info.vncPassword = '';
    }

    // Open local SSH forward tunnel (-L 127.0.0.1:<localPort>:127.0.0.1:<vncPort>)
    const localPort = await pickFreeLocalPort();
    const baseForwardArgs = buildSshBaseArgs(profile);
    // Insert -N -L before the `-- <host>` tail
    const dashDashIdx = baseForwardArgs.lastIndexOf('--');
    const tunnelArgs = [
      ...baseForwardArgs.slice(0, dashDashIdx),
      '-N',
      '-L',
      `127.0.0.1:${localPort}:127.0.0.1:${readyResult.vncPort}`,
      ...baseForwardArgs.slice(dashDashIdx),
    ];

    const tunnelChild = spawn('ssh', tunnelArgs, {
      env: sshEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    const tunnelErrs: string[] = [];
    tunnelChild.stderr?.on('data', (d: Buffer) => {
      const s = d.toString('utf8').trim();
      if (s) tunnelErrs.push(s);
    });
    tunnelChild.once('close', () => {
      if (!session.closed) {
        this.closeSession(sessionId);
      }
    });

    session.tunnelChild = tunnelChild;
    session.localForwardPort = localPort;

    const tunnelReady = await waitForLocalTcpPort(localPort, 10_000);
    if (!tunnelReady) {
      this.closeSession(sessionId);
      throw new Error(
        `SSH 浏览器画面隧道建立失败${tunnelErrs.length ? `：${tunnelErrs.slice(-3).join(' ')}` : '（请检查 VPS AllowTcpForwarding 是否开启）'}`,
      );
    }

    session.info.status = 'ready';
    this.armIdleTimer(session);
    return { ...session.info };
  }

  openUrl(sessionId: string, url: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed || !session.controlChild.stdin?.writable) return false;
    if (!/^https?:\/\//i.test(url.trim())) return false;
    try {
      session.controlChild.stdin.write(`${JSON.stringify({ cmd: 'open_url', url: url.trim() })}\n`, 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  attachWebSocket(sessionId: string, ws: WebSocket): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed || !session.localForwardPort) {
      ws.close(1008, 'VPS browser session not found or closed');
      return;
    }

    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }

    session.sockets.add(ws);
    const tcp = net.createConnection({ host: '127.0.0.1', port: session.localForwardPort });
    tcp.setNoDelay(true);

    tcp.on('data', (chunk: Buffer) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(chunk, { binary: true });
      }
    });

    ws.on('message', (data) => {
      if (tcp.destroyed) return;
      if (Buffer.isBuffer(data)) {
        tcp.write(data);
      } else if (data instanceof ArrayBuffer) {
        tcp.write(Buffer.from(data));
      } else if (Array.isArray(data)) {
        tcp.write(Buffer.concat(data));
      } else {
        tcp.write(Buffer.from(String(data)));
      }
    });

    const detach = () => {
      session.sockets.delete(ws);
      if (!tcp.destroyed) tcp.destroy();
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      if (!session.closed && session.sockets.size === 0) {
        this.armIdleTimer(session);
      }
    };

    tcp.once('close', detach);
    tcp.once('error', detach);
    ws.once('close', detach);
    ws.once('error', detach);
  }

  private armIdleTimer(session: ActiveBrowserSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (!session.closed && session.sockets.size === 0) {
        this.closeSession(session.info.sessionId);
      }
    }, IDLE_CLOSE_MS);
  }

  closeSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.closed = true;
    session.info.status = 'closed';
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    for (const ws of session.sockets) {
      try {
        ws.close(1000, 'Session closed');
      } catch {
        // ignore
      }
    }
    session.sockets.clear();

    try {
      if (session.controlChild.stdin?.writable) {
        session.controlChild.stdin.write('{"cmd":"close"}\n', 'utf8');
        session.controlChild.stdin.end();
      }
    } catch {
      // ignore
    }

    setTimeout(() => {
      killProcessTree(session.controlChild);
    }, 350);
    if (session.tunnelChild) {
      killProcessTree(session.tunnelChild);
    }

    this.sessions.delete(sessionId);
    if (this.byProfile.get(session.info.vpsProfileId) === sessionId) {
      this.byProfile.delete(session.info.vpsProfileId);
    }
    return true;
  }

  closeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.closeSession(id);
    }
  }
}
