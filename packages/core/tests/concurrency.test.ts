import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedEvent, ProviderHealth, RunRequest } from '@theteam/shared';
import type { RunExecutionContext, WorkerAdapter, WorkerRunResult } from '../src/adapters/types.js';
import { ConcurrencyController } from '../src/runtime/concurrency.js';
import { HarnessOrchestrator } from '../src/runtime/orchestrator.js';
import { parseAgyQuotaOutput } from '../src/runtime/quota-reader.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];
const stores: HarnessStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('ConcurrencyController', () => {
  it('allows multiple concurrent read locks on the same lane', async () => {
    const cc = new ConcurrencyController();
    const r1 = await cc.acquire('ws1::codex-local', 'read', 'run-1');
    const r2 = await cc.acquire('ws1::codex-local', 'read', 'run-2');

    expect(cc.getActiveRuns('ws1::codex-local')).toHaveLength(2);
    r1();
    r2();
    expect(cc.getActiveRuns('ws1::codex-local')).toHaveLength(0);
  });

  it('allows parallel write locks across different providers in the same workspace', async () => {
    const cc = new ConcurrencyController();
    const relCodex = await cc.acquire('ws1::codex-local', 'write', 'c1');
    const relGemini = await cc.acquire('ws1::gemini-local', 'write', 'g1');
    const relClaude = await cc.acquire('ws1::claude-vps', 'write', 'cl1');

    expect(cc.getActiveRuns('ws1::codex-local')).toHaveLength(1);
    expect(cc.getActiveRuns('ws1::gemini-local')).toHaveLength(1);
    expect(cc.getActiveRuns('ws1::claude-vps')).toHaveLength(1);

    relCodex();
    relGemini();
    relClaude();
  });

  it('serializes write locks on the same lane and supports aborting queued runs immediately', async () => {
    const cc = new ConcurrencyController();
    const order: string[] = [];

    const releaseWrite = await cc.acquire('ws1::codex-local', 'write', 'w1');
    order.push('w1-start');

    const ctrl = new AbortController();
    let queuedNotified = false;
    const abortedWait = cc.acquire('ws1::codex-local', 'write', 'w-abort', {
      signal: ctrl.signal,
      onQueued: () => {
        queuedNotified = true;
      },
    });
    expect(queuedNotified).toBe(true);
    ctrl.abort();
    await expect(abortedWait).rejects.toThrow(/aborted/i);

    const readPending = cc.acquire('ws1::codex-local', 'read', 'r1').then((rel) => {
      order.push('r1-start');
      rel();
      order.push('r1-end');
    });

    const write2Pending = cc.acquire('ws1::codex-local', 'write', 'w2').then((rel) => {
      order.push('w2-start');
      rel();
      order.push('w2-end');
    });

    expect(order).toEqual(['w1-start']);
    releaseWrite();
    await Promise.all([readPending, write2Pending]);
    expect(order).toEqual(['w1-start', 'r1-start', 'r1-end', 'w2-start', 'w2-end']);
  });

  it('supports promoteToFront to jump a queued waiter ahead of earlier waiters', async () => {
    const cc = new ConcurrencyController();
    const order: string[] = [];
    const rel1 = await cc.acquire('t1::claude-vps', 'write', 'r1');
    expect(cc.wouldQueue('t1::claude-vps', 'write')).toBe(true);

    const p2 = cc.acquire('t1::claude-vps', 'write', 'r2').then((rel) => {
      order.push('r2');
      rel();
    });
    const p3 = cc.acquire('t1::claude-vps', 'write', 'r3').then((rel) => {
      order.push('r3');
      rel();
    });

    expect(cc.getQueuedRunIds('t1::claude-vps')).toEqual(['r2', 'r3']);
    expect(cc.promoteToFront('t1::claude-vps', 'r3')).toBe(true);
    expect(cc.getQueuedRunIds('t1::claude-vps')).toEqual(['r3', 'r2']);

    rel1();
    await Promise.all([p2, p3]);
    expect(order).toEqual(['r3', 'r2']);
  });

  it('orchestrator supports explicit queued state, jump-the-queue promote with interrupt, and clean queued cancel', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-q-data-'));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-q-repo-'));
    tempDirs.push(dataDir, repoDir);
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const startedOrder: string[] = [];
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const adapter: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        startedOrder.push(request.userMessage);
        if (request.userMessage === 'first') {
          releaseFirst();
          await new Promise<void>((resolve) => {
            if (ctx.abortSignal.aborted) return resolve();
            ctx.abortSignal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { finalText: '', exitCode: 130 };
        }
        return { finalText: `done:${request.userMessage}`, exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [adapter]);
    const events: NormalizedEvent[] = [];
    orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));

    const ws = store.createWorkspace({ name: 'QueueWs', rootPath: repoDir });
    const task = store.createTask(ws.id, 'QueueTask');

    const r1 = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'guided',
      sessionStrategy: 'resume',
      userMessage: 'first',
      requireStructuredHandoff: false,
    });
    expect(r1.status).toBe('running');
    await firstEntered;

    const r2 = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'guided',
      sessionStrategy: 'resume',
      userMessage: 'second-cancel-me',
      requireStructuredHandoff: false,
    });
    const r3 = await orchestrator.startRun({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'guided',
      sessionStrategy: 'resume',
      userMessage: 'third-jump-in',
      requireStructuredHandoff: false,
    });
    expect(r2.status).toBe('queued');
    expect(r3.status).toBe('queued');

    // Cleanly cancel r2 -> should delete row and emit run.cancelled
    const cancelled = orchestrator.cancelQueuedRun(r2.id);
    expect(cancelled.ok).toBe(true);
    expect(cancelled.userMessage).toBe('second-cancel-me');

    // Promote r3 with interruptActive -> aborts r1 and immediately runs r3
    const promoted = orchestrator.promoteQueuedRun(r3.id, { interruptActive: true });
    expect(promoted.ok).toBe(true);
    expect(promoted.interruptedRunIds).toEqual([r1.id]);

    // Wait for r3 to complete
    const deadline = Date.now() + 4000;
    while (
      Date.now() < deadline &&
      !events.some((e) => e.type === 'run.completed' && e.runId === r3.id)
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(startedOrder).toEqual(['first', 'third-jump-in']);
    expect(events.some((e) => e.type === 'run.cancelled' && e.runId === r2.id)).toBe(true);
    expect(store.getRun(r2.id)).toBeNull();
    expect(store.getRun(r3.id)?.status).toBe('completed');
    expect(store.getRun(r1.id)?.status).toBe('aborted');
  });
});

describe('parseAgyQuotaOutput', () => {
  it('parses Antigravity /quota 5h and 7d remaining limits and reset timestamps', () => {
    const fiveHourFuture = new Date(Date.now() + 2 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const sevenDayFuture = new Date(Date.now() + 4 * 86400 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const sample = [
      `Gemini Models\tWeekly Limit Remaining\t62%\t${sevenDayFuture}`,
      `Gemini Models\tFive Hour Limit Remaining\t66%\t${fiveHourFuture}`,
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    ].join('\n');

    const parsed = parseAgyQuotaOutput(sample);
    expect(parsed).not.toBeNull();
    expect(parsed?.provider).toBe('gemini-local');
    expect(parsed?.fiveHourRemainingPct).toBe(66);
    expect(parsed?.sevenDayRemainingPct).toBe(62);
    expect(parsed?.remainingPct).toBe(66);
    expect(parsed?.source).toBe('live');
    expect(parsed?.fiveHourResetsAt).toBe(Math.floor(Date.parse(fiveHourFuture) / 1000));
    expect(parsed?.sevenDayResetsAt).toBe(Math.floor(Date.parse(sevenDayFuture) / 1000));
  });
});
