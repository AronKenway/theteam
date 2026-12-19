import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { NormalizedEvent, ProviderHealth, RunRequest, VpsProfile } from '@theteam/shared';
import { JsonLineParser } from './jsonl-parser.js';
import { separatorBeforeNewTextSegment } from './text-segment.js';
import type { RunExecutionContext, WorkerAdapter, WorkerRunResult } from './types.js';
import { LocalMcpBridgeHandler } from '../bridge/local-mcp-server.js';
import {
  buildSshBaseArgs,
  buildSshEnv,
  loadRemoteRelaySource,
  loadRemoteSessionHostSource,
  pickRemoteForwardPort,
  shellQuote,
  startLocalMcpTcpBridge,
} from '../bridge/ssh-relay.js';
import { killProcessTree } from '../process-utils.js';

const DISABLED_VPS_TOOLS = 'Bash,Read,Edit,Write,Glob,Grep,NotebookEdit,TodoWrite';
const READONLY_DISABLED_MCP_TOOLS =
  'mcp__myharness__workspace_write,mcp__myharness__workspace_edit,mcp__myharness__workspace_shell,mcp__myharness__compute_run,mcp__myharness__compute_kill_job,mcp__myharness__compute_sync_pull,mcp__myharness__compute_nas_push,mcp__myharness__compute_nas_pull,mcp__myharness__literature_fetch_oa';

function formatCompactContextTokens(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  }
  return String(tokens);
}

function formatClaudeToolPrepLabel(rawName: string): string {
  const short = rawName.startsWith('mcp__myharness__')
    ? rawName.slice('mcp__myharness__'.length)
    : rawName;
  const map: Record<string, string> = {
    workspace_read: '读取工作区文件',
    workspace_write: '写入工作区文件',
    workspace_edit: '编辑工作区文件',
    workspace_shell: '执行本地命令',
    workspace_search: '搜索工作区代码',
    workspace_list: '浏览目录结构',
    workspace_tree: '查看工作区目录树',
    peer_consult: '协同询问其他模型',
    peer_dispatch: '派发任务给其他模型',
    peer_run_status: '查询协作者进度',
    peer_dispatch_status: '查询派发任务进度',
    peer_dispatch_cancel: '撤回已派发子任务',
    Agent: '启动内部子代理',
    Task: '启动内部子代理',
    compute_status: '检测算力设备状态',
    compute_run: '调度算力节点运行任务',
    compute_job_logs: '查看远程算力任务日志',
    compute_kill_job: '终止远程算力任务',
    compute_sync_pull: '拉取远程计算结果',
    compute_nas_list: '浏览 NAS 中转目录',
    compute_nas_push: '归档计算结果到 NAS',
    compute_nas_pull: '从 NAS 拉取数据',
    ask_user_question: '发起交互式选择题',
    AskUserQuestion: '发起交互式选择题',
    literature_search: '检索官方学术文献库',
    literature_resolve_doi: '核查 DOI 与引文元数据',
    literature_fetch_oa: '拉取开放获取/订阅全文',
    connector_list_tools: '查看官方连接器能力',
    connector_call: '调用官方连接器接口',
    context_search: '检索本地归档大日志',
    project_memory_search: '检索项目跨会话记忆',
    WebSearch: '联网搜索',
    WebFetch: '抓取网页内容',
    ToolSearch: '检索可用工具',
  };
  return map[short] ?? short;
}

export interface ClaudeStreamState {
  sessionId?: string;
  finalText: string;
  sawStreamEvents: boolean;
  hasTurnModelProgress: boolean;
  hadStructuredError: boolean;
  pendingTextBreak?: boolean;
  awaitingReconnectNotice?: boolean;
  mcpBridgeStatus?: string;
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
    hasTurnModelProgress: false,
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
    if (Array.isArray(raw.mcp_servers)) {
      const bridgeEntry = raw.mcp_servers.find(
        (s) => s && typeof s === 'object' && (s as Record<string, unknown>).name === 'myharness',
      ) as Record<string, unknown> | undefined;
      if (bridgeEntry && typeof bridgeEntry.status === 'string') {
        state.mcpBridgeStatus = bridgeEntry.status;
        if (bridgeEntry.status !== 'connected') {
          emit({
            type: 'thinking.delta',
            runId,
            delta: `[警告] The Team 本地工作区 MCP 桥接握手未成功（状态: ${bridgeEntry.status}），本轮可能无法读写本地文件。\n`,
            ts: now,
          });
        }
      }
    }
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
    emit({ type: 'status.updated', runId, status: '已连接 VPS Claude，正在发送上下文...', ts: now });
    return;
  }

  if (type === 'user') {
    const msg = (raw.message ?? {}) as Record<string, unknown>;
    const content = Array.isArray(msg.content) ? msg.content : [];
    let sawToolResult = false;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        sawToolResult = true;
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
    if (sawToolResult) {
      state.hasTurnModelProgress = true;
      emit({ type: 'status.updated', runId, status: '工具执行完成，正在分析结果...', ts: now });
    }
    return;
  }

  if (type === 'stream_event') {
    state.sawStreamEvents = true;
    state.hasTurnModelProgress = true;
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
        emit({
          type: 'status.updated',
          runId,
          status: `已载入 ${formatCompactContextTokens(stepCtx)} 上下文，等待模型响应...`,
          ts: now,
        });
      } else {
        emit({ type: 'status.updated', runId, status: '模型正在处理请求...', ts: now });
      }
      return;
    }
    if (ev.type === 'content_block_start') {
      const cb = (ev.content_block ?? {}) as Record<string, unknown>;
      if (cb.type === 'thinking') {
        emit({
          type: 'status.updated',
          runId,
          status: '模型深度思考中（服务端隐式推理）...',
          ts: now,
        });
      }
      if (cb.type === 'text') {
        emit({ type: 'status.updated', runId, status: '正在生成回复...', ts: now });
        if (state.finalText.trim().length > 0) {
          state.pendingTextBreak = true;
        }
      }
      if (cb.type === 'tool_use' && typeof cb.name === 'string') {
        const name = cb.name;
        emit({
          type: 'status.updated',
          runId,
          status: `正在构造工具调用：${formatClaudeToolPrepLabel(name)}...`,
          ts: now,
        });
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
        const sep = state.pendingTextBreak ? separatorBeforeNewTextSegment(state.finalText, delta.text) : '';
        const chunk = `${sep}${delta.text}`;
        if (delta.text.trim().length > 0 || sep) {
          state.pendingTextBreak = false;
        }
        state.finalText += chunk;
        emit({ type: 'text.delta', runId, delta: chunk, ts: now });
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
        emit({ type: 'thinking.delta', runId, delta: delta.thinking, ts: now });
      }
    }
    return;
  }

  if (type === 'assistant') {
    state.hasTurnModelProgress = true;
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
          const isPrefixExtension = b.text.startsWith(state.finalText);
          const delta = isPrefixExtension ? b.text.slice(state.finalText.length) : b.text;
          if (delta) {
            const sep = !isPrefixExtension ? separatorBeforeNewTextSegment(state.finalText, delta) : '';
            const chunk = `${sep}${delta}`;
            state.finalText += chunk;
            emit({ type: 'text.delta', runId, delta: chunk, ts: now });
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
 * Minimal bootstrapper that executes the pure-memory VPS session host received
 * over SSH stdin. Keeps Claude CLI and its MCP proxy alive across SSH drops
 * without writing any persistent files to the VPS disk.
 */
const REMOTE_SESSION_LAUNCH_PY = [
  'import json, sys',
  'raw = sys.stdin.read()',
  'p = json.loads(raw)',
  'ns = {"__name__": "__main__", "__theteam_raw_payload__": raw}',
  'exec(compile(p["hostScript"], "remote-session-host.py", "exec"), ns)',
].join('\n');

const REMOTE_SESSION_ATTACH_PY = [
  'import json, socket, sys',
  'p = json.loads(sys.stdin.read())',
  's = socket.create_connection(("127.0.0.1", int(p["ctrlPort"])), timeout=10.0)',
  'try: s.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)',
  'except Exception: pass',
  's.settimeout(None)',
  'req = {"cmd": "attach", "token": p["hostToken"], "fromSeq": int(p["fromSeq"]), "mcpPort": int(p["mcpPort"])}',
  's.sendall((json.dumps(req) + "\\n").encode("utf-8"))',
  'rf = s.makefile("rb", buffering=0)',
  'try:',
  '    while True:',
  '        line = rf.readline()',
  '        if not line: break',
  '        sys.stdout.buffer.write(line)',
  '        sys.stdout.buffer.flush()',
  'except BrokenPipeError:',
  '    pass',
  'finally:',
  '    s.close()',
].join('\n');

const REMOTE_SESSION_ABORT_PY = [
  'import json, socket, sys',
  'p = json.loads(sys.stdin.read())',
  'try:',
  '    s = socket.create_connection(("127.0.0.1", int(p["ctrlPort"])), timeout=5.0)',
  '    s.sendall((json.dumps({"cmd": "abort", "token": p["hostToken"]}) + "\\n").encode("utf-8"))',
  '    s.settimeout(3.0)',
  '    s.recv(256)',
  '    s.close()',
  'except Exception:',
  '    pass',
].join('\n');

const TRANSIENT_SSH_DROP_RE =
  /Connection to .* closed by remote host|Connection reset by peer|Broken pipe|client_loop: send disconnect|kex_exchange_identification|Operation timed out|Connection timed out|closed by remote host|Exceeded MaxStartups|banner exchange/i;

export function isTransientSshDrop(exitCode: number, stderrLines: string[]): boolean {
  if (stderrLines.some((l) => TRANSIENT_SSH_DROP_RE.test(l))) return true;
  // OpenSSH exits 255 (or unsigned 32-bit -1 = 4294967295 on Windows) on transport disconnect
  return exitCode === 255 || exitCode === 4294967295 || exitCode === -1;
}

export function diagnoseVpsBridgeFailure(input: {
  stderrLines: string[];
  mcpBridgeStatus?: string;
  bridgeStats?: { connections: number; authenticated: number; authRejected: number };
}): string | null {
  const joined = input.stderrLines.join('\n');

  if (/Exceeded MaxStartups/i.test(joined)) {
    return 'VPS SSH 未认证连接数达到上限（Exceeded MaxStartups），常见原因是公网 SSH 扫描器占满 22 端口排队槽位。建议在 VPS 的 sshd_config 中调大 MaxStartups（如 60:30:200）、缩短 LoginGraceTime（如 15）并启用 fail2ban。';
  }

  if (
    /remote port forwarding failed|administratively prohibited|ExitOnForwardFailure|cannot listen to port/i.test(
      joined,
    )
  ) {
    return '本地工作区 MCP 桥接建立失败：VPS 拒绝了 SSH 反向端口转发。请检查 VPS 的 /etc/ssh/sshd_config 中 AllowTcpForwarding 是否为 yes 并重启 sshd 后重试。';
  }

  if (/python3:\s*(?:not found|command not found)|env:\s*['"]?python3['"]?:\s*No such file/i.test(joined)) {
    return '本地工作区 MCP 桥接建立失败：VPS 缺少 python3 运行环境（工作区桥接中继依赖 python3）。请在 VPS 安装 python3 后重试。';
  }

  if (input.bridgeStats && input.bridgeStats.authRejected > 0 && input.bridgeStats.authenticated === 0) {
    return '本地工作区 MCP 桥接握手失败：临时认证令牌校验未通过，请重新发起请求以重建隧道。';
  }

  if (input.mcpBridgeStatus && input.mcpBridgeStatus !== 'connected') {
    const connNote =
      input.bridgeStats && input.bridgeStats.authenticated === 0
        ? '（本机未收到来自 VPS 的有效桥接握手连接）'
        : '';
    return `本地工作区 MCP 桥接握手失败（Claude 报告状态: ${input.mcpBridgeStatus}）${connNote}。常见原因：1) 代理节点切换或网络抖动导致反向隧道超时；2) VPS 未安装 python3 或拦截了 127.0.0.1 回环端口；3) VPS 的 sshd 关闭了 AllowTcpForwarding。请先点击「重试」重建隧道；若持续失败请检查上述 VPS 配置。`;
  }

  return null;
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
  hostToken?: string;
  relaySource: string;
  hostSource?: string;
  prompt: string;
  systemAppend: string;
  extraHttpMcps?: Array<{ name: string; url: string }>;
  enableNativeAskHook?: boolean;
}): { remoteCommand: string; stdinJson: string } {
  const {
    profile,
    request,
    previousSessionId,
    remotePort,
    token,
    hostToken,
    relaySource,
    hostSource,
    prompt,
    systemAppend,
    extraHttpMcps,
    enableNativeAskHook,
  } = params;
  const claudeBin = profile.claudeBinPath?.trim() || 'claude';

  const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];

  if (request.noSessionPersistence) {
    args.push('--no-session-persistence');
  } else if (request.sessionStrategy === 'resume' && previousSessionId) {
    args.push('--resume', previousSessionId);
  } else {
    args.push('--session-id', randomUUID());
  }

  if (request.model?.trim()) {
    args.push('--model', request.model.trim());
  }

  if (request.effort) {
    // Claude Code 2.1.332 natively accepts low, medium, high, xhigh, max
    const claudeEffort =
      request.effort === 'persistent' || request.effort === 'ultra' ? 'max' : request.effort;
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
    `exec python3 -I -B -u -c ${shellQuote(REMOTE_SESSION_LAUNCH_PY)}`,
  );

  const stdinJson = JSON.stringify({
    claudeBin,
    args,
    remotePort,
    token,
    mcpToken: token,
    hostToken: hostToken ?? randomBytes(24).toString('hex'),
    relay: relaySource,
    hostScript: hostSource ?? loadRemoteSessionHostSource(),
    prompt,
    systemAppend,
    extraHttpMcps: extraHttpMcps ?? [],
    enableNativeAskHook: Boolean(enableNativeAskHook),
  });

  return { remoteCommand, stdinJson };
}

export function buildRemoteClaudeAttach(params: {
  profile: VpsProfile;
  ctrlPort: number;
  hostToken: string;
  fromSeq: number;
  mcpPort: number;
}): { remoteCommand: string; stdinJson: string } {
  const remoteCommand = wrapRemoteRunAs(
    params.profile.runAsUser,
    `exec python3 -I -B -u -c ${shellQuote(REMOTE_SESSION_ATTACH_PY)}`,
  );
  const stdinJson = JSON.stringify({
    ctrlPort: params.ctrlPort,
    hostToken: params.hostToken,
    fromSeq: params.fromSeq,
    mcpPort: params.mcpPort,
  });
  return { remoteCommand, stdinJson };
}

export function buildRemoteClaudeAbort(params: {
  profile: VpsProfile;
  ctrlPort: number;
  hostToken: string;
}): { remoteCommand: string; stdinJson: string } {
  const remoteCommand = wrapRemoteRunAs(
    params.profile.runAsUser,
    `exec python3 -I -B -u -c ${shellQuote(REMOTE_SESSION_ABORT_PY)}`,
  );
  const stdinJson = JSON.stringify({
    ctrlPort: params.ctrlPort,
    hostToken: params.hostToken,
  });
  return { remoteCommand, stdinJson };
}

export function buildVpsAttemptLaunchPlan(params: {
  attempt: number;
  hostPreviouslyLaunchedAndLost: boolean;
  hasTurnModelProgress: boolean;
  stateSessionId?: string;
  previousSessionId?: string;
  request: RunRequest;
  renderedPrompt: string;
}): {
  isFallbackResume: boolean;
  attemptRequest: RunRequest;
  attemptPrompt: string;
  attemptPrevSession?: string;
} {
  // CRITICAL: Only use fallback-resume continuation if an earlier attempt ACTUALLY
  // launched on the VPS, produced real model/tool progress on THIS turn, and then the
  // remote session host vanished. If attempt 1 failed during initial SSH connect (before
  // Claude ever received this turn's prompt), we MUST send the full original renderedPrompt
  // verbatim — otherwise pre-populated `state.sessionId` (from the prior turn) would drop
  // the user's new message and make Claude re-answer the previous turn!
  const isFallbackResume =
    params.attempt > 1 &&
    params.hostPreviouslyLaunchedAndLost &&
    params.hasTurnModelProgress &&
    Boolean(params.stateSessionId) &&
    !params.request.noSessionPersistence;

  if (!isFallbackResume) {
    return {
      isFallbackResume: false,
      attemptRequest: params.request,
      attemptPrompt: params.renderedPrompt,
      attemptPrevSession: params.previousSessionId,
    };
  }

  const userMsg = (params.request.userMessage || '').trim();
  const attemptPrompt = userMsg
    ? [
        '刚才 VPS 会话在中途异常中断。请对照用户本轮的最新消息继续完成回答：',
        '- 如果会话记录中已经包含你针对本轮最新消息执行过的工具调用或分析，请直接基于已有进展继续完成剩余工作（无需重复执行已经成功的命令）；',
        '- 如果会话记录中尚未包含本轮最新消息，请直接针对以下用户最新消息作答，切勿重复上一轮的旧回复：',
        '',
        '<current_user_message>',
        userMsg,
        '</current_user_message>',
      ].join('\n')
    : '刚才 VPS 会话中断，请直接基于你刚才已完成的工具调用、分析与上下文继续完成剩余工作与回答（无需重复执行已经成功完成的命令）。';

  return {
    isFallbackResume: true,
    attemptRequest: { ...params.request, sessionStrategy: 'resume' },
    attemptPrompt,
    attemptPrevSession: params.stateSessionId,
  };
}

export type VpsHealthProbeFn = (
  vpsProfile: VpsProfile,
  vpsPassword?: string | null,
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

const VPS_HEALTH_OK_TTL_MS = 90_000;
const VPS_HEALTH_ERR_TTL_MS = 15_000;

function buildVpsHealthCacheKey(vpsProfile: VpsProfile): string {
  return [
    vpsProfile.id,
    vpsProfile.host,
    String(vpsProfile.port || 22),
    vpsProfile.username,
    vpsProfile.runAsUser ?? '',
    vpsProfile.authMethod,
    vpsProfile.privateKeyPath ?? '',
    vpsProfile.claudeBinPath ?? '',
  ].join('|');
}

export class VpsClaudeAdapter implements WorkerAdapter {
  readonly id = 'claude-vps' as const;
  private readonly healthCache = new Map<string, { result: ProviderHealth; expiresAt: number }>();
  private readonly inFlightHealth = new Map<string, Promise<ProviderHealth>>();
  private readonly probeFn?: VpsHealthProbeFn;

  constructor(opts?: { probeFn?: VpsHealthProbeFn }) {
    this.probeFn = opts?.probeFn;
  }

  invalidateHealthCache(profileId?: string): void {
    if (!profileId) {
      this.healthCache.clear();
      return;
    }
    const prefix = `${profileId}|`;
    for (const key of this.healthCache.keys()) {
      if (key.startsWith(prefix)) {
        this.healthCache.delete(key);
      }
    }
  }

  markProfileHealthy(vpsProfile: VpsProfile, version?: string): void {
    const key = buildVpsHealthCacheKey(vpsProfile);
    const prev = this.healthCache.get(key)?.result;
    const ver = version || prev?.version;
    const detail = ver
      ? `SSH 连通 · ${ver} (${vpsProfile.host}${vpsProfile.runAsUser ? ` / ${vpsProfile.runAsUser}` : ''})`
      : `SSH 连通 (${vpsProfile.host}${vpsProfile.runAsUser ? ` / ${vpsProfile.runAsUser}` : ''})`;
    this.healthCache.set(key, {
      result: {
        provider: this.id,
        available: true,
        version: ver,
        detail,
      },
      expiresAt: Date.now() + VPS_HEALTH_OK_TTL_MS,
    });
  }

  async checkHealth(
    vpsProfile?: VpsProfile,
    vpsPassword?: string | null,
    opts?: { force?: boolean },
  ): Promise<ProviderHealth> {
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

    const cacheKey = buildVpsHealthCacheKey(vpsProfile);
    const now = Date.now();
    if (!opts?.force) {
      const cached = this.healthCache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        return cached.result;
      }
    }

    // Single-flight deduplication: concurrent health checks share one SSH probe
    // instead of spawning parallel handshakes that can trip sshd MaxStartups.
    const existingInFlight = this.inFlightHealth.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const probeTask = this.runHealthProbe(vpsProfile, vpsPassword)
      .then((result) => {
        const ttl = result.available ? VPS_HEALTH_OK_TTL_MS : VPS_HEALTH_ERR_TTL_MS;
        this.healthCache.set(cacheKey, { result, expiresAt: Date.now() + ttl });
        return result;
      })
      .finally(() => {
        this.inFlightHealth.delete(cacheKey);
      });

    this.inFlightHealth.set(cacheKey, probeTask);
    return probeTask;
  }

  private async runHealthProbe(
    vpsProfile: VpsProfile,
    vpsPassword?: string | null,
  ): Promise<ProviderHealth> {
    const probeOnce = () => {
      if (this.probeFn) {
        return this.probeFn(vpsProfile, vpsPassword);
      }
      const sshArgs = buildSshBaseArgs(vpsProfile);
      const sshEnv = buildSshEnv(vpsProfile, vpsPassword);
      const claudeBin = vpsProfile.claudeBinPath?.trim() || 'claude';
      const probeCmd = wrapRemoteRunAs(vpsProfile.runAsUser, `${shellQuote(claudeBin)} --version`);
      return new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve, reject) => {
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
    };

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
        if (/Exceeded MaxStartups/i.test(stderr)) {
          return {
            provider: this.id,
            available: false,
            detail: 'VPS SSH 触发 MaxStartups 并发限流（建议调大 sshd MaxStartups 并开启 fail2ban）',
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
      extraWorkspaceRoots: ctx.workspace.extraRootPaths,
      attachmentsDir: ctx.attachmentsDir,
      attachments: request.attachments,
      permission: request.permission,
      emit: ctx.emit,
      requestApproval: ctx.requestApproval,
      askUserQuestion: ctx.askUserQuestion,
      consultPeer: ctx.consultPeer,
      dispatchPeer: ctx.dispatchPeer,
      getPeerRunStatus: ctx.getPeerRunStatus,
      cancelPeerDispatch: ctx.cancelPeerDispatch,
      computeBridge: ctx.computeBridge,
      literatureBridge: ctx.literatureBridge,
      connectorBridge: ctx.connectorBridge,
      contextMemoryBridge: ctx.contextMemoryBridge,
      abortSignal: ctx.abortSignal,
    });

    const state = createClaudeStreamState(ctx.previousSessionId);

    const systemAppend = [
      'You are operating inside The Team (奇迹小组) on a bridged project workspace mounted at /workspace via the local workspace MCP server (`myharness`).',
      'Always use mcp__myharness__workspace_* tools (workspace_tree, workspace_read, workspace_search, workspace_write, workspace_edit, workspace_git_status, workspace_git_diff, workspace_shell) to inspect and edit files under /workspace/.',
      'workspace_read natively supports viewing PNG/JPG/WEBP/GIF image files AND video files (MP4/MOV/AVI/MKV/WEBM via auto-extracted metadata + timestamped keyframe images, even in read-only mode without shell) under /workspace/ — inspect them directly instead of claiming you cannot view images or videos.',
      'All primary project paths start with /workspace/. If this project also links additional local folders, they are mounted at /extra/<alias>/ and accessible through all workspace_* tools (workspace_tree, workspace_read, workspace_search, workspace_write, workspace_edit, workspace_shell). Never assume project files exist on the remote Linux host outside these mounted paths.',
      'When running MATLAB or external tools via workspace_shell, always use non-interactive exit flags (e.g. `matlab -batch "..."`) and clean up any temporary background processes before finishing so no orphan MATLAB or tool instances remain open.',
      'For complex parallel research, inspecting many independent files/modules, or checking multiple hypotheses without bloating the main context, proactively use your native `Agent` subagent tool — ALWAYS set `subagent_type="general-purpose"` (NEVER `"Explore"`, because VPS built-in Read/Grep/Glob are disabled and only `general-purpose` inherits `mcp__myharness__*` workspace tools and WebSearch). Keep simple single-step lookups direct in the main turn, and reserve `peer_consult`/`peer_dispatch` for cross-model collaboration with Gemini or Codex.',
      'If workspace tools are unavailable or fail, refer to this workspace as "The Team 本地工作区" (never call it "MyHarness").',
      ctx.consultPeer
        ? 'You ALSO have `mcp__myharness__peer_consult` to directly consult or debate with the two other live local models in The Team (`codex-local` = OpenAI Codex CLI, `gemini-local` = Google Antigravity/Gemini CLI) in read-only mode whenever you want a second opinion, design critique, or code review.'
        : '',
      ctx.dispatchPeer && request.permission !== 'read-only'
        ? 'When the user wants another model to actually do work (write code, run tests, package), call `mcp__myharness__peer_dispatch` instead of asking the user to @-mention it; it starts a real run for that model with your permission level and returns a runId (check it with `mcp__myharness__peer_dispatch_status`, and if your plan changes you may cancel only your own dispatched sub-run with `mcp__myharness__peer_dispatch_cancel`). Writing "@gemini" or "@codex" in your reply does NOT dispatch anything.'
        : '',
      'The user may attach local files/screenshots/videos/documents in <attached_files>. Office/PDF documents (DOCX/PPTX/XLSX/PDF) are auto-extracted; call `mcp__myharness__workspace_read_attachment` with the given filename to inspect images, video keyframes, or full/paginated document text (works even in read-only mode).',
      'When calling tools, invoke them directly without preamble or keep any transition note to one short line; never write a full opening greeting/acknowledgment before tool calls and then repeat it again in your final answer.',
      ctx.computeBridge
        ? 'Unified local + remote compute tools (`mcp__myharness__compute_status`, `compute_run`, `compute_job_logs`, `compute_kill_job`, `compute_sync_pull`) are available per <compute_nodes>. Use `compute_run` for MATLAB/Python/heavy simulations so short runs return inline (~60s) and longer runs automatically detach to the zero-token background watchdog without timing out.'
        : '',
      ctx.literatureBridge
        ? 'Official academic literature tools (`mcp__myharness__literature_search`, `literature_resolve_doi`, `literature_fetch_oa`) are available per <literature_tools>. Always use them to search papers, verify DOIs, and pull legal OA or subscribed Elsevier/Springer full text into /workspace/ before citing.'
        : '',
      ctx.connectorBridge
        ? 'Authorized official external connectors (`mcp__myharness__connector_list_tools`, `connector_call`) are enabled per <connectors_capabilities>. Inspect available tools with `connector_list_tools` first and execute them directly via `connector_call` instead of asking the user for screenshots or raw API tokens.'
        : '',
      ctx.contextMemoryBridge
        ? 'Local SQLite FTS5 indexing tools (`mcp__myharness__context_search`, `mcp__myharness__project_memory_search`) are available per <context_memory_tools>: use `context_search` to inspect archived oversized logs/outputs by `outputId`, and `project_memory_search` to recall prior sessions, Lab Notebook records, and Research Tree cards/tombstones on demand.'
        : '',
      ctx.askUserQuestion
        ? 'Live mid-turn interactive questioning is natively bridged: whenever you need the user to choose among 2-4 substantive options (design/parameter/path forks or during /grill-me), call your built-in `AskUserQuestion` tool directly (no ToolSearch needed!). It opens a floating docked choice sheet above the user input bar, pauses cleanly inside THIS turn with zero chat-bubble clutter, and returns their structured selection straight back into THIS turn so you seamlessly keep working. Put your recommended option first with a `(推荐) ` prefix, and omit "其他"/"Other" (the UI adds it automatically). NEVER write a ```ask-user Markdown code block.'
        : '',
    ]
      .filter(Boolean)
      .join(' ');

    const relaySource = loadRemoteRelaySource();
    const hostSource = loadRemoteSessionHostSource();
    const sshEnv = buildSshEnv(ctx.vpsProfile, ctx.vpsPassword);
    const bridge = await startLocalMcpTcpBridge(mcpHandler);

    const maxAttempts = 12;
    let hostCtrlPort: number | null = null;
    let hostPreviouslyLaunchedAndLost = false;
    let hostToken = randomBytes(24).toString('hex');
    let nextSeq = 0;
    let remoteEofReceived = false;
    let lastExitCode = 1;
    let lastStderrLines: string[] = [];

    const sendBestEffortRemoteAbort = (ctrlPort: number, tokenToAbort: string) => {
      try {
        const { remoteCommand, stdinJson } = buildRemoteClaudeAbort({
          profile: ctx.vpsProfile!,
          ctrlPort,
          hostToken: tokenToAbort,
        });
        const abortSshArgs = buildSshBaseArgs(ctx.vpsProfile!);
        const killer = spawn('ssh', [...abortSshArgs, remoteCommand], {
          env: sshEnv,
          stdio: ['pipe', 'ignore', 'ignore'],
          windowsHide: true,
        });
        const t = setTimeout(() => killProcessTree(killer), 6000);
        killer.on('close', () => clearTimeout(t));
        killer.on('error', () => clearTimeout(t));
        if (killer.stdin) {
          killer.stdin.write(stdinJson, 'utf8');
          killer.stdin.end();
        }
      } catch {
        // best-effort remote cleanup
      }
    };

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (ctx.abortSignal.aborted) {
          lastExitCode = 130;
          break;
        }

        const isReattach = hostCtrlPort !== null;
        if (attempt === 1) {
          ctx.emit({
            type: 'status.updated',
            runId: request.runId,
            status: '正在建立 VPS SSH 隧道并启动 Claude...',
            ts: Date.now(),
          });
        }
        const attemptRemotePort = attempt === 1 ? bridge.remotePort : pickRemoteForwardPort();
        const attemptStderr: string[] = [];

        let remoteCommand: string;
        let stdinJson: string;

        if (isReattach) {
          ({ remoteCommand, stdinJson } = buildRemoteClaudeAttach({
            profile: ctx.vpsProfile,
            ctrlPort: hostCtrlPort!,
            hostToken,
            fromSeq: nextSeq,
            mcpPort: attemptRemotePort,
          }));
        } else {
          hostToken = randomBytes(24).toString('hex');
          nextSeq = 0;
          const launchPlan = buildVpsAttemptLaunchPlan({
            attempt,
            hostPreviouslyLaunchedAndLost,
            hasTurnModelProgress: state.hasTurnModelProgress,
            stateSessionId: state.sessionId,
            previousSessionId: ctx.previousSessionId,
            request,
            renderedPrompt: ctx.renderedPrompt,
          });

          ({ remoteCommand, stdinJson } = buildRemoteClaudeLaunch({
            profile: ctx.vpsProfile,
            request: launchPlan.attemptRequest,
            previousSessionId: launchPlan.attemptPrevSession,
            remotePort: attemptRemotePort,
            token: bridge.token,
            hostToken,
            relaySource,
            hostSource,
            prompt: launchPlan.attemptPrompt,
            systemAppend,
            extraHttpMcps: ctx.extraHttpMcps,
            enableNativeAskHook: Boolean(ctx.askUserQuestion),
          }));
        }

        const sshArgs = buildSshBaseArgs(ctx.vpsProfile, {
          remotePort: attemptRemotePort,
          localPort: bridge.localPort,
        });

        const handleHostFrame = (obj: Record<string, unknown>) => {
          if (obj.__theteam_host__ === true) {
            const port = Number(obj.ctrlPort);
            if (Number.isFinite(port) && port > 0) {
              hostCtrlPort = port;
            }
            return;
          }

          if (obj.__theteam_hb__ === true) {
            if (state.awaitingReconnectNotice && isReattach) {
              state.awaitingReconnectNotice = false;
              ctx.emit({
                type: 'thinking.delta',
                runId: request.runId,
                delta: '[VPS SSH 已无损续连，远端 Claude 继续执行中...]\n',
                ts: Date.now(),
              });
            }
            return;
          }

          if (typeof obj.__theteam_seq__ === 'number') {
            if (state.awaitingReconnectNotice && isReattach) {
              state.awaitingReconnectNotice = false;
              ctx.emit({
                type: 'thinking.delta',
                runId: request.runId,
                delta: '[VPS SSH 已无损续连，已同步断网期间输出...]\n',
                ts: Date.now(),
              });
            }
            const seq = obj.__theteam_seq__;
            if (seq < nextSeq) return;
            nextSeq = seq + 1;
            const rawLine = typeof obj.line === 'string' ? obj.line.trim() : '';
            if (!rawLine) return;
            try {
              const inner = JSON.parse(rawLine) as Record<string, unknown>;
              normalizeClaudeEvent(inner, request.runId, state, ctx.emit);
            } catch {
              attemptStderr.push(rawLine);
            }
            return;
          }

          if (obj.__theteam_eof__ === true) {
            remoteEofReceived = true;
            lastExitCode = typeof obj.exitCode === 'number' ? obj.exitCode : 0;
            if (Array.isArray(obj.stderr)) {
              for (const s of obj.stderr) {
                if (typeof s === 'string' && s.trim()) attemptStderr.push(s.trim());
              }
            }
            return;
          }

          // Fallback: direct Claude event (non-framed)
          normalizeClaudeEvent(obj, request.runId, state, ctx.emit);
        };

        const sshExitCode = await new Promise<number>((resolve, reject) => {
          const child = spawn('ssh', [...sshArgs, remoteCommand], {
            env: sshEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          });

          // Feed the entire JSON launch/attach payload over SSH stdin (no Windows command-line length limit!)
          if (child.stdin) {
            child.stdin.write(stdinJson, 'utf8');
            child.stdin.end();
          }

          const onAbort = () => killProcessTree(child);
          ctx.abortSignal.addEventListener('abort', onAbort, { once: true });

          const parser = new JsonLineParser(handleHostFrame, (line) => {
            if (line.trim()) attemptStderr.push(line);
          });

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

        if (ctx.abortSignal.aborted) {
          lastExitCode = 130;
          if (hostCtrlPort !== null) {
            sendBestEffortRemoteAbort(hostCtrlPort, hostToken);
          }
          break;
        }

        if (remoteEofReceived || state.hadStructuredError) {
          break;
        }

        // If the decoupled host is already running on VPS, re-attach without killing Claude!
        if (hostCtrlPort !== null && attempt < maxAttempts) {
          const hostGone = attemptStderr.some((l) => /ConnectionRefusedError|Connection refused/i.test(l));
          if (hostGone) {
            hostCtrlPort = null;
            hostPreviouslyLaunchedAndLost = true;
            if (!state.sessionId) {
              lastExitCode = sshExitCode || 1;
              break;
            }
          }

          state.awaitingReconnectNotice = true;
          const waitMs = Math.min(5000, 1000 + (attempt - 1) * 750);
          ctx.emit({
            type: 'thinking.delta',
            runId: request.runId,
            delta: hostCtrlPort !== null
              ? `\n[VPS SSH 网络波动断开，远端 Claude 仍在后台继续运行，正在自动无损续连 (${attempt}/${maxAttempts - 1})...]\n`
              : `\n[VPS 后台会话已重置，正在自动断点续传恢复会话 (${attempt}/${maxAttempts - 1})...]\n`,
            ts: Date.now(),
          });
          await sleepAbortable(waitMs, ctx.abortSignal);
          continue;
        }

        // Initial launch failed before host announced ctrlPort — retry on transient SSH drops
        if (hostCtrlPort === null && attempt < 5 && isTransientSshDrop(sshExitCode, attemptStderr)) {
          state.awaitingReconnectNotice = true;
          ctx.emit({
            type: 'thinking.delta',
            runId: request.runId,
            delta: `\n[VPS SSH 建连阶段短暂中断，正在自动重新发起连接 (${attempt}/4)...]\n`,
            ts: Date.now(),
          });
          await sleepAbortable(1500 * attempt, ctx.abortSignal);
          continue;
        }

        lastExitCode = sshExitCode;
        break;
      }
    } finally {
      mcpHandler.dispose();
      await bridge.close();
    }

    const lastBridgeStats = { ...bridge.stats };

    const bridgeDiagnosis = !ctx.abortSignal.aborted
      ? diagnoseVpsBridgeFailure({
          stderrLines: lastStderrLines,
          mcpBridgeStatus: state.mcpBridgeStatus,
          bridgeStats: lastBridgeStats,
        })
      : null;

    if (bridgeDiagnosis && !state.hadStructuredError) {
      const detailTail = lastStderrLines.length > 0 ? `\n\n原始输出：\n${lastStderrLines.slice(-6).join('\n')}` : '';
      ctx.emit({
        type: 'run.error',
        runId: request.runId,
        code: 'MCP_BRIDGE_HANDSHAKE_FAILED',
        message: `${bridgeDiagnosis}${detailTail}`,
        recoverable: true,
        ts: Date.now(),
      });
    } else if (lastExitCode !== 0 && !ctx.abortSignal.aborted && !state.hadStructuredError && lastStderrLines.length > 0) {
      ctx.emit({
        type: 'run.error',
        runId: request.runId,
        code: 'CLAUDE_VPS_EXIT_NONZERO',
        message: lastStderrLines.slice(-8).join('\n'),
        recoverable: true,
        ts: Date.now(),
      });
    }

    if (lastExitCode === 0 || state.hasTurnModelProgress) {
      this.markProfileHealthy(ctx.vpsProfile);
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
