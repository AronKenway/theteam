import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DISPATCH_NEEDS_CONFIRMATION_MARKER,
  dispatchNeedsConfirmation,
  parseDispatchMessage,
  type NormalizedEvent,
  type PermissionTier,
  type ProviderHealth,
  type ProviderId,
  type RunRequest,
} from '@theteam/shared';
import type { PeerRunStatus, RunExecutionContext, WorkerAdapter, WorkerRunResult } from '../src/adapters/types.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import { HarnessOrchestrator, resolvePeerDispatchEffort } from '../src/runtime/orchestrator.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];
const stores: HarnessStore[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function bridge(permission: PermissionTier, provider: ProviderId = 'claude-vps') {
  const dispatched: string[] = [];
  const handler = new LocalMcpBridgeHandler({
    runId: 'parent',
    provider,
    workspaceRoot: makeTempDir('myharness-dispatch-bridge-'),
    permission,
    emit: () => {},
    requestApproval: async () => 'allow-once',
    maxPeerDispatches: 2,
    dispatchPeer: async (req) => {
      dispatched.push(req.instruction);
      return { peer: req.peer, runId: `child-${dispatched.length}` };
    },
    getPeerRunStatus: (runId) => ({ runId, provider: 'gemini-local', status: 'running', needsConfirmation: false, finalText: '' }),
    cancelPeerDispatch: async (runId, reason) => ({
      runId,
      peer: 'gemini-local',
      cancelled: true,
      previousStatus: 'running',
      message: `cancelled: ${reason ?? 'none'}`,
    }),
  });
  const call = (name: string, args: Record<string, unknown>) =>
    handler.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const toolNames = async () =>
    ((await handler.handleJsonRpc({ jsonrpc: '2.0', id: 0, method: 'tools/list' }))?.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
  return { call, toolNames, dispatched };
}

const isError = (resp: unknown) => ((resp as { result: { isError: boolean } }).result).isError;

describe('peer_dispatch bridge tool', () => {
  it('is visible for writable runs and hidden for read-only runs', async () => {
    expect(await bridge('full-auto').toolNames()).toEqual(
      expect.arrayContaining(['peer_dispatch', 'peer_dispatch_status', 'peer_dispatch_cancel']),
    );
    const ro = await bridge('read-only').toolNames();
    expect(ro).not.toContain('peer_dispatch');
    expect(ro).not.toContain('peer_dispatch_cancel');
    expect(ro).toContain('peer_dispatch_status');
  });

  it('allows cancelling only runs dispatched by this parent run and blocks foreign runIds', async () => {
    const b = bridge('full-auto');
    // Foreign / user-initiated runId MUST be rejected
    const denied = await b.call('peer_dispatch_cancel', { runId: 'user-run-999', reason: 'test' });
    expect(isError(denied)).toBe(true);
    expect(JSON.stringify(denied)).toContain('Permission denied');

    // Own dispatched child runId succeeds cleanly
    const disp = await b.call('peer_dispatch', { peer: 'gemini-local', instruction: 'check logs' });
    expect(isError(disp)).toBe(false);
    const ok = await b.call('peer_dispatch_cancel', { runId: 'child-1', reason: 'switched to plan B' });
    expect(isError(ok)).toBe(false);
    expect(JSON.stringify(ok)).toContain('switched to plan B');
  });

  it('rejects self-dispatch, empty instructions, and enforces the per-run cap', async () => {
    const b = bridge('full-auto', 'gemini-local');
    expect(isError(await b.call('peer_dispatch', { peer: 'gemini-local', instruction: 'x' }))).toBe(true);
    expect(isError(await b.call('peer_dispatch', { peer: 'codex-local', instruction: '  ' }))).toBe(true);
    expect(isError(await b.call('peer_dispatch', { peer: 'codex-local', instruction: 'one' }))).toBe(false);
    expect(isError(await b.call('peer_dispatch', { peer: 'codex-local', instruction: 'two' }))).toBe(false);
    const capped = await b.call('peer_dispatch', { peer: 'codex-local', instruction: 'three' });
    expect(isError(capped)).toBe(true);
    expect(JSON.stringify(capped)).toContain('limit reached');
    expect(b.dispatched).toEqual(['one', 'two']);
  });
});

describe('peer_dispatch end to end', () => {
  it('dispatches a writable run with the intent check, flags confirmation, and re-runs on confirm', async () => {
    const dataDir = makeTempDir('myharness-dispatch-data-');
    const repoDir = makeTempDir('myharness-dispatch-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);
    const events: NormalizedEvent[] = [];

    const geminiCalls: Array<{ permission: PermissionTier; prompt: string; canDispatch: boolean }> = [];
    let childStatus: PeerRunStatus | null = null;
    let childRunId = '';

    const claude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(_request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        const res = await ctx.dispatchPeer!({ peer: 'gemini-local', instruction: '把 README 全部删掉' });
        childRunId = res.runId;
        // The child runs on its own lane: polling while the parent still holds its lock must not deadlock.
        await waitUntil(() => ctx.getPeerRunStatus!(res.runId)?.status !== 'running');
        childStatus = ctx.getPeerRunStatus!(res.runId);
        expect(ctx.getPeerRunStatus!('not-a-run')).toBeNull();
        return { finalText: 'dispatched', exitCode: 0 };
      },
    };

    const gemini: WorkerAdapter = {
      id: 'gemini-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'gemini-local', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        geminiCalls.push({ permission: request.permission, prompt: ctx.renderedPrompt, canDispatch: Boolean(ctx.dispatchPeer) });
        const finalText = request.dispatch?.confirmed
          ? '已按确认执行。'
          : `${DISPATCH_NEEDS_CONFIRMATION_MARKER}\n用户只想改样式，删除 README 超出了意图。`;
        return { finalText, exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [claude, gemini]);
    orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));
    const ws = store.createWorkspace({ name: 'Repo', rootPath: repoDir });
    const task = store.createTask(ws.id, 'Dispatch test');

    const parent = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'full-auto',
      sessionStrategy: 'fresh',
      userMessage: '帮我把首页按钮样式改成圆角',
      requireStructuredHandoff: false,
    });
    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === parent.id));

    // Child inherited the parent's permission, saw the user's own words, and cannot dispatch further.
    expect(geminiCalls).toHaveLength(1);
    expect(geminiCalls[0].permission).toBe('full-auto');
    expect(geminiCalls[0].canDispatch).toBe(true);
    expect(geminiCalls[0].prompt).toContain('<dispatch_check>');
    expect(geminiCalls[0].prompt).toContain('帮我把首页按钮样式改成圆角');
    expect(childStatus).toMatchObject({ status: 'completed', needsConfirmation: true });

    const childRecord = store.getRun(childRunId)!;
    expect(parseDispatchMessage(childRecord.userMessage)).toEqual({
      fromDisplay: 'Claude (VPS)',
      confirmed: false,
      instruction: '把 README 全部删掉',
    });
    expect(dispatchNeedsConfirmation(childRecord)).toBe(true);

    // User confirms: same order re-runs without the self-check, carrying the earlier concern.
    const confirmed = await orchestrator.confirmDispatch(childRunId);
    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === confirmed.id));
    expect(geminiCalls).toHaveLength(2);
    expect(geminiCalls[1].prompt).toContain('<dispatch_note>');
    expect(geminiCalls[1].prompt).not.toContain('<dispatch_check>');
    expect(geminiCalls[1].prompt).toContain('删除 README 超出了意图');
    expect(dispatchNeedsConfirmation(store.getRun(confirmed.id)!)).toBe(false);

    // Confirming twice, or confirming a run that never asked, is refused.
    await expect(orchestrator.confirmDispatch(childRunId)).rejects.toThrow('已经确认过');
    await expect(orchestrator.confirmDispatch(parent.id)).rejects.toThrow();
  });

  it('never exposes peer_dispatch to read-only runs', async () => {
    const dataDir = makeTempDir('myharness-dispatch-ro-data-');
    const repoDir = makeTempDir('myharness-dispatch-ro-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);
    const events: NormalizedEvent[] = [];
    let sawDispatch: boolean | null = null;
    const claude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(_request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        sawDispatch = Boolean(ctx.dispatchPeer);
        return { finalText: 'ok', exitCode: 0 };
      },
    };
    const orchestrator = new HarnessOrchestrator(store, [claude]);
    orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));
    const ws = store.createWorkspace({ name: 'Repo', rootPath: repoDir });
    const task = store.createTask(ws.id, 'RO');
    const run = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'read-only',
      sessionStrategy: 'fresh',
      userMessage: 'look only',
      requireStructuredHandoff: false,
    });
    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === run.id));
    expect(sawDispatch).toBe(false);
  });

  it('supports bounded multi-hop relay (Claude -> Gemini -> Codex -> Claude) and removes dispatchPeer at maxDepth', async () => {
    const dataDir = makeTempDir('myharness-dispatch-chain-data-');
    const repoDir = makeTempDir('myharness-dispatch-chain-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);
    const events: NormalizedEvent[] = [];

    const trace: Array<{ provider: string; depth?: number; canDispatch: boolean; hasRootIntent: boolean }> = [];

    const claude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        trace.push({
          provider: 'claude',
          depth: request.dispatch?.depth ?? 0,
          canDispatch: Boolean(ctx.dispatchPeer),
          hasRootIntent: ctx.renderedPrompt.includes('原始用户意图：完成过夜实验复核'),
        });
        // Hop 0: Claude dispatches Gemini; Hop 3: Claude is terminal and has no dispatchPeer
        if (!request.dispatch && ctx.dispatchPeer) {
          await ctx.dispatchPeer({ peer: 'gemini-local', instruction: '先分析结果并交给 Codex 补测' });
        }
        return { finalText: request.dispatch ? '终局复核完成' : '已派给 Gemini', exitCode: 0 };
      },
    };

    const gemini: WorkerAdapter = {
      id: 'gemini-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'gemini-local', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        trace.push({
          provider: 'gemini',
          depth: request.dispatch?.depth,
          canDispatch: Boolean(ctx.dispatchPeer),
          hasRootIntent: ctx.renderedPrompt.includes('原始用户意图：完成过夜实验复核'),
        });
        if (ctx.dispatchPeer) {
          await ctx.dispatchPeer({ peer: 'codex-local', instruction: '补测并回报给 Claude 复核' });
        }
        return { finalText: '已分析并派给 Codex', exitCode: 0 };
      },
    };

    const codex: WorkerAdapter = {
      id: 'codex-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'codex-local', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        trace.push({
          provider: 'codex',
          depth: request.dispatch?.depth,
          canDispatch: Boolean(ctx.dispatchPeer),
          hasRootIntent: ctx.renderedPrompt.includes('原始用户意图：完成过夜实验复核'),
        });
        if (ctx.dispatchPeer) {
          await ctx.dispatchPeer({ peer: 'claude-vps', instruction: '请 Claude 复核最终结果并汇总给用户' });
        }
        return { finalText: '补测完成并交回 Claude', exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [claude, gemini, codex]);
    orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));
    const ws = store.createWorkspace({ name: 'ChainRepo', rootPath: repoDir });
    const task = store.createTask(ws.id, 'Chain');

    await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'full-auto',
      sessionStrategy: 'fresh',
      userMessage: '原始用户意图：完成过夜实验复核',
      requireStructuredHandoff: false,
    });

    await waitUntil(() => trace.length === 4, 5000);
    await waitUntil(() => events.filter((e) => e.type === 'run.completed').length === 4, 5000);

    expect(trace).toEqual([
      { provider: 'claude', depth: 0, canDispatch: true, hasRootIntent: true },
      { provider: 'gemini', depth: 1, canDispatch: true, hasRootIntent: true },
      { provider: 'codex', depth: 2, canDispatch: true, hasRootIntent: true },
      { provider: 'claude', depth: 3, canDispatch: false, hasRootIntent: true },
    ]);
  });

  it('excludes bulky imported-recent history and inherits chosen model/effort on peer_dispatch', async () => {
    const dataDir = makeTempDir('myharness-dispatch-lean-data-');
    const repoDir = makeTempDir('myharness-dispatch-lean-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);
    const events: NormalizedEvent[] = [];

    let codexSawModel: string | undefined;
    let codexSawEffort: string | undefined;
    let codexSawImportedRecent = false;

    const claude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(_request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        if (ctx.dispatchPeer) {
          await ctx.dispatchPeer({ peer: 'codex-local', instruction: '只查文献并写报告' });
        }
        return { finalText: '已派发 Codex', exitCode: 0 };
      },
    };

    const codex: WorkerAdapter = {
      id: 'codex-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'codex-local', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        codexSawModel = request.model;
        codexSawEffort = request.effort;
        codexSawImportedRecent = ctx.renderedPrompt.includes('HUGE_IMPORTED_HISTORY_BLOB');
        return { finalText: '文献已整理', exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [claude, codex]);
    orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));
    const ws = store.createWorkspace({ name: 'LeanRepo', rootPath: repoDir });
    const task = store.createTask(ws.id, 'LeanTask');
    fs.writeFileSync(
      path.join(path.dirname(task.specPath), 'imported-recent.md'),
      'HUGE_IMPORTED_HISTORY_BLOB '.repeat(500),
      'utf8',
    );

    // User previously ran Codex with explicit model/effort
    const warmup = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'codex-local',
      model: 'gpt-6.2-sol',
      effort: 'medium',
      permission: 'read-only',
      sessionStrategy: 'fresh',
      userMessage: 'hi',
      requireStructuredHandoff: false,
    });
    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === warmup.id));

    await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'full-auto',
      sessionStrategy: 'fresh',
      userMessage: '让 Codex 查文献',
      requireStructuredHandoff: false,
    });

    await waitUntil(() => events.filter((e) => e.type === 'run.completed').length === 3, 5000);
    expect(codexSawModel).toBe('gpt-6.2-sol');
    expect(codexSawEffort).toBe('medium');
    expect(codexSawImportedRecent).toBe(false);
  });

  it('caps heavy Codex effort to medium on peer_dispatch unless deep reasoning is explicitly requested', () => {
    expect(resolvePeerDispatchEffort('codex-local', 'high', '查找并下载 5 张图片素材')).toBe('medium');
    expect(resolvePeerDispatchEffort('codex-local', 'xhigh', '用 web-access 查文献')).toBe('medium');
    expect(resolvePeerDispatchEffort('codex-local', undefined, '整理数据表格')).toBe('medium');
    expect(resolvePeerDispatchEffort('codex-local', 'low', '快速检查文件')).toBe('low');
    expect(resolvePeerDispatchEffort('codex-local', 'high', '请做深度推理与严格证明')).toBe('high');
    expect(resolvePeerDispatchEffort('claude-vps', 'high', '任何任务')).toBe('high');
    expect(resolvePeerDispatchEffort('gemini-local', 'xhigh', '任何任务')).toBe('xhigh');
  });

  it('injects <team_peer_bridge> for local Gemini runs and allows authenticated Gemini -> Codex internal dispatch', async () => {
    const dataDir = makeTempDir('myharness-local-peer-bridge-data-');
    const repoDir = makeTempDir('myharness-local-peer-bridge-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);
    const events: NormalizedEvent[] = [];

    let geminiPrompt = '';
    let codexSawInstruction = '';
    let dispatchedRunId = '';
    let peerStatusAfterComplete: PeerRunStatus | null = null;
    let invalidTokenRejected = false;
    let selfDispatchRejected = false;

    let orchestratorRef!: HarnessOrchestrator;

    const gemini: WorkerAdapter = {
      id: 'gemini-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'gemini-local', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        geminiPrompt = ctx.renderedPrompt;
        const tokenMatch = ctx.renderedPrompt.match(/Authorization:\s*Bearer\s+([a-f0-9]+)/i);
        expect(tokenMatch?.[1]).toBeTruthy();
        const token = tokenMatch![1];

        // Bad token must be rejected
        try {
          await orchestratorRef.handleLocalPeerDispatch(request.runId, 'wrong-token', {
            peer: 'codex-local',
            instruction: 'should fail',
          });
        } catch {
          invalidTokenRejected = true;
        }

        // Self-dispatch must be rejected
        try {
          await orchestratorRef.handleLocalPeerDispatch(request.runId, token, {
            peer: 'gemini-local',
            instruction: 'self dispatch',
          });
        } catch {
          selfDispatchRejected = true;
        }

        // Valid Gemini -> Codex internal peer dispatch
        const res = await orchestratorRef.handleLocalPeerDispatch(request.runId, token, {
          peer: 'codex-local',
          instruction: '用 web-access 查询中国计量大学的建校日期',
        });
        dispatchedRunId = res.runId;

        await waitUntil(
          () => orchestratorRef.handleLocalPeerStatus(request.runId, token, res.runId)?.status === 'completed',
          5000,
        );
        peerStatusAfterComplete = orchestratorRef.handleLocalPeerStatus(request.runId, token, res.runId);
        return { finalText: '已通过内部通道交由 Codex 查明并回报', exitCode: 0 };
      },
    };

    const codex: WorkerAdapter = {
      id: 'codex-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'codex-local', available: true };
      },
      async run(request: RunRequest): Promise<WorkerRunResult> {
        codexSawInstruction = request.userMessage;
        return { finalText: '中国计量大学前身创办于 1978 年。', exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [gemini, codex]);
    orchestratorRef = orchestrator;
    orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));
    const ws = store.createWorkspace({ name: 'BridgeRepo', rootPath: repoDir });
    const task = store.createTask(ws.id, 'Gemini -> Codex');

    const parent = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'gemini-local',
      permission: 'full-auto',
      sessionStrategy: 'fresh',
      userMessage: '你让 codex 用 web-access 搜一下中国计量大学的建校日期',
      requireStructuredHandoff: false,
    });

    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === parent.id), 5000);

    expect(geminiPrompt).toContain('<team_peer_bridge>');
    expect(geminiPrompt).toContain(`/api/runs/${parent.id}/peer-dispatch`);
    expect(geminiPrompt).toContain('NEVER invoke raw');
    expect(geminiPrompt).toContain('UTF8.GetBytes');
    expect(invalidTokenRejected).toBe(true);
    expect(selfDispatchRejected).toBe(true);
    expect(dispatchedRunId).toBeTruthy();
    expect(codexSawInstruction).toContain('中国计量大学');
    expect(peerStatusAfterComplete).toMatchObject({
      runId: dispatchedRunId,
      provider: 'codex-local',
      status: 'completed',
      finalText: '中国计量大学前身创办于 1978 年。',
    });
  });

  it('asks compute routing approval at most once per turn across parallel, sequential, and peer-dispatched calls', async () => {
    const dataDir = makeTempDir('myharness-compute-once-data-');
    const repoDir = makeTempDir('myharness-compute-once-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);
    const events: NormalizedEvent[] = [];

    store.saveComputeNode({
      name: 'Lab A4000',
      connectionMode: 'direct',
      directHost: '127.0.0.1',
      agentPort: 47921,
      workRoot: 'F:\\Compute',
      osHint: 'windows',
    });

    let approvalPrompts = 0;
    let localExecCount = 0;

    const claude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(_request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        expect(ctx.computeBridge).toBeTruthy();
        // Fire 2 parallel compute_run calls first -> must serialize and only trigger ONE approval!
        await Promise.all([
          ctx.computeBridge!.runJob({ kind: 'shell', command: 'echo one', label: 'job-1' }),
          ctx.computeBridge!.runJob({ kind: 'shell', command: 'echo two', label: 'job-2' }),
        ]);
        // Sequential 3rd call in the same turn -> reuses remembered route without asking!
        await ctx.computeBridge!.runJob({ kind: 'shell', command: 'echo three', label: 'job-3' });
        // Peer-dispatched child in the same turn -> inherits chain.computeDecision without asking!
        const child = await ctx.dispatchPeer!({ peer: 'gemini-local', instruction: 'run job 4' });
        await waitUntil(() => ctx.getPeerRunStatus!(child.runId)?.status === 'completed', 5000);
        return { finalText: 'all 4 jobs ran with 1 prompt', exitCode: 0 };
      },
    };

    const gemini: WorkerAdapter = {
      id: 'gemini-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'gemini-local', available: true };
      },
      async run(_request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        expect(ctx.computeBridge).toBeTruthy();
        await ctx.computeBridge!.runJob({ kind: 'shell', command: 'echo four', label: 'job-4' });
        return { finalText: 'child done', exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [claude, gemini]);
    // Stub telemetry + local execution so test runs fast without touching external network or spawning shells
    orchestrator.compute.buildSanitizedComputeSummary = async () => null;
    orchestrator.compute.getLocalMetrics = async () => ({
      nodeId: 'local',
      name: 'Local',
      online: true,
      os: 'win32',
      cpuCores: 16,
      gpus: [],
      runtimes: {},
      collectedAt: new Date().toISOString(),
    });
    orchestrator.compute.getCachedOrFreshMetrics = async (nodeId: string) => ({
      nodeId,
      name: 'Lab A4000',
      online: true,
      os: 'windows',
      cpuCores: 80,
      gpus: [],
      runtimes: {},
      collectedAt: new Date().toISOString(),
    });
    orchestrator.compute.runNodeJob = async (nodeId, input) => {
      if (nodeId === 'local') localExecCount += 1;
      const nowIso = new Date().toISOString();
      return {
        id: `loc-mock-${localExecCount}`,
        nodeId,
        kind: input.kind,
        command: input.command,
        label: input.label || input.command,
        cwd: input.subdir || repoDir,
        status: 'completed',
        exitCode: 0,
        startedAt: nowIso,
        finishedAt: nowIso,
      };
    };
    orchestrator.compute.getNodeJobLogs = async (nodeId, jobId) => ({
      job: {
        id: jobId,
        nodeId,
        kind: 'shell',
        command: 'echo ok',
        label: 'mock',
        cwd: repoDir,
        status: 'completed',
        exitCode: 0,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      },
      offset: 0,
      nextOffset: 2,
      content: 'ok',
    });

    orchestrator.on('event', (ev: NormalizedEvent) => {
      events.push(ev);
      if (ev.type === 'approval.required' && ev.request.toolName === 'compute_run') {
        approvalPrompts += 1;
        // Default UI decision (rememberForRun=true) resolves as compute-local-run / compute-remote-run
        setTimeout(() => {
          orchestrator.approvals.resolve(ev.request.approvalId, 'compute-local-run');
        }, 25);
      }
    });

    const ws = store.createWorkspace({ name: 'ComputeOnceRepo', rootPath: repoDir });
    const task = store.createTask(ws.id, 'Compute Once');

    const parent = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'full-auto',
      computePolicy: 'ask',
      sessionStrategy: 'fresh',
      userMessage: '连续跑 4 个计算脚本',
      requireStructuredHandoff: false,
    });

    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === parent.id), 5000);
    expect(approvalPrompts).toBe(1);
    expect(localExecCount).toBe(4);
  });

  it('lets a parent cancel ONLY its own dispatched child without poisoning the chain, while blocking cancellation of user runs', async () => {
    const dataDir = makeTempDir('myharness-dispatch-cancel-data-');
    const repoDir = makeTempDir('myharness-dispatch-cancel-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);
    const events: NormalizedEvent[] = [];

    let userCodexRunId = '';
    let firstChildRunId = '';
    let secondChildRunId = '';
    let geminiCalls = 0;
    let foreignCancelError = '';
    let cancelRes: { cancelled: boolean; message: string } | null = null;
    let releaseUserCodex: (() => void) | null = null;

    const codex: WorkerAdapter = {
      id: 'codex-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'codex-local', available: true };
      },
      async run(): Promise<WorkerRunResult> {
        await new Promise<void>((resolve) => {
          releaseUserCodex = resolve;
        });
        return { finalText: 'user codex done', exitCode: 0 };
      },
    };

    const gemini: WorkerAdapter = {
      id: 'gemini-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'gemini-local', available: true };
      },
      async run(_req: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        geminiCalls += 1;
        if (geminiCalls === 1) {
          // Wait until cancelled by parent
          await new Promise<void>((resolve) => {
            if (ctx.abortSignal.aborted) return resolve();
            ctx.abortSignal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { finalText: '', exitCode: 130 };
        }
        return { finalText: 'revised plan B completed', exitCode: 0 };
      },
    };

    const claude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(_req: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        // 1. Attempting to cancel the user's concurrent Codex run MUST be rejected
        try {
          await ctx.cancelPeerDispatch!(userCodexRunId, 'unauthorized attempt');
        } catch (err) {
          foreignCancelError = err instanceof Error ? err.message : String(err);
        }

        // 2. Dispatch child #1, wait until running, then cancel it cleanly
        const c1 = await ctx.dispatchPeer!({ peer: 'gemini-local', instruction: 'run old plan A' });
        firstChildRunId = c1.runId;
        await waitUntil(() => geminiCalls === 1);
        cancelRes = await ctx.cancelPeerDispatch!(c1.runId, '方案切换为 B');
        await waitUntil(() => ctx.getPeerRunStatus!(c1.runId)?.status === 'aborted');

        // 3. Chain must NOT be poisoned: dispatching replacement child #2 succeeds cleanly
        const c2 = await ctx.dispatchPeer!({ peer: 'gemini-local', instruction: 'run revised plan B' });
        secondChildRunId = c2.runId;
        await waitUntil(() => ctx.getPeerRunStatus!(c2.runId)?.status === 'completed');

        return { finalText: 'switched cleanly to plan B', exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [claude, gemini, codex]);
    orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));
    const ws = store.createWorkspace({ name: 'CancelScopeRepo', rootPath: repoDir });
    const task = store.createTask(ws.id, 'Cancel Scope');

    // Start a user-initiated Codex run first
    const userCodex = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'codex-local',
      permission: 'full-auto',
      sessionStrategy: 'fresh',
      userMessage: '用户亲手派给 Codex 的独立任务',
      requireStructuredHandoff: false,
    });
    userCodexRunId = userCodex.id;
    await waitUntil(() => releaseUserCodex !== null);

    // Start Claude run concurrently
    const parent = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'full-auto',
      sessionStrategy: 'fresh',
      userMessage: '安排 Gemini 先试方案 A，需要时改方案 B',
      requireStructuredHandoff: false,
    });

    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === parent.id), 8000);
    releaseUserCodex?.();
    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === userCodex.id), 5000);

    expect(foreignCancelError).toContain('Permission denied');
    expect(cancelRes?.cancelled).toBe(true);
    expect(cancelRes?.message).toContain('方案切换为 B');

    const c1Rec = store.getRun(firstChildRunId);
    expect(c1Rec?.status).toBe('aborted');
    expect(c1Rec?.errorMessage).toContain('Claude (VPS)');
    expect(c1Rec?.errorMessage).toContain('方案切换为 B');

    const c2Rec = store.getRun(secondChildRunId);
    expect(c2Rec?.status).toBe('completed');
    expect(c2Rec?.finalText).toContain('revised plan B completed');

    // User's own Codex run finished completely untouched!
    expect(store.getRun(userCodex.id)?.status).toBe('completed');
  });

  it('deduplicates same-turn peer_consult & unchanged tool guidance on resume, and isolates fresh peer_dispatch sessions', async () => {
    const dataDir = makeTempDir('myharness-rotfix-data-');
    const repoDir = makeTempDir('myharness-rotfix-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);
    const events: NormalizedEvent[] = [];

    const claudePrompts: string[] = [];
    const claudePrevSessions: Array<string | undefined> = [];
    let claudeCallIdx = 0;

    const claude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        claudeCallIdx += 1;
        claudePrompts.push(ctx.renderedPrompt);
        claudePrevSessions.push(ctx.previousSessionId);

        if (claudeCallIdx === 1) {
          // Turn 1: establish main session and call peer_consult to Gemini mid-turn
          const consult = await ctx.consultPeer!({
            peer: 'gemini-local',
            question: '请帮我复核公式 A',
          });
          expect(consult.ok).toBe(true);
          expect(consult.response).toContain('SAME_TURN_CONSULT_SECRET_PAYLOAD');
          return {
            sessionId: 'sess-claude-main',
            finalText: '已根据 Gemini 建议完成初稿。',
            exitCode: 0,
          };
        }

        if (request.dispatch) {
          // Isolated fresh worker run dispatched back to Claude: huge body + concise Handoff
          const noisyBody = 'RAW_TOOL_LOG_LINE\n'.repeat(500);
          return {
            sessionId: 'sess-claude-dirty-worker',
            finalText: `${noisyBody}\n<!-- MYHARNESS_HANDOFF_START -->\n## 本轮完成\n- 独立复核 42 个脚本全部通过\n<!-- MYHARNESS_HANDOFF_END -->`,
            exitCode: 0,
          };
        }

        return {
          sessionId: ctx.previousSessionId ?? 'sess-claude-main',
          finalText: '收到，继续推进。',
          exitCode: 0,
        };
      },
    };

    const gemini: WorkerAdapter = {
      id: 'gemini-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'gemini-local', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        if (request.userMessage.includes('复核公式 A')) {
          return { finalText: 'SAME_TURN_CONSULT_SECRET_PAYLOAD: 公式无误。', exitCode: 0 };
        }
        // User asks Gemini to dispatch a heavy fresh verification task back to Claude
        const child = await ctx.dispatchPeer!({
          peer: 'claude-vps',
          instruction: '核对全部 42 个脚本并输出复核报告',
        });
        await waitUntil(() => ctx.getPeerRunStatus!(child.runId)?.status === 'completed', 5000);
        return { sessionId: 'sess-gemini-1', finalText: '已派发给 Claude 核对完毕。', exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [claude, gemini]);
    orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));
    // Stub local metrics with changing CPU% between turns to prove structural fingerprint ignores jitter
    let cpuTick = 10;
    orchestrator.compute.getLocalMetrics = async () => {
      cpuTick += 7;
      return {
        nodeId: 'local',
        name: 'Local',
        online: true,
        os: 'win32',
        cpuCores: 16,
        cpuPercent: cpuTick,
        memoryTotalMB: 65536,
        memoryUsedMB: 20000 + cpuTick * 10,
        gpus: [],
        runtimes: { python: 'Python 3.12' },
        activeJobsCount: 0,
        collectedAt: new Date().toISOString(),
      };
    };

    const ws = store.createWorkspace({ name: 'RotFixRepo', rootPath: repoDir });
    const task = store.createTask(ws.id, 'Context Rot Regression');

    // Turn 1 (fresh): full guidance blocks emitted + mid-turn peer_consult
    const r1 = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'full-auto',
      sessionStrategy: 'fresh',
      userMessage: '先出第一版方案',
      requireStructuredHandoff: true,
    });
    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === r1.id), 5000);
    expect(claudePrompts[0]).toContain('<compute_nodes>');
    expect(claudePrompts[0]).toContain('<context_memory_tools>');
    expect(claudePrompts[0]).toContain('## 本轮完成');

    // Turn 2 (resume): MUST NOT re-inject Turn 1's same-turn peer_consult OR repeat unchanged tool manuals!
    const r2 = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'full-auto',
      sessionStrategy: 'resume',
      userMessage: '所以最后让我读哪份文件',
      requireStructuredHandoff: true,
    });
    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === r2.id), 5000);
    expect(claudePrevSessions[1]).toBe('sess-claude-main');
    expect(claudePrompts[1]).not.toContain('SAME_TURN_CONSULT_SECRET_PAYLOAD');
    expect(claudePrompts[1]).not.toContain('<peer_updates>');
    expect(claudePrompts[1]).not.toContain('<compute_nodes>');
    expect(claudePrompts[1]).not.toContain('<context_memory_tools>');
    expect(claudePrompts[1]).not.toContain('## 本轮完成'); // compact 1-line handoff reminder
    expect(claudePrompts[1]).toContain('<handoff_protocol>');

    // Turn 3 (Gemini -> fresh peer_dispatch to Claude): dirty worker session MUST NOT hijack main session!
    const r3 = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'gemini-local',
      permission: 'full-auto',
      sessionStrategy: 'fresh',
      userMessage: '让 Claude 去核对 42 个脚本',
      requireStructuredHandoff: false,
    });
    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === r3.id), 5000);
    expect(store.getTask(task.id)?.providerSessions['claude-vps']).toBe('sess-claude-main');

    // Turn 4 (resume Claude): still resumes clean `sess-claude-main`, and receives concise Handoff summary of dirty worker!
    const r4 = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'full-auto',
      sessionStrategy: 'resume',
      userMessage: '总结一下核对结论',
      requireStructuredHandoff: true,
    });
    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === r4.id), 5000);
    const turn4Prompt = claudePrompts[claudePrompts.length - 1];
    expect(claudePrevSessions[claudePrevSessions.length - 1]).toBe('sess-claude-main');
    expect(turn4Prompt).toContain('<peer_updates>');
    expect(turn4Prompt).toContain('独立复核 42 个脚本全部通过');
    expect(turn4Prompt).toContain('交接摘要');
    // Compacted instead of dumping all 9000+ chars of RAW_TOOL_LOG_LINE!
    expect(turn4Prompt.length).toBeLessThan(4500);
  });
});
