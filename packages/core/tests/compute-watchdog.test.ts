import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputeJobLogsResult, ComputeWatchUpdatedEvent } from '@theteam/shared';
import type { ComputeManager } from '../src/bridge/compute-manager.js';
import { ComputeWatchdog } from '../src/bridge/compute-watchdog.js';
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
});
