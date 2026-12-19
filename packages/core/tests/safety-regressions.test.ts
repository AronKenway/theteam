import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { FileCheckpointManager } from '../src/runtime/file-checkpoint.js';
import { readLabNotebook, saveLabNotebook } from '../src/storage/lab-notebook-store.js';
import { JsonLineParser } from '../src/adapters/jsonl-parser.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import { validateReleaseDownloadUrl, verifyUpdateFeedSignature } from '../src/runtime/updater.js';
import { isAllowedLocalOrigin, isAllowedLoopbackHost, startDaemonServer } from '../src/server/index.js';
import WebSocket from 'ws';
import { extractClientIp } from '../src/server/remote-gateway.js';
import { HarnessOrchestrator } from '../src/runtime/orchestrator.js';
import { HarnessStore } from '../src/storage/workspace-store.js';
import type { WorkspaceConfig } from '@theteam/shared';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Data-safety & security regression suite (v0.1.40)', () => {
  it('never misclassifies a shrunk pre-existing >512KiB file as newly created, and guards post-run manual edits on rewind', () => {
    const dataDir = makeTempDir('theteam-cp-data-');
    const wsRoot = makeTempDir('theteam-cp-ws-');
    const cp = new FileCheckpointManager(dataDir);

    // 1. Pre-existing large file (>512 KiB) + normal small code file
    const bigCsv = path.join(wsRoot, 'results.csv');
    fs.writeFileSync(bigCsv, 'x'.repeat(600 * 1024), 'utf8');
    const scriptFile = path.join(wsRoot, 'solver.py');
    fs.writeFileSync(scriptFile, 'print("v1")\n', 'utf8');

    cp.captureBeforeRun({ runId: 'r1', taskId: 't1', workspaceId: 'w1', workspaceRoot: wsRoot });

    // AI shrinks bigCsv below 512 KiB, modifies solver.py, and creates a genuine new file
    fs.writeFileSync(bigCsv, 'a,b\n1,2\n', 'utf8');
    fs.writeFileSync(scriptFile, 'print("v2-ai")\n', 'utf8');
    const brandNew = path.join(wsRoot, 'scratch_ai.txt');
    fs.writeFileSync(brandNew, 'temp\n', 'utf8');

    const changes = cp.finalizeAfterRun('r1');
    // results.csv existed before the run -> MUST NOT be marked as "created"!
    expect(changes.find((c) => c.relPath === 'results.csv')).toBeUndefined();
    expect(changes.find((c) => c.relPath === 'scratch_ai.txt')?.kind).toBe('created');
    expect(changes.find((c) => c.relPath === 'solver.py')?.kind).toBe('modified');

    // User manually edits solver.py AFTER the run finished
    fs.writeFileSync(scriptFile, 'print("v3-user-manual-edit")\n', 'utf8');

    const rev = cp.revertFilesForRuns(['r1'], wsRoot);
    // Genuine new file is cleanly deleted
    expect(fs.existsSync(brandNew)).toBe(false);
    expect(rev.revertedFiles).toContain('scratch_ai.txt');
    // Pre-existing shrunk bigCsv is STILL ON DISK (never deleted!)
    expect(fs.existsSync(bigCsv)).toBe(true);
    // User's post-run manual edit to solver.py is protected by conflict detection!
    expect(fs.readFileSync(scriptFile, 'utf8')).toBe('print("v3-user-manual-edit")\n');
    expect(rev.failedFiles.some((f) => f.relPath === 'solver.py' && f.error.includes('手动'))).toBe(true);
  });

  it('strips UTF-8 BOM cleanly in lab-notebook.json and backs up corrupt JSON instead of wiping entries', () => {
    const wsRoot = makeTempDir('theteam-lab-');
    const ws: WorkspaceConfig = {
      id: 'w1',
      name: 'LabTest',
      rootPath: wsRoot,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    saveLabNotebook(ws, {
      workspaceId: ws.id,
      workspaceName: ws.name,
      sectionOrder: ['仿真'],
      entries: [
        {
          id: 'e1',
          title: '基准实验',
          date: '2026-12-15',
          section: '仿真',
          status: 'active',
          tags: ['CFD'],
          bodyMd: '结果正常',
          figures: [],
          sortOrder: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      markdownFilePath: 'LAB_NOTEBOOK.md',
      updatedAt: new Date().toISOString(),
    });

    const jsonPath = path.join(wsRoot, '.theteam', 'lab-notebook.json');
    const raw = fs.readFileSync(jsonPath, 'utf8');
    // Simulate PowerShell 5 writing UTF-8 with BOM
    fs.writeFileSync(jsonPath, `\uFEFF${raw}`, 'utf8');
    const loaded = readLabNotebook(ws);
    expect(loaded.entries).toHaveLength(1);
    expect(loaded.entries[0].title).toBe('基准实验');

    // Corrupt the JSON -> must throw AND create a .corrupt-*.bak backup rather than silently returning []
    fs.writeFileSync(jsonPath, '{"entries": [BROKEN', 'utf8');
    expect(() => readLabNotebook(ws)).toThrow(/解析失败/);
    const backups = fs.readdirSync(path.dirname(jsonPath)).filter((f) => f.includes('.corrupt-') && f.endsWith('.bak'));
    expect(backups.length).toBeGreaterThanOrEqual(1);
  });

  it('decodes multi-byte Chinese UTF-8 characters split across chunks without U+FFFD corruption', () => {
    const received: Array<Record<string, unknown>> = [];
    const parser = new JsonLineParser((obj) => received.push(obj));
    const fullBuf = Buffer.from(`${JSON.stringify({ text: '中国计量大学光学燃烧诊断实验数据完整无乱码' })}\n`, 'utf8');
    // Feed 1 byte at a time to force every single 3-byte Chinese character across chunk boundaries!
    for (let i = 0; i < fullBuf.length; i++) {
      parser.feed(fullBuf.subarray(i, i + 1));
    }
    parser.flush();
    expect(received).toHaveLength(1);
    expect(received[0].text).toBe('中国计量大学光学燃烧诊断实验数据完整无乱码');
    expect(String(received[0].text)).not.toContain('\uFFFD');
  });

  it('preserves verbatim local paths in workspace_read, fails fast on missing workspace in search, and blocks chained guided shell commands', async () => {
    const wsRoot = makeTempDir('theteam-mcp-safe-');
    const sampleM = path.join(wsRoot, 'run_sim.m');
    const originalBody = `addpath('${os.homedir().replace(/\\/g, '\\\\')}\\matlab_lib');\ndisp('ok');\n`;
    fs.writeFileSync(sampleM, originalBody, 'utf8');

    const approvalsAsked: string[] = [];
    const handler = new LocalMcpBridgeHandler({
      runId: 'run-safe',
      provider: 'claude-vps',
      workspaceRoot: wsRoot,
      permission: 'guided',
      emit: () => {},
      requestApproval: async (req) => {
        approvalsAsked.push(req.summary);
        return 'deny';
      },
    });

    // 1. workspace_read must NOT corrupt local home paths inside source files
    const readRes = (await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'workspace_read', arguments: { path: '/workspace/run_sim.m' } },
    })) as { result?: { content?: Array<{ text?: string }> } };
    const readText = readRes.result?.content?.[0]?.text ?? '';
    expect(readText).toContain(os.homedir().replace(/\\/g, '\\\\'));
    expect(readText).not.toContain('/home/user');

    // 2. Chained shell command starting with "ls;" must NOT bypass guided approval
    const shellRes = (await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'workspace_shell', arguments: { command: 'ls; Remove-Item -Force run_sim.m' } },
    })) as { error?: { message?: string }; result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    expect(approvalsAsked.length).toBe(1);
    expect(shellRes.error || shellRes.result?.isError).toBeTruthy();

    // 3. workspace_search on missing workspace root throws explicit error instead of returning "No matches found."
    const missingHandler = new LocalMcpBridgeHandler({
      runId: 'run-missing',
      provider: 'claude-vps',
      workspaceRoot: path.join(wsRoot, 'does-not-exist-folder'),
      permission: 'read-only',
      emit: () => {},
      requestApproval: async () => 'deny',
    });
    const searchRes = (await missingHandler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'workspace_search', arguments: { query: 'anything' } },
    })) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    expect(searchRes.result?.isError).toBe(true);
    expect(searchRes.result?.content?.[0]?.text).toContain('工作区目录不存在');
  });

  it('blocks path-traversal in updater URL validation and enforces strict loopback CORS / Host / Content-Type guards', async () => {
    // 1. Updater URL traversal, credential injection, and forged signature blocked
    expect(() =>
      validateReleaseDownloadUrl(
        'https://github.com/AronKenway/theteam/releases/download/../../../../attacker/repo/releases/download/v1/evil.exe',
        'evil.exe',
      ),
    ).toThrow();
    expect(() =>
      validateReleaseDownloadUrl(
        'https://github.com/AronKenway/theteam/releases/download/%2e%2e/%2e%2e/attacker/evil.exe',
        'evil.exe',
      ),
    ).toThrow();
    expect(() =>
      validateReleaseDownloadUrl(
        'https://dl.aronkenway.win/releases/0.1.53/../../evil/payload.exe',
        'payload.exe',
      ),
    ).toThrow();
    expect(() =>
      validateReleaseDownloadUrl(
        'https://dl.aronkenway.win/releases/%2e%2e/evil.exe',
        'evil.exe',
      ),
    ).toThrow();
    expect(() =>
      validateReleaseDownloadUrl(
        'https://user:pass@dl.aronkenway.win/releases/0.1.53/The.Team_0.1.53_x64-setup.exe',
        'The.Team_0.1.53_x64-setup.exe',
      ),
    ).toThrow();
    expect(
      verifyUpdateFeedSignature(
        Buffer.from('{"schema":1,"version":"9.9.9"}', 'utf8'),
        Buffer.alloc(64, 0xaa).toString('base64'),
      ),
    ).toBe(false);

    // 2. Origin & Host allowlist helpers
    expect(isAllowedLocalOrigin('http://tauri.localhost')).toBe(true);
    expect(isAllowedLocalOrigin('https://tauri.localhost')).toBe(true);
    expect(isAllowedLocalOrigin('tauri://localhost')).toBe(true);
    expect(isAllowedLocalOrigin('http://127.0.0.1:47821')).toBe(true);
    expect(isAllowedLocalOrigin('http://localhost:5173')).toBe(true);
    expect(isAllowedLocalOrigin('null')).toBe(false);
    expect(isAllowedLocalOrigin('https://evil.example.com')).toBe(false);
    expect(isAllowedLoopbackHost('127.0.0.1:47821')).toBe(true);
    expect(isAllowedLoopbackHost('localhost:47821')).toBe(true);
    expect(isAllowedLoopbackHost('attacker.example.com:47821')).toBe(false);

    // 3. Remote gateway IP extraction ignores spoofed X-Forwarded-For
    const fakeReq = {
      headers: { 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '5.6.7.8' },
      socket: { remoteAddress: '::ffff:192.168.1.50' },
    } as unknown as http.IncomingMessage;
    expect(extractClientIp(fakeReq)).toBe('192.168.1.50');

    // 4. Live loopback server rejects external/null Origin and text/plain POST while allowing no-Origin local tools
    const dataDir = makeTempDir('theteam-srv-safe-');
    const store = new HarnessStore(dataDir);
    const orchestrator = new HarnessOrchestrator(store);
    const srv = await startDaemonServer({ host: '127.0.0.1', port: 0, orchestrator });
    try {
      const base = srv.url;

      // No Origin (local AI HTTP bridge / curl) -> 200 OK
      const okNoOrigin = await fetch(`${base}/api/health`);
      expect(okNoOrigin.status).toBe(200);

      // Allowed Tauri origin -> 200 OK with exact ACAO header
      const okTauri = await fetch(`${base}/api/health`, {
        headers: { Origin: 'http://tauri.localhost' },
      });
      expect(okTauri.status).toBe(200);
      expect(okTauri.headers.get('access-control-allow-origin')).toBe('http://tauri.localhost');

      // External webpage origin -> 403 Forbidden
      const badWeb = await fetch(`${base}/api/health`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      expect(badWeb.status).toBe(403);
      expect(badWeb.headers.get('access-control-allow-origin')).toBeNull();

      // Sandboxed iframe null origin -> 403 Forbidden
      const badIframe = await fetch(`${base}/api/health`, {
        headers: { Origin: 'null' },
      });
      expect(badIframe.status).toBe(403);

      // Browser-origin text/plain POST (simple request CSRF bypass) -> 415 Unsupported Media Type
      const badTextPost = await fetch(`${base}/api/literature/search`, {
        method: 'POST',
        headers: {
          Origin: 'http://tauri.localhost',
          'Content-Type': 'text/plain',
        },
        body: JSON.stringify({ query: 'test' }),
      });
      expect(badTextPost.status).toBe(415);

      // Cross-origin WebSocket hijack -> rejected (unexpected-response 403 / error)
      const wsRejected = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, {
          headers: { Origin: 'https://evil.example.com' },
        });
        ws.once('open', () => {
          ws.close();
          resolve(false);
        });
        ws.once('unexpected-response', (_req, res) => {
          resolve(res.statusCode === 403);
        });
        ws.once('error', () => resolve(true));
      });
      expect(wsRejected).toBe(true);
    } finally {
      await srv.close();
    }
  });
});
