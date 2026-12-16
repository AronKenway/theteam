import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ComputeJobLogsResult,
  ComputeWatchUpdatedEvent,
  NormalizedEvent,
  ProviderHealth,
  RunRequest,
} from '@theteam/shared';
import type { RunExecutionContext, WorkerAdapter, WorkerRunResult } from '../src/adapters/types.js';
import { ComputeManager } from '../src/bridge/compute-manager.js';
import { ComputeWatchdog } from '../src/bridge/compute-watchdog.js';
import { HarnessOrchestrator } from '../src/runtime/orchestrator.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

describe('ComputeWatchdog (Single-Timer Auto-Stopping Background Monitor)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('survives transient network errors without premature close, auto-stops timer when last watch completes, and respects notify vs wake-ai', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-watchdog-'));
    const wsDir = path.join(dataDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    tempDirs.push(dataDir);

    const store = new HarnessStore(dataDir);
    const ws = store.createWorkspace({ name: 'Demo', rootPath: wsDir });
    const task = store.createTask(ws.id, 'Long Experiment');
    const node = store.saveComputeNode({
      name: 'Lab A4000',
      connectionMode: 'direct',
      directHost: '127.0.0.1',
      agentPort: 47921,
      workRoot: 'F:\\Compute',
      osHint: 'windows',
    });

    let pollStep = 0;
    const fakeCompute = {
      getNodeJobLogs: vi.fn(async (_nodeId: string, jobId: string): Promise<ComputeJobLogsResult> => {
        pollStep += 1;
        if (pollStep === 1) {
          throw new Error('ECONNRESET: temporary tunnel reconnect');
        }
        if (pollStep === 2) {
          return {
            job: {
              id: jobId,
              nodeId: node.id,
              label: '3-day MATLAB sweep',
              kind: 'matlab',
              command: 'run("sweep.m")',
              cwd: 'F:\\Compute\\workspaces\\demo',
              status: 'running',
              startedAt: new Date().toISOString(),
            },
            offset: 0,
            nextOffset: 24,
            content: 'Iter 42/1000 loss=0.014\n',
          };
        }
        return {
          job: {
            id: jobId,
            nodeId: node.id,
            label: '3-day MATLAB sweep',
            kind: 'matlab',
            command: 'run("sweep.m")',
            cwd: 'F:\\Compute\\workspaces\\demo',
            status: 'completed',
            exitCode: 0,
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
          },
          offset: 0,
          nextOffset: 50,
          content: 'Iter 1000/1000 DONE\n[EXIT] code=0\n',
        };
      }),
      pullFilesFromNode: vi.fn(async () => ({
        nodeId: node.id,
        remoteSubdir: 'workspaces/demo',
        pulledFiles: [{ remotePath: 'plot.png', localVirtualPath: '/workspace/compute_outputs/plot.png', size: 1234 }],
        failedFiles: [],
        localHostPaths: [path.join(wsDir, 'compute_outputs', 'plot.png')],
      })),
    } as unknown as ComputeManager;

    const events: ComputeWatchUpdatedEvent[] = [];
    const autoWake = vi.fn(async () => {});
    const watchdog = new ComputeWatchdog(
      store,
      fakeCompute,
      {
        onWatchUpdated: (ev) => events.push(ev),
        onAutoWakeAi: autoWake,
      },
      60_000,
    );

    try {
      // Initially idle -> ZERO timers running!
      expect(watchdog.isTimerActive()).toBe(false);

      const watch = store.createComputeWatch({
        nodeId: node.id,
        nodeName: node.name,
        jobId: 'job-001',
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        label: '3-day MATLAB sweep',
        kind: 'matlab',
        remoteSubdir: 'workspaces/demo',
        pullPaths: ['plot.png'],
        notifyMode: 'notify',
      });
      watchdog.notifyWatchAdded(watch);
      expect(watchdog.isTimerActive()).toBe(true);

      // Tick 1: transient network failure -> MUST stay watching & timer MUST stay active!
      await watchdog.pollOnce();
      const afterErr = store.getComputeWatch(watch.id)!;
      expect(afterErr.status).toBe('watching');
      expect(afterErr.lastError).toContain('ECONNRESET');
      expect(watchdog.isTimerActive()).toBe(true);

      // Tick 2: still running -> clears lastError, updates logTail, timer stays active!
      await watchdog.pollOnce();
      const afterRunning = store.getComputeWatch(watch.id)!;
      expect(afterRunning.status).toBe('watching');
      expect(afterRunning.lastError).toBeUndefined();
      expect(afterRunning.logTail).toContain('Iter 42/1000');
      expect(watchdog.isTimerActive()).toBe(true);

      // Tick 3: definitively completed -> pulls plot.png, notifies UI, does NOT auto-wake AI (notifyMode='notify'),
      // AND automatically stops the shared timer because 0 active watches remain!
      await watchdog.pollOnce();
      const afterDone = store.getComputeWatch(watch.id)!;
      expect(afterDone.status).toBe('completed');
      expect(afterDone.exitCode).toBe(0);
      expect(afterDone.pulledFiles).toEqual(['/workspace/compute_outputs/plot.png']);
      expect(autoWake).not.toHaveBeenCalled();
      expect(events.some((e) => e.watch.id === watch.id && e.watch.status === 'completed')).toBe(true);
      expect(watchdog.isTimerActive()).toBe(false);
    } finally {
      watchdog.close();
      store.close();
    }
  });

  it('runs detached local background jobs, supports live notifyMode toggling, registers local Artifacts, and resumes original conversation seamlessly', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-local-compute-'));
    const wsDir = path.join(dataDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    tempDirs.push(dataDir);

    const store = new HarnessStore(dataDir);
    const compute = new ComputeManager(store);
    const ws = store.createWorkspace({ name: 'LocalDemo', rootPath: wsDir });
    const task = store.createTask(ws.id, 'Local Sweep');

    // 1) Local compute preferences default to notify + 60s sync threshold and persist cleanly
    expect(store.getLocalComputePreferences()).toEqual({ defaultNotifyMode: 'notify', syncWaitSeconds: 60 });
    expect(store.setLocalComputePreferences({ defaultNotifyMode: 'wake-ai' })).toEqual({
      defaultNotifyMode: 'wake-ai',
      syncWaitSeconds: 60,
    });
    expect(store.setLocalComputePreferences({ defaultNotifyMode: 'notify' }).defaultNotifyMode).toBe('notify');

    const pulledArtifacts: string[] = [];
    const wokenWatches: string[] = [];
    const watchdog = new ComputeWatchdog(
      store,
      compute,
      {
        onFilesPulled: (_w, hostPaths) => pulledArtifacts.push(...hostPaths),
        onAutoWakeAi: async (w) => {
          wokenWatches.push(w.id);
        },
      },
      60_000,
    );

    try {
      // 2) Start a real local detached background job that writes a local result file after a short delay
      const scriptPath = path.join(wsDir, 'job.mjs');
      fs.writeFileSync(
        scriptPath,
        [
          'import fs from "node:fs";',
          'console.log("LOCAL_JOB_START");',
          'setTimeout(() => {',
          '  fs.writeFileSync("result_plot.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));',
          '  console.log("LOCAL_JOB_DONE ssim=0.91");',
          '}, 450);',
        ].join('\n'),
        'utf8',
      );
      const job = await compute.runNodeJob('local', {
        kind: 'shell',
        command: `node "${scriptPath}"`,
        label: 'Local Node Sim',
        subdir: wsDir,
      });
      expect(job.nodeId).toBe('local');
      expect(job.id.startsWith('loc-')).toBe(true);

      const watch = store.createComputeWatch({
        nodeId: 'local',
        nodeName: '本机设备',
        jobId: job.id,
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        label: 'Local Node Sim',
        kind: 'shell',
        remoteSubdir: '',
        pullPaths: ['result_plot.png'],
        notifyMode: 'notify',
        onCompletePrompt: '检查 ssim 是否超过 0.9 并汇报',
        permission: 'full-auto',
        computePolicy: 'local-only',
      });
      watchdog.notifyWatchAdded(watch);

      // 3) Live mid-run toggle from 'notify' -> 'wake-ai' (same as clicking the top-right toast radio!)
      const toggled = watchdog.updateWatchNotifyMode(watch.id, 'wake-ai');
      expect(toggled?.notifyMode).toBe('wake-ai');

      // 4) Zero-latency exit listener should automatically finalize the watch & trigger wake-ai!
      const deadline = Date.now() + 8000;
      while (store.getComputeWatch(watch.id)?.status === 'watching' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 60));
      }
      const doneWatch = store.getComputeWatch(watch.id)!;
      expect(doneWatch.status).toBe('completed');
      expect(doneWatch.exitCode).toBe(0);
      expect(doneWatch.logTail).toContain('LOCAL_JOB_DONE ssim=0.91');
      expect(doneWatch.pulledFiles).toEqual(['/workspace/result_plot.png']);
      expect(pulledArtifacts.some((p) => p.endsWith('result_plot.png'))).toBe(true);
      expect(wokenWatches).toEqual([watch.id]);

      // 5) Verify list / delete / cleanup work cleanly for 'local'
      const listed = await compute.listNodeJobs('local');
      expect(listed.some((j) => j.id === job.id && j.status === 'completed')).toBe(true);
      const delRes = await compute.deleteNodeJob('local', job.id);
      expect(delRes.ok).toBe(true);
      expect((await compute.listNodeJobs('local')).some((j) => j.id === job.id)).toBe(false);
    } finally {
      watchdog.close();
      compute.closeAll();
      store.close();
    }
  }, 15_000);

  it('dispatches local compute_run with zero approval prompt, hands off after waitSeconds, and preserves permission/policy on resume', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-orch-local-compute-'));
    const wsDir = path.join(dataDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    tempDirs.push(dataDir);

    const store = new HarnessStore(dataDir);
    const approvalsRequested: string[] = [];
    const seenRequests: RunRequest[] = [];

    const mockClaude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        seenRequests.push(request);
        if (seenRequests.length === 1) {
          // Verify computeBridge is ALWAYS attached even with 0 remote nodes and local-only policy!
          expect(ctx.computeBridge).toBeDefined();
          const resText = await ctx.computeBridge!.runJob({
            kind: 'shell',
            command: 'node -e "setTimeout(() => console.log(\'BG_OK\'), 1200)"',
            label: 'Zero-Approval Local Background Job',
            waitSeconds: 0, // hand off immediately to background watchdog
            onCompletePrompt: '读取 BG_OK 并继续下一步验证',
          });
          const parsed = JSON.parse(resText) as { executedOn: string; status: string; watchId?: string };
          expect(parsed.executedOn).toBe('local');
          expect(parsed.status).toBe('running');
          expect(parsed.watchId).toBeTruthy();
        }
        const text = `turn-${seenRequests.length}`;
        ctx.emit({ type: 'text.delta', runId: request.runId, delta: text, ts: Date.now() });
        return { sessionId: 'sid-local-resume', finalText: text, exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [mockClaude]);
    const events: NormalizedEvent[] = [];
    orchestrator.on('event', (ev: NormalizedEvent) => {
      events.push(ev);
      if (ev.type === 'approval.required') approvalsRequested.push(ev.request.toolName);
    });

    try {
      const ws = store.createWorkspace({ name: 'OrchLocal', rootPath: wsDir });
      const task = store.createTask(ws.id, 'Coherent Local Workflow');
      const run1 = await orchestrator.startRun({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'full-auto',
        sessionStrategy: 'fresh',
        computePolicy: 'local-only',
        userMessage: '跑一个本机后台仿真',
      });

      const deadline1 = Date.now() + 8000;
      while (!events.some((e) => e.type === 'run.completed' && e.runId === run1.id) && Date.now() < deadline1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      // Zero approval prompts for confirmed local compute!
      expect(approvalsRequested).toEqual([]);

      const watches = store.listComputeWatches(10);
      expect(watches).toHaveLength(1);
      const watchId = watches[0].id;

      // Wait for local job to finish & watchdog to finalize watch
      const deadline2 = Date.now() + 8000;
      while (store.getComputeWatch(watchId)?.status === 'watching' && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 60));
      }
      expect(store.getComputeWatch(watchId)?.status).toBe('completed');

      // Trigger seamless original-conversation resume!
      const resumedRun = await orchestrator.triggerWatchAiAnalysis(watchId);
      const deadline3 = Date.now() + 8000;
      while (!events.some((e) => e.type === 'run.completed' && e.runId === resumedRun.id) && Date.now() < deadline3) {
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(seenRequests).toHaveLength(2);
      expect(seenRequests[1].taskId).toBe(task.id);
      expect(seenRequests[1].sessionStrategy).toBe('resume');
      expect(seenRequests[1].permission).toBe('full-auto');
      expect(seenRequests[1].computePolicy).toBe('local-only');
      expect(seenRequests[1].userMessage).toContain('本机后台算力任务完成回报');
      expect(seenRequests[1].userMessage).toContain('读取 BG_OK 并继续下一步验证');
      expect(seenRequests[1].userMessage).toContain('BG_OK');
    } finally {
      orchestrator.computeWatchdog.close();
      orchestrator.compute.closeAll();
      store.close();
    }
  }, 20_000);

  it('does not queue a redundant wake-ai turn if the originating turn stays active and reads the finished job logs', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-smart-wake-'));
    const wsDir = path.join(dataDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    tempDirs.push(dataDir);

    const store = new HarnessStore(dataDir);
    store.setLocalComputePreferences({ defaultNotifyMode: 'wake-ai' });
    const seenRequests: RunRequest[] = [];

    const mockClaude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        seenRequests.push(request);
        if (seenRequests.length === 1) {
          const resText = await ctx.computeBridge!.runJob({
            kind: 'shell',
            command: 'node -e "setTimeout(() => console.log(\'DONE_INLINE_WAIT\'), 350)"',
            label: 'Background job monitored by active turn',
            waitSeconds: 0,
          });
          const parsed = JSON.parse(resText) as { jobId: string; status: string };
          expect(parsed.status).toBe('running');

          // Simulate Claude continuing to work in the SAME turn until the job finishes and polling logs!
          const deadline = Date.now() + 6000;
          let polledStatus = 'running';
          while (polledStatus === 'running' && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 120));
            const logText = await ctx.computeBridge!.getJobLogs({ nodeId: 'local', jobId: parsed.jobId, offset: 0 });
            const logObj = JSON.parse(logText) as { status: string };
            polledStatus = logObj.status;
          }
          expect(polledStatus).toBe('completed');
        }
        return { sessionId: 'sid-smart-wake', finalText: 'done-without-extra-queue', exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [mockClaude]);
    const events: NormalizedEvent[] = [];
    orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));

    try {
      const ws = store.createWorkspace({ name: 'SmartWakeWs', rootPath: wsDir });
      const task = store.createTask(ws.id, 'Active Turn Waits For Job');
      const run1 = await orchestrator.startRun({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'full-auto',
        sessionStrategy: 'fresh',
        computePolicy: 'local-only',
        userMessage: '在同轮内等待并读取后台计算',
      });

      const deadline = Date.now() + 8000;
      while (!events.some((e) => e.type === 'run.completed' && e.runId === run1.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      // Give any deferred wake callback a moment to settle
      await new Promise((r) => setTimeout(r, 250));

      // CRITICAL: NO redundant second run was queued or fired!
      expect(seenRequests).toHaveLength(1);
      expect(events.some((e) => e.type === 'run.queued')).toBe(false);
    } finally {
      orchestrator.computeWatchdog.close();
      orchestrator.compute.closeAll();
      store.close();
    }
  }, 15_000);

  it('keeps <30m local jobs silent with zero card, shows card with auto-confirm for >=30m jobs, and supports pauseAutoResolve', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-30m-40s-'));
    const wsDir = path.join(dataDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    tempDirs.push(dataDir);

    const prevEnv = process.env.THETEAM_COMPUTE_AUTO_RESOLVE_MS;
    process.env.THETEAM_COMPUTE_AUTO_RESOLVE_MS = '1200';

    const store = new HarnessStore(dataDir);
    const events: NormalizedEvent[] = [];
    let callIdx = 0;

    const mockClaude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        callIdx += 1;
        if (callIdx === 1) {
          // 1) Short local job (< 30 min): zero card, watch.silent === true!
          const shortRes = JSON.parse(
            await ctx.computeBridge!.runJob({
              kind: 'shell',
              command: 'node -e "setTimeout(() => console.log(\'SHORT_LOCAL_OK\'), 250)"',
              label: 'Short 5m local analysis',
              estimatedMinutes: 5,
              recommendedTarget: 'local',
              waitSeconds: 0,
            }),
          ) as { executedOn: string; watchId?: string };
          expect(shortRes.executedOn).toBe('local');
          expect(store.getComputeWatch(shortRes.watchId!)?.silent).toBe(true);

          // 2) Long local job (>= 30 min): pops compute-routing card recommending local & auto-resolves!
          const longRes = JSON.parse(
            await ctx.computeBridge!.runJob({
              kind: 'shell',
              command: 'node -e "console.log(\'LONG_AUTO_RESOLVED_OK\')"',
              label: 'Long 45m local sweep',
              estimatedMinutes: 45,
              recommendedTarget: 'local',
              recommendationReason: '本机 RTX 5070 空闲',
              waitSeconds: 10,
            }),
          ) as { executedOn: string; status: string; outputTail: string };
          expect(longRes.executedOn).toBe('local');
          expect(longRes.status).toBe('completed');
          expect(longRes.outputTail).toContain('LONG_AUTO_RESOLVED_OK');
        }
        return { sessionId: 'sid-30m-card', finalText: 'all-good', exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [mockClaude]);
    orchestrator.on('event', (ev: NormalizedEvent) => events.push(ev));

    try {
      const ws = store.createWorkspace({ name: 'TieredCompute', rootPath: wsDir });
      const task = store.createTask(ws.id, '30m Threshold Test');
      const run1 = await orchestrator.startRun({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'full-auto',
        sessionStrategy: 'fresh',
        computePolicy: 'local-only',
        userMessage: '先跑 5 分钟小任务再跑 45 分钟大任务',
      });

      const deadline = Date.now() + 10_000;
      while (!events.some((e) => e.type === 'run.completed' && e.runId === run1.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 60));
      }

      // Exactly ONE approval card (for the 45-min job ONLY — NOT for the 5-min job!)
      const approvalReqs = events.filter((e) => e.type === 'approval.required');
      expect(approvalReqs).toHaveLength(1);
      const req = approvalReqs[0].type === 'approval.required' ? approvalReqs[0].request : null;
      expect(req?.payload.recommendedTarget).toBe('local');
      expect(req?.payload.estimatedMinutes).toBe(45);
      expect(req?.autoResolveDecision).toBe('compute-local');
      expect(req?.autoResolveDeadlineTs).toBeTruthy();

      // And verify pauseAutoResolve cancels backend timer & emits approval.updated
      const pauseEvents: NormalizedEvent[] = [];
      const pausedPromise = orchestrator.approvals.request(
        {
          runId: 'pause-test-run',
          provider: 'claude-vps',
          toolName: 'compute_run',
          riskLevel: 'medium',
          summary: 'Pause test',
          payload: { kind: 'compute-routing', recommendedTarget: 'local' },
          autoResolveAfterMs: 120,
          autoResolveDecision: 'compute-local',
        },
        (ev) => pauseEvents.push(ev),
      );
      const pendingId = orchestrator.approvals.listPending()[0].approvalId;
      const paused = orchestrator.pauseApprovalAutoResolve(pendingId);
      expect(paused?.autoResolvePaused).toBe(true);
      expect(pauseEvents.some((e) => e.type === 'approval.updated')).toBe(true);
      // Wait longer than 120ms: must STILL be pending because countdown was paused!
      await new Promise((r) => setTimeout(r, 220));
      expect(orchestrator.approvals.listPending().some((p) => p.approvalId === pendingId)).toBe(true);
      orchestrator.resolveApproval(pendingId, 'deny');
      expect(await pausedPromise).toBe('deny');
    } finally {
      if (prevEnv === undefined) delete process.env.THETEAM_COMPUTE_AUTO_RESOLVE_MS;
      else process.env.THETEAM_COMPUTE_AUTO_RESOLVE_MS = prevEnv;
      orchestrator.computeWatchdog.close();
      orchestrator.compute.closeAll();
      store.close();
    }
  }, 15_000);

  it('does not throw null targetNode.id when an explicit local >=30m compute_run follows a remembered remote decision in the same turn', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-mixed-route-'));
    const wsDir = path.join(dataDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    tempDirs.push(dataDir);

    const store = new HarnessStore(dataDir);
    const remoteNode = store.saveComputeNode({
      name: 'Lab Workstation',
      connectionMode: 'direct',
      directHost: '127.0.0.1',
      agentPort: 47921,
      workRoot: 'F:\\Compute',
      osHint: 'windows',
    });

    const events: NormalizedEvent[] = [];
    const approvalDecisions: Array<'compute-remote-run' | 'compute-local-run'> = [
      'compute-remote-run',
      'compute-local-run',
    ];

    const mockClaude: WorkerAdapter = {
      id: 'claude-vps',
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: 'claude-vps', available: true };
      },
      async run(_request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
        // 1) First job in the turn targets remote lab node -> user resolves with compute-remote-run ("本轮沿用")
        const r1 = JSON.parse(
          await ctx.computeBridge!.runJob({
            nodeId: remoteNode.id,
            kind: 'shell',
            command: 'echo LAB_STEP_1',
            label: 'Lab step 1',
            syncWorkspace: false,
            waitSeconds: 0,
          }),
        ) as { executedOn: string; nodeId: string };
        expect(r1.executedOn).toBe('remote');
        expect(r1.nodeId).toBe(remoteNode.id);

        // 2) Second job in the SAME turn explicitly targets nodeId="local" with estimatedMinutes=40 (>=30m).
        // Previously this inherited rememberedRoute='remote' while targetNode=null and crashed reading .id!
        const r2 = JSON.parse(
          await ctx.computeBridge!.runJob({
            nodeId: 'local',
            kind: 'shell',
            command: 'node -e "console.log(\'EXPLICIT_LOCAL_40M_OK\')"',
            label: 'Local 40m archive',
            estimatedMinutes: 40,
            recommendedTarget: 'local',
            waitSeconds: 10,
          }),
        ) as { executedOn: string; nodeId: string; status: string; outputTail: string };
        expect(r2.executedOn).toBe('local');
        expect(r2.nodeId).toBe('local');
        expect(r2.status).toBe('completed');
        expect(r2.outputTail).toContain('EXPLICIT_LOCAL_40M_OK');

        // 3) Third explicit local >=30m job in the same turn reuses rememberedLocalLong without popping a 3rd card,
        // AND a fourth remote job STILL reuses rememberedRoute='remote'!
        const r3 = JSON.parse(
          await ctx.computeBridge!.runJob({
            nodeId: 'local',
            kind: 'shell',
            command: 'node -e "console.log(\'EXPLICIT_LOCAL_270M_OK\')"',
            label: 'Local 270m GPU switch',
            estimatedMinutes: 270,
            recommendedTarget: 'local',
            waitSeconds: 10,
          }),
        ) as { executedOn: string; status: string; outputTail: string };
        expect(r3.executedOn).toBe('local');
        expect(r3.outputTail).toContain('EXPLICIT_LOCAL_270M_OK');

        const r4 = JSON.parse(
          await ctx.computeBridge!.runJob({
            nodeId: remoteNode.id,
            kind: 'shell',
            command: 'echo LAB_STEP_2',
            label: 'Lab step 2',
            syncWorkspace: false,
            waitSeconds: 0,
          }),
        ) as { executedOn: string; nodeId: string };
        expect(r4.executedOn).toBe('remote');
        expect(r4.nodeId).toBe(remoteNode.id);

        return { sessionId: 'sid-mixed-route', finalText: 'mixed-ok', exitCode: 0 };
      },
    };

    const orchestrator = new HarnessOrchestrator(store, [mockClaude]);
    // Stub remote metrics & remote runNodeJob so we don't need a live remote socket
    vi.spyOn(orchestrator.compute, 'getCachedOrFreshMetrics').mockResolvedValue({
      nodeId: remoteNode.id,
      name: remoteNode.name,
      online: true,
      route: 'direct',
      gpus: [],
      runtimes: {},
      activeJobsCount: 0,
      checkedAt: new Date().toISOString(),
    });
    const realRunNodeJob = orchestrator.compute.runNodeJob.bind(orchestrator.compute);
    vi.spyOn(orchestrator.compute, 'runNodeJob').mockImplementation(async (nodeId, input) => {
      if (nodeId === remoteNode.id) {
        return {
          id: `rem-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          nodeId: remoteNode.id,
          label: input.label || 'remote',
          kind: input.kind,
          command: input.command,
          cwd: 'F:\\Compute',
          status: 'completed',
          exitCode: 0,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        };
      }
      return realRunNodeJob(nodeId, input);
    });
    const realGetLogs = orchestrator.compute.getNodeJobLogs.bind(orchestrator.compute);
    vi.spyOn(orchestrator.compute, 'getNodeJobLogs').mockImplementation(async (nodeId, jobId, offset) => {
      if (nodeId === remoteNode.id) {
        return {
          job: {
            id: jobId,
            nodeId,
            label: 'remote',
            kind: 'shell',
            command: 'echo ok',
            cwd: 'F:\\Compute',
            status: 'completed',
            exitCode: 0,
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
          },
          offset: offset ?? 0,
          nextOffset: 3,
          content: 'OK\n',
        };
      }
      return realGetLogs(nodeId, jobId, offset);
    });

    orchestrator.on('event', (ev: NormalizedEvent) => {
      events.push(ev);
      if (ev.type === 'approval.required') {
        const nextDecision = approvalDecisions.shift() ?? 'compute-local';
        setTimeout(() => orchestrator.resolveApproval(ev.request.approvalId, nextDecision), 15);
      }
    });

    try {
      const ws = store.createWorkspace({ name: 'MixedRouteWs', rootPath: wsDir });
      const task = store.createTask(ws.id, 'Remote Then Explicit Local >=30m');
      const run1 = await orchestrator.startRun({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'full-auto',
        sessionStrategy: 'fresh',
        computePolicy: 'ask',
        preferredComputeNodeId: remoteNode.id,
        userMessage: '先在实验室机跑再在本机跑40分钟归档',
      });

      const deadline = Date.now() + 12_000;
      while (
        !events.some((e) => (e.type === 'run.completed' || e.type === 'run.error') && e.runId === run1.id) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(events.some((e) => e.type === 'run.error')).toBe(false);
      expect(events.some((e) => e.type === 'run.completed' && e.runId === run1.id)).toBe(true);
      // Exactly 2 cards: 1st for remote lab node, 2nd for explicit local >=30m (both remembered cleanly!)
      const approvalReqs = events.filter((e) => e.type === 'approval.required');
      expect(approvalReqs).toHaveLength(2);
      const secondReq = approvalReqs[1].type === 'approval.required' ? approvalReqs[1].request : null;
      expect(secondReq?.payload.recommendedTarget).toBe('local');
      expect(secondReq?.payload.hasRemote).toBe(false);
      expect(secondReq?.payload.estimatedMinutes).toBe(40);
    } finally {
      orchestrator.computeWatchdog.close();
      orchestrator.compute.closeAll();
      store.close();
    }
  }, 20_000);
});
