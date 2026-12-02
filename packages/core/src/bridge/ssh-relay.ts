import fs from 'node:fs';
import net from 'node:net';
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
  close: () => Promise<void>;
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
  const stats: McpTcpBridgeStats = {
    connections: 0,
    authenticated: 0,
    authRejected: 0,
    requests: 0,
  };

  const server = net.createServer((socket) => {
    stats.connections += 1;
    sockets.add(socket);
    socket.setKeepAlive(true, 10000);
    let authed = false;
    let buf = '';

    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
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
        void handler.handleJsonRpc(msg as unknown as JsonRpcRequest).then((resp) => {
          if (resp && !socket.destroyed) {
            socket.write(`${JSON.stringify(resp)}\n`, 'utf8');
          }
        });
      }
    });

    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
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

  return {
    localPort: addr.port,
    remotePort,
    token,
    stats,
    close: async () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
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
