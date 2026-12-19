import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizeProviderModelId, type NormalizedEvent, type ProviderHealth, type RunRequest } from '@theteam/shared';
import { buildEnrichedCliEnv, detectAntigravityDesktopInstalled, killProcessTree, probeCliVersion, resolveCliBinary, spawnCli } from '../process-utils.js';
import { readAgyLocalQuota } from '../runtime/quota-reader.js';
import { ensureAgyAskHookInstalled } from './agy-ask-hook.js';
import { JsonLineParser } from './jsonl-parser.js';
import { separatorBeforeNewTextSegment } from './text-segment.js';
import type { RunExecutionContext, WorkerAdapter, WorkerRunResult } from './types.js';

const execFileAsync = promisify(execFile);

export interface GeminiStreamState {
  sessionId?: string;
  finalText: string;
  hadStructuredError: boolean;
  toolStartedAt: Map<string, number>;
  lastTextStepId?: string;
  needParagraphBreak?: boolean;
  lastThinkingStepId?: string;
  thinkingEndedWithNewline?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  contextTokens?: number;
}

export function createGeminiStreamState(initialSessionId?: string): GeminiStreamState {
  return {
    sessionId: initialSessionId,
    finalText: '',
    hadStructuredError: false,
    toolStartedAt: new Map(),
  };
}

const AGY_VARIANT_EFFORTS: Record<string, string[]> = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-helium': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-argon': ['low', 'medium', 'high'],
  'gemini-3.8-flash': ['low', 'medium', 'high'],
  'claude-opus-5-5': ['low', 'medium', 'high'],
  'claude-sonnet-5-5': ['low', 'medium', 'high'],
  'gpt-oss-120b': ['medium'],
};

const AGY_FIXED_MODELS = new Set([
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
  'gemini-pro-orchestrator-argon',
]);

export function buildAgyArgs(
  request: RunRequest,
  previousSessionId?: string,
  extraDirs: string[] = [],
): string[] {
  const mode =
    request.permission === 'read-only'
      ? 'plan'
      : request.permission === 'guided'
        ? 'accept-edits'
        : 'auto';

  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--mode',
    mode,
    // Non-interactive stream-json mode closes stdin immediately after sending the turn;
    // without this flag agy aborts silently with an empty response on the first tool confirmation.
    '--dangerously-skip-permissions',
  ];

  const rawModel = normalizeProviderModelId('gemini-local', request.model);
  const clampedEffort =
    request.effort === 'persistent' || request.effort === 'ultra' || request.effort === 'max'
      ? 'xhigh'
      : request.effort;

  if (rawModel) {
    const supported = AGY_VARIANT_EFFORTS[rawModel];
    if (supported) {
      const chosen =
        clampedEffort && supported.includes(clampedEffort)
          ? clampedEffort
          : supported[supported.length - 1];
      args.push('--model', `${rawModel}-${chosen}`);
      args.push('--effort', chosen);
    } else {
      args.push('--model', rawModel);
      if (clampedEffort && !AGY_FIXED_MODELS.has(rawModel)) {
        args.push('--effort', clampedEffort);
      }
    }
  } else if (clampedEffort) {
    args.push('--effort', clampedEffort);
  }

  for (const dir of extraDirs) {
    if (dir?.trim()) {
      args.push('--add-dir', dir.trim());
    }
  }

  if (request.sessionStrategy === 'resume' && previousSessionId) {
    args.push('--conversation', previousSessionId);
  }

  return args;
}

export function buildGeminiArgs(
  request: RunRequest,
  previousSessionId?: string,
  extraDirs: string[] = [],
): { args: string[]; plannedSessionId?: string } {
  const approvalMode =
    request.permission === 'read-only'
      ? 'plan'
      : request.permission === 'guided'
        ? 'auto_edit'
        : 'yolo';

  const args = ['-p', '', '-o', 'stream-json', '--approval-mode', approvalMode, '--skip-trust'];

  for (const dir of extraDirs) {
    if (dir?.trim()) {
      args.push('--include-directories', dir.trim());
    }
  }

  if (request.model?.trim()) {
    args.push('-m', request.model.trim());
  }

  let plannedSessionId: string | undefined;
  if (request.sessionStrategy === 'resume' && previousSessionId) {
    args.push('--resume', previousSessionId);
    plannedSessionId = previousSessionId;
  } else {
    plannedSessionId = randomUUID();
    args.push('--session-id', plannedSessionId);
  }

  return { args, plannedSessionId };
}

/**
 * Normalizes both Antigravity CLI (`agy --output-format stream-json`) and legacy Gemini CLI events.
 */
export function normalizeGeminiEvent(
  raw: Record<string, unknown>,
  runId: string,
  state: GeminiStreamState,
  emit: (event: NormalizedEvent) => void,
): void {
  const now = Date.now();

  // ---- Antigravity CLI (`agy`) NDJSON format (`raw.event`) ----
  if (typeof raw.event === 'string') {
    const evType = raw.event;

    if (evType === 'init') {
      const cid = typeof raw.conversation_id === 'string' ? raw.conversation_id : state.sessionId;
      if (cid) state.sessionId = cid;
      emit({ type: 'run.started', runId, provider: 'gemini-local', sessionId: cid, ts: now });
      return;
    }

    if (evType === 'step_update') {
      const step = (raw.step_update ?? {}) as Record<string, unknown>;
      if (typeof step.conversation_id === 'string') state.sessionId = step.conversation_id;
      const stepType = String(step.step_type ?? '');
      const stepState = String(step.state ?? '');
      const stepIdx = String(step.step_index ?? now);

      if (stepType === 'agent_response') {
        const thinkingDelta =
          typeof step.thinking_delta === 'string'
            ? step.thinking_delta
            : typeof step.thought_delta === 'string'
              ? step.thought_delta
              : '';
        if (thinkingDelta) {
          const thinkSep =
            state.lastThinkingStepId !== undefined &&
            state.lastThinkingStepId !== stepIdx &&
            !state.thinkingEndedWithNewline &&
            !thinkingDelta.startsWith('\n')
              ? '\n\n'
              : '';
          state.lastThinkingStepId = stepIdx;
          state.thinkingEndedWithNewline = thinkingDelta.endsWith('\n');
          emit({ type: 'thinking.delta', runId, delta: `${thinkSep}${thinkingDelta}`, ts: now });
        }
        const delta = typeof step.text_delta === 'string' ? step.text_delta : '';
        if (delta) {
          const isNewSegment =
            state.needParagraphBreak === true ||
            (state.lastTextStepId !== undefined && state.lastTextStepId !== stepIdx);
          const sep = isNewSegment ? separatorBeforeNewTextSegment(state.finalText, delta) : '';
          const chunk = `${sep}${delta}`;
          state.lastTextStepId = stepIdx;
          state.needParagraphBreak = false;
          state.finalText += chunk;
          emit({ type: 'text.delta', runId, delta: chunk, ts: now });
        }
        // Capture true single-step context window occupancy from each completed agent_response step
        if (step.usage && typeof step.usage === 'object') {
          const su = step.usage as Record<string, unknown>;
          const sIn = typeof su.input_tokens === 'number' ? su.input_tokens : 0;
          const sCache = typeof su.cache_read_tokens === 'number' ? su.cache_read_tokens : 0;
          const stepCtx = sIn + sCache;
          if (stepCtx > 0) {
            state.contextTokens = stepCtx;
            emit({ type: 'usage.updated', runId, contextTokens: stepCtx, ts: now });
          }
        }
        return;
      }

      if (stepType.includes('thought') || stepType.includes('thinking')) {
        if (state.finalText.length > 0) {
          state.needParagraphBreak = true;
        }
        const thoughtText =
          typeof step.text_delta === 'string'
            ? step.text_delta
            : typeof step.thinking_delta === 'string'
              ? step.thinking_delta
              : typeof step.thought === 'string'
                ? step.thought
                : '';
        if (thoughtText) {
          const thinkSep =
            state.lastThinkingStepId !== undefined &&
            state.lastThinkingStepId !== stepIdx &&
            !state.thinkingEndedWithNewline &&
            !thoughtText.startsWith('\n')
              ? '\n\n'
              : '';
          state.lastThinkingStepId = stepIdx;
          state.thinkingEndedWithNewline = thoughtText.endsWith('\n');
          emit({ type: 'thinking.delta', runId, delta: `${thinkSep}${thoughtText}`, ts: now });
        }
        return;
      }

      if (stepType === 'tool') {
        if (state.finalText.length > 0) {
          state.needParagraphBreak = true;
        }
        const callId = `agy-step-${stepIdx}`;
        const toolInfo = (step.tool_info ?? {}) as Record<string, unknown>;
        const toolName = String(step.tool_name ?? toolInfo.name ?? 'tool');

        if (stepState === 'ACTIVE' && !state.toolStartedAt.has(callId)) {
          state.toolStartedAt.set(callId, now);
          emit({
            type: 'tool.started',
            runId,
            callId,
            toolName,
            inputSummary: JSON.stringify(toolInfo.parameters ?? {}).slice(0, 240),
            ts: now,
          });
        } else if (stepState === 'DONE') {
          if (!state.toolStartedAt.has(callId)) {
            emit({
              type: 'tool.started',
              runId,
              callId,
              toolName,
              inputSummary: JSON.stringify(toolInfo.parameters ?? {}).slice(0, 240),
              ts: now,
            });
          }
          const durationMs =
            typeof step.duration_seconds === 'number'
              ? Math.round(step.duration_seconds * 1000)
              : Math.max(0, now - (state.toolStartedAt.get(callId) ?? now));
          const errObj = toolInfo.error as { message?: string } | undefined;
          const ok = !errObj;
          const outputSummary = errObj?.message
            ? String(errObj.message)
            : typeof toolInfo.output === 'string'
              ? toolInfo.output.slice(0, 500)
              : JSON.stringify(toolInfo.output ?? '').slice(0, 500);

          emit({
            type: 'tool.finished',
            runId,
            callId,
            ok,
            outputSummary,
            durationMs,
            ts: now,
          });
        }
      }
      return;
    }

    if (evType === 'result') {
      const res = (raw.result ?? {}) as Record<string, unknown>;
      if (typeof res.conversation_id === 'string') state.sessionId = res.conversation_id;
      const usage = (res.usage ?? {}) as Record<string, unknown>;
      const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined;
      const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;
      const cachedTokens = typeof usage.cache_read_tokens === 'number' ? usage.cache_read_tokens : undefined;
      state.inputTokens = inputTokens;
      state.outputTokens = outputTokens;
      state.cachedTokens = cachedTokens;
      if (state.contextTokens === undefined && (inputTokens !== undefined || cachedTokens !== undefined)) {
        state.contextTokens = (inputTokens ?? 0) + (cachedTokens ?? 0);
      }
      if (inputTokens !== undefined || outputTokens !== undefined || state.contextTokens !== undefined) {
        emit({
          type: 'usage.updated',
          runId,
          inputTokens,
          outputTokens,
          cachedTokens,
          contextTokens: state.contextTokens,
          ts: now,
        });
      }
      if (res.status && res.status !== 'SUCCESS') {
        state.hadStructuredError = true;
        emit({
          type: 'run.error',
          runId,
          code: 'AGY_ERROR',
          message: String(res.error ?? `Antigravity CLI finished with status: ${res.status}`),
          recoverable: true,
          ts: now,
        });
      } else if (typeof res.response === 'string' && !state.finalText) {
        state.finalText = res.response;
        emit({ type: 'text.delta', runId, delta: res.response, ts: now });
      }
      return;
    }
    return;
  }

  // ---- Legacy Gemini CLI (`gemini -o stream-json`) format (`raw.type`) ----
  const type = String(raw.type ?? '');

  if (type === 'init') {
    const sid = typeof raw.session_id === 'string' ? raw.session_id : state.sessionId;
    if (sid) state.sessionId = sid;
    emit({ type: 'run.started', runId, provider: 'gemini-local', sessionId: sid, ts: now });
    return;
  }

  if (type === 'message') {
    const role = String(raw.role ?? 'assistant');
    if (role !== 'assistant' && role !== 'model') return;
    const content = typeof raw.content === 'string' ? raw.content : '';
    if (!content) return;

    if (raw.delta === true) {
      const sep = state.needParagraphBreak ? separatorBeforeNewTextSegment(state.finalText, content) : '';
      const chunk = `${sep}${content}`;
      state.needParagraphBreak = false;
      state.finalText += chunk;
      emit({ type: 'text.delta', runId, delta: chunk, ts: now });
    } else if (!state.finalText.endsWith(content)) {
      const isPrefixExtension = content.startsWith(state.finalText);
      const delta = isPrefixExtension ? content.slice(state.finalText.length) : content;
      if (delta) {
        const sep =
          !isPrefixExtension && (state.needParagraphBreak || state.finalText.length > 0)
            ? separatorBeforeNewTextSegment(state.finalText, delta)
            : '';
        const chunk = `${sep}${delta}`;
        state.needParagraphBreak = false;
        state.finalText += chunk;
        emit({ type: 'text.delta', runId, delta: chunk, ts: now });
      }
    }
    return;
  }

  if (type === 'thought' || type === 'thinking') {
    if (state.finalText.length > 0) {
      state.needParagraphBreak = true;
    }
    const content = typeof raw.content === 'string' ? raw.content : typeof raw.text === 'string' ? raw.text : '';
    if (content) {
      emit({ type: 'thinking.delta', runId, delta: content, ts: now });
    }
    return;
  }

  if (type === 'tool_use') {
    if (state.finalText.length > 0) {
      state.needParagraphBreak = true;
    }
    const callId = String(raw.tool_id ?? raw.id ?? `tool-${now}`);
    const toolName = String(raw.tool_name ?? raw.name ?? 'tool');
    state.toolStartedAt.set(callId, now);
    emit({
      type: 'tool.started',
      runId,
      callId,
      toolName,
      inputSummary: JSON.stringify(raw.parameters ?? raw.input ?? {}).slice(0, 240),
      ts: now,
    });
    return;
  }

  if (type === 'tool_result') {
    const callId = String(raw.tool_id ?? raw.id ?? `tool-${now}`);
    const started = state.toolStartedAt.get(callId) ?? now;
    const ok = raw.status !== 'error' && raw.is_error !== true;
    const output =
      typeof raw.output === 'string'
        ? raw.output
        : JSON.stringify(raw.output ?? raw.error ?? '').slice(0, 400);
    emit({
      type: 'tool.finished',
      runId,
      callId,
      ok,
      outputSummary: output.slice(0, 500),
      durationMs: Math.max(0, now - started),
      ts: now,
    });
    return;
  }

  if (type === 'result') {
    const stats = (raw.stats ?? {}) as Record<string, unknown>;
    const inputTokens = typeof stats.input_tokens === 'number' ? stats.input_tokens : undefined;
    const outputTokens = typeof stats.output_tokens === 'number' ? stats.output_tokens : undefined;
    const cachedTokens = typeof stats.cached === 'number' ? stats.cached : undefined;
    state.inputTokens = inputTokens;
    state.outputTokens = outputTokens;
    state.cachedTokens = cachedTokens;
    if (inputTokens !== undefined || outputTokens !== undefined) {
      emit({ type: 'usage.updated', runId, inputTokens, outputTokens, cachedTokens, ts: now });
    }
    if (typeof raw.response === 'string' && !state.finalText) {
      state.finalText = raw.response;
      emit({ type: 'text.delta', runId, delta: raw.response, ts: now });
    }
    return;
  }

  if (type === 'error') {
    state.hadStructuredError = true;
    const message = String(raw.message ?? raw.error ?? 'Gemini CLI execution failed');
    emit({ type: 'run.error', runId, code: 'GEMINI_ERROR', message, recoverable: true, ts: now });
  }
}

async function detectAgyBinary(): Promise<string | null> {
  const resolved = resolveCliBinary('agy');
  const isWin = process.platform === 'win32';
  const env = buildEnrichedCliEnv(resolved);
  const lower = resolved.toLowerCase();
  const isBatchShim = isWin && (lower.endsWith('.cmd') || lower.endsWith('.bat'));
  try {
    const { stdout, stderr } = isBatchShim
      ? await execFileAsync('cmd.exe', ['/d', '/s', '/c', resolved, '--version'], {
          env,
          timeout: 5000,
          windowsHide: true,
        })
      : await execFileAsync(resolved, ['--version'], {
          env,
          timeout: 5000,
          windowsHide: true,
        });
    const out = (stdout || stderr).trim().split(/\r?\n/)[0];
    return out || 'agy';
  } catch {
    return null;
  }
}

export class LocalGeminiAdapter implements WorkerAdapter {
  readonly id = 'gemini-local' as const;

  async checkHealth(): Promise<ProviderHealth> {
    const agyVer = await detectAgyBinary();
    if (agyVer) {
      return {
        provider: this.id,
        available: true,
        version: agyVer,
        detail: `Antigravity CLI (agy) 可用 (${agyVer})`,
      };
    }

    const version = await probeCliVersion('gemini', ['--version']);
    if (version) {
      return {
        provider: this.id,
        available: true,
        version,
        detail: `Gemini CLI (v${version})`,
      };
    }
    const hasDesktop = detectAntigravityDesktopInstalled();
    return {
      provider: this.id,
      available: false,
      detail: hasDesktop
        ? '已检测到 Antigravity 桌面端，但尚未安装 agy 命令行工具（点击「一键安装 agy CLI」即可）'
        : '未检测到本地 agy 或 gemini CLI（可点击「一键安装 agy CLI」）',
    };
  }

  async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
    const useAgy = Boolean(await detectAgyBinary());
    const stderrLines: string[] = [];

    let command: string;
    let args: string[];
    let stdinText: string;
    let state: GeminiStreamState;

    const extraDirs = ctx.workspace.extraRootPaths ?? [];
    let childEnv: NodeJS.ProcessEnv | undefined;
    if (useAgy) {
      command = resolveCliBinary('agy');
      args = buildAgyArgs(request, ctx.previousSessionId, extraDirs);
      stdinText = `${JSON.stringify({ event: 'user', message: { content: ctx.renderedPrompt } })}\n`;
      state = createGeminiStreamState(
        request.sessionStrategy === 'resume' ? ctx.previousSessionId : undefined,
      );
      if (ctx.askBridgeEnv?.url && ctx.askBridgeEnv?.token) {
        const hookRes = ensureAgyAskHookInstalled();
        if (hookRes.installed) {
          childEnv = {
            THETEAM_ASK_URL: ctx.askBridgeEnv.url,
            THETEAM_ASK_TOKEN: ctx.askBridgeEnv.token,
          };
        }
      }
    } else {
      const built = buildGeminiArgs(request, ctx.previousSessionId, extraDirs);
      command = 'gemini';
      args = built.args;
      stdinText = ctx.renderedPrompt;
      state = createGeminiStreamState(built.plannedSessionId);
    }

    return await new Promise<WorkerRunResult>((resolve, reject) => {
      const child = spawnCli({
        command,
        args,
        cwd: ctx.workspace.rootPath,
        env: childEnv,
        stdinText,
      });

      const onAbort = () => killProcessTree(child);
      ctx.abortSignal.addEventListener('abort', onAbort, { once: true });

      const parser = new JsonLineParser(
        (obj) => normalizeGeminiEvent(obj, request.runId, state, ctx.emit),
        (line) => {
          if (line.trim()) stderrLines.push(line);
        },
      );

      child.stdout?.on('data', (chunk: Buffer) => parser.feed(chunk));
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8').trim();
        if (text) stderrLines.push(text);
      });

      child.on('error', (err) => {
        ctx.abortSignal.removeEventListener('abort', onAbort);
        reject(err);
      });

      child.on('close', (code) => {
        ctx.abortSignal.removeEventListener('abort', onAbort);
        parser.flush();
        const exitCode = code ?? (ctx.abortSignal.aborted ? 130 : 1);
        if (exitCode !== 0 && !ctx.abortSignal.aborted && !state.hadStructuredError && stderrLines.length > 0) {
          ctx.emit({
            type: 'run.error',
            runId: request.runId,
            code: useAgy ? 'AGY_EXIT_NONZERO' : 'GEMINI_EXIT_NONZERO',
            message: stderrLines.slice(-8).join('\n'),
            recoverable: true,
            ts: Date.now(),
          });
        }
        if (useAgy) {
          // Refresh real Antigravity 5h/7d quota asynchronously without delaying turn completion
          void readAgyLocalQuota({ force: true }).then((liveQuota) => {
            if (liveQuota) {
              ctx.emit({
                type: 'quota.updated',
                runId: request.runId,
                quota: liveQuota,
                ts: Date.now(),
              });
            }
          });
        }
        resolve({
          sessionId: state.sessionId,
          finalText: state.finalText,
          exitCode,
          inputTokens: state.inputTokens,
          outputTokens: state.outputTokens,
          cachedTokens: state.cachedTokens,
          contextTokens: state.contextTokens,
        });
      });
    });
  }
}
