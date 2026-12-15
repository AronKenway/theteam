import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import type {
  ConsumeResetCreditOutcome,
  NormalizedEvent,
  ProviderQuota,
  QuotaResetCredit,
  RunRequest,
} from '@theteam/shared';
import { buildEnrichedCliEnv, killProcessTree, resolveCliBinary } from '../process-utils.js';
import { separatorBeforeNewTextSegment } from './text-segment.js';
import type { RunExecutionContext, WorkerRunResult } from './types.js';

interface RpcPending {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

interface ActiveTurnHandler {
  runId: string;
  request: RunRequest;
  ctx: RunExecutionContext;
  turnId?: string;
  finalText: string;
  streamedByItem: Map<string, string>;
  toolStartedAt: Map<string, number>;
  lastTextItemId?: string;
  needParagraphBreak?: boolean;
  hadStructuredError: boolean;
  consecutiveRetries: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  contextTokens?: number;
  resolve: (res: WorkerRunResult) => void;
  reject: (err: Error) => void;
  settled: boolean;
}

function windowRemaining(win?: { usedPercent?: number; resetsAt?: number } | null): number | undefined {
  if (!win || typeof win.usedPercent !== 'number') return undefined;
  if (typeof win.resetsAt === 'number' && win.resetsAt * 1000 <= Date.now()) return 100;
  return Math.max(0, Math.min(100, Math.round(100 - win.usedPercent)));
}

export function buildCodexSandboxPolicy(
  permission: RunRequest['permission'],
  workspaceRoot: string,
  extraRoots: string[] = [],
) {
  if (permission === 'read-only') {
    return { type: 'readOnly' as const, networkAccess: false };
  }
  // On Windows, Codex Desktop App uses `dangerFullAccess` because `workspaceWrite` triggers
  // `codex-windows-sandbox-service` ACL crawling across the workspace (including node_modules),
  // which stalls turns for 10-60s+. Guided mode still gates actions via `approvalPolicy: 'on-request'`.
  if (process.platform === 'win32') {
    return { type: 'dangerFullAccess' as const };
  }
  return {
    type: 'workspaceWrite' as const,
    writableRoots: [workspaceRoot, ...extraRoots.filter((d) => d?.trim())],
    networkAccess: true,
  };
}

export function buildCodexApprovalPolicy(permission: RunRequest['permission']): 'never' | 'on-request' {
  // Codex Desktop App on Windows always uses `never` with app-server because `on-request`
  // stalls headless `turn/start` initialization in codex-cli 0.172.0; read-only safety is
  // enforced via `sandboxPolicy: { type: 'readOnly' }`.
  if (process.platform === 'win32') return 'never';
  return permission === 'guided' ? 'on-request' : 'never';
}

export function parseAppServerRateLimits(rateLimits: Record<string, unknown>): ProviderQuota | null {
  const primary = rateLimits.primary as { usedPercent?: number; windowDurationMins?: number; resetsAt?: number } | undefined;
  const secondary = rateLimits.secondary as { usedPercent?: number; windowDurationMins?: number; resetsAt?: number } | undefined;
  if (!primary && !secondary) return null;

  const fiveH =
    primary?.windowDurationMins === 300
      ? primary
      : secondary?.windowDurationMins === 300
        ? secondary
        : primary;
  const sevenD =
    secondary?.windowDurationMins === 10080
      ? secondary
      : primary?.windowDurationMins === 10080
        ? primary
        : secondary;

  const fiveRem = windowRemaining(fiveH);
  const sevenRem = windowRemaining(sevenD);
  if (fiveRem === undefined && sevenRem === undefined) return null;

  return {
    provider: 'codex-local',
    remainingPct: fiveRem ?? sevenRem ?? null,
    fiveHourRemainingPct: fiveRem,
    fiveHourResetsAt: typeof fiveH?.resetsAt === 'number' ? fiveH.resetsAt : undefined,
    sevenDayRemainingPct: sevenRem,
    sevenDayResetsAt: typeof sevenD?.resetsAt === 'number' ? sevenD.resetsAt : undefined,
    source: 'live',
    updatedAt: new Date().toISOString(),
  };
}

export function parseCodexAccountRateLimits(payload: Record<string, unknown>): ProviderQuota | null {
  const rl = (
    payload.rateLimits && typeof payload.rateLimits === 'object' ? payload.rateLimits : payload
  ) as Record<string, unknown>;
  const base = parseAppServerRateLimits(rl);

  const rawReset = payload.rateLimitResetCredits as
    | {
        availableCount?: unknown;
        credits?: unknown;
      }
    | null
    | undefined;

  let resetCredits: QuotaResetCredit[] | undefined;
  let resetCreditsAvailable: number | undefined;

  if (rawReset && typeof rawReset === 'object') {
    if (Array.isArray(rawReset.credits)) {
      resetCredits = rawReset.credits
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          id: String(item.id ?? ''),
          resetType: String(item.resetType ?? 'codexRateLimits'),
          status: String(item.status ?? 'available'),
          grantedAt: typeof item.grantedAt === 'number' ? item.grantedAt : undefined,
          expiresAt: typeof item.expiresAt === 'number' ? item.expiresAt : undefined,
          redeemedAt: typeof item.redeemedAt === 'number' ? item.redeemedAt : undefined,
          title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : undefined,
          description:
            typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined,
        }))
        .filter((c) => Boolean(c.id));
    }
    if (typeof rawReset.availableCount === 'number' && Number.isFinite(rawReset.availableCount)) {
      resetCreditsAvailable = Math.max(0, Math.floor(rawReset.availableCount));
    } else if (resetCredits) {
      resetCreditsAvailable = resetCredits.filter((c) => c.status === 'available').length;
    }
  }

  if (!base) {
    if (resetCreditsAvailable === undefined) return null;
    return {
      provider: 'codex-local',
      remainingPct: null,
      resetCreditsAvailable,
      resetCredits: resetCredits ?? [],
      source: 'live',
      updatedAt: new Date().toISOString(),
    };
  }

  if (resetCreditsAvailable !== undefined || resetCredits !== undefined) {
    base.resetCreditsAvailable = resetCreditsAvailable ?? 0;
    base.resetCredits = resetCredits ?? [];
  }
  return base;
}

/**
 * Persistent warm `codex app-server --stdio` JSON-RPC 2.0 client (the exact engine powering
 * Codex Desktop App & VS Code extension):
 * - Keeps the CLI process, loaded threads, and OpenAI WebSocket hot across turns (zero cold-start
 *   overhead & high KV-cache hit rate).
 * - Streams live reasoning deltas (`item/reasoning/*`) and live text deltas (`item/agentMessage/delta`).
 * - Applies per-turn `sandboxPolicy` & `approvalPolicy` dynamically (including native Guided approvals).
 * - Uses `turn/interrupt` for clean instant aborts without terminating the warm daemon.
 */
const PERSISTENT_BROWSER_MCP_RE = /^(?:web[-_]?access|browser[-_]?cdp|web[-_]?access[_-]browser[-_]?cdp)$/i;
const EPHEMERAL_MCP_IDLE_RECYCLE_MS = 15_000;
/** Auto-abort a Codex turn after N consecutive `willRetry` reconnects with zero forward progress in between. */
export const CODEX_MAX_CONSECUTIVE_RETRIES = 2;

export function hasEphemeralExternalMcps(enabledMcpNames?: string[]): boolean {
  if (!enabledMcpNames || enabledMcpNames.length === 0) return false;
  return enabledMcpNames.some((name) => {
    const clean = name.trim();
    return Boolean(clean) && !PERSISTENT_BROWSER_MCP_RE.test(clean);
  });
}

export class CodexAppServerClient {
  private child: ChildProcess | null = null;
  private initializedPromise: Promise<void> | null = null;
  private mcpSignature = '';
  private nextId = 1;
  private stdoutBuf = '';
  private readonly pending = new Map<number, RpcPending>();
  private readonly activeByThread = new Map<string, ActiveTurnHandler>();
  private readonly loadedThreads = new Set<string>();
  private readonly lastThreadTotals = new Map<
    string,
    { inputTokens: number; outputTokens: number; cachedInputTokens: number }
  >();
  private lastResetCredits?: { availableCount: number; credits: QuotaResetCredit[] };
  private lastAccountQuota: ProviderQuota | null = null;
  private lastRateLimitsReadAt = 0;
  private hasEphemeralExternalMcpsLoaded = false;
  private ephemeralRecycleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    process.once('exit', () => this.dispose());
  }

  private clearEphemeralRecycleTimer(): void {
    if (this.ephemeralRecycleTimer) {
      clearTimeout(this.ephemeralRecycleTimer);
      this.ephemeralRecycleTimer = null;
    }
  }

  private scheduleEphemeralRecycleIfIdle(): void {
    this.clearEphemeralRecycleTimer();
    if (!this.hasEphemeralExternalMcpsLoaded || this.activeByThread.size > 0 || !this.child) {
      return;
    }
    this.ephemeralRecycleTimer = setTimeout(() => {
      this.ephemeralRecycleTimer = null;
      if (this.activeByThread.size === 0 && this.hasEphemeralExternalMcpsLoaded) {
        this.dispose();
      }
    }, EPHEMERAL_MCP_IDLE_RECYCLE_MS);
    this.ephemeralRecycleTimer.unref?.();
  }

  dispose(): void {
    this.clearEphemeralRecycleTimer();
    this.hasEphemeralExternalMcpsLoaded = false;
    if (this.child) {
      killProcessTree(this.child);
      this.child = null;
    }
    this.initializedPromise = null;
    this.loadedThreads.clear();
    for (const p of this.pending.values()) {
      p.reject(new Error('Codex app-server disposed'));
    }
    this.pending.clear();
    for (const active of this.activeByThread.values()) {
      if (!active.settled) {
        active.settled = true;
        active.reject(new Error('Codex app-server disposed'));
      }
    }
    this.activeByThread.clear();
  }

  private async ensureReady(disabledMcpNames: string[], cwd: string): Promise<void> {
    const sig = [...disabledMcpNames].sort().join(',');
    // Recycle warm server cleanly if MCP toggle changed and no turn is in flight
    if (this.child && sig !== this.mcpSignature && this.activeByThread.size === 0) {
      this.dispose();
    }

    if (this.child && this.initializedPromise) {
      await this.initializedPromise;
      return;
    }

    this.mcpSignature = sig;
    this.loadedThreads.clear();
    this.stdoutBuf = '';

    const featureArgs = ['-c', 'features.multi_agent_v2=true'];
    const disableArgs: string[] = [...featureArgs];
    for (const name of disabledMcpNames) {
      if (/^[A-Za-z0-9_-]+$/.test(name)) {
        disableArgs.push('-c', `mcp_servers.${name}.enabled=false`);
      }
    }

    const isWin = process.platform === 'win32';
    const resolvedCodex = resolveCliBinary('codex');
    const env = buildEnrichedCliEnv(resolvedCodex);
    const lowerCodex = resolvedCodex.toLowerCase();
    const isBatchShim =
      isWin &&
      (lowerCodex.endsWith('.cmd') ||
        lowerCodex.endsWith('.bat') ||
        (!lowerCodex.endsWith('.exe') && !resolvedCodex.includes('\\') && !resolvedCodex.includes('/')));

    const child = isBatchShim
      ? spawn(
          'cmd.exe',
          [
            '/d',
            '/s',
            '/c',
            lowerCodex.endsWith('.cmd') || lowerCodex.endsWith('.bat') ? resolvedCodex : `${resolvedCodex}.cmd`,
            'app-server',
            '--stdio',
            ...disableArgs,
          ],
          {
            cwd,
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          },
        )
      : spawn(resolvedCodex, ['app-server', '--stdio', ...disableArgs], {
          cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });

    this.child = child;
    child.stdout?.on('data', (chunk: Buffer) => this.handleStdout(chunk));
    child.stderr?.on('data', () => {
      // Drain stderr so pipe never blocks
    });

    const onProcessGone = (reason: string) => {
      if (this.child !== child) return;
      this.child = null;
      this.initializedPromise = null;
      this.loadedThreads.clear();
      const err = new Error(reason);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      for (const active of this.activeByThread.values()) {
        if (!active.settled) {
          active.settled = true;
          active.reject(err);
        }
      }
      this.activeByThread.clear();
    };

    child.on('error', (err) => onProcessGone(`Codex app-server error: ${err.message}`));
    child.on('close', (code) => onProcessGone(`Codex app-server exited (code ${code ?? 1})`));

    this.initializedPromise = (async () => {
      await this.request('initialize', {
        clientInfo: { name: 'theteam', version: '0.1.0' },
      });
      this.notify('initialized', {});
    })();

    try {
      await this.initializedPromise;
    } catch (err) {
      this.dispose();
      throw err;
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new Error('Codex app-server stdin not writable'));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Codex app-server RPC timeout: ${method}`));
        }
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.child!.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  private respondToServer(id: string | number, result: unknown): void {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  }

  private handleStdout(chunk: Buffer): void {
    this.stdoutBuf += chunk.toString('utf8');
    const lines = this.stdoutBuf.split(/\r?\n/);
    this.stdoutBuf = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || !line.startsWith('{')) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      // 1. Response to one of our client RPC requests
      if (msg.id !== undefined && msg.method === undefined && typeof msg.id === 'number') {
        const pending = this.pending.get(msg.id);
        if (pending) {
          this.pending.delete(msg.id);
          if (msg.error) {
            const errObj = msg.error as { message?: string };
            pending.reject(new Error(errObj.message || JSON.stringify(msg.error)));
          } else {
            pending.resolve(msg.result);
          }
        }
        continue;
      }

      // 2. Server-initiated RPC request (e.g. approval request)
      if (msg.id !== undefined && typeof msg.method === 'string') {
        void this.handleServerRequest(
          msg.id as string | number,
          msg.method,
          (msg.params ?? {}) as Record<string, unknown>,
        );
        continue;
      }

      // 3. Server notification
      if (typeof msg.method === 'string') {
        this.handleNotification(msg.method, (msg.params ?? {}) as Record<string, unknown>);
      }
    }
  }

  private async handleServerRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const threadId = typeof params.threadId === 'string' ? params.threadId : '';
    const active = threadId ? this.activeByThread.get(threadId) : undefined;

    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      if (!active || active.request.permission === 'read-only') {
        this.respondToServer(id, { decision: 'decline' });
        return;
      }
      if (active.request.permission === 'full-auto') {
        this.respondToServer(id, { decision: 'accept' });
        return;
      }
      const toolName = method === 'item/commandExecution/requestApproval' ? 'codex_shell' : 'codex_file_change';
      const summary =
        typeof params.command === 'string'
          ? params.command
          : typeof params.reason === 'string'
            ? params.reason
            : JSON.stringify(params).slice(0, 240);
      try {
        const decision = await active.ctx.requestApproval({
          runId: active.runId,
          provider: 'codex-local',
          toolName,
          riskLevel: toolName === 'codex_shell' ? 'high' : 'medium',
          summary,
          payload: params,
        });
        const mapped =
          decision === 'allow-run' ? 'acceptForSession' : decision === 'allow-once' ? 'accept' : 'decline';
        this.respondToServer(id, { decision: mapped });
      } catch {
        this.respondToServer(id, { decision: 'decline' });
      }
      return;
    }

    if (method === 'item/tool/requestUserInput') {
      if (!active || !active.ctx.askUserQuestion) {
        this.respondToServer(id, { answers: {} });
        return;
      }
      const rawQs = Array.isArray(params.questions) ? params.questions : [];
      const mappedIds: string[] = [];
      const items: Array<{ question: string; options: string[]; isMultiSelect?: boolean }> = [];
      for (const rawQ of rawQs.slice(0, 4)) {
        if (!rawQ || typeof rawQ !== 'object') continue;
        const rec = rawQ as Record<string, unknown>;
        const qId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `q${items.length + 1}`;
        const qText = typeof rec.question === 'string' ? rec.question.trim() : '';
        const rawOpts = Array.isArray(rec.options) ? rec.options : [];
        const opts = rawOpts
          .map((o) => {
            if (typeof o === 'string') return o.trim();
            if (o && typeof o === 'object') {
              const label = String((o as Record<string, unknown>).label ?? '').trim();
              const desc = String((o as Record<string, unknown>).description ?? '').trim();
              return desc && !label.includes(desc) ? `${label} — ${desc}` : label;
            }
            return '';
          })
          .filter((o) => Boolean(o) && !/^(其他|其它|other)$/i.test(o))
          .slice(0, 6);
        if (!qText || opts.length < 2) continue;
        mappedIds.push(qId);
        items.push({ question: qText, options: opts, isMultiSelect: false });
      }
      if (items.length === 0) {
        this.respondToServer(id, { answers: {} });
        return;
      }
      try {
        const res = await active.ctx.askUserQuestion({
          runId: active.runId,
          provider: 'codex-local',
          title: 'Codex 确认选择',
          questions: items,
        });
        if (res.cancelled) {
          this.respondToServer(id, { answers: {} });
          return;
        }
        const answersObj: Record<string, { answers: string[] }> = {};
        for (const ans of res.answers) {
          const targetId = mappedIds[ans.questionIndex];
          if (!targetId) continue;
          const vals = [...ans.selectedOptions];
          if (ans.otherText?.trim()) vals.push(ans.otherText.trim());
          answersObj[targetId] = { answers: vals };
        }
        this.respondToServer(id, { answers: answersObj });
      } catch {
        this.respondToServer(id, { answers: {} });
      }
      return;
    }

    // Default safe response for any other interactive server request in headless mode
    this.respondToServer(id, { decision: 'decline' });
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    const now = Date.now();

    if (method === 'account/rateLimits/updated') {
      const rl = (params.rateLimits ?? {}) as Record<string, unknown>;
      const quota = parseAppServerRateLimits(rl);
      if (quota) {
        if (this.lastResetCredits) {
          quota.resetCreditsAvailable = this.lastResetCredits.availableCount;
          quota.resetCredits = this.lastResetCredits.credits;
        }
        this.lastAccountQuota = quota;
        for (const active of this.activeByThread.values()) {
          active.ctx.emit({ type: 'quota.updated', runId: active.runId, quota, ts: now });
        }
      }
      return;
    }

    const threadId = typeof params.threadId === 'string' ? params.threadId : '';
    const active = threadId ? this.activeByThread.get(threadId) : undefined;
    if (!active || active.settled) return;

    const emit: (ev: NormalizedEvent) => void = active.ctx.emit;

    if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const itemId = String(params.itemId ?? 'msg');
      if (delta) {
        active.consecutiveRetries = 0;
        const isNewSegment =
          active.needParagraphBreak === true ||
          (active.lastTextItemId !== undefined && active.lastTextItemId !== itemId);
        const sep = isNewSegment ? separatorBeforeNewTextSegment(active.finalText, delta) : '';
        const chunk = `${sep}${delta}`;
        active.streamedByItem.set(itemId, (active.streamedByItem.get(itemId) ?? '') + delta);
        active.lastTextItemId = itemId;
        active.needParagraphBreak = false;
        active.finalText += chunk;
        emit({ type: 'text.delta', runId: active.runId, delta: chunk, ts: now });
      }
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (delta) {
        if (active.finalText.length > 0) {
          active.needParagraphBreak = true;
        }
        emit({ type: 'thinking.delta', runId: active.runId, delta, ts: now });
      }
      return;
    }

    if (method === 'item/reasoning/summaryPartAdded') {
      emit({ type: 'thinking.delta', runId: active.runId, delta: '\n', ts: now });
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      active.consecutiveRetries = 0;
      const item = (params.item ?? {}) as Record<string, unknown>;
      const itemId = String(item.id ?? `item-${now}`);
      const itemType = String(item.type ?? '');

      if (method === 'item/completed' && itemType === 'agentMessage') {
        const fullText = typeof item.text === 'string' ? item.text : '';
        if (fullText) {
          const prev = active.streamedByItem.get(itemId) ?? '';
          const tail = fullText.startsWith(prev) ? fullText.slice(prev.length) : prev ? '' : fullText;
          if (tail) {
            const isNewSegment =
              active.needParagraphBreak === true ||
              (active.lastTextItemId !== undefined && active.lastTextItemId !== itemId);
            const sep = isNewSegment ? separatorBeforeNewTextSegment(active.finalText, tail) : '';
            const chunk = `${sep}${tail}`;
            active.streamedByItem.set(itemId, fullText);
            active.lastTextItemId = itemId;
            active.needParagraphBreak = false;
            active.finalText += chunk;
            emit({ type: 'text.delta', runId: active.runId, delta: chunk, ts: now });
          }
        }
        return;
      }

      const isCollabSubagent =
        itemType === 'collabAgentToolCall' ||
        itemType === 'collab_agent_tool_call' ||
        itemType === 'subagentToolCall' ||
        itemType === 'spawnAgent';

      if (
        itemType === 'commandExecution' ||
        itemType === 'fileChange' ||
        itemType === 'mcpToolCall' ||
        itemType === 'webSearch' ||
        isCollabSubagent
      ) {
        if (method === 'item/started' && active.finalText.length > 0) {
          active.needParagraphBreak = true;
        }
        const toolName =
          itemType === 'commandExecution'
            ? 'shell'
            : itemType === 'mcpToolCall'
              ? String(item.tool ?? item.server ?? 'mcp_tool')
              : itemType === 'fileChange'
                ? 'file_change'
                : isCollabSubagent
                  ? String(item.tool ?? 'spawn_agent')
                  : 'web_search';

        if (method === 'item/started') {
          active.toolStartedAt.set(itemId, now);
          const inputSummary =
            typeof item.command === 'string'
              ? item.command
              : typeof item.query === 'string'
                ? item.query
                : typeof item.prompt === 'string'
                  ? JSON.stringify({ prompt: item.prompt.slice(0, 180) })
                  : JSON.stringify(item.arguments ?? item.changes ?? item.agentsStates ?? '').slice(0, 240);
          emit({
            type: 'tool.started',
            runId: active.runId,
            callId: itemId,
            toolName,
            inputSummary,
            ts: now,
          });
        } else {
          const started = active.toolStartedAt.get(itemId) ?? now;
          const ok = item.status !== 'failed' && (item.exitCode === undefined || item.exitCode === 0);
          const out =
            typeof item.aggregatedOutput === 'string'
              ? item.aggregatedOutput
              : JSON.stringify(item.result ?? item.agentsStates ?? item.changes ?? item.error ?? '').slice(0, 400);
          emit({
            type: 'tool.finished',
            runId: active.runId,
            callId: itemId,
            ok,
            outputSummary: out.slice(0, 500),
            durationMs:
              typeof item.durationMs === 'number' ? item.durationMs : Math.max(0, now - started),
            ts: now,
          });
        }
      }
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      const tu = (params.tokenUsage ?? {}) as {
        last?: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number };
        total?: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number };
      };
      const last = tu.last;
      const total = tu.total;
      if (last?.inputTokens && last.inputTokens > 0) {
        active.contextTokens = last.inputTokens;
      }
      if (total && typeof total.inputTokens === 'number') {
        const baseline = this.lastThreadTotals.get(threadId);
        const totIn = total.inputTokens;
        const totOut = typeof total.outputTokens === 'number' ? total.outputTokens : 0;
        const totCached = typeof total.cachedInputTokens === 'number' ? total.cachedInputTokens : 0;

        if (baseline && totIn > baseline.inputTokens) {
          active.inputTokens = totIn - baseline.inputTokens;
          active.outputTokens = Math.max(0, totOut - baseline.outputTokens);
          active.cachedTokens = Math.max(0, totCached - baseline.cachedInputTokens);
        } else if (!baseline) {
          active.inputTokens = totIn;
          active.outputTokens = totOut;
          active.cachedTokens = totCached;
        }
        // Track latest cumulative total for the next turn's baseline once this turn completes
        (active as ActiveTurnHandler & { latestTotal?: { inputTokens: number; outputTokens: number; cachedInputTokens: number } }).latestTotal = {
          inputTokens: totIn,
          outputTokens: totOut,
          cachedInputTokens: totCached,
        };
      }
      if (active.inputTokens !== undefined || active.contextTokens !== undefined) {
        emit({
          type: 'usage.updated',
          runId: active.runId,
          inputTokens: active.inputTokens,
          outputTokens: active.outputTokens,
          cachedTokens: active.cachedTokens,
          contextTokens: active.contextTokens,
          ts: now,
        });
      }
      return;
    }

    if (method === 'error') {
      const errObj = (params.error ?? {}) as { message?: string };
      const message = String(errObj.message ?? 'Codex app-server error');
      const willRetry = Boolean(params.willRetry);
      if (willRetry) {
        active.consecutiveRetries += 1;
        const capacityHint = /at capacity/i.test(message)
          ? '（OpenAI 该模型当前算力满载，如等待过久可点「停止」并切换其他 Codex 模型）'
          : '';
        emit({
          type: 'thinking.delta',
          runId: active.runId,
          delta: `[Codex 服务端重连中] ${message}${capacityHint}\n`,
          ts: now,
        });

        if (active.consecutiveRetries >= CODEX_MAX_CONSECUTIVE_RETRIES) {
          const stallMsg =
            `Codex 连续触发 ${active.consecutiveRetries} 次服务端重连仍无进展（最后状态：${message}），已自动中断以避免无限卡死。` +
            '常见原因：1) 推理档位过高导致单步静默思考超过代理/网关空闲超时（约 6 分钟）；2) OpenAI 节点临时波动或满载。' +
            '建议将 Codex 调至 Medium / Low 档位后重试，或改由 Claude / Gemini 接手。';
          active.hadStructuredError = true;
          emit({
            type: 'run.error',
            runId: active.runId,
            code: 'CODEX_RECONNECT_STALL',
            message: stallMsg,
            recoverable: true,
            ts: now,
          });
          if (active.turnId) {
            void this.request('turn/interrupt', { threadId, turnId: active.turnId }, 3000).catch(() => {});
          }
          active.settled = true;
          this.activeByThread.delete(threadId);
          this.loadedThreads.delete(threadId);
          if (this.activeByThread.size === 0) {
            this.dispose();
          }
          active.resolve({
            sessionId: threadId,
            finalText: active.finalText,
            exitCode: 1,
            inputTokens: active.inputTokens,
            outputTokens: active.outputTokens,
            cachedTokens: active.cachedTokens,
            contextTokens: active.contextTokens ?? active.inputTokens,
          });
        }
      } else {
        active.hadStructuredError = true;
        emit({ type: 'run.error', runId: active.runId, code: 'CODEX_ERROR', message, recoverable: true, ts: now });
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = (params.turn ?? {}) as { status?: string; error?: { message?: string } | null };
      const status = String(turn.status ?? 'completed');
      if (status === 'failed' && turn.error?.message && !active.hadStructuredError) {
        active.hadStructuredError = true;
        emit({
          type: 'run.error',
          runId: active.runId,
          code: 'CODEX_TURN_FAILED',
          message: String(turn.error.message),
          recoverable: true,
          ts: now,
        });
      }
      const latestTotal = (
        active as ActiveTurnHandler & {
          latestTotal?: { inputTokens: number; outputTokens: number; cachedInputTokens: number };
        }
      ).latestTotal;
      if (latestTotal) {
        this.lastThreadTotals.set(threadId, latestTotal);
      }
      active.settled = true;
      this.activeByThread.delete(threadId);
      this.scheduleEphemeralRecycleIfIdle();
      const exitCode = status === 'completed' ? 0 : status === 'interrupted' ? 130 : 1;
      active.resolve({
        sessionId: threadId,
        finalText: active.finalText,
        exitCode,
        inputTokens: active.inputTokens,
        outputTokens: active.outputTokens,
        cachedTokens: active.cachedTokens,
        contextTokens: active.contextTokens ?? active.inputTokens,
      });
    }
  }

  async runTurn(
    request: RunRequest,
    ctx: RunExecutionContext,
    disabledMcpNames: string[],
  ): Promise<WorkerRunResult> {
    this.clearEphemeralRecycleTimer();
    if (hasEphemeralExternalMcps(ctx.enabledMcpNames)) {
      this.hasEphemeralExternalMcpsLoaded = true;
    }
    await this.ensureReady(disabledMcpNames, ctx.workspace.rootPath);
    if (ctx.abortSignal.aborted) {
      return { sessionId: ctx.previousSessionId, finalText: '', exitCode: 130 };
    }

    const model = request.model?.trim() || undefined;
    const effort = request.effort || undefined;
    const sandbox =
      request.permission === 'read-only'
        ? 'read-only'
        : process.platform === 'win32'
          ? 'danger-full-access'
          : 'workspace-write';
    const approvalPolicy = buildCodexApprovalPolicy(request.permission);
    const sandboxPolicy = buildCodexSandboxPolicy(
      request.permission,
      ctx.workspace.rootPath,
      ctx.workspace.extraRootPaths ?? [],
    );

    // 1. Obtain or reuse warm threadId
    let threadId: string | undefined;
    const wantResume = request.sessionStrategy === 'resume' && Boolean(ctx.previousSessionId);

    if (wantResume && ctx.previousSessionId) {
      if (this.loadedThreads.has(ctx.previousSessionId)) {
        threadId = ctx.previousSessionId;
      } else {
        try {
          const resumed = (await this.request('thread/resume', {
            threadId: ctx.previousSessionId,
            cwd: ctx.workspace.rootPath,
            ...(model ? { model } : {}),
            approvalPolicy,
            sandbox,
          })) as { thread?: { id?: string }; threadId?: string };
          threadId = resumed?.thread?.id || resumed?.threadId || ctx.previousSessionId;
          this.loadedThreads.add(threadId);
        } catch {
          // Session may be expired or corrupted; transparently start a clean thread
          threadId = undefined;
        }
      }
    }

    if (!threadId) {
      const started = (await this.request('thread/start', {
        cwd: ctx.workspace.rootPath,
        ...(model ? { model } : {}),
        approvalPolicy,
        sandbox,
      })) as { thread?: { id?: string }; threadId?: string };
      threadId = started?.thread?.id || started?.threadId;
      if (!threadId) throw new Error('Codex app-server did not return a threadId');
      this.loadedThreads.add(threadId);
    }

    ctx.emit({
      type: 'run.started',
      runId: request.runId,
      provider: 'codex-local',
      sessionId: threadId,
      ts: Date.now(),
    });

    // 2. Build multimodal input (text + localImage attachments)
    const input: Array<Record<string, unknown>> = [{ type: 'text', text: ctx.renderedPrompt }];
    for (const att of request.attachments ?? []) {
      if (att.isImage && att.localPath) {
        input.push({ type: 'localImage', path: att.localPath });
      }
    }

    // 3. Register turn listener BEFORE calling turn/start so no early deltas are lost
    return await new Promise<WorkerRunResult>((resolve, reject) => {
      const handler: ActiveTurnHandler = {
        runId: request.runId,
        request,
        ctx,
        finalText: '',
        streamedByItem: new Map(),
        toolStartedAt: new Map(),
        hadStructuredError: false,
        consecutiveRetries: 0,
        resolve,
        reject,
        settled: false,
      };
      this.activeByThread.set(threadId!, handler);

      const onAbort = () => {
        if (handler.settled) return;
        if (handler.turnId) {
          void this.request('turn/interrupt', { threadId: threadId!, turnId: handler.turnId }, 5000).catch(() => {});
        }
        // Fallback settle if server doesn't send turn/completed promptly after interrupt
        setTimeout(() => {
          if (!handler.settled) {
            handler.settled = true;
            this.activeByThread.delete(threadId!);
            this.loadedThreads.delete(threadId!);
            // If no other turns are active on this app-server, recycle it so a stuck/reconnecting
            // turn cannot keep running or holding resources in the background
            if (this.activeByThread.size === 0) {
              this.dispose();
            }
            resolve({
              sessionId: threadId,
              finalText: handler.finalText,
              exitCode: 130,
              inputTokens: handler.inputTokens,
              outputTokens: handler.outputTokens,
              cachedTokens: handler.cachedTokens,
              contextTokens: handler.contextTokens,
            });
          }
        }, 2500);
      };
      ctx.abortSignal.addEventListener('abort', onAbort, { once: true });
      if (ctx.abortSignal.aborted) {
        onAbort();
        return;
      }

      const cleanupAbort = () => ctx.abortSignal.removeEventListener('abort', onAbort);
      const origResolve = handler.resolve;
      const origReject = handler.reject;
      handler.resolve = (res) => {
        cleanupAbort();
        origResolve(res);
      };
      handler.reject = (err) => {
        cleanupAbort();
        origReject(err);
      };

      void this.request(
        'turn/start',
        {
          threadId: threadId!,
          input,
          cwd: ctx.workspace.rootPath,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          approvalPolicy,
          sandboxPolicy,
        },
        30_000,
      )
        .then((res) => {
          const turnObj = (res as { turn?: { id?: string } })?.turn;
          if (turnObj?.id) handler.turnId = turnObj.id;
        })
        .catch((err) => {
          if (!handler.settled) {
            handler.settled = true;
            this.activeByThread.delete(threadId!);
            handler.reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
    });
  }

  async readAccountRateLimits(
    disabledMcpNames: string[],
    options?: { cwd?: string; force?: boolean },
  ): Promise<ProviderQuota | null> {
    if (!options?.force && this.lastAccountQuota && Date.now() - this.lastRateLimitsReadAt < 60_000) {
      return this.lastAccountQuota;
    }
    await this.ensureReady(disabledMcpNames, options?.cwd || process.cwd());
    const res = (await this.request(
      'account/rateLimits/read',
      { excludeResetCreditDetails: false },
      12_000,
    )) as Record<string, unknown>;
    const parsed = parseCodexAccountRateLimits(res ?? {});
    if (parsed) {
      if (parsed.resetCreditsAvailable !== undefined || parsed.resetCredits !== undefined) {
        this.lastResetCredits = {
          availableCount: parsed.resetCreditsAvailable ?? 0,
          credits: parsed.resetCredits ?? [],
        };
      }
      this.lastAccountQuota = parsed;
      this.lastRateLimitsReadAt = Date.now();
    }
    return parsed;
  }

  async consumeRateLimitResetCredit(
    disabledMcpNames: string[],
    creditId?: string,
    cwd?: string,
  ): Promise<{ outcome: ConsumeResetCreditOutcome; quota: ProviderQuota | null }> {
    await this.ensureReady(disabledMcpNames, cwd || process.cwd());
    const res = (await this.request(
      'account/rateLimitResetCredit/consume',
      {
        idempotencyKey: randomUUID(),
        creditId: creditId?.trim() || null,
      },
      20_000,
    )) as { outcome?: string } | null;
    const outcome: ConsumeResetCreditOutcome =
      typeof res?.outcome === 'string' && res.outcome ? res.outcome : 'unknown';
    const quota = await this.readAccountRateLimits(disabledMcpNames, { cwd, force: true }).catch(() => null);
    return { outcome, quota };
  }
}

export const sharedCodexAppServer = new CodexAppServerClient();
