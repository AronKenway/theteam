import { randomUUID } from 'node:crypto';
import type { ApprovalDecision, ApprovalRequest, NormalizedEvent } from '@theteam/shared';

interface PendingApproval {
  request: ApprovalRequest;
  emit: (event: NormalizedEvent) => void;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (decision: ApprovalDecision) => void;
}

export class ApprovalGate {
  private readonly pending = new Map<string, PendingApproval>();

  request(
    partial: Omit<ApprovalRequest, 'approvalId' | 'createdAt'>,
    emit: (event: NormalizedEvent) => void,
    abortSignal?: AbortSignal,
  ): Promise<ApprovalDecision> {
    const autoMs =
      typeof partial.autoResolveAfterMs === 'number' &&
      Number.isFinite(partial.autoResolveAfterMs) &&
      partial.autoResolveAfterMs > 0 &&
      partial.autoResolveDecision
        ? Math.round(partial.autoResolveAfterMs)
        : undefined;
    const nowMs = Date.now();

    const request: ApprovalRequest = {
      ...partial,
      approvalId: randomUUID(),
      ...(autoMs
        ? {
            autoResolveAfterMs: autoMs,
            autoResolveDecision: partial.autoResolveDecision,
            autoResolveDeadlineTs: nowMs + autoMs,
            autoResolvePaused: false,
          }
        : {}),
      createdAt: new Date(nowMs).toISOString(),
    };

    emit({
      type: 'approval.required',
      runId: request.runId,
      request,
      ts: nowMs,
    });

    return new Promise<ApprovalDecision>((resolve) => {
      const cleanupAndResolve = (decision: ApprovalDecision) => {
        const entry = this.pending.get(request.approvalId);
        if (!entry) return;
        this.pending.delete(request.approvalId);
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        abortSignal?.removeEventListener('abort', onAbort);
        emit({
          type: 'approval.resolved',
          runId: request.runId,
          approvalId: request.approvalId,
          decision,
          ts: Date.now(),
        });
        resolve(decision);
      };

      const onAbort = () => cleanupAndResolve('deny');
      abortSignal?.addEventListener('abort', onAbort, { once: true });

      let timer: ReturnType<typeof setTimeout> | null = null;
      if (autoMs && partial.autoResolveDecision) {
        const defaultDecision = partial.autoResolveDecision;
        timer = setTimeout(() => {
          cleanupAndResolve(defaultDecision);
        }, autoMs);
        timer.unref?.();
      }

      this.pending.set(request.approvalId, {
        request,
        emit,
        timer,
        resolve: cleanupAndResolve,
      });
    });
  }

  pauseAutoResolve(approvalId: string): ApprovalRequest | null {
    const item = this.pending.get(approvalId);
    if (!item) return null;
    if (item.timer) {
      clearTimeout(item.timer);
      item.timer = null;
    }
    const updated: ApprovalRequest = {
      ...item.request,
      autoResolvePaused: true,
      autoResolveDeadlineTs: undefined,
    };
    item.request = updated;
    item.emit({
      type: 'approval.updated',
      runId: updated.runId,
      request: updated,
      ts: Date.now(),
    });
    return updated;
  }

  resolve(approvalId: string, decision: ApprovalDecision): boolean {
    const item = this.pending.get(approvalId);
    if (!item) return false;
    item.resolve(decision);
    return true;
  }

  listPending(): ApprovalRequest[] {
    return Array.from(this.pending.values()).map((p) => p.request);
  }
}
