import fs from 'node:fs';
import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { VpsProfile } from '@theteam/shared';
import { LocalMcpBridgeHandler, type JsonRpcRequest } from './local-mcp-server.js';

export interface McpTcpBridgeStats {
  connections: number;
  authenticated: number;
  authRejected: number;
  requests: number;
}

export interface ActiveMcpTcpBridge {
  localPort: number;
  remotePort: number;
  token: string;
  stats: McpTcpBridgeStats;
  close: (reason?: string) => Promise<void>;
}

const activeMcpBridges = new Set<ActiveMcpTcpBridge>();

/**
 * Gracefully shuts down every active local MCP TCP bridge (e.g. during daemon restart),
 * fast-failing in-flight JSON-RPC calls with a clear restart error so remote Claude
 * does not hang waiting for MCP_TOOL_TIMEOUT.
 */
export async function shutdownAllMcpBridges(reason = 'harness-restarting'): Promise<void> {
  const list = Array.from(activeMcpBridges);
  if (list.length === 0) return;
  await Promise.allSettled(list.map((b) => b.close(reason)));
}

function buildRestartErrorResponse(
  id: string | number | null,
  method: string,
  reason: string,
): Record<string, unknown> {
  const text =
    reason === 'harness-restarting'
      ? 'Error: The Team harness is restarting — this tool call did not complete and can be safely retried once reconnected.'
      : `Error: The Team MCP bridge closed (${reason}) — please retry this tool call.`;
  if (method === 'tools/call') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text }],
        isError: true,
      },
    };
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32001, message: text },
  };
}

/**
 * Starts an authenticated loopback TCP server on Windows that serves newline-delimited
 * JSON-RPC MCP requests from the VPS reverse SSH tunnel.
 */
export async function startLocalMcpTcpBridge(
  handler: LocalMcpBridgeHandler,
): Promise<ActiveMcpTcpBridge> {
  const token = randomBytes(24).toString('hex');
  const remotePort = 43000 + Math.floor(Math.random() * 14000);
  const sockets = new Set<net.Socket>();
  interface InFlightEntry {
    id: string | number | null;
    method: string;
    toolName?: string;
    promise: Promise<unknown>;
  }
  const inFlightBySocket = new Map<net.Socket, Map<string, InFlightEntry>>();
  let closingReason: string | null = null;
  let closed = false;
  const stats: McpTcpBridgeStats = {
    connections: 0,
    authenticated: 0,
    authRejected: 0,
    requests: 0,
  };

  const server = net.createServer((socket) => {
    stats.connections += 1;
    sockets.add(socket);
    const socketInFlight = new Map<string, InFlightEntry>();
    inFlightBySocket.set(socket, socketInFlight);
    socket.setKeepAlive(true, 10000);
    let authed = false;
    let buf = '';
    const decoder = new StringDecoder('utf8');

    socket.on('data', (chunk: Buffer) => {
      buf += decoder.write(chunk);
      let idx: number;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }

        if (!authed) {
          if (msg.type === 'myharness.auth' && msg.token === token) {
            authed = true;
            stats.authenticated += 1;
            continue;
          }
          stats.authRejected += 1;
          socket.destroy();
          return;
        }

        stats.requests += 1;
        const rpc = msg as unknown as JsonRpcRequest;
        const hasId = rpc.id !== undefined;
        const id = rpc.id ?? null;
        const method = String(rpc.method ?? '');
        const toolName =
          method === 'tools/call' && rpc.params && typeof rpc.params === 'object'
            ? String((rpc.params as { name?: unknown }).name ?? '')
            : undefined;

        if (closingReason) {
          if (hasId && !socket.destroyed) {
            const errResp = buildRestartErrorResponse(id, method, closingReason);
            socket.write(`${JSON.stringify(errResp)}\n`, 'utf8');
          }
          continue;
        }

        const reqKey = hasId ? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : null;
        const work = handler.handleJsonRpc(rpc).then((resp) => {
          if (reqKey) {
            // If shutdown already sent a fast-fail response for this request, suppress duplicate response
            if (!socketInFlight.has(reqKey)) return;
            socketInFlight.delete(reqKey);
          }
          if (resp && !socket.destroyed) {
            socket.write(`${JSON.stringify(resp)}\n`, 'utf8');
          }
        });
        if (reqKey) {
          socketInFlight.set(reqKey, { id, method, toolName, promise: work });
        }
        void work.catch(() => {
          if (reqKey) socketInFlight.delete(reqKey);
        });
      }
    });

    const cleanupSocket = () => {
      sockets.delete(socket);
      inFlightBySocket.delete(socket);
    };
    socket.on('close', cleanupSocket);
    socket.on('error', cleanupSocket);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind local MCP bridge loopback port');
  }

  const bridge: ActiveMcpTcpBridge = {
    localPort: addr.port,
    remotePort,
    token,
    stats,
    close: async (reason?: string) => {
      if (closed) return;
      closed = true;
      activeMcpBridges.delete(bridge);

      if (reason) {
        closingReason = reason;
        // Briefly let already-executing fast atomic file writes finish cleanly before failing remaining RPCs
        const fastWritePromises: Array<Promise<unknown>> = [];
        for (const map of inFlightBySocket.values()) {
          for (const entry of map.values()) {
            if (entry.toolName === 'workspace_write' || entry.toolName === 'workspace_edit') {
              fastWritePromises.push(entry.promise);
            }
          }
        }
        if (fastWritePromises.length > 0) {
          await Promise.race([
            Promise.allSettled(fastWritePromises),
            new Promise((r) => setTimeout(r, 350)),
          ]);
        }

        // Fast-fail every remaining in-flight RPC so remote Claude gets an explicit restart error immediately
        let flushedAny = false;
        for (const [sock, map] of inFlightBySocket.entries()) {
          if (sock.destroyed || map.size === 0) continue;
          const entries = Array.from(map.values());
          map.clear();
          for (const entry of entries) {
            const errResp = buildRestartErrorResponse(entry.id, entry.method, reason);
            try {
              sock.write(`${JSON.stringify(errResp)}\n`, 'utf8');
              flushedAny = true;
            } catch {
              // ignore broken socket
            }
          }
        }
        if (flushedAny) {
          for (const s of sockets) {
            try {
              if (!s.destroyed) s.end();
            } catch {
              // ignore
            }
          }
          await new Promise((r) => setTimeout(r, 150));
        }
      }

      for (const s of sockets) s.destroy();
      sockets.clear();
      inFlightBySocket.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  activeMcpBridges.add(bridge);
  return bridge;
}

export function pickRemoteForwardPort(): number {
  return 43000 + Math.floor(Math.random() * 14000);
}

export function loadRemoteRelaySource(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.join(dir, 'remote-relay.py');
  if (fs.existsSync(candidate)) {
    return fs.readFileSync(candidate, 'utf8');
  }
  const srcFallback = path.resolve(dir, '..', '..', 'src', 'bridge', 'remote-relay.py');
  return fs.readFileSync(srcFallback, 'utf8');
}

export function loadRemoteSessionHostSource(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.join(dir, 'remote-session-host.py');
  if (fs.existsSync(candidate)) {
    return fs.readFileSync(candidate, 'utf8');
  }
  const srcFallback = path.resolve(dir, '..', '..', 'src', 'bridge', 'remote-session-host.py');
  return fs.readFileSync(srcFallback, 'utf8');
}

export function buildSshBaseArgs(profile: VpsProfile, reverseForward?: { remotePort: number; localPort: number }): string[] {
  if (!/^[A-Za-z0-9._-]+$/.test(profile.host)) {
    throw new Error(`Invalid SSH host: ${profile.host}`);
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(profile.username)) {
    throw new Error(`Invalid SSH username: ${profile.username}`);
  }
  if (profile.runAsUser && !/^[a-z_][a-z0-9_-]{0,31}$/.test(profile.runAsUser)) {
    throw new Error(`Invalid runAsUser: ${profile.runAsUser}`);
  }

  const usePassword = profile.authMethod === 'password';

  const args: string[] = [
    '-F',
    'none',
    '-T',
    '-p',
    String(profile.port || 22),
    '-l',
    profile.username,
    '-o',
    'ConnectTimeout=18',
    '-o',
    'IPQoS=none',
    '-o',
    'TCPKeepAlive=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=8',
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

  if (reverseForward) {
    args.push('-R', `127.0.0.1:${reverseForward.remotePort}:127.0.0.1:${reverseForward.localPort}`);
  }

  args.push('--', profile.host);
  return args;
}

/**
 * Ensures a tiny cross-platform SSH_ASKPASS helper exists that outputs MYHARNESS_SSH_PASS
 * verbatim via Node.js (immune to cmd.exe/shell special character escaping issues).
 */
export function buildSshEnv(profile: VpsProfile, password?: string | null): NodeJS.ProcessEnv {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  if (profile.authMethod !== 'password' || !password) {
    return baseEnv;
  }

  const helperDir = path.join(os.tmpdir(), 'myharness-askpass');
  fs.mkdirSync(helperDir, { recursive: true });
  const jsHelper = path.join(helperDir, 'askpass.cjs');
  if (!fs.existsSync(jsHelper)) {
    fs.writeFileSync(jsHelper, 'process.stdout.write(process.env.MYHARNESS_SSH_PASS || "");\n', 'utf8');
  }

  let askpassBin: string;
  if (process.platform === 'win32') {
    askpassBin = path.join(helperDir, 'askpass.cmd');
    fs.writeFileSync(askpassBin, `@echo off\r\n"${process.execPath}" "${jsHelper}"\r\n`, 'utf8');
  } else {
    askpassBin = path.join(helperDir, 'askpass.sh');
    fs.writeFileSync(askpassBin, `#!/bin/sh\nexec "${process.execPath}" "${jsHelper}"\n`, { mode: 0o700 });
  }

  return {
    ...baseEnv,
    SSH_ASKPASS: askpassBin,
    SSH_ASKPASS_REQUIRE: 'force',
    DISPLAY: 'myharness:0',
    MYHARNESS_SSH_PASS: password,
  };
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
