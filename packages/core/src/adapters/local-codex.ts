import type { NormalizedEvent, ProviderHealth, RunRequest } from '@theteam/shared';
import { killProcessTree, pickNewestCodexBinary, probeCliVersion, spawnCli } from '../process-utils.js';
import { computeCodexDisabledMcpNames, readCodexConfigMcpNames } from '../runtime/mcp-registry.js';
import { readCodexLastContextTokens, readCodexLocalQuota } from '../runtime/quota-reader.js';
import { CodexAppServerStartupError, sharedCodexAppServer } from './codex-app-server.js';
import { JsonLineParser } from './jsonl-parser.js';
import { separatorBeforeNewTextSegment } from './text-segment.js';
import type { RunExecutionContext, WorkerAdapter, WorkerRunResult } from './types.js';

export interface CodexStreamState {
  sessionId?: string;
  finalText: string;
  hadStructuredError: boolean;
  streamedByItem: Map<string, string>;
  toolStartedAt: Map<string, number>;
  lastTextItemId?: string;
  needParagraphBreak?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  contextTokens?: number;
}

export function createCodexStreamState(): CodexStreamState {
  return {
    finalText: '',
    hadStructuredError: false,
    streamedByItem: new Map(),
    toolStartedAt: new Map(),
  };
}

export function buildCodexArgs(
  request: RunRequest,
  workspaceRoot: string,
  previousSessionId?: string,
  disabledMcpNames: string[] = [],
  extraDirs: string[] = [],
): string[] {
  const isResume = request.sessionStrategy === 'resume' && Boolean(previousSessionId);

  const imagePaths = (request.attachments ?? [])
    .filter((a) => a.isImage && a.localPath)
    .map((a) => a.localPath);

  const mcpDisableArgs: string[] = [];
  for (const name of disabledMcpNames) {
    if (/^[A-Za-z0-9_-]+$/.test(name)) {
      mcpDisableArgs.push('-c', `mcp_servers.${name}.enabled=false`);
    }
  }

  if (isResume && previousSessionId) {
    const args = ['exec', 'resume', '--json', '--skip-git-repo-check'];
    if (request.model?.trim()) {
      args.push('-m', request.model.trim());
    }
    if (request.effort) {
      args.push('-c', `model_reasoning_effort="${request.effort}"`);
    }
    if (request.permission === 'full-auto') {
      args.push('-c', 'approval_policy="never"');
    }
    args.push('-c', 'features.multi_agent_v2=true');
  args.push(...mcpDisableArgs);
    for (const img of imagePaths) {
      args.push('-i', img);
    }
    args.push(previousSessionId, '-');
    return args;
  }

  const sandboxMode =
    request.permission === 'read-only'
      ? 'read-only'
      : process.platform === 'win32'
        ? 'danger-full-access'
        : 'workspace-write';
  const args = ['exec', '--json', '--skip-git-repo-check', '-C', workspaceRoot, '-s', sandboxMode];
  for (const dir of extraDirs) {
    if (dir?.trim()) {
      args.push('--add-dir', dir.trim());
    }
  }
  if (request.model?.trim()) {
    args.push('-m', request.model.trim());
  }
  if (request.effort) {
    args.push('-c', `model_reasoning_effort="${request.effort}"`);
  }
  args.push('-c', 'features.multi_agent_v2=true');
  args.push(...mcpDisableArgs);
  for (const img of imagePaths) {
    args.push('-i', img);
  }
  if (request.permission === 'full-auto') {
    args.push('-c', 'approval_policy="never"');
  }
  args.push('-');
  return args;
}

export function extractReadableCodexError(rawMessage: string): string {
  const trimmed = rawMessage.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { message?: string }; message?: string };
      if (parsed.error?.message) return parsed.error.message;
      if (parsed.message) return parsed.message;
    } catch {
      // fall through
    }
  }
  return trimmed;
}

export function normalizeCodexEvent(
  raw: Record<string, unknown>,
  runId: string,
  state: CodexStreamState,
  emit: (event: NormalizedEvent) => void,
): void {
  const now = Date.now();
  const type = String(raw.type ?? '');

  if (type === 'thread.started') {
    const threadId = typeof raw.thread_id === 'string' ? raw.thread_id : undefined;
    if (threadId) {
      state.sessionId = threadId;
      emit({ type: 'run.started', runId, provider: 'codex-local', sessionId: threadId, ts: now });
    }
    return;
  }

  if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
    const item = (raw.item ?? {}) as Record<string, unknown>;
    const itemId = String(item.id ?? `item-${now}`);
    const itemType = String(item.type ?? '');

    if (itemType === 'agent_message' || itemType === 'message') {
      const fullText = extractCodexText(item);
      if (fullText) {
        const prev = state.streamedByItem.get(itemId) ?? '';
        const delta = fullText.startsWith(prev) ? fullText.slice(prev.length) : fullText;
        if (delta) {
          const isNewSegment =
            state.needParagraphBreak === true ||
            (state.lastTextItemId !== undefined && state.lastTextItemId !== itemId);
          const sep = isNewSegment ? separatorBeforeNewTextSegment(state.finalText, delta) : '';
          const chunk = `${sep}${delta}`;
          state.streamedByItem.set(itemId, fullText);
          state.lastTextItemId = itemId;
          state.needParagraphBreak = false;
          state.finalText += chunk;
          emit({ type: 'text.delta', runId, delta: chunk, ts: now });
        }
      }
      return;
    }

    if (itemType === 'reasoning') {
      if (state.finalText.length > 0) {
        state.needParagraphBreak = true;
      }
      const text = extractCodexText(item);
      if (text) {
        const prev = state.streamedByItem.get(itemId) ?? '';
        const delta = text.startsWith(prev) ? text.slice(prev.length) : text;
        if (delta) {
          state.streamedByItem.set(itemId, text);
          emit({ type: 'thinking.delta', runId, delta, ts: now });
        }
      }
      return;
    }

    if (
      itemType === 'command_execution' ||
      itemType === 'file_change' ||
      itemType === 'mcp_tool_call' ||
      itemType === 'web_search' ||
      itemType === 'collab_agent_tool_call'
    ) {
      const toolName =
        itemType === 'command_execution'
          ? 'shell'
          : itemType === 'mcp_tool_call'
            ? String(item.tool ?? item.name ?? 'mcp_tool')
            : itemType === 'collab_agent_tool_call'
              ? String(item.tool ?? 'spawn_agent')
              : itemType;

      if (type === 'item.started') {
        if (state.finalText.length > 0) {
          state.needParagraphBreak = true;
        }
        state.toolStartedAt.set(itemId, now);
        const inputSummary =
          typeof item.command === 'string'
            ? item.command
            : typeof item.prompt === 'string'
              ? JSON.stringify({ prompt: item.prompt.slice(0, 180) })
              : JSON.stringify(item.arguments ?? item.changes ?? item.query ?? '').slice(0, 240);
        emit({
          type: 'tool.started',
          runId,
          callId: itemId,
          toolName,
          inputSummary,
          ts: now,
        });
      } else if (type === 'item.completed') {
        const started = state.toolStartedAt.get(itemId) ?? now;
        const ok = item.status !== 'failed' && (item.exit_code === undefined || item.exit_code === 0);
        const out =
          typeof item.aggregated_output === 'string'
            ? item.aggregated_output
            : typeof item.output === 'string'
              ? item.output
              : JSON.stringify(item.result ?? item.agents_states ?? item.changes ?? '').slice(0, 400);
        emit({
          type: 'tool.finished',
          runId,
          callId: itemId,
          ok,
          outputSummary: out.slice(0, 500),
          durationMs: Math.max(0, now - started),
          ts: now,
        });
      }
    }
    return;
  }

  if (type === 'turn.completed') {
    const usage = (raw.usage ?? {}) as Record<string, unknown>;
    const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined;
    const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;
    const cachedTokens =
      typeof usage.cached_input_tokens === 'number' ? usage.cached_input_tokens : undefined;
    state.inputTokens = inputTokens;
    state.outputTokens = outputTokens;
    state.cachedTokens = cachedTokens;
    emit({ type: 'usage.updated', runId, inputTokens, outputTokens, cachedTokens, ts: now });
    return;
  }

  if (type === 'error' || type === 'turn.failed') {
    const errObj = (raw.error ?? {}) as Record<string, unknown>;
    const rawMsg = String(errObj.message ?? raw.message ?? 'Codex CLI execution failed');
    const message = extractReadableCodexError(rawMsg);
    if (type === 'error' && /^Reconnecting\.\.\./i.test(message)) {
      // Transient upstream capacity/network retry: stream live into thinking rail without staining a recovered turn
      const capacityHint = /at capacity/i.test(message)
        ? '（OpenAI 该模型当前算力满载，如等待过久可点「停止」并切换其他 Codex 模型如 gpt-6.3-astra / gpt-6.2-sol）'
        : '';
      emit({ type: 'thinking.delta', runId, delta: `[Codex 服务端重连中] ${message}${capacityHint}\n`, ts: now });
      return;
    }
    state.hadStructuredError = true;
    const friendlyMessage = /model is not supported when using Codex with a ChatGPT account/i.test(message)
      ? `${message}\n提示：可能是本机 Codex CLI 版本较旧或当前账号不支持所选模型，请在顶部 Codex 状态卡点击「一键更新 Codex CLI」，或将模型切回「默认模型 (Codex config.toml)」。`
      : message;
    emit({ type: 'run.error', runId, code: 'CODEX_ERROR', message: friendlyMessage, recoverable: true, ts: now });
  }
}

function extractCodexText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string') return item.text;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
          return (part as Record<string, unknown>).text as string;
        }
        return '';
      })
      .join('');
  }
  return '';
}

function isNoiseLine(line: string): boolean {
  return (
    /SUCCESS:\s+The process with PID/i.test(line) ||
    /PID\s+\d+/.test(line) && /[\ufffd]/.test(line) ||
    /codex_models_manager::(cache|manager): failed to/i.test(line)
  );
}

export class LocalCodexAdapter implements WorkerAdapter {
  readonly id = 'codex-local' as const;
  private readonly appServer = sharedCodexAppServer;

  async checkHealth(): Promise<ProviderHealth> {
    const best = await pickNewestCodexBinary();
    const version = best?.version ?? (await probeCliVersion('codex', ['--version']));
    return {
      provider: this.id,
      available: Boolean(version),
      version: version ?? undefined,
      detail: version
        ? `本地常驻 app-server 可用 (${version})`
        : '未检测到本地 codex CLI（可点击「安装/更新 Codex CLI」）',
    };
  }

  async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
    await pickNewestCodexBinary().catch(() => null);
    const disabledMcpNames = computeCodexDisabledMcpNames(
      readCodexConfigMcpNames(),
      ctx.enabledMcpNames ?? [],
    );

    // Primary path: persistent warm `codex app-server --stdio` (same engine as Codex Desktop App:
    // zero cold start, live word-by-word text & reasoning streaming, sticky WebSocket KV-cache hits,
    // and dynamic per-turn sandbox/approval policies).
    if (process.env.MYHARNESS_CODEX_USE_EXEC !== '1') {
      try {
        const res = await this.appServer.runTurn(request, ctx, disabledMcpNames);
        // Refresh local rollout quota if app-server didn't push one during this turn
        const liveQuota = readCodexLocalQuota();
        if (liveQuota) {
          ctx.emit({ type: 'quota.updated', runId: request.runId, quota: liveQuota, ts: Date.now() });
        }
        return res;
      } catch (err) {
        if (ctx.abortSignal.aborted) {
          return { sessionId: ctx.previousSessionId, finalText: '', exitCode: 130 };
        }
        // Only fall back to cold `codex exec` if app-server failed BEFORE `turn/start` was dispatched.
        // Never replay an already-started turn (which could duplicate file edits or shell commands).
        if (!(err instanceof CodexAppServerStartupError)) {
          throw err;
        }
      }
    }

    const args = buildCodexArgs(
      request,
      ctx.workspace.rootPath,
      ctx.previousSessionId,
      disabledMcpNames,
      ctx.workspace.extraRootPaths ?? [],
    );
    const state = createCodexStreamState();
    const stderrLines: string[] = [];

    return await new Promise<WorkerRunResult>((resolve, reject) => {
      const child = spawnCli({
        command: 'codex',
        args,
        cwd: ctx.workspace.rootPath,
        stdinText: ctx.renderedPrompt,
      });

      const onAbort = () => {
        killProcessTree(child);
      };
      ctx.abortSignal.addEventListener('abort', onAbort, { once: true });

      const parser = new JsonLineParser(
        (obj) => normalizeCodexEvent(obj, request.runId, state, ctx.emit),
        (line) => {
          const clean = line.trim();
          if (clean && !isNoiseLine(clean)) stderrLines.push(clean);
        },
      );

      child.stdout?.on('data', (chunk: Buffer) => parser.feed(chunk));
      child.stderr?.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split(/\r?\n/)) {
          const clean = line.trim();
          if (clean && !isNoiseLine(clean)) stderrLines.push(clean);
        }
      });

      child.on('error', (err) => {
        ctx.abortSignal.removeEventListener('abort', onAbort);
        reject(err);
      });

      child.on('close', (code) => {
        ctx.abortSignal.removeEventListener('abort', onAbort);
        parser.flush();
        const exitCode = code ?? (ctx.abortSignal.aborted ? 130 : 1);
        // Never overwrite an already-emitted structured JSON error with raw stderr teardown noise
        if (exitCode !== 0 && !ctx.abortSignal.aborted && !state.hadStructuredError && stderrLines.length > 0) {
          ctx.emit({
            type: 'run.error',
            runId: request.runId,
            code: 'CODEX_EXIT_NONZERO',
            message: stderrLines.slice(-6).join('\n'),
            recoverable: true,
            ts: Date.now(),
          });
        }
        const liveCtx = readCodexLastContextTokens(state.sessionId);
        if (liveCtx !== undefined) {
          state.contextTokens = liveCtx;
          ctx.emit({
            type: 'usage.updated',
            runId: request.runId,
            inputTokens: state.inputTokens,
            outputTokens: state.outputTokens,
            cachedTokens: state.cachedTokens,
            contextTokens: liveCtx,
            ts: Date.now(),
          });
        }
        const liveQuota = readCodexLocalQuota();
        if (liveQuota) {
          ctx.emit({
            type: 'quota.updated',
            runId: request.runId,
            quota: liveQuota,
            ts: Date.now(),
          });
        }
        resolve({
          sessionId: state.sessionId,
          finalText: state.finalText,
          exitCode,
          inputTokens: state.inputTokens,
          outputTokens: state.outputTokens,
          cachedTokens: state.cachedTokens,
          contextTokens: state.contextTokens ?? state.inputTokens,
        });
      });
    });
  }
}
