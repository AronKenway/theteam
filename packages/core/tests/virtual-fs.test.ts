import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAgyArgs, buildGeminiArgs } from '../src/adapters/local-gemini.js';
import { buildCodexArgs } from '../src/adapters/local-codex.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import { VirtualPathMapper, WorkspaceSandboxError } from '../src/bridge/virtual-fs.js';
import { ContextEngine } from '../src/context/context-engine.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'myharness-vfs-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('VirtualPathMapper', () => {
  it('maps /workspace and relative paths inside root cleanly', () => {
    const root = makeTempDir();
    const mapper = new VirtualPathMapper(root);
    const resolved = mapper.toHostPath('/workspace/src/app.ts');
    expect(resolved).toBe(path.join(fs.realpathSync(root), 'src', 'app.ts'));
    expect(mapper.toVirtualPath(resolved)).toBe('/workspace/src/app.ts');
  });

  it('blocks ../ path traversal and absolute host paths', () => {
    const root = makeTempDir();
    const mapper = new VirtualPathMapper(root);
    expect(() => mapper.toHostPath('/workspace/../../etc/passwd')).toThrow(WorkspaceSandboxError);
    expect(() => mapper.toHostPath('../outside.txt')).toThrow(WorkspaceSandboxError);
    expect(() => mapper.toHostPath('C:\\Windows\\System32\\cmd.exe')).toThrow(WorkspaceSandboxError);
    expect(() => mapper.toHostPath('/etc/hosts')).toThrow(WorkspaceSandboxError);
  });

  it('sanitizes host paths, home directory, and username from outputs', () => {
    const root = makeTempDir();
    const mapper = new VirtualPathMapper(root);
    const raw = `Error at ${path.join(root, 'src', 'index.ts')} on ${os.hostname()} home=${os.homedir()}`;
    const clean = mapper.sanitizeOutput(raw);
    expect(clean).toContain('/workspace');
    expect(clean).not.toContain(root);
    expect(clean).not.toContain(os.homedir());
    if (os.hostname().length > 2) {
      expect(clean).toContain('on workstation');
    }
  });

  it('preserves filenames containing hostname and redacts JSON-escaped Windows root paths consistently', async () => {
    const root = makeTempDir();
    const host = os.hostname();
    const logName = `bench_${host}.log`;
    fs.writeFileSync(path.join(root, logName), `benchmark output for ${logName}\n`, 'utf8');
    fs.writeFileSync(path.join(root, host), 'bare hostname file\n', 'utf8');

    const mapper = new VirtualPathMapper(root);

    // JSON-escaped double backslashes (e.g. from compute_run / workspace_shell JSON payloads) MUST also redact to /workspace
    const jsonPayload = JSON.stringify({ cwd: root, file: path.join(root, logName), host });
    const sanitizedJson = mapper.sanitizeOutput(jsonPayload);
    expect(sanitizedJson).toContain('"/workspace"');
    expect(sanitizedJson).toContain(logName);
    expect(sanitizedJson).not.toContain(root.replace(/\\/g, '\\\\'));
    if (host.length > 2) {
      expect(sanitizedJson).toContain('"host":"workstation"');
    }

    // End-to-end MCP: workspace_tree must return the real readable filename so workspace_read never gets ENOENT
    const mcp = new LocalMcpBridgeHandler({
      runId: 'run-host-fname',
      provider: 'claude-vps',
      workspaceRoot: root,
      permission: 'read-only',
      emit: () => {},
      requestApproval: async () => 'deny',
    });
    const tree = await mcp.executeTool('workspace_tree', {});
    expect(tree).toContain(`/workspace/${logName}`);
    expect(tree).toContain(`/workspace/${host}`);

    const readLog = await mcp.executeTool('workspace_read', { path: `/workspace/${logName}` });
    expect(readLog).toContain(`benchmark output for ${logName}`);

    const readBare = await mcp.executeTool('workspace_read', { path: `/workspace/${host}` });
    expect(readBare).toContain('bare hostname file');
  });

  it('builds sanitized env without leaking arbitrary secrets', () => {
    const root = makeTempDir();
    process.env.MY_TOP_SECRET_API_KEY = 'sk-super-secret';
    try {
      const mapper = new VirtualPathMapper(root);
      const env = mapper.buildSanitizedEnv();
      expect(env.MY_TOP_SECRET_API_KEY).toBeUndefined();
      expect(env.PYTHONIOENCODING).toBe('utf-8');
    } finally {
      delete process.env.MY_TOP_SECRET_API_KEY;
    }
  });

  it('supports multi-workspace extra roots with alias deduplication, strict sandbox, redaction, and MCP/CLI wiring', async () => {
    const parent = makeTempDir();
    const primary = path.join(parent, 'main-proj');
    const extra1 = path.join(parent, 'shared', 'datasets');
    const extra2 = path.join(parent, 'other', 'datasets'); // intentional duplicate basename
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(extra1, { recursive: true });
    fs.mkdirSync(extra2, { recursive: true });
    fs.writeFileSync(path.join(primary, 'index.ts'), 'export const MAIN_TOKEN = 1;\n', 'utf8');
    fs.writeFileSync(path.join(extra1, 'notes.txt'), 'MULTI_ROOT_MARKER_ONE\n', 'utf8');
    fs.writeFileSync(path.join(extra2, 'readme.txt'), 'MULTI_ROOT_MARKER_TWO\n', 'utf8');

    const mapper = new VirtualPathMapper(primary, [extra1, extra2, primary]);
    expect(mapper.extraMounts.map((m) => m.virtualRoot)).toEqual(['/extra/datasets', '/extra/datasets-2']);

    // Resolution & round-trip virtual mapping
    const host1 = mapper.toHostPath('/extra/datasets/notes.txt');
    expect(host1).toBe(path.join(fs.realpathSync(extra1), 'notes.txt'));
    expect(mapper.toVirtualPath(host1)).toBe('/extra/datasets/notes.txt');
    const host2 = mapper.toHostPath('/extra/datasets-2/readme.txt');
    expect(host2).toBe(path.join(fs.realpathSync(extra2), 'readme.txt'));

    // Sandbox rejects traversal out of extra mount and unknown mounts
    expect(() => mapper.toHostPath('/extra/datasets/../../main-proj/index.ts')).toThrow(WorkspaceSandboxError);
    expect(() => mapper.toHostPath('/extra/unknown/file.txt')).toThrow(WorkspaceSandboxError);
    expect(() => mapper.toHostPath('/extra')).toThrow(WorkspaceSandboxError);

    // Output redaction hides extra real host paths
    const redacted = mapper.sanitizeOutput(`Found in ${path.join(extra1, 'notes.txt')} and ${path.join(extra2, 'readme.txt')}`);
    expect(redacted).toContain('/extra/datasets');
    expect(redacted).toContain('/extra/datasets-2');
    expect(redacted).not.toContain(extra1);
    expect(redacted).not.toContain(extra2);

    // LocalMcpBridgeHandler lists, reads, and searches across primary + extra mounts
    const mcp = new LocalMcpBridgeHandler({
      runId: 'test-run',
      provider: 'claude-vps',
      workspaceRoot: primary,
      extraWorkspaceRoots: [extra1, extra2],
      permission: 'read-only',
      emit: () => {},
      requestApproval: async () => 'allow-once',
    });
    const tree = await mcp.executeTool('workspace_tree', {});
    expect(tree).toContain('/workspace/index.ts');
    expect(tree).toContain('/extra/datasets/');
    expect(tree).toContain('/extra/datasets-2/');

    const readExtra = await mcp.executeTool('workspace_read', { path: '/extra/datasets/notes.txt' });
    expect(readExtra).toContain('MULTI_ROOT_MARKER_ONE');

    const searchAll = await mcp.executeTool('workspace_search', { query: 'MULTI_ROOT_MARKER' });
    expect(searchAll).toContain('/extra/datasets/notes.txt');
    expect(searchAll).toContain('/extra/datasets-2/readme.txt');

    // Store persistence + ContextEngine <workspace_folders> rendering
    const dataDir = makeTempDir();
    const store = new HarnessStore(dataDir);
    try {
      const ws = store.createWorkspace({
        name: 'MultiProj',
        rootPath: primary,
        extraRootPaths: [extra1, extra2, primary],
      });
      expect(ws.extraRootPaths).toEqual([path.resolve(extra1), path.resolve(extra2)]);
      const task = store.createTask(ws.id, 'Test');
      const ctxEngine = new ContextEngine(store);
      const pack = await ctxEngine.buildPack(ws.id, task.id);

      const claudePrompt = ctxEngine.renderDispatchPrompt({
        runId: 'r1',
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'guided',
        sessionStrategy: 'fresh',
        userMessage: 'hi',
        contextPack: pack,
        requireStructuredHandoff: false,
      });
      expect(claudePrompt).toContain('<workspace_folders>');
      expect(claudePrompt).toContain('/extra/datasets');
      expect(claudePrompt).not.toContain(extra1);

      const geminiPrompt = ctxEngine.renderDispatchPrompt({
        runId: 'r2',
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'gemini-local',
        permission: 'guided',
        sessionStrategy: 'fresh',
        userMessage: 'hi',
        contextPack: pack,
        requireStructuredHandoff: false,
      });
      expect(geminiPrompt).toContain('<workspace_folders>');
      expect(geminiPrompt).toContain(path.resolve(extra1));

      // Verify CLI arg builders emit --add-dir / --include-directories
      const baseReq = {
        runId: 'r3',
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'gemini-local' as const,
        permission: 'guided' as const,
        sessionStrategy: 'fresh' as const,
        userMessage: 'hi',
        contextPack: pack,
        requireStructuredHandoff: false,
      };
      expect(buildAgyArgs(baseReq, undefined, [extra1])).toContain('--add-dir');
      expect(buildGeminiArgs(baseReq, undefined, [extra1]).args).toContain('--include-directories');
      expect(buildCodexArgs({ ...baseReq, provider: 'codex-local' }, primary, undefined, [], [extra1])).toContain(
        '--add-dir',
      );
    } finally {
      store.close();
    }
  });
});
