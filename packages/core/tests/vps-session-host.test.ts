import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import {
  loadRemoteRelaySource,
  loadRemoteSessionHostSource,
  shutdownAllMcpBridges,
  startLocalMcpTcpBridge,
} from '../src/bridge/ssh-relay.js';
import { buildRemoteClaudeAbort, buildRemoteClaudeAttach } from '../src/adapters/vps-claude.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-host-test-'));
  tempDirs.push(dir);
  return dir;
}

function findLocalPython(): string | null {
  for (const bin of ['python3', 'python']) {
    const res = spawnSync(bin, ['--version'], { stdio: 'pipe', windowsHide: true });
    if (res.status === 0) return bin;
  }
  return null;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Pure-Memory VPS Session Host & Idempotent MCP Bridge', () => {
  it('deduplicates replayed JSON-RPC requests by id in LocalMcpBridgeHandler', async () => {
    const wsDir = makeTempDir();
    fs.writeFileSync(path.join(wsDir, 'note.txt'), 'hello-world', 'utf8');

    const startedTools: string[] = [];
    const handler = new LocalMcpBridgeHandler({
      runId: 'run-idem',
      provider: 'claude-vps',
      workspaceRoot: wsDir,
      permission: 'full-auto',
      emit: (ev) => {
        if (ev.type === 'tool.started') startedTools.push(ev.toolName);
      },
      requestApproval: async () => 'allow-once',
    });

    const req = {
      jsonrpc: '2.0' as const,
      id: 42,
      method: 'tools/call',
      params: { name: 'workspace_read', arguments: { path: '/workspace/note.txt' } },
    };

    const [r1, r2] = await Promise.all([handler.handleJsonRpc(req), handler.handleJsonRpc(req)]);
    const r3 = await handler.handleJsonRpc(req);

    expect(r1).toEqual(r2);
    expect(r3).toEqual(r1);
    // Tool must have executed only ONCE despite 3 identical id=42 deliveries
    expect(startedTools).toHaveLength(1);
  });

  it('builds valid attach and abort commands with runAsUser wrapping', () => {
    const profile = {
      id: 'p1',
      name: 'VPS',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
      authMethod: 'key' as const,
      hasPassword: false,
      runAsUser: 'claudeweb',
    };

    const attach = buildRemoteClaudeAttach({
      profile,
      ctrlPort: 51234,
      hostToken: 'tok-1',
      fromSeq: 7,
      mcpPort: 44001,
    });
    expect(attach.remoteCommand).toContain('claudeweb');
    expect(JSON.parse(attach.stdinJson)).toEqual({
      ctrlPort: 51234,
      hostToken: 'tok-1',
      fromSeq: 7,
      mcpPort: 44001,
    });

    const abort = buildRemoteClaudeAbort({
      profile,
      ctrlPort: 51234,
      hostToken: 'tok-1',
    });
    expect(abort.remoteCommand).toContain('claudeweb');
    expect(JSON.parse(abort.stdinJson)).toEqual({
      ctrlPort: 51234,
      hostToken: 'tok-1',
    });
  });

  it('survives abrupt client disconnect and streams missed lines seamlessly on re-attach', async () => {
    const pyBin = findLocalPython();
    if (!pyBin) return; // Skip cleanly if runner has no local python

    const dir = makeTempDir();
    const fakeClaudePy = path.join(dir, 'fake_claude.py');
    fs.writeFileSync(
      fakeClaudePy,
      [
        'import json, sys, time',
        'for i in range(4):',
        '    print(json.dumps({"idx": i, "msg": f"line-{i}"}), flush=True)',
        '    time.sleep(0.35)',
      ].join('\n'),
      'utf8',
    );

    const hostScript = loadRemoteSessionHostSource();
    const relayScript = loadRemoteRelaySource();
    const hostToken = 'test-host-token-123';
    const mcpToken = 'test-mcp-token-456';

    const payload = JSON.stringify({
      claudeBin: pyBin,
      args: ['-u', fakeClaudePy],
      remotePort: 59999,
      mcpToken,
      hostToken,
      relay: relayScript,
      hostScript,
      prompt: 'hi',
      systemAppend: 'sys',
      extraHttpMcps: [],
    });

    const launcher = spawn(
      pyBin,
      [
        '-I',
        '-B',
        '-u',
        '-c',
        'import json, sys; raw = sys.stdin.read(); p = json.loads(raw); exec(compile(p["hostScript"], "host.py", "exec"), {"__name__": "__main__", "__theteam_raw_payload__": raw})',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );

    launcher.stdin.write(payload, 'utf8');
    launcher.stdin.end();

    let ctrlPort = 0;
    const receivedSeqs: Array<{ seq: number; line: string }> = [];

    await new Promise<void>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for initial host line')), 8000);
      launcher.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let idx: number;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (obj.__theteam_host__ === true) {
            ctrlPort = Number(obj.ctrlPort);
          } else if (typeof obj.__theteam_seq__ === 'number') {
            receivedSeqs.push({ seq: obj.__theteam_seq__, line: String(obj.line) });
            // Simulate abrupt SSH drop right after receiving seq 0!
            clearTimeout(timer);
            launcher.kill();
            resolve();
            return;
          }
        }
      });
      launcher.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(ctrlPort).toBeGreaterThan(0);
    expect(receivedSeqs).toHaveLength(1);
    expect(receivedSeqs[0].seq).toBe(0);

    // Wait 500ms while disconnected (fake_claude keeps producing lines into RAM buffer!)
    await new Promise((r) => setTimeout(r, 500));

    // Re-attach from seq=1 directly to ctrlPort
    let eofExitCode: number | null = null;
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: ctrlPort }, () => {
        sock.write(
          `${JSON.stringify({ cmd: 'attach', token: hostToken, fromSeq: 1, mcpPort: 59998 })}\n`,
          'utf8',
        );
      });
      let buf = '';
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('Timed out waiting for re-attach EOF'));
      }, 8000);

      sock.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let idx: number;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (typeof obj.__theteam_seq__ === 'number') {
            receivedSeqs.push({ seq: obj.__theteam_seq__, line: String(obj.line) });
          } else if (obj.__theteam_eof__ === true) {
            eofExitCode = Number(obj.exitCode);
            clearTimeout(timer);
            sock.end();
            resolve();
            return;
          }
        }
      });
      sock.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(eofExitCode).toBe(0);
    expect(receivedSeqs.map((x) => x.seq)).toEqual([0, 1, 2, 3]);
    expect(receivedSeqs.map((x) => JSON.parse(x.line).msg)).toEqual(['line-0', 'line-1', 'line-2', 'line-3']);
  }, 15000);

  it('fast-fails in-flight MCP requests with explicit restart message when local bridge shuts down', async () => {
    const wsDir = makeTempDir();
    let releaseBlockedTool: (() => void) | null = null;
    const handler = new LocalMcpBridgeHandler({
      runId: 'run-restart-fail',
      provider: 'claude-vps',
      workspaceRoot: wsDir,
      permission: 'guided',
      emit: () => {},
      // Block intentionally inside guided approval to keep workspace_shell in-flight during restart
      requestApproval: () =>
        new Promise((resolve) => {
          releaseBlockedTool = () => resolve('deny');
        }),
    });

    const bridge = await startLocalMcpTcpBridge(handler);
    const client = net.createConnection({ host: '127.0.0.1', port: bridge.localPort });
    try {
      await new Promise<void>((resolve, reject) => {
        client.once('connect', resolve);
        client.once('error', reject);
      });
      client.write(`${JSON.stringify({ type: 'myharness.auth', token: bridge.token })}\n`, 'utf8');
      client.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'workspace_shell', arguments: { command: 'node -e "console.log(1)"' } },
        })}\n`,
        'utf8',
      );

      // Give server a moment to enter the blocked tool call
      await new Promise((r) => setTimeout(r, 120));

      const respPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('Timed out waiting for restart error frame')), 4000);
        client.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) {
            clearTimeout(timer);
            resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
          }
        });
      });

      const t0 = Date.now();
      await shutdownAllMcpBridges('harness-restarting');
      const resp = await respPromise;
      const elapsedMs = Date.now() - t0;

      expect(elapsedMs).toBeLessThan(2000);
      expect(resp.id).toBe(99);
      const result = resp.result as { isError: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('The Team harness is restarting');
    } finally {
      releaseBlockedTool?.();
      client.destroy();
      await bridge.close();
    }
  }, 10_000);

  it('fast-fails pending MCP calls inside McpProxyForwarder when upstream stays dead (instead of hanging 180s)', async () => {
    const pyBin = findLocalPython();
    if (!pyBin) return;

    const hostScript = loadRemoteSessionHostSource();
    const runnerCode = [
      'import json, os, socket, sys, time',
      'os.environ["MYHARNESS_MCP_DISCONNECT_FAIL_SEC"] = "0.7"',
      'ns = {"__name__": "theteam_host_mod"}',
      'exec(compile(sys.stdin.read(), "remote-session-host.py", "exec"), ns)',
      '# Pick a guaranteed unused local port by binding & closing immediately',
      'tmp = socket.socket(socket.AF_INET, socket.SOCK_STREAM)',
      'tmp.bind(("127.0.0.1", 0))',
      'dead_port = tmp.getsockname()[1]',
      'tmp.close()',
      'proxy = ns["McpProxyForwarder"](dead_port, "tok-fastfail")',
      'try:',
      '    cli = socket.create_connection(("127.0.0.1", proxy.proxy_port), timeout=5)',
      '    cli.settimeout(6.0)',
      '    cli.sendall((json.dumps({"type": "myharness.auth", "token": "tok-fastfail"}) + "\\n").encode())',
      '    t0 = time.monotonic()',
      '    cli.sendall((json.dumps({"jsonrpc": "2.0", "id": 77, "method": "tools/call", "params": {"name": "workspace_write", "arguments": {"path": "/workspace/x.txt", "content": "hi"}}}) + "\\n").encode())',
      '    resp_line = cli.makefile("rb", buffering=0).readline().decode("utf-8")',
      '    elapsed = time.monotonic() - t0',
      '    print(json.dumps({"elapsed": elapsed, "resp": json.loads(resp_line)}))',
      '    cli.close()',
      'finally:',
      '    proxy.stop()',
    ].join('\n');

    const res = spawnSync(pyBin, ['-I', '-B', '-u', '-c', runnerCode], {
      input: hostScript,
      encoding: 'utf8',
      timeout: 12_000,
      windowsHide: true,
    });
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim()) as {
      elapsed: number;
      resp: { id: number; result: { isError: boolean; content: Array<{ text: string }> } };
    };
    expect(out.elapsed).toBeLessThan(5.0);
    expect(out.resp.id).toBe(77);
    expect(out.resp.result.isError).toBe(true);
    expect(out.resp.result.content[0].text).toContain('disconnected or is restarting');
  }, 15_000);
});
