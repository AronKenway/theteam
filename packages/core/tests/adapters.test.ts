import { describe, expect, it } from 'vitest';
import type { NormalizedEvent, RunRequest } from '@theteam/shared';
import {
  buildCodexApprovalPolicy,
  buildCodexSandboxPolicy,
  CodexAppServerClient,
  hasEphemeralExternalMcps,
  parseAppServerRateLimits,
  parseCodexAccountRateLimits,
} from '../src/adapters/codex-app-server.js';
import { buildCodexArgs, createCodexStreamState, normalizeCodexEvent } from '../src/adapters/local-codex.js';
import { buildAgyArgs, createGeminiStreamState, normalizeGeminiEvent } from '../src/adapters/local-gemini.js';
import {
  buildRemoteClaudeLaunch,
  buildVpsAttemptLaunchPlan,
  createClaudeStreamState,
  diagnoseVpsBridgeFailure,
  normalizeClaudeEvent,
} from '../src/adapters/vps-claude.js';
import { computeCodexDisabledMcpNames } from '../src/runtime/mcp-registry.js';

describe('Adapter Event Normalizers', () => {
  it('normalizes Codex JSONL events into unified NormalizedEvent stream', () => {
    const events: NormalizedEvent[] = [];
    const state = createCodexStreamState();
    const emit = (e: NormalizedEvent) => events.push(e);

    normalizeCodexEvent({ type: 'thread.started', thread_id: 'thr_123' }, 'r1', state, emit);
    normalizeCodexEvent(
      { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'git status' } },
      'r1',
      state,
      emit,
    );
    normalizeCodexEvent(
      { type: 'item.completed', item: { id: 'c1', type: 'command_execution', exit_code: 0, aggregated_output: 'clean' } },
      'r1',
      state,
      emit,
    );
    normalizeCodexEvent(
      { type: 'item.updated', item: { id: 'm1', type: 'agent_message', text: 'Hello ' } },
      'r1',
      state,
      emit,
    );
    normalizeCodexEvent(
      { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Hello world!' } },
      'r1',
      state,
      emit,
    );
    normalizeCodexEvent(
      { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 } },
      'r1',
      state,
      emit,
    );

    expect(state.sessionId).toBe('thr_123');
    expect(state.finalText).toBe('Hello world!');
    expect(events.map((e) => e.type)).toEqual([
      'run.started',
      'tool.started',
      'tool.finished',
      'text.delta',
      'text.delta',
      'usage.updated',
    ]);
  });

  it('normalizes Gemini stream-json events', () => {
    const events: NormalizedEvent[] = [];
    const state = createGeminiStreamState();
    const emit = (e: NormalizedEvent) => events.push(e);

    normalizeGeminiEvent({ type: 'init', session_id: 'gem_1' }, 'r2', state, emit);
    normalizeGeminiEvent({ type: 'message', role: 'assistant', content: 'Hi ', delta: true }, 'r2', state, emit);
    normalizeGeminiEvent({ type: 'message', role: 'assistant', content: 'Gemini', delta: true }, 'r2', state, emit);
    normalizeGeminiEvent({ type: 'result', stats: { input_tokens: 50, output_tokens: 10 } }, 'r2', state, emit);

    expect(state.sessionId).toBe('gem_1');
    expect(state.finalText).toBe('Hi Gemini');
    expect(events.some((e) => e.type === 'usage.updated')).toBe(true);
  });

  it('normalizes Antigravity CLI (agy) stream-json NDJSON events', () => {
    const events: NormalizedEvent[] = [];
    const state = createGeminiStreamState();
    const emit = (e: NormalizedEvent) => events.push(e);

    normalizeGeminiEvent({ event: 'init', conversation_id: 'agy-conv-1' }, 'r-agy', state, emit);
    normalizeGeminiEvent(
      {
        event: 'step_update',
        step_update: {
          conversation_id: 'agy-conv-1',
          step_index: 1,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'view_file',
          duration_seconds: 0.12,
          tool_info: { name: 'view_file', parameters: { Path: 'a.ts' }, output: 'ok' },
        },
      },
      'r-agy',
      state,
      emit,
    );
    normalizeGeminiEvent(
      {
        event: 'step_update',
        step_update: {
          conversation_id: 'agy-conv-1',
          step_index: 2,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: 'Hello Agy',
        },
      },
      'r-agy',
      state,
      emit,
    );
    normalizeGeminiEvent(
      {
        event: 'result',
        result: {
          conversation_id: 'agy-conv-1',
          status: 'SUCCESS',
          response: 'Hello Agy',
          usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 50 },
        },
      },
      'r-agy',
      state,
      emit,
    );

    expect(state.sessionId).toBe('agy-conv-1');
    expect(state.finalText).toBe('Hello Agy');
    expect(state.cachedTokens).toBe(50);
    expect(events.map((e) => e.type)).toEqual([
      'run.started',
      'tool.started',
      'tool.finished',
      'text.delta',
      'usage.updated',
    ]);
  });

  it('inserts clean paragraph breaks between multi-step progress updates across Gemini/Agy, Codex, and Claude', () => {
    // 1. Antigravity CLI (agy): multiple agent_response steps interleaved with tool calls
    const agyEvents: NormalizedEvent[] = [];
    const agyState = createGeminiStreamState();
    const emitAgy = (e: NormalizedEvent) => agyEvents.push(e);
    // Intra-step token deltas inside step 2 must stay glued together
    normalizeGeminiEvent(
      { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Aron，收到指令！' } },
      'r-multi-agy',
      agyState,
      emitAgy,
    );
    normalizeGeminiEvent(
      { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: '正在检查磁盘。' } },
      'r-multi-agy',
      agyState,
      emitAgy,
    );
    normalizeGeminiEvent(
      { event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { output: 'ok' } } },
      'r-multi-agy',
      agyState,
      emitAgy,
    );
    // New step_index=4 after tool call MUST start on a fresh Markdown paragraph
    normalizeGeminiEvent(
      { event: 'step_update', step_update: { step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: '已核实 5070 状态。' } },
      'r-multi-agy',
      agyState,
      emitAgy,
    );
    // Step ending with single \n followed by new step completes to \n\n (no triple newline)
    normalizeGeminiEvent(
      { event: 'step_update', step_update: { step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: '\n' } },
      'r-multi-agy',
      agyState,
      emitAgy,
    );
    normalizeGeminiEvent(
      { event: 'step_update', step_update: { step_index: 6, state: 'ACTIVE', step_type: 'agent_response', text_delta: '好消息：插值完成。' } },
      'r-multi-agy',
      agyState,
      emitAgy,
    );
    expect(agyState.finalText).toBe('Aron，收到指令！正在检查磁盘。\n\n已核实 5070 状态。\n\n好消息：插值完成。');
    expect(agyEvents.filter((e) => e.type === 'text.delta').map((e) => e.delta).join('')).toBe(agyState.finalText);

    // 2. Codex JSONL: multiple agent_message items across a tool call + multi_agent_v2 subagent telemetry
    const codexEvents: NormalizedEvent[] = [];
    const codexState = createCodexStreamState();
    const emitCodex = (e: NormalizedEvent) => codexEvents.push(e);
    normalizeCodexEvent({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '正在查看配置。' } }, 'r-multi-cdx', codexState, emitCodex);
    normalizeCodexEvent({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'ls' } }, 'r-multi-cdx', codexState, emitCodex);
    normalizeCodexEvent({ type: 'item.started', item: { id: 'sa1', type: 'collab_agent_tool_call', tool: 'spawn_agent', prompt: 'Audit module A' } }, 'r-multi-cdx', codexState, emitCodex);
    normalizeCodexEvent({ type: 'item.completed', item: { id: 'sa1', type: 'collab_agent_tool_call', tool: 'spawn_agent', status: 'completed', result: 'ok' } }, 'r-multi-cdx', codexState, emitCodex);
    normalizeCodexEvent({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: '配置确认无误。' } }, 'r-multi-cdx', codexState, emitCodex);
    expect(codexState.finalText).toBe('正在查看配置。\n\n配置确认无误。');
    expect(codexEvents.some((e) => e.type === 'tool.started' && e.toolName === 'spawn_agent')).toBe(true);
    expect(codexEvents.some((e) => e.type === 'tool.finished' && e.callId === 'sa1' && e.ok)).toBe(true);

    const cdxArgs = buildCodexArgs(
      {
        runId: 'r-ma2',
        workspaceId: 'w1',
        taskId: 't1',
        provider: 'codex-local',
        permission: 'guided',
        sessionStrategy: 'fresh',
        userMessage: 'hi',
        contextPack: { items: [], estimatedTokens: 0, renderedPromptPrefix: '' },
        requireStructuredHandoff: false,
      },
      process.cwd(),
    );
    expect(cdxArgs).toContain('features.multi_agent_v2=true');

    // 3. Claude VPS: separate content blocks (including single trailing newline) never mash together
    const claudeState = createClaudeStreamState();
    const emitClaude = () => {};
    normalizeClaudeEvent({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } }, 'r-multi-cld', claudeState, emitClaude);
    normalizeClaudeEvent({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '第一步完成。\n' } } }, 'r-multi-cld', claudeState, emitClaude);
    normalizeClaudeEvent({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } }, 'r-multi-cld', claudeState, emitClaude);
    normalizeClaudeEvent({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '第二步结果如下。' } } }, 'r-multi-cld', claudeState, emitClaude);
    expect(claudeState.finalText).toBe('第一步完成。\n\n第二步结果如下。');
  });

  it('normalizes Claude VPS stream-json events', () => {
    const events: NormalizedEvent[] = [];
    const state = createClaudeStreamState();
    const emit = (e: NormalizedEvent) => events.push(e);

    normalizeClaudeEvent({ type: 'system', subtype: 'init', session_id: 'cld_9' }, 'r3', state, emit);
    normalizeClaudeEvent(
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Formula: $E=mc^2$' } } },
      'r3',
      state,
      emit,
    );
    normalizeClaudeEvent(
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          unifiedWindows: {
            five_hour: { utilization: 0.27, resetsAt: 1796018400 },
            seven_day: { utilization: 0.05, resetsAt: 1796558400 },
          },
        },
      },
      'r3',
      state,
      emit,
    );
    normalizeClaudeEvent(
      { type: 'result', session_id: 'cld_9', usage: { input_tokens: 200, output_tokens: 30, cache_read_input_tokens: 80 } },
      'r3',
      state,
      emit,
    );

    expect(state.sessionId).toBe('cld_9');
    expect(state.finalText).toBe('Formula: $E=mc^2$');
    expect(state.cachedTokens).toBe(80);
    const quotaEv = events.find((e) => e.type === 'quota.updated');
    expect(quotaEv?.type).toBe('quota.updated');
    if (quotaEv?.type === 'quota.updated') {
      expect(quotaEv.quota.remainingPct).toBe(73);
      expect(quotaEv.quota.fiveHourRemainingPct).toBe(73);
      expect(quotaEv.quota.sevenDayRemainingPct).toBe(95);
    }
  });

  it('emits real-time status.updated phase events for Claude VPS and supports --no-session-persistence', () => {
    const events: NormalizedEvent[] = [];
    const state = createClaudeStreamState();
    const emit = (e: NormalizedEvent) => events.push(e);

    normalizeClaudeEvent({ type: 'system', subtype: 'init', session_id: 'cld_10' }, 'r-phase', state, emit);
    normalizeClaudeEvent(
      {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { usage: { input_tokens: 1200, cache_read_input_tokens: 65400 } },
        },
      },
      'r-phase',
      state,
      emit,
    );
    normalizeClaudeEvent(
      { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'thinking', thinking: '' } } },
      'r-phase',
      state,
      emit,
    );
    normalizeClaudeEvent(
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'tu1', name: 'mcp__myharness__workspace_read' },
        },
      },
      'r-phase',
      state,
      emit,
    );

    const statuses = events
      .filter((e): e is Extract<NormalizedEvent, { type: 'status.updated' }> => e.type === 'status.updated')
      .map((e) => e.status);
    expect(statuses).toEqual([
      '已连接 VPS Claude，正在发送上下文...',
      '已载入 66.6k 上下文，等待模型响应...',
      '模型深度思考中（服务端隐式推理）...',
      '正在构造工具调用：读取工作区文件...',
    ]);

    const launch = buildRemoteClaudeLaunch({
      profile: {
        id: 'v1',
        name: 'vps',
        host: '1.2.3.4',
        port: 22,
        username: 'root',
        authMethod: 'key',
      },
      request: {
        runId: 'r-eph',
        workspaceId: 'w1',
        taskId: 't1',
        provider: 'claude-vps',
        permission: 'read-only',
        sessionStrategy: 'fresh',
        noSessionPersistence: true,
        userMessage: 'quick sync',
        contextPack: { taskId: 't1', items: [], totalEstimatedTokens: 0, renderedPromptPrefix: '' },
        requireStructuredHandoff: false,
      },
      remotePort: 45000,
      token: 'tok',
      relaySource: '',
      hostSource: '',
      prompt: 'hi',
      systemAppend: '',
    });
    const parsed = JSON.parse(launch.stdinJson) as { args: string[] };
    expect(parsed.args).toContain('--no-session-persistence');
    expect(parsed.args).not.toContain('--session-id');
    expect(parsed.args).not.toContain('--resume');
  });

  it('disables unrequested local Codex MCP servers by default and enables them on demand', () => {
    const configNames = ['node_repl', 'matlab', 'solidworks'];
    expect(computeCodexDisabledMcpNames(configNames, [])).toEqual(['node_repl', 'matlab', 'solidworks']);
    expect(computeCodexDisabledMcpNames(configNames, ['matlab'])).toEqual(['node_repl', 'solidworks']);
    expect(computeCodexDisabledMcpNames(configNames, ['node_repl', 'matlab', 'solidworks'])).toEqual(['node_repl']);

    const req = {
      runId: 'r-mcp',
      workspaceId: 'ws-1',
      taskId: 't-1',
      provider: 'codex-local',
      model: 'gpt-6.1-terra',
      effort: 'low',
      permission: 'full-auto',
      sessionStrategy: 'resume',
      userMessage: 'hi',
      contextPack: { items: [], totalEstimatedTokens: 0 },
      requireStructuredHandoff: false,
    } as RunRequest;

    const args = buildCodexArgs(req, 'C:\\work', 'thr_prev', ['node_repl', 'matlab']);
    expect(args).toContain('mcp_servers.node_repl.enabled=false');
    expect(args).toContain('mcp_servers.matlab.enabled=false');
    expect(args).toContain('approval_policy="never"');
  });

  it('allows read-only myharness MCP tools for VPS Claude in plan mode while blocking write MCP tools', () => {
    const req = {
      runId: 'r-plan',
      workspaceId: 'ws-1',
      taskId: 't-1',
      provider: 'claude-vps',
      model: 'claude-opus-5-5',
      effort: 'high',
      permission: 'read-only',
      sessionStrategy: 'fresh',
      userMessage: 'review code',
      contextPack: { items: [], totalEstimatedTokens: 0 },
      requireStructuredHandoff: false,
    } as RunRequest;

    const launch = buildRemoteClaudeLaunch({
      profile: {
        id: 'p1',
        name: 'vps',
        host: '1.2.3.4',
        port: 22,
        username: 'root',
        authMethod: 'password',
        runAsUser: 'claudeweb',
        createdAt: new Date().toISOString(),
      },
      request: req,
      remotePort: 50000,
      token: 'tok',
      relaySource: 'print(1)',
      prompt: 'hi',
      systemAppend: 'sys',
    });

    const payload = JSON.parse(launch.stdinJson) as { args: string[] };
    expect(payload.args).toContain('bypassPermissions');
    expect(payload.args).not.toContain('plan');
    const disallowedIdx = payload.args.indexOf('--disallowedTools');
    expect(disallowedIdx).toBeGreaterThan(-1);
    const disallowedVal = payload.args[disallowedIdx + 1];
    expect(disallowedVal).toContain('mcp__myharness__workspace_write');
    expect(disallowedVal).toContain('mcp__myharness__workspace_edit');
    expect(disallowedVal).toContain('mcp__myharness__workspace_shell');
    expect(disallowedVal).not.toContain('workspace_read');
    expect(disallowedVal).not.toContain('workspace_search');
  });

  it('tracks true single-step contextTokens separately from multi-step cumulative result totals', () => {
    // Claude multi-step turn: two message_start steps (60k, then 72k) while final result sums 132k
    const claudeState = createClaudeStreamState();
    const claudeEvents: NormalizedEvent[] = [];
    normalizeClaudeEvent(
      {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { usage: { input_tokens: 5000, cache_creation_input_tokens: 5000, cache_read_input_tokens: 50000 } },
        },
      },
      'rc',
      claudeState,
      (e) => claudeEvents.push(e),
    );
    normalizeClaudeEvent(
      {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { usage: { input_tokens: 2000, cache_creation_input_tokens: 10000, cache_read_input_tokens: 60000 } },
        },
      },
      'rc',
      claudeState,
      (e) => claudeEvents.push(e),
    );
    normalizeClaudeEvent(
      {
        type: 'result',
        usage: { input_tokens: 7000, cache_creation_input_tokens: 15000, cache_read_input_tokens: 110000, output_tokens: 900 },
      },
      'rc',
      claudeState,
      (e) => claudeEvents.push(e),
    );
    expect(claudeState.contextTokens).toBe(72000);
    expect(claudeState.cachedTokens).toBe(110000);

    // Antigravity multi-step turn: step 1 (15k), step 3 (24k), while final result sums 39k
    const agyState = createGeminiStreamState();
    normalizeGeminiEvent(
      {
        event: 'step_update',
        step_update: {
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          usage: { input_tokens: 15000, cache_read_tokens: 0, output_tokens: 100 },
        },
      },
      'rg',
      agyState,
      () => {},
    );
    normalizeGeminiEvent(
      {
        event: 'step_update',
        step_update: {
          step_index: 3,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'done',
          usage: { input_tokens: 4000, cache_read_tokens: 20000, output_tokens: 120 },
        },
      },
      'rg',
      agyState,
      () => {},
    );
    normalizeGeminiEvent(
      {
        event: 'result',
        result: { status: 'SUCCESS', usage: { input_tokens: 19000, cache_read_tokens: 20000, output_tokens: 220 } },
      },
      'rg',
      agyState,
      () => {},
    );
    expect(agyState.contextTokens).toBe(24000);
  });

  it('builds Codex app-server sandbox/approval policies and parses live rate limits', () => {
    expect(buildCodexSandboxPolicy('read-only', 'C:\\proj')).toEqual({ type: 'readOnly', networkAccess: false });
    expect(buildCodexSandboxPolicy('guided', 'C:\\proj')).toEqual(
      process.platform === 'win32'
        ? { type: 'dangerFullAccess' }
        : {
            type: 'workspaceWrite',
            writableRoots: ['C:\\proj'],
            networkAccess: true,
          },
    );
    expect(buildCodexApprovalPolicy('guided')).toBe(process.platform === 'win32' ? 'never' : 'on-request');
    expect(buildCodexApprovalPolicy('full-auto')).toBe('never');

    const futureSec = Math.floor(Date.now() / 1000) + 3600;
    const quota = parseAppServerRateLimits({
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: futureSec },
      secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: futureSec + 86400 },
    });
    expect(quota?.fiveHourRemainingPct).toBe(88);
    expect(quota?.sevenDayRemainingPct).toBe(95);
    expect(quota?.source).toBe('live');

    const accountQuota = parseCodexAccountRateLimits({
      rateLimits: {
        primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: futureSec },
        secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: futureSec + 86400 },
      },
      rateLimitResetCredits: {
        availableCount: 1,
        credits: [
          {
            id: 'RateLimitResetCredit_test_1',
            resetType: 'codexRateLimits',
            status: 'available',
            grantedAt: futureSec - 3600,
            expiresAt: futureSec + 86400 * 30,
            title: 'Full reset (Weekly + 5 hr)',
            description: 'Free rate limit reset',
          },
        ],
      },
    });
    expect(accountQuota?.fiveHourRemainingPct).toBe(100);
    expect(accountQuota?.sevenDayRemainingPct).toBe(95);
    expect(accountQuota?.resetCreditsAvailable).toBe(1);
    expect(accountQuota?.resetCredits).toHaveLength(1);
    expect(accountQuota?.resetCredits?.[0]?.id).toBe('RateLimitResetCredit_test_1');
    expect(accountQuota?.resetCredits?.[0]?.title).toBe('Full reset (Weekly + 5 hr)');
  });

  it('captures MCP bridge status on Claude init and diagnoses common handshake failures', () => {
    const events: NormalizedEvent[] = [];
    const state = createClaudeStreamState();
    normalizeClaudeEvent(
      {
        type: 'system',
        subtype: 'init',
        session_id: 'cld_mcp_fail',
        mcp_servers: [{ name: 'myharness', status: 'failed' }],
      },
      'r-mcp',
      state,
      (e) => events.push(e),
    );
    expect(state.mcpBridgeStatus).toBe('failed');
    expect(events.some((e) => e.type === 'thinking.delta' && e.delta.includes('The Team 本地工作区 MCP 桥接握手未成功'))).toBe(true);

    expect(
      diagnoseVpsBridgeFailure({
        stderrLines: ['Warning: remote port forwarding failed for listen port 45123'],
      }),
    ).toContain('AllowTcpForwarding');

    expect(
      diagnoseVpsBridgeFailure({
        stderrLines: ['sh: 1: python3: not found'],
      }),
    ).toContain('python3');

    expect(
      diagnoseVpsBridgeFailure({
        stderrLines: [],
        mcpBridgeStatus: 'failed',
        bridgeStats: { connections: 0, authenticated: 0, authRejected: 0 },
      }),
    ).toContain('本机未收到来自 VPS 的有效桥接握手连接');

    expect(
      diagnoseVpsBridgeFailure({
        stderrLines: [],
        mcpBridgeStatus: 'connected',
        bridgeStats: { connections: 1, authenticated: 1, authRejected: 0 },
      }),
    ).toBeNull();
  });

  it('distinguishes persistent web-access browser MCP from ephemeral heavy MCP servers', () => {
    expect(hasEphemeralExternalMcps([])).toBe(false);
    expect(hasEphemeralExternalMcps(['web-access', 'browser-cdp', 'web-access_browser-cdp'])).toBe(false);
    expect(hasEphemeralExternalMcps(['web-access', 'matlab-mcp'])).toBe(true);
    expect(hasEphemeralExternalMcps(['solidworks'])).toBe(true);
  });

  it('auto-aborts Codex turn on 2 consecutive willRetry reconnects and resets counter on progress', () => {
    const client = new CodexAppServerClient();
    const events: NormalizedEvent[] = [];
    let resolvedResult: { exitCode: number; finalText: string } | null = null;

    const fakeHandler = {
      runId: 'r-stall',
      request: {} as RunRequest,
      ctx: { emit: (e: NormalizedEvent) => events.push(e) },
      finalText: '',
      streamedByItem: new Map<string, string>(),
      toolStartedAt: new Map<string, number>(),
      hadStructuredError: false,
      consecutiveRetries: 0,
      resolve: (res: { exitCode: number; finalText: string }) => {
        resolvedResult = res;
      },
      reject: () => {},
      settled: false,
    };

    const internal = client as unknown as {
      activeByThread: Map<string, typeof fakeHandler>;
      handleNotification: (method: string, params: Record<string, unknown>) => void;
    };
    internal.activeByThread.set('thr-1', fakeHandler);

    // 1st reconnect -> should wait & emit thinking notice, NOT settle
    internal.handleNotification('error', {
      threadId: 'thr-1',
      error: { message: 'Reconnecting... 2/5' },
      willRetry: true,
    });
    expect(resolvedResult).toBeNull();
    expect(fakeHandler.consecutiveRetries).toBe(1);

    // Forward progress (text delta) resets consecutive retry counter back to 0
    internal.handleNotification('item/agentMessage/delta', {
      threadId: 'thr-1',
      itemId: 'm1',
      delta: '已启动检索',
    });
    expect(fakeHandler.consecutiveRetries).toBe(0);

    // Next 1st reconnect after progress -> still allowed
    internal.handleNotification('error', {
      threadId: 'thr-1',
      error: { message: 'Reconnecting... 2/5' },
      willRetry: true,
    });
    expect(resolvedResult).toBeNull();
    expect(fakeHandler.consecutiveRetries).toBe(1);

    // 2nd consecutive reconnect with zero progress -> auto-abort with clear CODEX_RECONNECT_STALL error
    internal.handleNotification('error', {
      threadId: 'thr-1',
      error: { message: 'Reconnecting... 3/5' },
      willRetry: true,
    });
    expect(resolvedResult).not.toBeNull();
    expect(resolvedResult!.exitCode).toBe(1);
    expect(resolvedResult!.finalText).toBe('已启动检索');
    expect(events.some((e) => e.type === 'run.error' && e.code === 'CODEX_RECONNECT_STALL')).toBe(true);
    expect(internal.activeByThread.has('thr-1')).toBe(false);
  });

  it('never replaces the current user prompt with a stale fallback-resume message when initial VPS SSH connect drops', () => {
    const req = {
      runId: 'r-retry',
      workspaceId: 'ws-1',
      taskId: 't-1',
      provider: 'claude-vps',
      permission: 'full-auto',
      sessionStrategy: 'resume',
      userMessage: '不需要加入噪声，直接按射线穿网格区分 AMN 的视域与非视域列。',
      contextPack: { taskId: 't-1', items: [], totalEstimatedTokens: 0, renderedPromptPrefix: '' },
      requireStructuredHandoff: true,
    } as RunRequest;
    const renderedPrompt = `<user_request>\n${req.userMessage}\n</user_request>`;

    // Scenario 1: Attempt 1 dropped during initial SSH connect before host announced ctrlPort.
    // stateSessionId is pre-filled from previousSessionId, so fallback-resume MUST NOT trigger!
    const state = createClaudeStreamState('sess-prev-123');
    expect(state.hasTurnModelProgress).toBe(false);
    const planAfterInitDrop = buildVpsAttemptLaunchPlan({
      attempt: 2,
      hostPreviouslyLaunchedAndLost: false,
      hasTurnModelProgress: state.hasTurnModelProgress,
      stateSessionId: state.sessionId,
      previousSessionId: 'sess-prev-123',
      request: req,
      renderedPrompt,
    });
    expect(planAfterInitDrop.isFallbackResume).toBe(false);
    expect(planAfterInitDrop.attemptPrompt).toBe(renderedPrompt);
    expect(planAfterInitDrop.attemptPrevSession).toBe('sess-prev-123');

    // Scenario 2: Even after system.init arrived, no model/tool progress yet -> still send original prompt!
    normalizeClaudeEvent({ type: 'system', subtype: 'init', session_id: 'sess-prev-123' }, 'r-retry', state, () => {});
    expect(state.hasTurnModelProgress).toBe(false);
    const planBeforeModelProgress = buildVpsAttemptLaunchPlan({
      attempt: 2,
      hostPreviouslyLaunchedAndLost: true,
      hasTurnModelProgress: state.hasTurnModelProgress,
      stateSessionId: state.sessionId,
      previousSessionId: 'sess-prev-123',
      request: req,
      renderedPrompt,
    });
    expect(planBeforeModelProgress.isFallbackResume).toBe(false);
    expect(planBeforeModelProgress.attemptPrompt).toBe(renderedPrompt);

    // Scenario 3: Model actually started responding on THIS turn, then remote host vanished ->
    // fallback-resume triggers AND explicitly embeds <current_user_message> so Claude never answers the prior turn!
    normalizeClaudeEvent(
      { type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 100 } } } },
      'r-retry',
      state,
      () => {},
    );
    expect(state.hasTurnModelProgress).toBe(true);
    const planAfterMidTurnCrash = buildVpsAttemptLaunchPlan({
      attempt: 2,
      hostPreviouslyLaunchedAndLost: true,
      hasTurnModelProgress: state.hasTurnModelProgress,
      stateSessionId: state.sessionId,
      previousSessionId: 'sess-prev-123',
      request: req,
      renderedPrompt,
    });
    expect(planAfterMidTurnCrash.isFallbackResume).toBe(true);
    expect(planAfterMidTurnCrash.attemptPrompt).toContain('<current_user_message>');
    expect(planAfterMidTurnCrash.attemptPrompt).toContain(req.userMessage);
    expect(planAfterMidTurnCrash.attemptPrevSession).toBe('sess-prev-123');
  });

  it('builds agy CLI args for Gemini Helium and normalizes gemini-4-helium alias', () => {
    const baseReq = {
      runId: 'r-helium',
      workspaceId: 'ws-1',
      taskId: 't-1',
      provider: 'gemini-local',
      permission: 'full-auto',
      sessionStrategy: 'fresh',
      userMessage: 'hi',
      contextPack: { taskId: 't-1', items: [], totalEstimatedTokens: 0, renderedPromptPrefix: '' },
      requireStructuredHandoff: false,
    } as RunRequest;

    const highArgs = buildAgyArgs({ ...baseReq, model: 'gemini-helium', effort: 'high' });
    expect(highArgs).toContain('gemini-helium-high');
    expect(highArgs).toContain('--effort');
    expect(highArgs[highArgs.indexOf('--effort') + 1]).toBe('high');

    const lowArgs = buildAgyArgs({ ...baseReq, model: 'gemini-helium', effort: 'low' });
    expect(lowArgs).toContain('gemini-helium-low');

    // max clamps to xhigh for agy
    const xhighArgs = buildAgyArgs({ ...baseReq, model: 'gemini-helium', effort: 'max' });
    expect(xhighArgs).toContain('gemini-helium-xhigh');

    // Legacy / guessed alias `gemini-4-helium` normalizes cleanly to `gemini-helium-<effort>`
    const aliasArgs = buildAgyArgs({ ...baseReq, model: 'gemini-4-helium', effort: 'medium' });
    expect(aliasArgs).toContain('gemini-helium-medium');
  });
});
