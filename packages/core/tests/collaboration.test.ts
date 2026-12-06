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
});

async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}
