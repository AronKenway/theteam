import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedEvent, ProviderHealth, RunRequest } from '@theteam/shared';
import type { RunExecutionContext, WorkerAdapter, WorkerRunResult } from '../src/adapters/types.js';
import { HarnessOrchestrator } from '../src/runtime/orchestrator.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

describe('Conversation Rewind, Retract & Branching', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function makeStore() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'myharness-branch-'));
    tempDirs.push(tmp);
    const wsDir = path.join(tmp, 'proj');
    fs.mkdirSync(wsDir, { recursive: true });
    const store = new HarnessStore(path.join(tmp, 'data'));
    const ws = store.createWorkspace({ name: 'Demo', rootPath: wsDir });
    const task = store.createTask(ws.id, '主线对话');
    return { store, ws, task };
  }

  it('rewinds from a target run, clears stale providerSessions, and snapshots remaining context', () => {
    const { store, ws, task } = makeStore();
    try {
      const now = Date.now();
      for (let i = 1; i <= 3; i++) {
        store.createRunRecord({
          id: `run-${i}`,
          workspaceId: ws.id,
          taskId: task.id,
          provider: 'claude-vps',
          permission: 'guided',
          sessionStrategy: 'resume',
          userMessage: `Question ${i}`,
          finalText: `Answer ${i}`,
          status: 'completed',
          startedAt: new Date(now + i * 1000).toISOString(),
          finishedAt: new Date(now + i * 1000 + 500).toISOString(),
        });
      }
      store.updateTaskProviderSession(task.id, 'claude-vps', 'old-session-id');

      const res = store.rewindTaskFromRun(task.id, 'run-2');
      expect(res.deletedRunIds).toEqual(['run-2', 'run-3']);
      expect(res.remainingCount).toBe(1);
      expect(store.listRuns(task.id).map((r) => r.id)).toEqual(['run-1']);
      expect(store.getTask(task.id)?.providerSessions).toEqual({});

      const imported = store.readTaskImportedDocs(task.id);
      expect(imported.recent).toContain('Question 1');
      expect(imported.recent).not.toContain('Question 2');
    } finally {
      store.close();
    }
  });

  it('branches cleanly from any run (inclusive or exclusive) with docs and context preserved', () => {
    const { store, ws, task } = makeStore();
    try {
      store.writeTaskDocs(task.id, { spec: '# Custom Spec', handoff: '# Latest Handoff' });
      const now = Date.now();
      for (let i = 1; i <= 3; i++) {
        store.createRunRecord({
          id: `r-${i}`,
          workspaceId: ws.id,
          taskId: task.id,
          provider: i % 2 === 0 ? 'codex-local' : 'gemini-local',
          permission: 'guided',
          sessionStrategy: 'resume',
          userMessage: `Turn ${i} prompt`,
          finalText: `Turn ${i} reply`,
          status: 'completed',
          startedAt: new Date(now + i * 1000).toISOString(),
          finishedAt: new Date(now + i * 1000 + 400).toISOString(),
        });
      }

      // Inclusive branch after assistant reply #2
      const inc = store.branchTaskFromRun(task.id, 'r-2', { includeTargetRun: true });
      expect(inc.copiedTurns).toBe(2);
      expect(inc.task.title).toContain('分支');
      expect(store.listRuns(inc.task.id).map((r) => r.userMessage)).toEqual(['Turn 1 prompt', 'Turn 2 prompt']);
      expect(store.readTaskDocs(inc.task.id).spec).toContain('# Custom Spec');
      expect(store.readTaskImportedDocs(inc.task.id).recent).toContain('Turn 2 reply');

      // Exclusive branch before user turn #2
      const exc = store.branchTaskFromRun(task.id, 'r-2', { includeTargetRun: false });
      expect(exc.copiedTurns).toBe(1);
      expect(store.listRuns(exc.task.id).map((r) => r.userMessage)).toEqual(['Turn 1 prompt']);

      // Original task remains completely untouched
      expect(store.listRuns(task.id)).toHaveLength(3);

      // Single-run delete removes only the targeted run
      expect(store.deleteSingleRun(task.id, 'r-2')).toBe(true);
      expect(store.listRuns(task.id).map((r) => r.id)).toEqual(['r-1', 'r-3']);
    } finally {
      store.close();
    }
  });

  it('runs the same provider in parallel across branched conversations without queueing', async () => {
    const { store, ws, task } = makeStore();
    try {
      let releaseParent!: () => void;
      const parentGate = new Promise<void>((r) => {
        releaseParent = r;
      });
      let markParentEntered!: () => void;
      const parentEntered = new Promise<void>((r) => {
        markParentEntered = r;
      });
      const activeTaskIds: string[] = [];
      let maxConcurrent = 0;

      const fakeClaude: WorkerAdapter = {
        id: 'claude-vps',
        async checkHealth(): Promise<ProviderHealth> {
          return { provider: 'claude-vps', available: true };
        },
        async run(request: RunRequest, _ctx: RunExecutionContext): Promise<WorkerRunResult> {
          activeTaskIds.push(request.taskId);
          maxConcurrent = Math.max(maxConcurrent, activeTaskIds.length);
          if (request.taskId === task.id) {
            markParentEntered();
            await parentGate;
          }
          activeTaskIds.splice(activeTaskIds.indexOf(request.taskId), 1);
          return { finalText: `done:${request.taskId}`, exitCode: 0 };
        },
      };

      const orchestrator = new HarnessOrchestrator(store, [fakeClaude]);
      const events: NormalizedEvent[] = [];
      orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));

      const branchTask = store.createTask(ws.id, '主线对话 · 分支');

      // Start long-running writable Claude run on parent task
      const parentRun = await orchestrator.startRun({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'full-auto',
        sessionStrategy: 'fresh',
        userMessage: 'long task on main',
        requireStructuredHandoff: false,
      });
      await parentEntered;

      // Immediately start writable Claude run on branched task in the SAME workspace
      const branchRun = await orchestrator.startRun({
        workspaceId: ws.id,
        taskId: branchTask.id,
        provider: 'claude-vps',
        permission: 'full-auto',
        sessionStrategy: 'fresh',
        userMessage: 'parallel discussion on branch',
        requireStructuredHandoff: false,
      });

      // Branched run must finish BEFORE parentGate is released (proving zero queueing!)
      const deadline = Date.now() + 3000;
      while (
        !events.some((e) => e.type === 'run.completed' && e.runId === branchRun.id) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(events.some((e) => e.type === 'run.completed' && e.runId === branchRun.id)).toBe(true);
      expect(maxConcurrent).toBe(2);

      releaseParent();
      const deadline2 = Date.now() + 3000;
      while (
        !events.some((e) => e.type === 'run.completed' && e.runId === parentRun.id) &&
        Date.now() < deadline2
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(events.some((e) => e.type === 'run.completed' && e.runId === parentRun.id)).toBe(true);
    } finally {
      store.close();
    }
  });
});
