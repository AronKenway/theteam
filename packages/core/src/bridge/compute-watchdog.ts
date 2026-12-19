import fs from 'node:fs';
import path from 'node:path';
import {
  COLAB_COMPUTE_NODE_ID,
  type ComputeWatchNotifyMode,
  type ComputeWatchRecord,
  type ComputeWatchUpdatedEvent,
} from '@theteam/shared';
import type { HarnessStore } from '../storage/workspace-store.js';
import type { ComputeManager } from './compute-manager.js';

export interface ComputeWatchdogCallbacks {
  onWatchUpdated?: (event: ComputeWatchUpdatedEvent) => void;
  onFilesPulled?: (watch: ComputeWatchRecord, localHostPaths: string[]) => void;
  onJobCompleted?: (watch: ComputeWatchRecord) => Promise<string | null>;
  onAutoWakeAi?: (watch: ComputeWatchRecord) => Promise<void>;
}

/**
 * Single-timer, auto-stopping background watchdog for long-running remote compute jobs.
 *
 * Lifecycle guarantees:
 * - Zero per-job Node processes: ONE shared interval inside the existing local daemon.
 * - Auto-stops the timer the instant 0 active watches remain (zero idle CPU / network / leaks).
 * - Never closes a watch prematurely on transient network blips / sleep / tunnel reconnects;
 *   only finalizes when the remote compute agent definitively reports completed/failed/killed
 *   (or the user explicitly dismisses it).
 * - Persists watches in SQLite so closing/rebooting the desktop resumes tracking automatically.
 */
export class ComputeWatchdog {
  private readonly store: HarnessStore;
  private readonly compute: ComputeManager;
  private readonly callbacks: ComputeWatchdogCallbacks;
  private readonly pollIntervalMs: number;
  private readonly unsubLocalExit?: () => void;
  private readonly unsubColabExit?: () => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private closed = false;

  constructor(
    store: HarnessStore,
    compute: ComputeManager,
    callbacks: ComputeWatchdogCallbacks = {},
    pollIntervalMs = 30_000,
  ) {
    this.store = store;
    this.compute = compute;
    this.callbacks = callbacks;
    this.pollIntervalMs = Math.max(200, pollIntervalMs);
    // Instant zero-latency wake when any local or Colab background job finishes!
    this.unsubLocalExit = this.compute.onLocalJobExit?.(() => {
      if (!this.closed) {
        void this.pollOnce();
      }
    });
    this.unsubColabExit = this.compute.colab?.onJobExit?.(() => {
      if (!this.closed) {
        void this.pollOnce();
      }
    });
  }

  /** Resumes watching any unfinished jobs left in SQLite from before app restart/reboot. */
  resumeFromStore(): void {
    if (this.closed) return;
    const active = this.store.listActiveComputeWatches();
    if (active.length === 0) return;
    this.ensureTimerArmed();
    void this.pollOnce();
  }

  /** Arms the single shared timer if not already active (called when a new watch is registered). */
  notifyWatchAdded(watch: ComputeWatchRecord): void {
    if (this.closed) return;
    this.emitUpdated(watch);
    this.ensureTimerArmed();
  }

  dismissWatch(watchId: string): ComputeWatchRecord | null {
    const existing = this.store.getComputeWatch(watchId);
    if (!existing) return null;
    const updated = this.store.updateComputeWatch(watchId, {
      status: existing.status === 'watching' ? 'dismissed' : existing.status,
      dismissed: true,
    });
    if (updated) {
      this.emitUpdated(updated);
    }
    this.stopTimerIfIdle();
    return updated;
  }

  updateWatchNotifyMode(watchId: string, notifyMode: ComputeWatchNotifyMode): ComputeWatchRecord | null {
    const existing = this.store.getComputeWatch(watchId);
    if (!existing) return null;
    const updated = this.store.updateComputeWatch(watchId, { notifyMode });
    if (updated) {
      this.emitUpdated(updated);
    }
    return updated;
  }

  isTimerActive(): boolean {
    return this.timer !== null;
  }

  close(): void {
    this.closed = true;
    this.unsubLocalExit?.();
    this.unsubColabExit?.();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private ensureTimerArmed(): void {
    if (this.closed || this.timer !== null) return;
    if (this.store.listActiveComputeWatches().length === 0) return;
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  private stopTimerIfIdle(): void {
    if (!this.timer) return;
    if (this.store.listActiveComputeWatches().length === 0) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private emitUpdated(watch: ComputeWatchRecord): void {
    this.callbacks.onWatchUpdated?.({
      type: 'compute.watch.updated',
      watch,
      ts: Date.now(),
    });
  }

  /** Executes one non-overlapping poll pass over all currently `watching` jobs. */
  async pollOnce(): Promise<void> {
    if (this.closed || this.polling) return;
    const active = this.store.listActiveComputeWatches();
    if (active.length === 0) {
      this.stopTimerIfIdle();
      return;
    }

    this.polling = true;
    try {
      for (const watch of active) {
        if (this.closed) break;
        await this.checkSingleWatch(watch);
      }
    } finally {
      this.polling = false;
      this.stopTimerIfIdle();
    }
  }

  private async checkSingleWatch(watch: ComputeWatchRecord): Promise<void> {
    const isLocal = watch.nodeId === 'local';
    const isColab = watch.nodeId === COLAB_COMPUTE_NODE_ID;
    if (!isLocal && !isColab) {
      const node = this.store.getComputeNode(watch.nodeId);
      if (!node) {
        // User deleted the compute node itself — cleanly retire this watch so it does not spin forever.
        const retired = this.store.updateComputeWatch(watch.id, {
          status: 'dismissed',
          dismissed: true,
          lastCheckedAt: new Date().toISOString(),
          lastError: '关联的算力节点已删除',
        });
        if (retired) this.emitUpdated(retired);
        return;
      }
    }

    const nowIso = new Date().toISOString();
    try {
      // Request true tail bytes (supported natively by local, Colab, and compute-agent >= 1.7.7).
      let logRes = await this.compute.getNodeJobLogs(watch.nodeId, watch.jobId, 0, { tailBytes: 16_384 });
      const remoteStatus = logRes.job.status;

      // Compatibility fallback for older remote agents (< 1.7.7) that ignore `tail=1` and return
      // truncated chunks starting from offset 0: advance forward in bounded hops so we capture the
      // actual end of large logs instead of only bytes 0..256KB.
      let fullTail = logRes.content;
      if (logRes.truncated && logRes.nextOffset > 0) {
        let curOffset = logRes.nextOffset;
        let hops = 0;
        while (logRes.truncated && curOffset > 0 && hops < 12) {
          hops += 1;
          try {
            const nextRes = await this.compute.getNodeJobLogs(watch.nodeId, watch.jobId, curOffset);
            if (nextRes.nextOffset <= curOffset) break;
            logRes = nextRes;
            fullTail = nextRes.content || fullTail;
            curOffset = nextRes.nextOffset;
          } catch {
            break;
          }
        }
      }

      if (remoteStatus === 'running') {
        this.store.updateComputeWatch(watch.id, {
          lastCheckedAt: nowIso,
          lastError: null,
          logTail: fullTail.slice(-4_000),
        });
        return;
      }

      // Definitive completion (completed / failed / killed)!

      let pulledVirtualPaths: string[] = [];
      if (watch.pullPaths.length > 0 && remoteStatus === 'completed') {
        const ws = this.store.getWorkspace(watch.workspaceId);
        if (ws) {
          if (isLocal) {
            // Local output files are already inside ws.rootPath — validate and register into Artifacts directly!
            const rootAbs = path.resolve(ws.rootPath);
            const existingHostPaths: string[] = [];
            for (const rawRel of watch.pullPaths) {
              const cleanRel = rawRel.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^workspace\//, '').trim();
              if (!cleanRel) continue;
              const abs = path.resolve(rootAbs, cleanRel);
              if (!abs.startsWith(rootAbs)) continue;
              try {
                if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
                  existingHostPaths.push(abs);
                  pulledVirtualPaths.push(`/workspace/${path.relative(rootAbs, abs).replace(/\\/g, '/')}`);
                }
              } catch {
                // ignore unreadable path
              }
            }
            if (existingHostPaths.length > 0) {
              this.callbacks.onFilesPulled?.(watch, existingHostPaths);
            }
          } else {
            try {
              const pulled = await this.compute.pullFilesFromNode(
                watch.nodeId,
                ws.rootPath,
                watch.remoteSubdir,
                watch.pullPaths,
                'compute_outputs',
              );
              pulledVirtualPaths = pulled.pulledFiles.map((f) => f.localVirtualPath);
              if (pulled.localHostPaths.length > 0) {
                this.callbacks.onFilesPulled?.(watch, pulled.localHostPaths);
              }
            } catch {
              // non-fatal: user/AI can still pull files manually
            }
          }
        }
      }

      if (remoteStatus === 'completed' && this.callbacks.onJobCompleted) {
        try {
          const archiveNote = await this.callbacks.onJobCompleted(watch);
          if (archiveNote) {
            fullTail = `${fullTail}\n\n${archiveNote}`;
          }
        } catch {
          // non-fatal: compute job already succeeded on local/remote SSD
        }
      }

      // Re-read the latest notifyMode right before acting so live mid-run toggles always take effect!
      const latestBeforeFinish = this.store.getComputeWatch(watch.id);
      const effectiveNotifyMode = latestBeforeFinish?.notifyMode ?? watch.notifyMode;

      const finalWatch = this.store.updateComputeWatch(watch.id, {
        status: remoteStatus,
        notifyMode: effectiveNotifyMode,
        exitCode: logRes.job.exitCode ?? null,
        logTail: fullTail.slice(-12_000),
        pulledFiles: pulledVirtualPaths,
        lastCheckedAt: nowIso,
        lastError: null,
        finishedAt: logRes.job.finishedAt || nowIso,
      });

      if (finalWatch) {
        this.emitUpdated(finalWatch);
        if (finalWatch.notifyMode === 'wake-ai' && this.callbacks.onAutoWakeAi) {
          void this.callbacks.onAutoWakeAi(finalWatch).catch(() => {});
        }
      }
    } catch (err) {
      // Transient connectivity issue (e.g. desktop woke from sleep, tunnel reconnecting, lab Wi-Fi blip).
      // CRITICAL: NEVER close or drop the watch prematurely — simply record lastError and retry on next tick!
      const msg = err instanceof Error ? err.message : String(err);
      this.store.updateComputeWatch(watch.id, {
        lastCheckedAt: nowIso,
        lastError: msg.slice(0, 300),
      });
    }
  }
}
