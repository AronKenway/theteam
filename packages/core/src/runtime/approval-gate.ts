import { randomUUID } from 'node:crypto';
import type { ApprovalDecision, ApprovalRequest, NormalizedEvent } from '@theteam/shared';

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
}

export class ApprovalGate {
  private readonly pending = new Map<string, PendingApproval>();

  request(
    partial: Omit<ApprovalRequest, 'approvalId' | 'createdAt'>,
    emit: (event: NormalizedEvent) => void,
    abortSignal?: AbortSignal,
  ): Promise<ApprovalDecision> {
    const request: ApprovalRequest = {
      ...partial,
      approvalId: randomUUID(),
      createdAt: new Date().toISOString(),
    };

    emit({
      type: 'approval.required',
      runId: request.runId,
      request,
      ts: Date.now(),
    });

    return new Promise<ApprovalDecision>((resolve) => {
      const onAbort = () => {
        if (this.pending.delete(request.approvalId)) {
          emit({
            type: 'approval.resolved',
            runId: request.runId,
            approvalId: request.approvalId,
            decision: 'deny',
            ts: Date.now(),
          });
          resolve('deny');
        }
      };

      abortSignal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(request.approvalId, {
        request,
        resolve: (decision) => {
          abortSignal?.removeEventListener('abort', onAbort);
          emit({
            type: 'approval.resolved',
            runId: request.runId,
            approvalId: request.approvalId,
            decision,
            ts: Date.now(),
          });
          resolve(decision);
        },
      });
    });
  }

  resolve(approvalId: string, decision: ApprovalDecision): boolean {
    const item = this.pending.get(approvalId);
    if (!item) return false;
    this.pending.delete(approvalId);
    item.resolve(decision);
    return true;
  }

  listPending(): ApprovalRequest[] {
    return Array.from(this.pending.values()).map((p) => p.request);
  }
}
