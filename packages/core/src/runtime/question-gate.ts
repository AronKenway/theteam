import { randomUUID } from 'node:crypto';
import type {
  InteractiveQuestionRequest,
  InteractiveQuestionResolution,
  NormalizedEvent,
} from '@theteam/shared';

interface PendingQuestion {
  request: InteractiveQuestionRequest;
  emit: (event: NormalizedEvent) => void;
  resolve: (resolution: InteractiveQuestionResolution) => void;
}

/**
 * Interactive mid-turn question gate (mirrors ApprovalGate).
 * Suspends an MCP `ask_user_question` tool call until the user submits their selections
 * (or cancels / aborts the run), returning structured answers seamlessly into the same AI turn.
 */
export class QuestionGate {
  private readonly pending = new Map<string, PendingQuestion>();

  request(
    partial: Omit<InteractiveQuestionRequest, 'questionId' | 'createdAt'>,
    emit: (event: NormalizedEvent) => void,
    abortSignal?: AbortSignal,
  ): Promise<InteractiveQuestionResolution> {
    const nowMs = Date.now();
    const request: InteractiveQuestionRequest = {
      ...partial,
      questionId: randomUUID(),
      createdAt: new Date(nowMs).toISOString(),
    };

    return new Promise<InteractiveQuestionResolution>((resolve) => {
      const cleanupAndResolve = (resolution: InteractiveQuestionResolution) => {
        const entry = this.pending.get(request.questionId);
        if (!entry) return;
        this.pending.delete(request.questionId);
        abortSignal?.removeEventListener('abort', onAbort);
        emit({
          type: 'question.answered',
          runId: request.runId,
          questionId: request.questionId,
          resolution,
          ts: Date.now(),
        });
        resolve(resolution);
      };

      const onAbort = () => cleanupAndResolve({ cancelled: true, answers: [] });
      abortSignal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(request.questionId, {
        request,
        emit,
        resolve: cleanupAndResolve,
      });

      emit({
        type: 'question.required',
        runId: request.runId,
        request,
        ts: nowMs,
      });
    });
  }

  resolve(questionId: string, resolution: InteractiveQuestionResolution): boolean {
    const item = this.pending.get(questionId);
    if (!item) return false;
    item.resolve(resolution);
    return true;
  }

  listPending(): InteractiveQuestionRequest[] {
    return Array.from(this.pending.values()).map((v) => v.request);
  }
}
