import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { NormalizedEvent, ProviderHealth, RunRequest, VpsProfile } from '@theteam/shared';
import { JsonLineParser } from './jsonl-parser.js';
import type { RunExecutionContext, WorkerAdapter, WorkerRunResult } from './types.js';
import { LocalMcpBridgeHandler } from '../bridge/local-mcp-server.js';
import {
  buildSshBaseArgs,
  buildSshEnv,
  loadRemoteRelaySource,
  shellQuote,
  startLocalMcpTcpBridge,
} from '../bridge/ssh-relay.js';
import { killProcessTree } from '../process-utils.js';

const DISABLED_VPS_TOOLS = 'Bash,Read,Edit,Write,Glob,Grep,NotebookEdit,TodoWrite';
const READONLY_DISABLED_MCP_TOOLS =
  'mcp__myharness__workspace_write,mcp__myharness__workspace_edit,mcp__myharness__workspace_shell';

export interface ClaudeStreamState {
  sessionId?: string;
  finalText: string;
  sawStreamEvents: boolean;
  hadStructuredError: boolean;
  awaitingReconnectNotice?: boolean;
  pendingBuiltinTools: Map<string, number>;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  contextTokens?: number;
}

export function createClaudeStreamState(initialSessionId?: string): ClaudeStreamState {
  return {
    sessionId: initialSessionId,
    finalText: '',
    sawStreamEvents: false,
    hadStructuredError: false,
    pendingBuiltinTools: new Map(),
  };
}

function flushPendingBuiltinTools(
  runId: string,
  state: ClaudeStreamState,
  emit: (event: NormalizedEvent) => void,
  now: number,
): void {
  if (state.pendingBuiltinTools.size === 0) return;
  for (const [callId, startedAt] of state.pendingBuiltinTools.entries()) {
    emit({
      type: 'tool.finished',
      runId,
      callId,
      ok: true,
      outputSummary: 'Completed',
      durationMs: Math.max(1, now - startedAt),
      ts: now,
    });
  }
  state.pendingBuiltinTools.clear();
}

export function normalizeClaudeEvent(
  raw: Record<string, unknown>,
  runId: string,
  state: ClaudeStreamState,
  emit: (event: NormalizedEvent) => void,
): void {
  const now = Date.now();
  const type = String(raw.type ?? '');

  if (type === 'system' && raw.subtype === 'init') {
    const sid = typeof raw.session_id === 'string' ? raw.session_id : state.sessionId;
    if (sid) state.sessionId = sid;
    if (state.awaitingReconnectNotice) {
      state.awaitingReconnectNotice = false;
      emit({
        type: 'thinking.delta',
        runId,
        delta: '[VPS SSH 已重新连接，正在继续执行...]\n',
        ts: now,
      });
    }
    emit({ type: 'run.started', runId, provider: 'claude-vps', sessionId: sid, ts: now });
    return;
  }

  if (type === 'user') {
    const msg = (raw.message ?? {}) as Record<string, unknown>;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        const startedAt = state.pendingBuiltinTools.get(b.tool_use_id);
        if (startedAt !== undefined) {
          state.pendingBuiltinTools.delete(b.tool_use_id);
          emit({
            type: 'tool.finished',
            runId,
            callId: b.tool_use_id,
            ok: b.is_error !== true,
            outputSummary:
              typeof b.content === 'string' ? b.content.slice(0, 200) : 'Completed',
            durationMs: Math.max(1, now - startedAt),
            ts: now,
          });
        }
      }
    }
    return;
  }

  if (type === 'stream_event') {
    state.sawStreamEvents = true;
    const ev = (raw.event ?? {}) as Record<string, unknown>;
    if (ev.type === 'message_start') {
      // A new assistant API turn means any prior built-in tool (e.g. ToolSearch) has already completed
      flushPendingBuiltinTools(runId, state, emit, now);
      const msg = (ev.message ?? {}) as Record<string, unknown>;
      const u = (msg.usage ?? {}) as Record<string, unknown>;
      const stepIn = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
      const stepCreate = typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0;
      const stepRead = typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0;
      const stepCtx = stepIn + stepCreate + stepRead;
      if (stepCtx > 0) {
        state.contextTokens = stepCtx;
        emit({ type: 'usage.updated', runId, contextTokens: stepCtx, ts: now });
      }
      return;
    }
    if (ev.type === 'content_block_start') {
      const cb = (ev.content_block ?? {}) as Record<string, unknown>;
      if (cb.type === 'text' && state.finalText.length > 0 && !state.finalText.endsWith('\n')) {
        state.finalText += '\n\n';
        emit({ type: 'text.delta', runId, delta: '\n\n', ts: now });
      }
      if (cb.type === 'tool_use' && typeof cb.name === 'string') {
        const name = cb.name;
        // Skip MCP tools already emitted by LocalMcpBridgeHandler to avoid duplicate tool cards
        if (!name.startsWith('mcp__myharness__')) {
          const callId = String(cb.id ?? `claude-tool-${now}`);
          state.pendingBuiltinTools.set(callId, now);
          emit({
            type: 'tool.started',
            runId,
            callId,
            toolName: name,
            inputSummary: '',
            ts: now,
          });
        }
      }
      return;
    }
    if (ev.type === 'content_block_delta') {
      const delta = (ev.delta ?? {}) as Record<string, unknown>;
      if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        state.finalText += delta.text;
        emit({ type: 'text.delta', runId, delta: delta.text, ts: now });
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
        emit({ type: 'thinking.delta', runId, delta: delta.thinking, ts: now });
      }
    }
    return;
  }

  if (type === 'assistant') {
    const msg = (raw.message ?? {}) as Record<string, unknown>;
    const u = (msg.usage ?? {}) as Record<string, unknown>;
    const stepIn = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
    const stepCreate = typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0;
    const stepRead = typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0;
    const stepCtx = stepIn + stepCreate + stepRead;
    if (stepCtx > 0) {
      state.contextTokens = stepCtx;
      emit({ type: 'usage.updated', runId, contextTokens: stepCtx, ts: now });
    }
    // When --include-partial-messages emits stream_event deltas, ignore full assistant snapshots to prevent duplicates
    if (state.sawStreamEvents) return;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string' && b.text) {
        if (!state.finalText.endsWith(b.text)) {
          const delta = b.text.startsWith(state.finalText) ? b.text.slice(state.finalText.length) : b.text;
          if (delta) {
            state.finalText += delta;
            emit({ type: 'text.delta', runId, delta, ts: now });
          }
        }
      } else if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) {
        emit({ type: 'thinking.delta', runId, delta: b.thinking, ts: now });
      }
    }
    return;
  }

  if (type === 'rate_limit_event') {
    const info = (raw.rate_limit_info ?? {}) as Record<string, unknown>;
    const windows = (info.unifiedWindows ?? {}) as Record<string, Record<string, unknown>>;
    const fiveH = windows.five_hour;
    const sevenD = windows.seven_day;
    const fiveUtil = typeof fiveH?.utilization === 'number' ? fiveH.utilization : undefined;
    const sevenUtil = typeof sevenD?.utilization === 'number' ? sevenD.utilization : undefined;
    if (fiveUtil !== undefined || sevenUtil !== undefined) {
      const fiveRem = fiveUtil !== undefined ? Math.max(0, Math.min(100, Math.round((1 - fiveUtil) * 100))) : undefined;
      const sevenRem = sevenUtil !== undefined ? Math.max(0, Math.min(100, Math.round((1 - sevenUtil) * 100))) : undefined;
      const primary = fiveRem ?? sevenRem ?? 100;
      emit({
        type: 'quota.updated',
        runId,
        quota: {
          provider: 'claude-vps',
          remainingPct: primary,
          fiveHourRemainingPct: fiveRem,
          fiveHourResetsAt: typeof fiveH?.resetsAt === 'number' ? fiveH.resetsAt : undefined,
          sevenDayRemainingPct: sevenRem,
          sevenDayResetsAt: typeof sevenD?.resetsAt === 'number' ? sevenD.resetsAt : undefined,
          source: 'live',
          updatedAt: new Date().toISOString(),
        },
        ts: now,
      });
    }
    return;
  }

  if (type === 'result') {
    flushPendingBuiltinTools(runId, state, emit, now);
    if (typeof raw.session_id === 'string') {
      state.sessionId = raw.session_id;
    }
    const usage = (raw.usage ?? {}) as Record<string, unknown>;
    const rawIn = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
    const cacheCreate =
      typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0;
    const cachedTokens =
      typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : undefined;
    // Include cache_creation_input_tokens in non-cached input tokens so total prompt = inputTokens + cachedTokens
    const inputTokens =
      typeof usage.input_tokens === 'number' || typeof usage.cache_creation_input_tokens === 'number'
        ? rawIn + cacheCreate
        : undefined;
    const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;
    state.inputTokens = inputTokens;
    state.outputTokens = outputTokens;
    state.cachedTokens = cachedTokens;
    if (state.contextTokens === undefined && (inputTokens !== undefined || cachedTokens !== undefined)) {
      state.contextTokens = (inputTokens ?? 0) + (cachedTokens ?? 0);
    }
    if (inputTokens !== undefined || outputTokens !== undefined || cachedTokens !== undefined || state.contextTokens !== undefined) {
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
    if (raw.is_error === true) {
      state.hadStructuredError = true;
      emit({
        type: 'run.error',
        runId,
        code: 'CLAUDE_RESULT_ERROR',
        message: String(raw.result ?? 'Claude CLI returned an error'),
        recoverable: true,
        ts: now,
      });
    } else if (typeof raw.result === 'string' && !state.finalText) {
      state.finalText = raw.result;
      emit({ type: 'text.delta', runId, delta: raw.result, ts: now });
    }
  }
}

const REMOTE_PATH_SETUP =
  'export PATH="$HOME/.local/bin:$HOME/.claude/local:$HOME/.npm-global/bin:$HOME/.volta/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"; ' +
  'for _mh_d in "$HOME"/.nvm/versions/node/*/bin; do [ -d "$_mh_d" ] && PATH="$_mh_d:$PATH"; done; ' +
  'cd "$HOME" 2>/dev/null || true';

function wrapRemoteRunAs(runAsUser: string | undefined, innerScript: string): string {
  const fullInner = `${REMOTE_PATH_SETUP}\n${innerScript}`;
  if (runAsUser) {
    return (
      `if [ "$(id -u)" = 0 ]; then ` +
      `MH_HOME=$(getent passwd ${shellQuote(runAsUser)} | cut -d: -f6); ` +
      `exec runuser -u ${shellQuote(runAsUser)} -- env -i HOME="$MH_HOME" PATH="$MH_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8 sh -c ${shellQuote(fullInner)}; ` +
      `else sh -c ${shellQuote(fullInner)}; fi`
    );
  }
  return `sh -c ${shellQuote(fullInner)}`;
}

/**
 * Tiny zero-dependency Python 3 bootstrapper run on the VPS.
 * Reads one JSON payload from SSH stdin (so prompts of ANY size never hit Windows ENAMETOOLONG),
 * writes ephemeral relay.py / mcp.json / prompt.txt inside /tmp, runs claude with cwd=$HOME
 * and stdin=prompt.txt (avoiding variadic --mcp-config collisions & 3s stdin warning),
 * and cleans up temp files on exit.
 */
const REMOTE_BOOTSTRAP_PY = [
  'import json, os, select, shutil, signal, subprocess, sys, tempfile, threading',
  'payload = json.loads(sys.stdin.read())',
  'tmp = tempfile.mkdtemp(prefix="myharness.")',
  'try:',
  '    relay_path = os.path.join(tmp, "relay.py")',
  '    mcp_path = os.path.join(tmp, "mcp.json")',
  '    prompt_path = os.path.join(tmp, "prompt.txt")',
  '    with open(relay_path, "w", encoding="utf-8") as f: f.write(payload["relay"])',
  '    os.chmod(relay_path, 0o700)',
  '    mcp_cfg = {"mcpServers": {"myharness": {"command": "python3", "args": ["-I", "-B", "-u", relay_path], "env": {"MYHARNESS_MCP_PORT": str(payload["remotePort"]), "MYHARNESS_MCP_TOKEN": payload["token"]}}}}',
  '    for em in payload.get("extraHttpMcps") or []:',
  '        ename = str(em.get("name") or "").strip()',
  '        eurl = str(em.get("url") or "").strip()',
  '        if ename and eurl and ename not in ("myharness", "workspace"):',
  '            mcp_cfg["mcpServers"][ename] = {"type": "http", "url": eurl}',
  '    with open(mcp_path, "w", encoding="utf-8") as f: json.dump(mcp_cfg, f)',
  '    with open(prompt_path, "w", encoding="utf-8") as f: f.write(payload["prompt"])',
  '    cmd = [payload["claudeBin"]] + payload["args"] + ["--strict-mcp-config", "--mcp-config", mcp_path, "--append-system-prompt", payload["systemAppend"]]',
  '    home = os.environ.get("HOME", tmp)',
  '    with open(prompt_path, "rb") as pin:',
  '        p = subprocess.Popen(cmd, stdin=pin, cwd=home, start_new_session=True)',
  '        def _kill_pg():',
  '            try: os.killpg(p.pid, signal.SIGTERM)',
  '            except Exception: pass',
  '        def _watch_ssh():',
  '            try:',
  '                poller = select.poll()',
  '                poller.register(sys.stdout.fileno(), select.POLLERR | select.POLLHUP | select.POLLNVAL)',
  '                while p.poll() is None:',
  '                    evs = poller.poll(1000)',
  '                    if evs:',
  '                        _kill_pg()',
  '                        break',
  '            except Exception:',
  '                pass',
  '        threading.Thread(target=_watch_ssh, daemon=True).start()',
  '        rc = p.wait()',
  '    raise SystemExit(rc)',
  'finally:',
  '    shutil.rmtree(tmp, ignore_errors=True)',
].join('\n');

const TRANSIENT_SSH_DROP_RE =
  /Connection to .* closed by remote host|Connection reset by peer|Broken pipe|client_loop: send disconnect|kex_exchange_identification|Operation timed out|Connection timed out|closed by remote host/i;

export function isTransientSshDrop(exitCode: number, stderrLines: string[]): boolean {
  if (stderrLines.some((l) => TRANSIENT_SSH_DROP_RE.test(l))) return true;
  // OpenSSH exits 255 (or unsigned 32-bit -1 = 4294967295 on Windows) on transport disconnect
  return exitCode === 255 || exitCode === 4294967295 || exitCode === -1;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function buildRemoteClaudeLaunch(params: {
  profile: VpsProfile;
  request: RunRequest;
  previousSessionId?: string;
  remotePort: number;
  token: string;
  relaySource: string;
  prompt: string;
  systemAppend: string;
  extraHttpMcps?: Array<{ name: string; url: string }>;
}): { remoteCommand: string; stdinJson: string } {
  const { profile, request, previousSessionId, remotePort, token, relaySource, prompt, systemAppend, extraHttpMcps } = params;
  const claudeBin = profile.claudeBinPath?.trim() || 'claude';

  const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];

  if (request.sessionStrategy === 'resume' && previousSessionId) {
    args.push('--resume', previousSessionId);
  } else {
    args.push('--session-id', randomUUID());
  }

  if (request.model?.trim()) {
    args.push('--model', request.model.trim());
  }

  if (request.effort) {
    // Claude Code 2.1.332 natively accepts low, medium, high, xhigh, max
    const claudeEffort = request.effort === 'ultra' ? 'max' : request.effort;
    args.push('--effort', claudeEffort);
  }

  // Always bypass Claude CLI's own tool permission prompt because:
  // 1) All VPS built-in tools are blocked via --disallowedTools.
  // 2) Our local Windows MCP bridge (`myharness`) enforces read-only / guided / full-auto strictly.
  // Using `--permission-mode plan` would wrongly block read-only MCP tools (workspace_read/search/tree).
  args.push('--permission-mode', 'bypassPermissions');

  const disallowed =
    request.permission === 'read-only'
      ? `${DISABLED_VPS_TOOLS},${READONLY_DISABLED_MCP_TOOLS}`
      : DISABLED_VPS_TOOLS;
  args.push('--disallowedTools', disallowed);

  const remoteCommand = wrapRemoteRunAs(
    profile.runAsUser,
    `exec python3 -I -B -u -c ${shellQuote(REMOTE_BOOTSTRAP_PY)}`,
  );

  const stdinJson = JSON.stringify({
    claudeBin,
    args,
    remotePort,
    token,
    relay: relaySource,
    prompt,
    systemAppend,
    extraHttpMcps: extraHttpMcps ?? [],
  });

  return { remoteCommand, stdinJson };
}

export class VpsClaudeAdapter implements WorkerAdapter {
  readonly id = 'claude-vps' as const;

  async checkHealth(vpsProfile?: VpsProfile, vpsPassword?: string | null): Promise<ProviderHealth> {
    if (!vpsProfile) {
      return {
        provider: this.id,
        available: false,
        detail: '尚未绑定 VPS SSH 配置',
      };
    }

    if (vpsProfile.authMethod === 'password' && !vpsPassword) {
      return {
        provider: this.id,
        available: false,
        detail: '尚未设置 SSH 登录密码，请点击编辑输入密码',
      };
    }

    const sshArgs = buildSshBaseArgs(vpsProfile);
    const sshEnv = buildSshEnv(vpsProfile, vpsPassword);
    const claudeBin = vpsProfile.claudeBinPath?.trim() || 'claude';
    const probeCmd = wrapRemoteRunAs(vpsProfile.runAsUser, `${shellQuote(claudeBin)} --version`);

    const probeOnce = () =>
      new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve, reject) => {
        const child = spawn('ssh', [...sshArgs, probeCmd], {
          env: sshEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let out = '';
        let err = '';
        const timer = setTimeout(() => {
          killProcessTree(child);
          reject(new Error('SSH 连接超时 (18s)'));
        }, 18000);

        child.stdout?.on('data', (d: Buffer) => {
          out += d.toString('utf8');
        });
        child.stderr?.on('data', (d: Buffer) => {
          err += d.toString('utf8');
        });
        child.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ stdout: out, stderr: err, exitCode: code ?? 1 });
        });
      });

    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { stdout, stderr, exitCode } = await probeOnce();
        const ver = stdout.trim().split(/\r?\n/)[0];
        if (exitCode === 0 && ver) {
          return {
            provider: this.id,
            available: true,
            version: ver,
            detail: `SSH 连通 · ${ver} (${vpsProfile.host}${vpsProfile.runAsUser ? ` / ${vpsProfile.runAsUser}` : ''})`,
          };
        }

        const errLines = stderr.trim().split(/\r?\n/).filter(Boolean);
        const errLine = errLines.slice(-1)[0] || `exit ${exitCode}`;
        if (/permission denied/i.test(errLine)) {
          return {
            provider: this.id,
            available: false,
            detail: 'SSH 密码认证失败（请检查用户名或密码）',
          };
        }
        if (attempt < 2 && isTransientSshDrop(exitCode, errLines)) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        return {
          provider: this.id,
          available: false,
          detail: errLine,
        };
      } catch (err) {
        lastErr = err;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
      }
    }

    return {
      provider: this.id,
      available: false,
      detail: `SSH 探测失败: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    };
  }

  async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
    if (!ctx.vpsProfile) {
      throw new Error('当前项目尚未绑定 VPS SSH Profile，无法调用 VPS Claude CLI。');
    }
    if (ctx.vpsProfile.authMethod === 'password' && !ctx.vpsPassword) {
      throw new Error('当前 VPS Profile 尚未设置 SSH 密码，请先在设置中编辑并保存密码。');
    }

    const mcpHandler = new LocalMcpBridgeHandler({
      runId: request.runId,
      provider: this.id,
      workspaceRoot: ctx.workspace.rootPath,
      attachmentsDir: ctx.attachmentsDir,
      permission: request.permission,
      emit: ctx.emit,
      requestApproval: ctx.requestApproval,
      consultPeer: ctx.consultPeer,
      dispatchPeer: ctx.dispatchPeer,
      getPeerRunStatus: ctx.getPeerRunStatus,
    });

    const state = createClaudeStreamState(ctx.previousSessionId);

    const systemAppend = [
      'You are operating on a bridged project workspace mounted at /workspace via the `myharness` MCP server.',
      'Always use mcp__myharness__workspace_* tools (workspace_tree, workspace_read, workspace_search, workspace_write, workspace_edit, workspace_git_status, workspace_git_diff, workspace_shell) to inspect and edit files under /workspace/.',
      'All file paths must start with /workspace/. Never assume project files exist on the remote Linux host outside /workspace.',
      ctx.consultPeer
        ? 'You ALSO have `mcp__myharness__peer_consult` to directly consult or debate with the two other live local models in MyHarness (`codex-local` = OpenAI Codex CLI, `gemini-local` = Google Antigravity/Gemini CLI) in read-only mode whenever you want a second opinion, design critique, or code review.'
        : '',
      ctx.dispatchPeer && request.permission !== 'read-only'
        ? 'When the user wants another model to actually do work (write code, run tests, package), call `mcp__myharness__peer_dispatch` instead of asking the user to @-mention it; it starts a real run for that model with your permission level and returns a runId (check it with `mcp__myharness__peer_dispatch_status`). Writing "@gemini" or "@codex" in your reply does NOT dispatch anything.'
        : '',
      request.attachments?.length
        ? 'The user attached local files/screenshots in <attached_files>. For image attachments, call `mcp__myharness__workspace_read_attachment` with the given filename to inspect the image directly.'
        : '',
    ]
      .filter(Boolean)
      .join(' ');

    const relaySource = loadRemoteRelaySource();
    const sshEnv = buildSshEnv(ctx.vpsProfile, ctx.vpsPassword);
    const maxAttempts = 5;
    let lastExitCode = 1;
    let lastStderrLines: string[] = [];

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (ctx.abortSignal.aborted) {
        lastExitCode = 130;
        break;
      }

      const isReconnectResume = attempt > 1 && Boolean(state.sessionId);
      const attemptRequest: RunRequest = isReconnectResume
        ? { ...request, sessionStrategy: 'resume' }
        : request;
      const attemptPrompt = isReconnectResume
        ? '刚才 VPS SSH 连接短暂中断，请直接基于你刚才已完成的工具调用、分析与上下文继续完成剩余工作与回答（无需重复执行已经成功完成的命令）。'
        : ctx.renderedPrompt;
      const attemptPrevSession = isReconnectResume ? state.sessionId : ctx.previousSessionId;

      const bridge = await startLocalMcpTcpBridge(mcpHandler);
      const attemptStderr: string[] = [];

      try {
        const { remoteCommand, stdinJson } = buildRemoteClaudeLaunch({
          profile: ctx.vpsProfile,
          request: attemptRequest,
          previousSessionId: attemptPrevSession,
          remotePort: bridge.remotePort,
          token: bridge.token,
          relaySource,
          prompt: attemptPrompt,
          systemAppend,
          extraHttpMcps: ctx.extraHttpMcps,
        });

        const sshArgs = buildSshBaseArgs(ctx.vpsProfile, {
          remotePort: bridge.remotePort,
          localPort: bridge.localPort,
        });

        lastExitCode = await new Promise<number>((resolve, reject) => {
          const child = spawn('ssh', [...sshArgs, remoteCommand], {
            env: sshEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          });

          // Feed the entire JSON launch payload over SSH stdin (no Windows command-line length limit!)
          if (child.stdin) {
            child.stdin.write(stdinJson, 'utf8');
            child.stdin.end();
          }

          const onAbort = () => killProcessTree(child);
          ctx.abortSignal.addEventListener('abort', onAbort, { once: true });

          const parser = new JsonLineParser(
            (obj) => normalizeClaudeEvent(obj, request.runId, state, ctx.emit),
            (line) => {
              if (line.trim()) attemptStderr.push(line);
            },
          );

          child.stdout?.on('data', (chunk: Buffer) => parser.feed(chunk));
          child.stderr?.on('data', (chunk: Buffer) => {
            const text = chunk.toString('utf8').trim();
            if (text) attemptStderr.push(text);
          });

          child.on('error', (err) => {
            ctx.abortSignal.removeEventListener('abort', onAbort);
            reject(err);
          });

          child.on('close', (code) => {
            ctx.abortSignal.removeEventListener('abort', onAbort);
            parser.flush();
            resolve(code ?? (ctx.abortSignal.aborted ? 130 : 1));
          });
        });

        lastStderrLines = attemptStderr;
      } finally {
        await bridge.close();
      }

      if (lastExitCode === 0 || ctx.abortSignal.aborted || state.hadStructuredError) {
        break;
      }

      if (attempt < maxAttempts && isTransientSshDrop(lastExitCode, attemptStderr)) {
        const modeLabel = state.sessionId ? '断点续传恢复会话' : '重新发起连接';
        state.awaitingReconnectNotice = true;
        ctx.emit({
          type: 'thinking.delta',
          runId: request.runId,
          delta: `\n[VPS SSH 连接短暂中断，正在自动${modeLabel} (${attempt}/${maxAttempts - 1})...]\n`,
          ts: Date.now(),
        });
        await sleepAbortable(2000 * attempt, ctx.abortSignal);
        continue;
      }

      break;
    }

    if (lastExitCode !== 0 && !ctx.abortSignal.aborted && !state.hadStructuredError && lastStderrLines.length > 0) {
      ctx.emit({
        type: 'run.error',
        runId: request.runId,
        code: 'CLAUDE_VPS_EXIT_NONZERO',
        message: lastStderrLines.slice(-8).join('\n'),
        recoverable: true,
        ts: Date.now(),
      });
    }

    return {
      sessionId: state.sessionId,
      finalText: state.finalText,
      exitCode: lastExitCode,
      inputTokens: state.inputTokens,
      outputTokens: state.outputTokens,
      cachedTokens: state.cachedTokens,
      contextTokens: state.contextTokens,
    };
  }
}
