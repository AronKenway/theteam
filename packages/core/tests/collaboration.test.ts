import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HANDOFF_END_MARKER,
  HANDOFF_START_MARKER,
  type NormalizedEvent,
  type ProviderHealth,
  type ProviderId,
  type RunRequest,
} from '@theteam/shared';
import type { RunExecutionContext, WorkerAdapter, WorkerRunResult } from '../src/adapters/types.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import { HarnessOrchestrator } from '../src/runtime/orchestrator.js';
import { HarnessStore } from '../src/storage/workspace-store.js';
import { renderTeamRoleProtocol } from '../src/context/context-engine.js';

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

describe('Multi-Model Collaboration (peer_consult + Roundtable)', () => {
  it('allows peer_consult via LocalMcpBridgeHandler and enforces call cap & sandbox', async () => {
    const root = makeTempDir('myharness-peer-');
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const x = 1;', 'utf8');

    const consulted: Array<{ peer: string; question: string; files?: string[] }> = [];
    const handler = new LocalMcpBridgeHandler({
      runId: 'r-parent',
      provider: 'claude-vps',
      workspaceRoot: root,
      permission: 'guided',
      emit: () => {},
      requestApproval: async () => 'allow-once',
      maxPeerConsults: 2,
      consultPeer: async (req) => {
        consulted.push({ peer: req.peer, question: req.question, files: req.files });
        return { peer: req.peer, runId: 'child-1', ok: true, response: 'Looks solid, consider edge case Y.' };
      },
    });

    const listResp = await handler.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = ((listResp?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(names).toContain('peer_consult');

    // Valid call 1
    const resp1 = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'peer_consult',
        arguments: { peer: 'gemini-local', question: 'Review a.ts', files: ['/workspace/a.ts'] },
      },
    });
    expect((resp1?.result as { isError: boolean }).isError).toBe(false);
    expect(JSON.stringify(resp1?.result)).toContain('consider edge case Y');
    expect(consulted[0]).toEqual({ peer: 'gemini-local', question: 'Review a.ts', files: ['/workspace/a.ts'] });

    // Out-of-sandbox file rejected
    const badPathResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'peer_consult',
        arguments: { peer: 'codex-local', question: 'Read secret', files: ['../../etc/passwd'] },
      },
    });
    expect((badPathResp?.result as { isError: boolean }).isError).toBe(true);

    // Valid call 2 hits cap
    await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'peer_consult', arguments: { peer: 'codex-local', question: 'Second question' } },
    });

    // Call 3 exceeds maxPeerConsults (2)
    const capResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'peer_consult', arguments: { peer: 'codex-local', question: 'Third question' } },
    });
    expect((capResp?.result as { isError: boolean }).isError).toBe(true);
    expect(JSON.stringify(capResp?.result)).toContain('limit reached');
  });

  it('executes live write-locked Claude -> read-only peer consult without deadlocking', async () => {
    const dataDir = makeTempDir('myharness-collab-data-');
    const repoDir = makeTempDir('myharness-collab-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const events: NormalizedEvent[] = [];

    const claudeAdapter: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        // Claude holds the write lock and consults gemini-local mid-turn
        const peerRes = await ctx.consultPeer!({
          peer: 'gemini-local',
          question: 'Should we use SQLite WAL mode?',
        });
        const finalText = `Consulted peer: ${peerRes.response}`;
        ctx.emit({ type: 'text.delta', runId: request.runId, delta: finalText, ts: Date.now() });
        return { finalText, exitCode: 0 };
      },
    };

    const geminiAdapter: WorkerAdapter = {
      id: 'gemini-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'gemini-local', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        expect(request.permission).toBe('read-only');
        const text = 'Yes, WAL mode gives concurrent reads.';
        ctx.emit({ type: 'text.delta', runId: request.runId, delta: text, ts: Date.now() });
        return { finalText: text, exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [claudeAdapter, geminiAdapter]);
    orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));

    const ws = store.createWorkspace({ name: 'Repo', rootPath: repoDir });
    const task = store.createTask(ws.id, 'Collab test');
    const parentRun = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'guided',
      sessionStrategy: 'fresh',
      userMessage: 'Ask peer about WAL',
      requireStructuredHandoff: false,
    });

    await waitUntil(() => events.some((e) => e.type === 'run.completed' && e.runId === parentRun.id));

    const createdRuns = events.filter((e) => e.type === 'run.created');
    expect(createdRuns.length).toBe(2); // parent claude + child gemini peer_consult
    const stored = store.listRuns(task.id);
    expect(stored.find((r) => r.id === parentRun.id)?.finalText).toContain('Yes, WAL mode gives concurrent reads.');
  });

  it('orchestrates a 2-round Roundtable debate and synthesizes final Handoff', async () => {
    const dataDir = makeTempDir('myharness-rt-data-');
    const repoDir = makeTempDir('myharness-rt-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const seenPrompts: Array<{ provider: ProviderId; prompt: string }> = [];
    const makeMock = (id: ProviderId): WorkerAdapter => ({
      id,
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: id, available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        seenPrompts.push({ provider: id, prompt: ctx.renderedPrompt });
        const isSynthesis = request.requireStructuredHandoff;
        const text = isSynthesis
          ? `最终共识方案确定。\n${HANDOFF_START_MARKER}\n## 圆桌共识\n- 采纳双层架构\n${HANDOFF_END_MARKER}`
          : `[${id}] 方案观点：建议使用双层解耦设计。`;
        ctx.emit({ type: 'text.delta', runId: request.runId, delta: text, ts: Date.now() });
        return { finalText: text, exitCode: 0 };
      },
    });

    const orchestrator = new HarnessOrchestrator(store, [
      makeMock('claude-vps'),
      makeMock('gemini-local'),
    ]);

    const ws = store.createWorkspace({ name: 'RT', rootPath: repoDir });
    const task = store.createTask(ws.id, 'Architecture debate');

    await orchestrator.startRoundtable({
      workspaceId: ws.id,
      taskId: task.id,
      topic: '如何设计缓存层？',
      participants: ['claude-vps', 'gemini-local'],
      moderator: 'claude-vps',
      debateRounds: 2,
    });

    // 2 participants * 2 rounds + 1 moderator synthesis = 5 total runs
    await waitUntil(() => store.listRuns(task.id).filter((r) => r.status === 'completed').length === 5);

    // Round 2 prompts should include Round 1 proposals from both models
    const round2Prompts = seenPrompts.slice(2, 4);
    expect(round2Prompts.every((p) => p.prompt.includes('交叉质询与辩论'))).toBe(true);
    expect(round2Prompts.every((p) => p.prompt.includes('[gemini-local] 方案观点'))).toBe(true);

    // Final synthesis should auto-persist into handoff.md
    expect(store.readTaskDocs(task.id).handoff).toContain('采纳双层架构');
  });

  it('supports duo/trio team role protocols, runs blind dual proposals & isolated side-ask', async () => {
    expect(renderTeamRoleProtocol('claude-vps', 'off')).toBeNull();
    expect(renderTeamRoleProtocol('claude-vps', 'duo')).toContain('双核协作分工');
    expect(renderTeamRoleProtocol('claude-vps', 'duo')).toContain('请勿向 codex-local');
    expect(renderTeamRoleProtocol('claude-vps', 'trio')).toContain('铁三角协作分工');
    expect(renderTeamRoleProtocol('codex-local', 'duo')).toBeNull();
    expect(renderTeamRoleProtocol('codex-local', 'trio')).toContain('红线');

    const dataDir = makeTempDir('myharness-blind-data-');
    const repoDir = makeTempDir('myharness-blind-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const seenBlind: Array<{ provider: ProviderId; noPersist?: boolean; prompt: string }> = [];
    const makeAdapter = (id: ProviderId): WorkerAdapter => ({
      id,
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: id, available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        seenBlind.push({
          provider: id,
          noPersist: request.noSessionPersistence,
          prompt: ctx.renderedPrompt,
        });
        const text = `[${id}] independent answer`;
        ctx.emit({ type: 'text.delta', runId: request.runId, delta: text, ts: Date.now() });
        return { sessionId: `sid-${id}`, finalText: text, exitCode: 0 };
      },
    });

    const orchestrator = new HarnessOrchestrator(store, [
      makeAdapter('claude-vps'),
      makeAdapter('gemini-local'),
      makeAdapter('codex-local'),
    ]);
    const ws = store.createWorkspace({ name: 'BlindRepo', rootPath: repoDir });
    const task = store.createTask(ws.id, 'Blind test');

    // 1) Blind Dual Proposal (Claude x Gemini) + Auto-Synthesis:
    //    2 ephemeral blind runs + 1 automatic Claude fusion run = 3 total completed runs
    const blindRuns = await orchestrator.startBlindProposal({
      workspaceId: ws.id,
      taskId: task.id,
      prompt: '设计一个高性能缓存层',
    });
    expect(blindRuns.map((r) => r.provider)).toEqual(['claude-vps', 'gemini-local']);
    await waitUntil(() => store.listRuns(task.id).filter((r) => r.status === 'completed').length === 3);
    // First 2 blind runs must be ephemeral (`noSessionPersistence: true`), 3rd is Claude's fused synthesis
    expect(seenBlind.slice(0, 2).every((x) => x.noPersist === true)).toBe(true);
    expect(seenBlind[2].provider).toBe('claude-vps');
    expect(seenBlind[2].prompt).toContain('自动汇总融合');
    expect(seenBlind[2].prompt).toContain('[gemini-local] independent answer');
    expect(store.getTask(task.id)?.providerSessions['claude-vps']).toBe('sid-claude-vps');
    expect(store.getTask(task.id)?.providerSessions['gemini-local']).toBeUndefined();

    // 2) Isolated Side-Ask: streams deltas, ephemeral, zero SQLite runs added
    const deltas: string[] = [];
    const sideRes = await orchestrator.sideAsk(
      {
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'gemini-local',
        selectedText: 'L = ||Ax - y||_2^2 + lambda ||x||_1',
        sourceProvider: 'claude-vps',
        question: '这里 lambda 太大有什么影响？',
      },
      {
        signal: new AbortController().signal,
        onDelta: (d) => deltas.push(d),
      },
    );
    expect(sideRes.text).toContain('[gemini-local] independent answer');
    expect(deltas.join('')).toContain('[gemini-local] independent answer');
    expect(store.listRuns(task.id).length).toBe(3);
  });

  it('preserves long Gemini outputs across blind synthesis, peer-delta resume, and MCP peer_consult without silent truncation', async () => {
    const dataDir = makeTempDir('myharness-long-relay-data-');
    const repoDir = makeTempDir('myharness-long-relay-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const longGeminiBlind = `${'G'.repeat(24_000)}\nGEMINI_BLIND_TAIL_SENTINEL`;
    const longGeminiFollowup = `${'F'.repeat(12_000)}\nPEER_DELTA_TAIL_SENTINEL`;
    const seenClaudePrompts: string[] = [];
    let geminiCallCount = 0;

    const claudeAdapter: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        seenClaudePrompts.push(ctx.renderedPrompt);
        const text = `Claude reply #${seenClaudePrompts.length}`;
        ctx.emit({ type: 'text.delta', runId: request.runId, delta: text, ts: Date.now() });
        return { sessionId: 'sid-claude-long', finalText: text, exitCode: 0 };
      },
    };

    const geminiAdapter: WorkerAdapter = {
      id: 'gemini-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'gemini-local', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        geminiCallCount += 1;
        const text = geminiCallCount === 1 ? longGeminiBlind : longGeminiFollowup;
        ctx.emit({ type: 'text.delta', runId: request.runId, delta: text, ts: Date.now() });
        return { sessionId: 'sid-gemini-long', finalText: text, exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [claudeAdapter, geminiAdapter]);
    const ws = store.createWorkspace({ name: 'LongRelayRepo', rootPath: repoDir });
    const task = store.createTask(ws.id, 'Long relay test');

    // 1) Blind dual proposal: Gemini outputs 24k+ chars; Phase 2 Claude synthesis gets full text
    //    AND <myharness_context> must NOT duplicate a truncated recent-turns copy of Phase 1!
    await orchestrator.startBlindProposal({
      workspaceId: ws.id,
      taskId: task.id,
      prompt: '对比两种重建算法',
    });
    await waitUntil(() => store.listRuns(task.id).filter((r) => r.status === 'completed').length === 3);

    const synthPrompt = seenClaudePrompts[1];
    expect(synthPrompt).toContain('GEMINI_BLIND_TAIL_SENTINEL');
    expect(synthPrompt).not.toContain('…（已精简，完整记录在历史对话或工作区文件中）');

    // 2) Intervening 12k Gemini turn followed by resumed Claude turn:
    //    <peer_updates> must preserve the full 12k reply instead of silently slicing at 1,400 chars
    const gRun = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'gemini-local',
      permission: 'read-only',
      sessionStrategy: 'fresh',
      userMessage: '补充一个详细的误差分析',
      requireStructuredHandoff: false,
    });
    await waitUntil(() => store.listRuns(task.id).find((r) => r.id === gRun.id)?.status === 'completed');

    const cFollow = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'read-only',
      sessionStrategy: 'resume',
      userMessage: '请点评 Gemini 刚才的误差分析',
      requireStructuredHandoff: false,
    });
    await waitUntil(() => store.listRuns(task.id).find((r) => r.id === cFollow.id)?.status === 'completed');

    const resumedPrompt = seenClaudePrompts[2];
    expect(resumedPrompt).toContain('<peer_updates>');
    expect(resumedPrompt).toContain('PEER_DELTA_TAIL_SENTINEL');

    // 3) MCP peer_consult preserves 25k response intact and marks explicit truncation only above 60k
    const mcp = new LocalMcpBridgeHandler({
      runId: 'r-long-mcp',
      provider: 'claude-vps',
      workspaceRoot: repoDir,
      permission: 'guided',
      emit: () => {},
      requestApproval: async () => 'allow-once',
      maxPeerConsults: 3,
      consultPeer: async (req) => ({
        peer: req.peer,
        runId: 'child-long',
        ok: true,
        response: req.question.includes('huge')
          ? `${'H'.repeat(65_000)}HUGE_TAIL`
          : `${'M'.repeat(25_000)}MCP_TAIL_OK`,
      }),
    });

    const ok25k = await mcp.handleJsonRpc({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: { name: 'peer_consult', arguments: { peer: 'gemini-local', question: '25k review', blind: true } },
    });
    const text25k = JSON.stringify(ok25k?.result);
    expect(text25k).toContain('MCP_TAIL_OK');
    expect(text25k).not.toContain('内容过长');

    const over60k = await mcp.handleJsonRpc({
      jsonrpc: '2.0',
      id: 102,
      method: 'tools/call',
      params: { name: 'peer_consult', arguments: { peer: 'gemini-local', question: 'huge review', blind: true } },
    });
    const textOver60k = JSON.stringify(over60k?.result);
    expect(textOver60k).toContain('已保留前 60000 字符');
    expect(textOver60k).toContain('原全文共 65009 字符');
  });

  it('injects main conversation context into Side-Ask, supports follow-up history, sanitizes retired Gemini models, and surfaces empty/error responses', async () => {
    const dataDir = makeTempDir('myharness-sideask-data-');
    const repoDir = makeTempDir('myharness-sideask-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const ws = store.createWorkspace({ name: 'BRDF', rootPath: repoDir });
    const task = store.createTask(ws.id, '壁面 BRDF 参数调研');
    store.writeTaskDocs(task.id, {
      spec: '目标：基于物理光学复折射率计算壁面菲涅尔反射率 F0 并拟合 BRDF。',
      memory: 'Inconel 625 在 1000nm 处实测 F0 约 0.151。',
      handoff: '下一步：核验 SchlickHemi 与精确积分差异。',
    });

    const seenRequests: Array<{ model?: string; prompt: string }> = [];
    let mode: 'ok' | 'empty' | 'error' = 'ok';

    const fakeGemini: WorkerAdapter = {
      id: 'gemini-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'gemini-local', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        seenRequests.push({ model: request.model, prompt: ctx.renderedPrompt });
        if (mode === 'error') {
          ctx.emit({
            type: 'run.error',
            runId: request.runId,
            code: 'AGY_ERROR',
            message: 'Model quota exhausted',
            recoverable: true,
            ts: Date.now(),
          });
          return { finalText: '', exitCode: 0 };
        }
        if (mode === 'empty') {
          return { finalText: '', exitCode: 0 };
        }
        const reply = '这是结合主对话的菲涅尔反射率解释。';
        ctx.emit({ type: 'text.delta', runId: request.runId, delta: reply, ts: Date.now() });
        return { finalText: reply, exitCode: 0 };
      },
    };

    const fakeClaude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        const reply = '本轮核验结论：4000K 工况下 F0=0.151，F(77)=0.360，SchlickHemi=0.192，与精确积分 Fhemi=0.195 仅差 0.003。';
        ctx.emit({ type: 'text.delta', runId: request.runId, delta: reply, ts: Date.now() });
        return { sessionId: 'sid-claude-brdf', finalText: reply, exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [fakeClaude, fakeGemini]);

    // Seed one real main-conversation run
    const mainRun = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      userMessage: '帮我核对 Inconel 625 的菲涅尔积分误差',
      permission: 'read-only',
      sessionStrategy: 'fresh',
      requireStructuredHandoff: false,
    });
    await waitUntil(() => store.listRuns(task.id).every((r) => r.status === 'completed'));

    // 1) Side-Ask with default includeMainContext=true + retired/orchestrator Gemini model + follow-up history
    const out1 = await orchestrator.sideAsk(
      {
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'gemini-local',
        model: 'gemini-pro-orchestrator-neon',
        selectedText: 'F0=0.151',
        sourceProvider: 'claude-vps',
        sourceRunId: mainRun.id,
        question: '为什么和 Fhemi=0.195 差 0.003？',
        history: [
          { role: 'user', content: 'F0 是什么？' },
          { role: 'assistant', content: '垂直入射菲涅尔反射率。' },
        ],
      },
      { signal: new AbortController().signal, onDelta: () => {} },
    );

    expect(out1.text).toContain('菲涅尔反射率');
    expect(seenRequests[0].model).toBe('gemini-helium');
    expect(seenRequests[0].prompt).toContain('<main_context>');
    expect(seenRequests[0].prompt).toContain('Inconel 625');
    expect(seenRequests[0].prompt).toContain('<source_message');
    expect(seenRequests[0].prompt).toContain('SchlickHemi=0.192');
    expect(seenRequests[0].prompt).toContain('<side_ask_history>');
    expect(seenRequests[0].prompt).toContain('垂直入射菲涅尔反射率');
    expect(seenRequests[0].prompt).toContain('不要调用任何外部工具');
    // Zero main-timeline pollution
    expect(store.listRuns(task.id).length).toBe(1);

    // 2) includeMainContext: false omits <main_context>
    await orchestrator.sideAsk(
      {
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'gemini-local',
        selectedText: 'F0=0.151',
        includeMainContext: false,
        question: '仅解释公式',
      },
      { signal: new AbortController().signal, onDelta: () => {} },
    );
    expect(seenRequests[1].prompt).not.toContain('<main_context>');

    // 3) Adapter run.error with exit=0 throws the captured error instead of returning empty text
    mode = 'error';
    await expect(
      orchestrator.sideAsk(
        {
          workspaceId: ws.id,
          taskId: task.id,
          provider: 'gemini-local',
          selectedText: 'F0=0.151',
          question: '继续问',
        },
        { signal: new AbortController().signal, onDelta: () => {} },
      ),
    ).rejects.toThrow(/Model quota exhausted/);

    // 4) Silent empty response with exit=0 throws actionable error instead of hanging UI spinner
    mode = 'empty';
    await expect(
      orchestrator.sideAsk(
        {
          workspaceId: ws.id,
          taskId: task.id,
          provider: 'gemini-local',
          selectedText: 'F0=0.151',
          question: '继续问',
        },
        { signal: new AbortController().signal, onDelta: () => {} },
      ),
    ).rejects.toThrow(/未返回文本内容/);
  });
});

async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}
