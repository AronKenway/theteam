import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  GoalSession,
  GoalUpdatedEvent,
  InteractiveQuestionRequest,
  NormalizedEvent,
  ProviderHealth,
  RunRequest,
} from '@theteam/shared';
import type { RunExecutionContext, WorkerAdapter, WorkerRunResult } from '../src/adapters/types.js';
import { ComputeManager } from '../src/bridge/compute-manager.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import { HarnessOrchestrator } from '../src/runtime/orchestrator.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(
  check: () => T | null | undefined | false,
  timeoutMs = 8000,
  stepMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val) return val;
    await sleep(stepMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Upgrades: Local Compute FD Recovery, Imported-Recent Cap, Checkpoints, AskUser & Goal Mode', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      try {
        fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
      } catch {
        // Windows may briefly hold handle on detached cmd.exe exit
      }
    }
  });

  function makeEnv() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-v35-'));
    tempDirs.push(root);
    const wsDir = path.join(root, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const dataDir = path.join(root, 'data');
    const store = new HarnessStore(dataDir);
    const ws = store.createWorkspace({ name: 'TestProj', rootPath: wsDir });
    const task = store.createTask(ws.id, '主对话');
    return { root, wsDir, dataDir, store, ws, task };
  }

  function makeMockAdapter(
    id: WorkerAdapter['id'],
    handler: (req: RunRequest, ctx: RunExecutionContext) => Promise<WorkerRunResult>,
  ): WorkerAdapter {
    return {
      id,
      displayName: id,
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: id, available: true, detail: 'mock' };
      },
      run: handler,
    };
  }

  it('1. Detached local compute_run logs directly to disk and recovers exit code across manager restarts', async () => {
    const { store, wsDir } = makeEnv();
    const mgr1 = new ComputeManager(store);
    try {
      const cmd =
        process.platform === 'win32'
          ? 'Write-Output "HELLO_DISK_FD_42"; Start-Sleep -Milliseconds 150; Write-Output "DONE_OK"'
          : 'echo "HELLO_DISK_FD_42"; sleep 0.15; echo "DONE_OK"';
      const job = await mgr1.runNodeJob('local', {
        kind: 'shell',
        command: cmd,
        cwd: wsDir,
        label: 'Disk FD Test',
      });

      // Wait until exit.code is written on disk (simulating a long job that finished while app restarted)
      const jobDir = path.join(store.dataDir, 'local-jobs', job.id);
      await waitFor(() => fs.existsSync(path.join(jobDir, 'exit.code')), 12000, 40);

      // Brand-new ComputeManager instance has empty in-memory localJobProcs Map
      const mgr2 = new ComputeManager(store);
      const logs = await mgr2.getNodeJobLogs('local', job.id, 0);
      expect(logs.job.status).toBe('completed');
      expect(logs.job.exitCode).toBe(0);
      expect(logs.content).toContain('HELLO_DISK_FD_42');
      expect(logs.content).toContain('DONE_OK');
      mgr2.closeAll();
    } finally {
      mgr1.closeAll();
      store.close();
    }
  }, 15_000);

  it('2. Caps imported-recent.md to <= 24k chars, strips Handoff blocks, and auto-retires once >= 4 newer turns exist', async () => {
    const { store, ws, task } = makeEnv();
    const orch = new HarnessOrchestrator(store, []);
    try {
      const base = Date.now() - 100_000;
      const hugeBody = 'A'.repeat(10_000);
      for (let i = 1; i <= 7; i++) {
        store.createRunRecord({
          id: `old-${i}`,
          workspaceId: ws.id,
          taskId: task.id,
          provider: 'claude-vps',
          permission: 'full-auto',
          sessionStrategy: 'resume',
          userMessage: `Old question #${i}`,
          finalText: `${hugeBody}\n<!-- MYHARNESS_HANDOFF_START -->\nSECRET_HANDOFF_SHOULD_STRIP_${i}\n<!-- MYHARNESS_HANDOFF_END -->`,
          status: 'completed',
          startedAt: new Date(base + i * 1000).toISOString(),
          finishedAt: new Date(base + i * 1000 + 500).toISOString(),
        });
      }

      // Rewind from old-7 -> snapshots old-1..old-6 into imported-recent.md
      store.rewindTaskFromRun(task.id, 'old-7');
      const docs = store.readTaskImportedDocs(task.id);
      expect(docs.recent.length).toBeLessThanOrEqual(24_500);
      expect(docs.recent).not.toContain('SECRET_HANDOFF_SHOULD_STRIP');
      expect(docs.recent).toContain('Old question #6');

      // Immediately after rewind (0 newer turns), imported-recent is enabled
      const packBefore = await orch.context.buildPack(ws.id, task.id);
      const itemBefore = packBefore.items.find((x) => x.id === 'imported-recent');
      expect(itemBefore).toBeDefined();
      expect(itemBefore?.enabled).toBe(true);

      // Add 4 newer completed turns after the snapshot timestamp -> auto-retire to enabled: false
      const afterSnap = Date.now() + 5000;
      for (let j = 1; j <= 4; j++) {
        store.createRunRecord({
          id: `new-${j}`,
          workspaceId: ws.id,
          taskId: task.id,
          provider: 'claude-vps',
          permission: 'full-auto',
          sessionStrategy: 'resume',
          userMessage: `New turn ${j}`,
          finalText: `New reply ${j}`,
          status: 'completed',
          startedAt: new Date(afterSnap + j * 1000).toISOString(),
          finishedAt: new Date(afterSnap + j * 1000 + 300).toISOString(),
        });
      }

      const packAfter = await orch.context.buildPack(ws.id, task.id);
      const itemAfter = packAfter.items.find((x) => x.id === 'imported-recent');
      expect(itemAfter).toBeDefined();
      expect(itemAfter?.enabled).toBe(false);
    } finally {
      orch.computeWatchdog.close();
      orch.compute.closeAll();
      store.close();
    }
  });

  it('3. Captures pre-turn file checkpoints in non-Git workspaces and reverts modified/created/deleted files on rewind', async () => {
    const { store, wsDir, ws, task } = makeEnv();
    fs.writeFileSync(path.join(wsDir, 'existing.txt'), 'v0-original', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'to_delete.txt'), 'keep-me-alive', 'utf8');

    let turnNum = 0;
    const claude = makeMockAdapter('claude-vps', async () => {
      turnNum += 1;
      if (turnNum === 1) {
        fs.writeFileSync(path.join(wsDir, 'existing.txt'), 'v1-modified', 'utf8');
        fs.writeFileSync(path.join(wsDir, 'created_t1.txt'), 'hello-t1', 'utf8');
        fs.unlinkSync(path.join(wsDir, 'to_delete.txt'));
      } else {
        fs.writeFileSync(path.join(wsDir, 'existing.txt'), 'v2-modified-again', 'utf8');
        fs.mkdirSync(path.join(wsDir, 'sub'), { recursive: true });
        fs.writeFileSync(path.join(wsDir, 'sub', 'created_t2.txt'), 'hello-t2', 'utf8');
      }
      return { exitCode: 0, finalText: `done turn ${turnNum}` };
    });

    const orch = new HarnessOrchestrator(store, [claude]);
    try {
      const r1 = await orch.startRun({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'full-auto',
        sessionStrategy: 'fresh',
        userMessage: 'Edit files round 1',
      });
      await waitFor(() => store.getRun(r1.id)?.status === 'completed');

      const r2 = await orch.startRun({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'full-auto',
        sessionStrategy: 'resume',
        userMessage: 'Edit files round 2',
      });
      await waitFor(() => store.getRun(r2.id)?.status === 'completed');

      const preview = orch.previewRewind(task.id, r1.id);
      expect(preview.hasFileChanges).toBe(true);
      expect(preview.runCount).toBe(2);
      const byPath = new Map(preview.files.map((f) => [f.relPath, f.kind]));
      expect(byPath.get('existing.txt')).toBe('modified');
      expect(byPath.get('created_t1.txt')).toBe('created');
      expect(byPath.get('sub/created_t2.txt')).toBe('created');
      expect(byPath.get('to_delete.txt')).toBe('deleted');

      // Rewind WITH revertFiles = true restores exact pre-Turn-1 filesystem state
      const res = orch.rewindTask(task.id, r1.id, { revertFiles: true });
      expect(res.deletedRunIds).toEqual([r1.id, r2.id]);
      expect(res.revertedFiles?.length).toBeGreaterThanOrEqual(4);
      expect(fs.readFileSync(path.join(wsDir, 'existing.txt'), 'utf8')).toBe('v0-original');
      expect(fs.readFileSync(path.join(wsDir, 'to_delete.txt'), 'utf8')).toBe('keep-me-alive');
      expect(fs.existsSync(path.join(wsDir, 'created_t1.txt'))).toBe(false);
      expect(fs.existsSync(path.join(wsDir, 'sub', 'created_t2.txt'))).toBe(false);
    } finally {
      orch.computeWatchdog.close();
      orch.compute.closeAll();
      store.close();
    }
  });

  it('4. Supports mid-turn ask_user_question in read-only mode and /grill-me protocol injection', async () => {
    const { store, wsDir, ws, task } = makeEnv();
    let capturedRenderedPrompt = '';
    let capturedQuestionReply = '';

    const claude = makeMockAdapter('claude-vps', async (req, ctx) => {
      capturedRenderedPrompt = ctx.renderedPrompt;
      const mcp = new LocalMcpBridgeHandler({
        runId: req.runId,
        provider: req.provider,
        workspaceRoot: wsDir,
        permission: req.permission,
        emit: ctx.emit,
        requestApproval: ctx.requestApproval,
        askUserQuestion: ctx.askUserQuestion,
      });
      const res = await mcp.handleJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'ask_user_question',
          arguments: {
            title: '架构分支拍板',
            questions: [
              {
                question: '缓存后端选哪一种？',
                options: ['(推荐) SQLite 本地持久化', '纯内存 LRU'],
                isMultiSelect: false,
              },
            ],
          },
        },
      });
      const content = (res.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? '';
      capturedQuestionReply = content;
      return { exitCode: 0, finalText: '收到选择，方案已定稿。\n[[GRILL_ME_READY]]' };
    });

    const orch = new HarnessOrchestrator(store, [claude]);
    const askedEvents: InteractiveQuestionRequest[] = [];
    let answeredFired = false;
    orch.on('event', (ev: NormalizedEvent) => {
      if (ev.type === 'question.required') {
        askedEvents.push(ev.request);
        // Answer immediately as the user clicking option 1
        orch.answerQuestion(ev.request.questionId, {
          answers: [
            {
              questionIndex: 0,
              question: '缓存后端选哪一种？',
              selectedOptions: ['SQLite 本地持久化'],
            },
          ],
        });
      }
      if (ev.type === 'question.answered') {
        answeredFired = true;
      }
    });

    try {
      const run = await orch.startRun({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'read-only',
        sessionStrategy: 'fresh',
        userMessage: '/grill-me 帮我把缓存层设计拍板',
      });
      await waitFor(() => store.getRun(run.id)?.status === 'completed');

      expect(capturedRenderedPrompt).toContain('<grill_me_mode>');
      expect(capturedRenderedPrompt).toContain('交互式选择题卡片');
      expect(capturedRenderedPrompt).not.toContain('<miracle_glasses_context>');
      expect(askedEvents).toHaveLength(1);
      expect(answeredFired).toBe(true);
      expect(capturedQuestionReply).toContain('SQLite 本地持久化');
    } finally {
      orch.computeWatchdog.close();
      orch.compute.closeAll();
      store.close();
    }
  });

  it('5. Goal Mode autonomously loops, pauses on ask-user, resumes on user reply, runs peer verify, fixes & completes', async () => {
    const { store, ws, task } = makeEnv();
    let claudeCalls = 0;
    let geminiVerifyCalls = 0;

    const claude = makeMockAdapter('claude-vps', async (_req, ctx) => {
      claudeCalls += 1;
      if (claudeCalls === 1) {
        return {
          exitCode: 0,
          finalText: [
            '第 1 轮已搭好骨架，继续推进核心实现。',
            '<!-- GOAL_STEPS_START -->',
            '- [x] 搭建模块骨架',
            '- [/] 实现核心算法',
            '- [ ] 实测验证',
            '<!-- GOAL_STEPS_END -->',
          ].join('\n'),
        };
      }
      if (claudeCalls === 2) {
        return {
          exitCode: 0,
          finalText: [
            '遇到关键取舍，请你拍板：',
            '```ask-user',
            JSON.stringify({
              questions: [{ question: '精度优先还是速度优先？', options: ['(推荐) 精度优先', '速度优先'] }],
            }),
            '```',
            '[[GOAL_BLOCKED]]',
          ].join('\n'),
        };
      }
      if (claudeCalls === 3) {
        expect(ctx.renderedPrompt).toContain('精度优先');
        return {
          exitCode: 0,
          finalText: [
            '已按精度优先实现并跑完初测。',
            '<!-- GOAL_STEPS_START -->',
            '- [x] 搭建模块骨架',
            '- [x] 实现核心算法',
            '- [x] 实测验证',
            '<!-- GOAL_STEPS_END -->',
            '[[GOAL_COMPLETE]]',
          ].join('\n'),
        };
      }
      // Iter 4: fixing peer verifier feedback
      expect(ctx.renderedPrompt).toContain('边界空数组未处理');
      return {
        exitCode: 0,
        finalText: [
          '已补齐空数组边界保护并复测全部通过。',
          '<!-- GOAL_STEPS_START -->',
          '- [x] 搭建模块骨架',
          '- [x] 实现核心算法',
          '- [x] 修复边界问题并实测验证',
          '<!-- GOAL_STEPS_END -->',
          '[[GOAL_COMPLETE]]',
        ].join('\n'),
      };
    });

    const gemini = makeMockAdapter('gemini-local', async (req) => {
      geminiVerifyCalls += 1;
      expect(req.permission).toBe('read-only');
      return {
        exitCode: 0,
        finalText: '复核发现一处缺陷：边界空数组未处理。\n[[VERIFY_NEEDS_FIX]]',
      };
    });

    const orch = new HarnessOrchestrator(store, [claude, gemini]);
    const goalUpdates: GoalSession[] = [];
    orch.on('goal-updated', (ev: GoalUpdatedEvent) => goalUpdates.push(ev.goal));

    try {
      const { goal } = await orch.startGoal({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        goalText: '实现并验证高精度求解器',
        maxIterations: 6,
        verifyPeerProvider: 'gemini-local',
      });

      // Wait until Iter 1 auto-advances to Iter 2 and pauses at waiting-user
      await waitFor(() => store.getGoalSession(goal.id)?.status === 'waiting-user', 6000);
      expect(claudeCalls).toBe(2);
      expect(store.getGoalSession(goal.id)?.steps.length).toBe(3);

      // User answers via regular startRun -> Goal seamlessly resumes into Iter 3 -> Peer Verify -> Iter 4 -> Completed
      await orch.startRun({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'full-auto',
        sessionStrategy: 'resume',
        userMessage: '我选：精度优先',
      });

      const finished = await waitFor(
        () => {
          const g = store.getGoalSession(goal.id);
          return g?.status === 'completed' ? g : null;
        },
        8000,
      );

      expect(claudeCalls).toBe(4);
      expect(geminiVerifyCalls).toBe(1);
      expect(finished.verifyDone).toBe(true);
      expect(finished.steps.every((s) => s.status === 'done')).toBe(true);
      expect(goalUpdates.length).toBeGreaterThanOrEqual(5);
    } finally {
      orch.computeWatchdog.close();
      orch.compute.closeAll();
      store.close();
    }
  });

  it('6. Goal Mode suspends at 0 tokens while compute job runs, auto-wakes on completion, and trips 2-error circuit breaker', async () => {
    const { store, ws, task } = makeEnv();
    let claudeCalls = 0;
    let createdWatchId = '';

    const claude = makeMockAdapter('claude-vps', async (_req, ctx) => {
      claudeCalls += 1;
      if (claudeCalls === 1) {
        const w = store.createComputeWatch({
          nodeId: 'local',
          nodeName: '本机设备',
          jobId: 'loc-test-job',
          workspaceId: ws.id,
          taskId: task.id,
          provider: 'claude-vps',
          label: 'Nightly Sweep',
          kind: 'matlab',
          remoteSubdir: '',
          pullPaths: [],
          notifyMode: 'wake-ai',
        });
        createdWatchId = w.id;
        return { exitCode: 0, finalText: '已派发后台计算任务 loc-test-job，等待算完后自动分析。' };
      }
      expect(ctx.renderedPrompt).toContain('Nightly Sweep');
      return { exitCode: 0, finalText: '已完成后台计算数据分析。\n[[GOAL_COMPLETE]]' };
    });

    const orch = new HarnessOrchestrator(store, [claude]);
    try {
      const { goal } = await orch.startGoal({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        goalText: '跑完夜间扫描并分析结果',
        maxIterations: 5,
      });

      // Goal must pause in waiting-compute and take ownership of wakeup (watch notifyMode -> 'notify')
      const waiting = await waitFor(() => {
        const g = store.getGoalSession(goal.id);
        return g?.status === 'waiting-compute' ? g : null;
      }, 6000);
      expect(waiting.waitingWatchId).toBe(createdWatchId);
      expect(store.getComputeWatch(createdWatchId)?.notifyMode).toBe('notify');

      // Simulate Watchdog reporting job completion
      const completedWatch = store.updateComputeWatch(createdWatchId, {
        status: 'completed',
        exitCode: 0,
        logTail: 'ALL 90 CASES DONE',
        finishedAt: new Date().toISOString(),
      })!;
      await (
        orch as unknown as { handleGoalWatchFinished: (w: typeof completedWatch) => Promise<void> }
      ).handleGoalWatchFinished(completedWatch);

      const doneGoal = await waitFor(() => {
        const g = store.getGoalSession(goal.id);
        return g?.status === 'completed' ? g : null;
      }, 6000);
      expect(claudeCalls).toBe(2);
      expect(doneGoal.status).toBe('completed');

      // Part B: Circuit breaker trips after 2 consecutive run failures
      const task2 = store.createTask(ws.id, '熔断测试');
      const flakyAdapter = makeMockAdapter('codex-local', async () => ({
        exitCode: 1,
        finalText: '',
      }));
      const orch2 = new HarnessOrchestrator(store, [flakyAdapter]);
      try {
        const { goal: g2 } = await orch2.startGoal({
          workspaceId: ws.id,
          taskId: task2.id,
          provider: 'codex-local',
          goalText: '测试连续失败自动熔断',
          maxIterations: 8,
        });
        const tripped = await waitFor(() => {
          const g = store.getGoalSession(g2.id);
          return g?.status === 'failed' ? g : null;
        }, 6000);
        expect(tripped.consecutiveErrors).toBe(2);
        expect(tripped.currentIteration).toBe(2);
      } finally {
        orch2.computeWatchdog.close();
        orch2.compute.closeAll();
      }
    } finally {
      orch.computeWatchdog.close();
      orch.compute.closeAll();
      store.close();
    }
  });
});
