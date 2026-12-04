export type LockMode = 'read' | 'write';

export interface AcquireOptions {
  signal?: AbortSignal;
  onQueued?: (position: number) => void;
}

interface ActiveLock {
  runId: string;
  mode: LockMode;
}

interface Waiter {
  runId: string;
  mode: LockMode;
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

interface LaneLockState {
  active: ActiveLock[];
  queue: Waiter[];
}

/**
 * Per-lane Readers-Writer lock (keyed by `workspaceId::provider` in the orchestrator):
 * - Different providers (Claude, Gemini, Codex) use independent lanes and run 100% in parallel
 *   with zero cross-model blocking.
 * - Within the same lane, multiple 'read' runs may execute concurrently while 'write' runs serialize
 *   cleanly so a CLI never corrupts its own session resume state.
 * - Queued waiters support immediate cancellation via AbortSignal.
 */
export class ConcurrencyController {
  private readonly states = new Map<string, LaneLockState>();

  acquire(
    laneKey: string,
    mode: LockMode,
    runId: string,
    options?: AcquireOptions,
  ): Promise<() => void> {
    if (options?.signal?.aborted) {
      return Promise.reject(new Error('Run aborted before acquiring execution lane'));
    }

    const state = this.getOrCreate(laneKey);
    if (this.canGrant(state, mode)) {
      return Promise.resolve(this.grant(laneKey, state, mode, runId));
    }

    const position = state.queue.length + 1;
    options?.onQueued?.(position);

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = { runId, mode, resolve, reject };
      if (options?.signal) {
        const onAbort = () => {
          const idx = state.queue.indexOf(waiter);
          if (idx !== -1) {
            state.queue.splice(idx, 1);
            this.drainQueue(laneKey, state);
            reject(new Error('Run aborted while waiting in queue'));
          }
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => options.signal?.removeEventListener('abort', onAbort);
      }
      state.queue.push(waiter);
    });
  }

  /** Returns true if acquiring this lane right now would enter the queue instead of starting immediately. */
  wouldQueue(laneKey: string, mode: LockMode): boolean {
    const state = this.states.get(laneKey);
    if (!state) return false;
    return !this.canGrant(state, mode);
  }

  getActiveRuns(laneKey: string): ActiveLock[] {
    return [...(this.states.get(laneKey)?.active ?? [])];
  }

  getQueuedRunIds(laneKey: string): string[] {
    return (this.states.get(laneKey)?.queue ?? []).map((w) => w.runId);
  }

  /** Moves a queued waiter to the very front of its lane queue (position #1). */
  promoteToFront(laneKey: string, runId: string): boolean {
    const state = this.states.get(laneKey);
    if (!state) return false;
    const idx = state.queue.findIndex((w) => w.runId === runId);
    if (idx === -1) return false;
    if (idx > 0) {
      const [waiter] = state.queue.splice(idx, 1);
      state.queue.unshift(waiter);
    }
    return true;
  }

  private getOrCreate(laneKey: string): LaneLockState {
    let state = this.states.get(laneKey);
    if (!state) {
      state = { active: [], queue: [] };
      this.states.set(laneKey, state);
    }
    return state;
  }

  private canGrant(state: LaneLockState, mode: LockMode): boolean {
    if (state.active.length === 0) return true;
    if (mode === 'write') return false;
    // Allow concurrent reads only if no writer is currently active and no writer is waiting ahead
    const hasActiveWriter = state.active.some((a) => a.mode === 'write');
    const hasQueuedWriter = state.queue.some((q) => q.mode === 'write');
    return !hasActiveWriter && !hasQueuedWriter;
  }

  private grant(
    laneKey: string,
    state: LaneLockState,
    mode: LockMode,
    runId: string,
  ): () => void {
    const entry: ActiveLock = { runId, mode };
    state.active.push(entry);
    let released = false;

    return () => {
      if (released) return;
      released = true;
      state.active = state.active.filter((a) => a !== entry);
      this.drainQueue(laneKey, state);
    };
  }

  private drainQueue(laneKey: string, state: LaneLockState): void {
    while (state.queue.length > 0) {
      const next = state.queue[0];
      if (!this.canGrant(state, next.mode)) break;
      state.queue.shift();
      next.cleanup?.();
      const release = this.grant(laneKey, state, next.mode, next.runId);
      next.resolve(release);
    }
    if (state.active.length === 0 && state.queue.length === 0) {
      this.states.delete(laneKey);
    }
  }
}
