import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIGHTWEIGHT_GEMINI_MODEL,
  normalizeGeminiLightweightModel,
  normalizeInteractiveQuestions,
  normalizeProviderModelId,
} from '@theteam/shared';
import { CodexAppServerStartupError } from '../src/adapters/codex-app-server.js';
import { ComputeManager } from '../src/bridge/compute-manager.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import { isActualVideoFile } from '../src/bridge/video-frames.js';
import { buildGoalIterationHiddenContext } from '../src/runtime/goal-engine.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Wave A P0 correctness regressions', () => {
  it('sniffs .ts files so TypeScript source reads as text while binary MPEG-TS detects as video', async () => {
    const dir = makeTempDir('theteam-ts-sniff-');
    try {
      const tsFile = path.join(dir, 'index.ts');
      fs.writeFileSync(tsFile, 'export const answer: number = 42;\nconsole.log("你好世界");\n', 'utf8');
      expect(await isActualVideoFile(tsFile)).toBe(false);

      const mpegTsFile = path.join(dir, 'clip.ts');
      const mpegBuf = Buffer.alloc(564, 0x11);
      mpegBuf[0] = 0x47;
      mpegBuf[188] = 0x47;
      mpegBuf[376] = 0x47;
      fs.writeFileSync(mpegTsFile, mpegBuf);
      expect(await isActualVideoFile(mpegTsFile)).toBe(true);

      const mcp = new LocalMcpBridgeHandler({
        workspaceRoot: dir,
        runId: 'run-ts-read',
        provider: 'claude-vps',
        permission: 'full-auto',
        emit: () => {},
        requestApproval: async () => 'allow-once',
      });
      const rpcRes = (await mcp.handleJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'workspace_read', arguments: { path: '/workspace/index.ts' } },
      })) as { result?: { content?: Array<{ type: string; text?: string }> } };
      const text = rpcRes.result?.content?.[0]?.text ?? '';
      expect(text).toContain('export const answer: number = 42;');
      expect(text).toContain('你好世界');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('edits Windows CRLF files cleanly when oldText uses LF and preserves CRLF line endings & BOM', async () => {
    const dir = makeTempDir('theteam-crlf-edit-');
    try {
      const target = path.join(dir, 'win.py');
      fs.writeFileSync(target, '\uFEFFline1 = 1\r\nline2 = 2\r\nline3 = 3\r\n', 'utf8');
      const mcp = new LocalMcpBridgeHandler({
        workspaceRoot: dir,
        runId: 'run-crlf',
        provider: 'claude-vps',
        permission: 'full-auto',
        emit: () => {},
        requestApproval: async () => 'allow-once',
      });

      const rpcRes = (await mcp.handleJsonRpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'workspace_edit',
          arguments: {
            path: '/workspace/win.py',
            oldText: 'line1 = 1\nline2 = 2',
            newText: 'line1 = 10\nline2 = 20',
          },
        },
      })) as { result?: { isError?: boolean } };
      expect(rpcRes.result?.isError).not.toBe(true);

      const updated = fs.readFileSync(target, 'utf8');
      expect(updated).toBe('\uFEFFline1 = 10\r\nline2 = 20\r\nline3 = 3\r\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes model IDs and interactive questions from @theteam/shared single source of truth', () => {
    expect(normalizeProviderModelId('claude-vps', 'claude-opus-5-5')).toBe('opus');
    expect(normalizeProviderModelId('gemini-local', 'gemini-3.8-flash-high')).toBe(DEFAULT_LIGHTWEIGHT_GEMINI_MODEL);
    expect(normalizeProviderModelId('gemini-local', 'gemini-4-argon')).toBe(DEFAULT_LIGHTWEIGHT_GEMINI_MODEL);
    expect(normalizeProviderModelId('gemini-local', 'gemini-4-helium-xhigh')).toBe(DEFAULT_LIGHTWEIGHT_GEMINI_MODEL);
    expect(normalizeGeminiLightweightModel('gemini-pro-orchestrator-neon')).toBe(DEFAULT_LIGHTWEIGHT_GEMINI_MODEL);
    expect(normalizeGeminiLightweightModel('gpt-oss-120b')).toBe(DEFAULT_LIGHTWEIGHT_GEMINI_MODEL);

    const qs = normalizeInteractiveQuestions([
      {
        question: '选择方案',
        options: ['方案 A', '方案 B', '其他', 'Other', '方案 A'],
        is_multi_select: true,
      },
      {
        title: 'Codex 样式',
        options: [
          { label: 'GPU', description: '更快' },
          { label: 'CPU', description: '省钱' },
        ],
      },
      {
        question: '无效单选项',
        options: ['唯一'],
      },
    ]);
    expect(qs).toHaveLength(2);
    expect(qs[0]).toEqual({
      question: '选择方案',
      options: ['方案 A', '方案 B'],
      isMultiSelect: true,
    });
    expect(qs[1]).toEqual({
      question: 'Codex 样式',
      options: ['GPU — 更快', 'CPU — 省钱'],
      isMultiSelect: false,
    });
  });

  it('keeps CodexAppServerStartupError distinct from mid-turn app-server errors', () => {
    const startupErr = new CodexAppServerStartupError('failed to spawn codex app-server');
    const midTurnErr = new Error('Codex app-server exited (code 1)');
    expect(startupErr instanceof CodexAppServerStartupError).toBe(true);
    expect(midTurnErr instanceof CodexAppServerStartupError).toBe(false);
  });

  it('retires legacy ask-user block instruction in Goal mode hidden context', () => {
    const prompt = buildGoalIterationHiddenContext(
      {
        id: 'g1',
        workspaceId: 'w1',
        taskId: 't1',
        provider: 'claude-vps',
        permission: 'full-auto',
        goalText: '完成端到端重构',
        status: 'running',
        currentIteration: 1,
        maxIterations: 8,
        steps: [],
        verifyDone: false,
        consecutiveErrors: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      { iteration: 1, reason: 'start' },
    );
    expect(prompt).toContain('禁止输出旧版 ```ask-user');
    expect(prompt).not.toContain('或 ```ask-user``` 块');
  });

  it('reads true tail bytes of large local job logs (>200KB) via getNodeJobLogs(..., { tailBytes })', async () => {
    const dataDir = makeTempDir('theteam-tail-log-');
    const store = new HarnessStore(dataDir);
    const compute = new ComputeManager(store);
    try {
      const jobId = 'loc_tail_test_01';
      const jobDir = path.join(dataDir, 'local-jobs', jobId);
      fs.mkdirSync(jobDir, { recursive: true });
      fs.writeFileSync(
        path.join(jobDir, 'meta.json'),
        JSON.stringify({
          id: jobId,
          nodeId: 'local',
          label: 'Large Log Job',
          kind: 'python',
          command: 'train.py',
          cwd: dataDir,
          status: 'failed',
          exitCode: 1,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        }),
        'utf8',
      );
      const padding = 'epoch step loss=0.1234567890\n'.repeat(10_000); // ~290 KB
      const sentinelTail = 'FINAL_TRACEBACK: CUDA out of memory at step 9999\n';
      fs.writeFileSync(path.join(jobDir, 'output.log'), padding + sentinelTail, 'utf8');

      const tail = await compute.getNodeJobLogs('local', jobId, 0, { tailBytes: 4096 });
      expect(tail.truncated).toBe(false);
      expect(tail.content).toContain('FINAL_TRACEBACK: CUDA out of memory at step 9999');
      expect(tail.offset).toBeGreaterThan(200_000);
    } finally {
      compute.closeAll();
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('enforces unique artifacts(workspace_id, path_key), pure-read listArtifacts, and cascades task delete/move', () => {
    const dataDir = makeTempDir('theteam-db-wavea-');
    const wsRoot = makeTempDir('theteam-ws-wavea-');
    const wsRoot2 = makeTempDir('theteam-ws2-wavea-');
    const store = new HarnessStore(dataDir);
    try {
      const ws1 = store.createWorkspace({ name: 'WS1', rootPath: wsRoot, storageMode: 'app-data' });
      const ws2 = store.createWorkspace({ name: 'WS2', rootPath: wsRoot2, storageMode: 'app-data' });
      const task = store.createTask(ws1.id, 'T1');

      // Write an imported-*.md doc and verify storage-mode switch preserves it
      const taskDir = path.dirname(task.specPath);
      fs.writeFileSync(path.join(taskDir, 'imported-recent.md'), '# Imported History\nhello', 'utf8');
      store.updateWorkspace(ws1.id, { storageMode: 'project-dir' });
      const updatedTask = store.getTask(task.id)!;
      const migratedImported = path.join(path.dirname(updatedTask.specPath), 'imported-recent.md');
      expect(fs.existsSync(migratedImported)).toBe(true);
      expect(fs.readFileSync(migratedImported, 'utf8')).toContain('# Imported History');

      // Artifact deduplication returns canonical ID and keeps single row
      const p1 = path.join(wsRoot, 'fig1.png');
      const a1 = store.saveArtifact({
        id: 'art-1',
        runId: 'r1',
        workspaceId: ws1.id,
        kind: 'image',
        title: 'fig1.png',
        localPath: p1,
        mimeType: 'image/png',
        createdAt: '2026-12-19T10:00:00.000Z',
      });
      const a2 = store.saveArtifact({
        id: 'art-2-new',
        runId: 'r2',
        workspaceId: ws1.id,
        kind: 'image',
        title: 'fig1.png',
        localPath: p1,
        mimeType: 'image/png',
        createdAt: '2026-12-19T10:05:00.000Z',
      });
      expect(a2.id).toBe(a1.id);
      expect(store.listArtifacts(ws1.id)).toHaveLength(1);

      // Attach watch, goal, and side-ask note, then verify moveTaskToWorkspace updates workspace_id
      store.createComputeWatch({
        workspaceId: ws1.id,
        taskId: task.id,
        provider: 'claude-vps',
        nodeId: 'local',
        nodeName: 'local',
        jobId: 'j1',
        label: 'test',
        kind: 'python',
        remoteSubdir: '',
        notifyMode: 'notify',
        startedAt: new Date().toISOString(),
      });
      const nowIso = new Date().toISOString();
      store.createGoalSession({
        id: 'goal-wavea-1',
        workspaceId: ws1.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'full-auto',
        goalText: 'test goal',
        status: 'running',
        currentIteration: 1,
        maxIterations: 4,
        steps: [],
        verifyDone: false,
        consecutiveErrors: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      store.saveSideAskNote({
        workspaceId: ws1.id,
        taskId: task.id,
        runId: 'r1',
        selectedText: 'foo',
        provider: 'gemini-local',
        turns: [{ question: 'q', answer: 'a', createdAt: new Date().toISOString() }],
      });

      store.moveTaskToWorkspace(task.id, ws2.id);
      expect(store.listComputeWatches().filter((w) => w.workspaceId === ws2.id)).toHaveLength(1);
      expect(store.listSideAskNotes(task.id)[0]?.workspaceId).toBe(ws2.id);
      expect(store.getActiveGoalForTask(task.id)?.workspaceId).toBe(ws2.id);

      // Permanently deleting the task cleans up watches, goals, and side-ask notes
      store.permanentlyDeleteTask(task.id);
      expect(store.listComputeWatches().filter((w) => w.workspaceId === ws2.id)).toHaveLength(0);
      expect(store.listSideAskNotes(task.id)).toHaveLength(0);
      expect(store.getActiveGoalForTask(task.id)).toBeNull();
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(wsRoot, { recursive: true, force: true });
      fs.rmSync(wsRoot2, { recursive: true, force: true });
    }
  });

  it('compiles compute-agent.py and remote-session-host.py cleanly and fails crashed adopted jobs with missing exit code', () => {
    const agentPath = path.resolve(process.cwd(), 'src', 'bridge', 'compute-agent.py');
    const hostPath = path.resolve(process.cwd(), 'src', 'bridge', 'remote-session-host.py');
    const pyScript = `
import importlib.util, json, pathlib, py_compile, tempfile
py_compile.compile(${JSON.stringify(agentPath)}, doraise=True)
py_compile.compile(${JSON.stringify(hostPath)}, doraise=True)

spec = importlib.util.spec_from_file_location('compute_agent_mod', ${JSON.stringify(agentPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

with tempfile.TemporaryDirectory() as td:
    root = pathlib.Path(td)
    jobs = root / 'jobs'
    # 1. Crashed adopted job with exit-wrapper, dead PID, no exit.code, no [EXIT] footer -> MUST be failed (-1)!
    jdir = jobs / 'crashed001'
    jdir.mkdir(parents=True)
    (jdir / 'meta.json').write_text(json.dumps({
        'id': 'crashed001',
        'status': 'running',
        'pid': 99999999,
        'exitCode': None,
        'hasExitWrapper': True,
        'owner': 'admin',
    }), encoding='utf-8')
    (jdir / 'output.log').write_text('started\\n' + ('step line\\n' * 30000) + 'FINAL_CRASH_LINE\\n', encoding='utf-8')

    # 1b. Legacy pre-1.7.7 adopted job (no hasExitWrapper) survives hot-upgrade gracefully
    ldir = jobs / 'legacy001'
    ldir.mkdir(parents=True)
    (ldir / 'meta.json').write_text(json.dumps({
        'id': 'legacy001',
        'status': 'running',
        'pid': 99999998,
        'exitCode': None,
        'owner': 'admin',
    }), encoding='utf-8')
    (ldir / 'output.log').write_text('done\\n', encoding='utf-8')

    state = mod.ComputeAgentState(root, 'tok')
    job = state._jobs['crashed001']
    assert job['status'] == 'failed', f"expected failed, got {job}"
    assert job['exitCode'] == -1, f"expected -1, got {job}"
    legacy = state._jobs['legacy001']
    assert legacy['status'] == 'completed', f"expected legacy completed, got {legacy}"

    # 2. True tail read returns the final crash line
    tail = state.read_job_logs('crashed001', offset=0, limit=4096, tail=True)
    assert 'FINAL_CRASH_LINE' in tail['content'], 'tail read missed end of log'
    assert tail['truncated'] is False
    print('PYTHON_AGENT_VERIFIED_OK')
`;
    const out = execFileSync('python', ['-c', pyScript], { encoding: 'utf8', windowsHide: true });
    expect(out).toContain('PYTHON_AGENT_VERIFIED_OK');
  });
});
