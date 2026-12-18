import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedEvent, ProviderHealth, RunRequest } from '@theteam/shared';
import type { RunExecutionContext, WorkerAdapter, WorkerRunResult } from '../src/adapters/types.js';
import { HarnessOrchestrator } from '../src/runtime/orchestrator.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

describe('HarnessOrchestrator live in-memory stream snapshot', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('preserves opening fences and thinking across mid-stream task switches without bloating SQLite run_events', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-live-snap-'));
    const wsDir = path.join(dataDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    tempDirs.push(dataDir);

    let releaseAdapter!: () => void;
    const waitMidStream = new Promise<void>((resolve) => {
      releaseAdapter = resolve;
    });
    let reachedMidStream!: () => void;
    const midStreamReady = new Promise<void>((resolve) => {
      reachedMidStream = resolve;
    });

    const openingChunk = '设计提案如下：\n\n```html-widget\n<!DOCTYPE html>\n<div>前半段';
    const closingChunk = '后半段</div>\n```\n\n收尾说明。';

    const mockCodex: WorkerAdapter = {
      id: 'codex-local',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'codex-local', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        ctx.emit({ type: 'thinking.delta', runId: request.runId, delta: '正在设计页面结构...', ts: Date.now() });
        ctx.emit({ type: 'text.delta', runId: request.runId, delta: openingChunk, ts: Date.now() });
        reachedMidStream();
        await waitMidStream;
        ctx.emit({ type: 'text.delta', runId: request.runId, delta: closingChunk, ts: Date.now() });
        return {
          sessionId: 'codex-snap-1',
          finalText: `${openingChunk}${closingChunk}`,
          exitCode: 0,
        };
      },
    };

    const store = new HarnessStore(dataDir);
    const orchestrator = new HarnessOrchestrator(store, [mockCodex]);
    const liveEvents: NormalizedEvent[] = [];
    orchestrator.on('event', (ev: NormalizedEvent) => liveEvents.push(ev));

    try {
      const ws = store.createWorkspace({ name: 'SiteDesign', rootPath: wsDir });
      const task = store.createTask(ws.id, 'Homepage Proposal');
      const run = await orchestrator.startRun({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'codex-local',
        permission: 'read-only',
        sessionStrategy: 'fresh',
        userMessage: '出一版可交互首屏概念稿',
      });

      await midStreamReady;

      // 1. SQLite run_events must stay lean (zero per-token delta rows persisted)
      const rawPersisted = store.listRunEvents(run.id);
      expect(rawPersisted.some((e) => e.type === 'text.delta' || e.type === 'thinking.delta')).toBe(false);

      // 2. Live snapshot endpoint MUST replay accumulated thinking + text (including opening ```html-widget fence!)
      const withLive = orchestrator.getRunEventsWithLiveSnapshot(run.id);
      const snapThinking = withLive
        .filter((e): e is Extract<NormalizedEvent, { type: 'thinking.delta' }> => e.type === 'thinking.delta')
        .map((e) => e.delta)
        .join('');
      const snapText = withLive
        .filter((e): e is Extract<NormalizedEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.delta)
        .join('');
      expect(snapThinking).toBe('正在设计页面结构...');
      expect(snapText).toBe(openingChunk);
      expect(snapText).toContain('```html-widget');

      // 3. Complete the run -> live WS receives authoritative finalText, SQLite run_events stays lean, buffer cleaned up
      releaseAdapter();
      const deadline = Date.now() + 5000;
      while (store.getRun(run.id)?.status === 'running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }

      const completedEv = liveEvents.find(
        (e): e is Extract<NormalizedEvent, { type: 'run.completed' }> =>
          e.type === 'run.completed' && e.runId === run.id,
      );
      expect(completedEv?.finalText).toBe(`${openingChunk}${closingChunk}`);

      // After completion, live buffer is evicted and persisted run.completed does not duplicate finalText
      const postComplete = orchestrator.getRunEventsWithLiveSnapshot(run.id);
      expect(postComplete.some((e) => e.type === 'text.delta' || e.type === 'thinking.delta')).toBe(false);
      const persistedCompleted = postComplete.find(
        (e): e is Extract<NormalizedEvent, { type: 'run.completed' }> => e.type === 'run.completed',
      );
      expect(persistedCompleted?.finalText).toBeUndefined();
      expect(store.getRun(run.id)?.finalText).toBe(`${openingChunk}${closingChunk}`);
    } finally {
      store.close();
    }
  });
});
