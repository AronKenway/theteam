import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type {
  ApprovalDecision,
  ImportVpsSessionInput,
  ImportVpsSessionResult,
  NormalizedEvent,
  ParallelReviewInput,
  ProviderHealth,
  ProviderId,
  RoundtableInput,
  RunRecord,
  RunRequest,
  StartRunInput,
  VpsClaudeSessionSummary,
} from '@theteam/shared';
import {
  DISPATCH_NEEDS_CONFIRMATION_MARKER,
  dispatchNeedsConfirmation,
  formatDispatchMessage,
  parseDispatchMessage,
} from '@theteam/shared';
import type {
  PeerConsultRequest,
  PeerConsultResult,
  PeerDispatchRequest,
  PeerDispatchResult,
  PeerRunStatus,
  WorkerAdapter,
} from '../adapters/types.js';
import { LocalCodexAdapter } from '../adapters/local-codex.js';
import { LocalGeminiAdapter } from '../adapters/local-gemini.js';
import { VpsClaudeAdapter } from '../adapters/vps-claude.js';
import {
  fetchVpsClaudeSessionPayload,
  formatTurnsMarkdown,
  formatVpsMemorySection,
  listVpsClaudeSessions,
} from '../bridge/claudeweb-importer.js';
import { ContextEngine } from '../context/context-engine.js';
import { HarnessStore } from '../storage/workspace-store.js';
import { ApprovalGate } from './approval-gate.js';
import { scanTextForArtifacts } from './artifact-detector.js';
import { ConcurrencyController } from './concurrency.js';
import { SkillRegistry } from './skill-registry.js';

export const RESEARCH_DRAFT_START = '<!-- RESEARCH_DRAFT_START -->';
export const RESEARCH_DRAFT_END = '<!-- RESEARCH_DRAFT_END -->';

export function parseResearchDraft(text: string): {
  reason?: string;
  evidence?: string;
  reconsiderWhen?: string;
  card?: string;
  metrics?: Record<string, string | number | boolean>;
} | null {
  // Use the LAST marker pair: the prompt echo (if any) precedes the model's real answer.
  const end = text.lastIndexOf(RESEARCH_DRAFT_END);
  if (end === -1) return null;
  const start = text.lastIndexOf(RESEARCH_DRAFT_START, end);
  if (start === -1) return null;
  let inner = text.slice(start + RESEARCH_DRAFT_START.length, end).trim();
  inner = inner.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const obj = JSON.parse(inner) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : undefined);
    const metrics: Record<string, string | number | boolean> = {};
    if (obj.metrics && typeof obj.metrics === 'object' && !Array.isArray(obj.metrics)) {
      for (const [k, v] of Object.entries(obj.metrics as Record<string, unknown>)) {
        if (!k.trim() || k.includes('可选指标')) continue;
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') metrics[k.trim()] = v;
      }
    }
    return {
      reason: str(obj.reason),
      evidence: str(obj.evidence),
      reconsiderWhen: str(obj.reconsiderWhen),
      card: str(obj.card),
      metrics: Object.keys(metrics).length ? metrics : undefined,
    };
  } catch {
    return null;
  }
}

const PROVIDER_DISPLAY: Record<ProviderId, string> = {
  'claude-vps': 'Claude (VPS)',
  'codex-local': 'Codex (本地)',
  'gemini-local': 'Antigravity/Gemini (本地)',
};

export class HarnessOrchestrator extends EventEmitter {
  readonly store: HarnessStore;
  readonly context: ContextEngine;
  readonly skills: SkillRegistry;
  readonly concurrency = new ConcurrencyController();
  readonly approvals = new ApprovalGate();
  private readonly adapters: Map<ProviderId, WorkerAdapter>;
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(store?: HarnessStore, adapters?: WorkerAdapter[]) {
    super();
    this.store = store ?? new HarnessStore();
    // Any row still marked `running` on a fresh orchestrator boot is an orphan from a previous process
    this.store.markStaleRunningRunsAborted();
    this.context = new ContextEngine(this.store);
    this.skills = new SkillRegistry(this.store);
    const list = adapters ?? [
      new VpsClaudeAdapter(),
      new LocalCodexAdapter(),
      new LocalGeminiAdapter(),
    ];
    this.adapters = new Map(list.map((a) => [a.id, a]));
  }

  async checkProvidersHealth(workspaceId?: string): Promise<ProviderHealth[]> {
    const ws = workspaceId ? this.store.getWorkspace(workspaceId) : null;
    const vpsProfile = ws?.vpsProfileId
      ? this.store.getVpsProfile(ws.vpsProfileId) ?? undefined
      : this.store.listVpsProfiles()[0];
    const vpsPassword = vpsProfile ? this.store.getVpsProfilePassword(vpsProfile.id) : null;

    const checks = Array.from(this.adapters.values()).map((a) => a.checkHealth(vpsProfile, vpsPassword));
    return await Promise.all(checks);
  }

  async startRun(input: StartRunInput): Promise<RunRecord> {
    const { record, request, adapter, abortController } = await this.prepareRun(input);
    void this.executeRun(request, adapter, abortController, { acquireLock: true, enablePeerConsult: true });
    return record;
  }

  async startParallelReview(input: ParallelReviewInput): Promise<RunRecord[]> {
    const providers = input.providers.length > 0 ? input.providers : (['codex-local', 'gemini-local'] as ProviderId[]);
    const prompt =
      input.userMessage?.trim() ||
      '请以只读架构师/代码审阅者视角审阅当前 Task 的 Spec 与 Working Tree Git Diff，指出潜在 Bug、边界条件遗漏、安全风险与可改进点，并给出清晰优先级。';

    const records: RunRecord[] = [];
    for (const provider of providers) {
      const rec = await this.startRun({
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        provider,
        permission: 'read-only',
        sessionStrategy: 'fresh',
        userMessage: prompt,
        contextOverrides: [{ id: 'git-diff', enabled: input.includeGitDiff ?? true }],
        requireStructuredHandoff: false,
      });
      records.push(rec);
    }
    return records;
  }

  /**
   * Runs a multi-model roundtable debate:
   * - Round 1: Independent back-to-back proposals (in parallel, read-only)
   * - Round 2..N: Cross-critique & negotiation seeing each other's responses
   * - Final Synthesis: Moderator distills consensus + open trade-offs and writes to handoff.md
   */
  async startRoundtable(input: RoundtableInput): Promise<{ roundtableId: string; participants: ProviderId[] }> {
    const ws = this.store.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${input.workspaceId}`);
    const task = this.store.getTask(input.taskId);
    if (!task) throw new Error(`Task not found: ${input.taskId}`);

    const participants = Array.from(
      new Set(input.participants.filter((p) => this.adapters.has(p))),
    );
    if (participants.length === 0) {
      throw new Error('请至少选择 1 个参与圆桌讨论的模型。');
    }

    const moderator: ProviderId =
      input.moderator && this.adapters.has(input.moderator)
        ? input.moderator
        : participants.includes('claude-vps')
          ? 'claude-vps'
          : participants[0];
    const debateRounds = Math.min(3, Math.max(1, input.debateRounds ?? 2));
    const roundtableId = randomUUID();

    void this.executeRoundtable({
      roundtableId,
      input,
      participants,
      moderator,
      debateRounds,
    });

    return { roundtableId, participants };
  }

  async redistillHandoff(workspaceId: string, taskId: string, provider: ProviderId = 'gemini-local'): Promise<RunRecord> {
    const runs = this.store.listRuns(taskId).slice(-6);
    const digest = runs
      .map(
        (r) =>
          `### [${r.provider} · ${r.status}]\nUser: ${r.userMessage.slice(0, 300)}\nAssistant:\n${r.finalText.slice(0, 2000)}`,
      )
      .join('\n\n');

    return await this.startRun({
      workspaceId,
      taskId,
      provider,
      permission: 'read-only',
      sessionStrategy: 'fresh',
      userMessage: `请结合当前 Spec、Git Diff 与最近多轮执行记录，重新提炼一份精简、准确、可直接供下一个模型接手的 Handoff 交接摘要。\n\n最近执行记录：\n${digest}`,
      contextOverrides: [{ id: 'git-diff', enabled: true }],
      requireStructuredHandoff: true,
    });
  }

  /**
   * Research DAG: let a model read the node's conversation and draft either its conclusion card
   * or its tombstone (reason / evidence / reconsider-when). Runs read-only and fresh inside the
   * node's first bound conversation so the draft is visible in the timeline. The draft is written
   * back unconfirmed — the user confirms or edits it in the UI before it is fully injected.
   */
  async draftResearchNode(
    nodeId: string,
    kind: 'card' | 'tombstone',
    provider: ProviderId = 'codex-local',
  ): Promise<RunRecord> {
    const node = this.store.getResearchNode(nodeId);
    if (!node) throw new Error('节点不存在');
    const taskId = this.store.getResearchGraph(node.workspaceId).nodeTasks[nodeId]?.[0];
    if (!taskId) throw new Error('该节点还没有对话记录，无法起草；请先进入节点对话或手动填写。');
    const adapter = this.adapters.get(provider);
    if (!adapter) throw new Error(`Unsupported provider: ${provider}`);

    const runs = this.store.listRuns(taskId).filter((r) => r.status === 'completed').slice(-8);
    const digest = runs
      .map((r) => `### [${PROVIDER_DISPLAY[r.provider]}]\nUser: ${r.userMessage.slice(0, 400)}\nAssistant:\n${r.finalText.slice(0, 1800)}`)
      .join('\n\n')
      .slice(0, 24000);

    const instructions =
      kind === 'tombstone'
        ? [
            `研究节点「${node.title}」已被用户标记为淘汰。请根据下方该节点的对话记录，起草一份「淘汰墓碑」，供后续模型避坑。`,
            '要求：只写对话中有依据的内容，不要编造数值；证据尽量数值化；必须写出在什么前提变化下这条路值得重新考虑。',
            '严格只输出如下 JSON（放在标记之间，不要其他解释）：',
            RESEARCH_DRAFT_START,
            '{"reason":"≤150字淘汰原因","evidence":"关键证据/指标，没有就留空","reconsiderWhen":"什么条件下值得重新考虑","metrics":{"可选指标名":"值"}}',
            RESEARCH_DRAFT_END,
          ]
        : [
            `请根据下方研究节点「${node.title}」的对话记录，提炼一张「节点结论卡片」，供该节点的后代分支作为祖先结论注入。`,
            '要求：≤300字，只写已确认的结论、关键参数与假设前提，不写过程；没有确定结论就写当前最佳判断并注明“待验证”。',
            '严格只输出如下 JSON（放在标记之间，不要其他解释）：',
            RESEARCH_DRAFT_START,
            '{"card":"结论卡片 markdown","metrics":{"可选指标名":"值"}}',
            RESEARCH_DRAFT_END,
          ];

    const { record, request, abortController } = await this.prepareRun({
      workspaceId: node.workspaceId,
      taskId,
      provider,
      permission: 'read-only',
      sessionStrategy: 'fresh',
      userMessage: [`[研究树 · AI 起草${kind === 'tombstone' ? '淘汰墓碑' : '结论卡片'}]`, ...instructions, '', '节点对话记录：', digest || '（暂无完成的对话）'].join('\n'),
      contextOverrides: [{ id: 'git-diff', enabled: false }],
      requireStructuredHandoff: false,
    });

    void this.executeRun(request, adapter, abortController, {
      acquireLock: true,
      enablePeerConsult: false,
      persistSession: false,
    }).then(
      (outcome) => {
        if (!outcome.ok) return;
        const parsed = parseResearchDraft(outcome.finalText);
        if (!parsed) return;
        const fresh = this.store.getResearchNode(nodeId);
        if (!fresh) return;
        const metrics = { ...fresh.metrics, ...(parsed.metrics ?? {}) };
        if (kind === 'tombstone') {
          // Never overwrite a tombstone the user already confirmed.
          if (fresh.tombstoneConfirmed) return;
          this.store.updateResearchNode(nodeId, {
            rejectReason: parsed.reason ?? fresh.rejectReason,
            rejectEvidence: parsed.evidence ?? fresh.rejectEvidence,
            reconsiderWhen: parsed.reconsiderWhen ?? fresh.reconsiderWhen,
            metrics,
            tombstoneConfirmed: false,
          });
        } else if (parsed.card) {
          this.store.updateResearchNode(nodeId, { cardMd: parsed.card, metrics });
        }
        this.emit('research', { type: 'research.updated', workspaceId: fresh.workspaceId, nodeId });
      },
    );
    return record;
  }

  abortRun(runId: string): boolean {
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      ctrl.abort();
      return true;
    }
    // Fallback for orphaned/stale `running` runs whose controller is no longer in memory:
    // force-finalize them in SQLite and notify connected clients so the UI Stop button always works!
    const existing = this.store.getRun(runId);
    if (existing && existing.status === 'running') {
      this.store.finishRunRecord(runId, {
        status: 'aborted',
        finalText: existing.finalText,
        sessionId: existing.sessionId,
      });
      this.emitEvent({
        type: 'run.completed',
        runId,
        sessionId: existing.sessionId,
        exitCode: 130,
        ts: Date.now(),
      });
      return true;
    }
    return false;
  }

  resolveApproval(approvalId: string, decision: ApprovalDecision): boolean {
    return this.approvals.resolve(approvalId, decision);
  }

  private resolveVpsCredentials(workspaceId?: string, vpsProfileId?: string) {
    const ws = workspaceId ? this.store.getWorkspace(workspaceId) : null;
    const profileId = vpsProfileId || ws?.vpsProfileId;
    const profile = profileId
      ? this.store.getVpsProfile(profileId) ?? undefined
      : this.store.listVpsProfiles()[0];
    if (!profile) {
      throw new Error('尚未配置 VPS SSH Profile，请先在设置中保存 VPS 连接。');
    }
    const password = this.store.getVpsProfilePassword(profile.id);
    if (profile.authMethod === 'password' && !password) {
      throw new Error('当前 VPS Profile 尚未设置 SSH 密码，请先在设置中编辑并保存密码。');
    }
    return { profile, password };
  }

  async listVpsClaudeWebSessions(options?: {
    workspaceId?: string;
    vpsProfileId?: string;
  }): Promise<VpsClaudeSessionSummary[]> {
    const { profile, password } = this.resolveVpsCredentials(options?.workspaceId, options?.vpsProfileId);
    return await listVpsClaudeSessions(profile, password);
  }

  /**
   * Pulls a ClaudeWeb `.jsonl` session read-only from the VPS into local storage (ZERO uploads to VPS):
   * - Layer 3: Full cleaned lossless transcript saved locally (`imported-transcript.md`) + timeline bubbles in SQLite
   * - Layer 1: Frozen verbatim last N turns (`imported-recent.md`) placed in static prefix for high prompt cache hits
   * - Layer 2: Optional VPS CLAUDE.md / memory merge into `memory.md` + optional distillation of older turns into `handoff.md`
   */
  async importVpsClaudeWebSession(input: ImportVpsSessionInput): Promise<ImportVpsSessionResult> {
    const ws = this.store.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${input.workspaceId}`);

    const { profile, password } = this.resolveVpsCredentials(input.workspaceId, input.vpsProfileId);
    const payload = await fetchVpsClaudeSessionPayload(
      profile,
      password,
      input.remotePath,
      Boolean(input.includeVpsMemory),
    );

    if (payload.turns.length === 0) {
      throw new Error('该 ClaudeWeb 会话中没有解析到有效对话轮次。');
    }

    let task =
      input.taskId && input.taskId !== 'new'
        ? this.store.getTask(input.taskId)
        : null;
    if (!task) {
      const title = (input.newTaskTitle?.trim() || payload.title || '导入的 ClaudeWeb 会话').slice(0, 64);
      task = this.store.createTask(input.workspaceId, title);
    }

    // Persist every cleaned turn into local SQLite so it renders immediately as WeChat-style bubbles
    for (const turn of payload.turns) {
      const rec: RunRecord = {
        id: randomUUID(),
        workspaceId: input.workspaceId,
        taskId: task.id,
        provider: 'claude-vps',
        model: turn.model || undefined,
        permission: 'guided',
        sessionStrategy: 'fresh',
        userMessage: turn.userMessage,
        finalText: turn.assistantText,
        status: 'completed',
        startedAt: turn.startedAt,
        finishedAt: turn.finishedAt,
      };
      this.store.createRunRecord(rec);
    }

    // Write Layer 3 (full lossless archive) and Layer 1 (frozen verbatim hot window for cache hits)
    const { recentPath, transcriptPath } = this.store.getTaskImportedPaths(task.id);
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });

    const fullMd = formatTurnsMarkdown(
      `导入对话完整底稿：${payload.title}`,
      payload.turns,
      `来源：ClaudeWeb VPS 会话 ${payload.sessionId}（共 ${payload.turns.length} 轮，已清洗工具噪音并 100% 落盘本地）`,
      1,
    );
    fs.writeFileSync(transcriptPath, fullMd, 'utf8');

    const recentCount = Math.min(20, Math.max(2, input.recentTurns ?? 8));
    const sliceStart = Math.max(0, payload.turns.length - recentCount);
    const recentSlice = payload.turns.slice(sliceStart);
    const recentMd = formatTurnsMarkdown(
      `导入对话最近 ${recentSlice.length} 轮原话（冻结缓存前缀）`,
      recentSlice,
      `第 ${sliceStart + 1}~${payload.turns.length} 轮原汁原味对话记录（冻结不改写，确保后续多轮 Prompt Cache 稳定命中）`,
      sliceStart + 1,
    );
    fs.writeFileSync(recentPath, recentMd, 'utf8');

    // Optional Layer 2a: merge VPS CLAUDE.md / claude-memory.json into local memory.md
    let memoryMerged = false;
    if (input.includeVpsMemory) {
      const memBlock = formatVpsMemorySection(payload.vpsClaudeMd, payload.vpsMemoryJson);
      if (memBlock) {
        const docs = this.store.readTaskDocs(task.id);
        const marker = `<!-- IMPORTED_VPS_MEMORY:${payload.sessionId} -->`;
        if (!docs.memory.includes(marker)) {
          const nextMemory = [
            docs.memory.trim(),
            '',
            marker,
            `## 从 VPS 导入的长期记忆 (${new Date().toISOString().slice(0, 10)})`,
            '',
            memBlock,
          ]
            .filter(Boolean)
            .join('\n')
            .trim() + '\n';
          this.store.writeTaskDocs(task.id, { memory: nextMemory });
          memoryMerged = true;
        }
      }
    }

    // Write a crisp immediate handoff placeholder referencing the imported session (even before optional AI distill)
    const currentDocs = this.store.readTaskDocs(task.id);
    if (!currentDocs.handoff.trim() || currentDocs.handoff.includes('尚无交接记录')) {
      const lastTurn = payload.turns[payload.turns.length - 1];
      const bootstrapHandoff = [
        `# Handoff — ${payload.title}`,
        '',
        `已从 VPS ClaudeWeb 导入 **${payload.turns.length} 轮**历史对话到本地（零文件上传至 VPS）。`,
        `- **最近 ${recentSlice.length} 轮原话**已冻结为静态缓存前缀（\`imported-recent.md\`），确保高缓存命中率与上下文无缝衔接；`,
        `- **完整无损底稿**已归档在本地（\`imported-transcript.md\`），可在右侧 Context 面板随时按需勾选；`,
        `- **最后一轮议题预览**：${lastTurn.userMessage.replace(/\s+/g, ' ').slice(0, 220)}`,
        '',
      ].join('\n');
      this.store.writeTaskDocs(task.id, { handoff: bootstrapHandoff });
    }

    // Optional Layer 2b: auto-distill older turns (before the hot window) into structured handoff.md
    let distillRunId: string | undefined;
    if (input.autoDistill && payload.turns.length > 0) {
      const olderTurns = sliceStart > 0 ? payload.turns.slice(0, sliceStart) : payload.turns;
      const digest = olderTurns
        .slice(-24)
        .map(
          (t, i) =>
            `### Turn ${i + 1}\nUser: ${t.userMessage.slice(0, 500)}\nClaude: ${t.assistantText.slice(0, 1200)}`,
        )
        .join('\n\n')
        .slice(0, 28000);

      const distillRun = await this.startRun({
        workspaceId: input.workspaceId,
        taskId: task.id,
        provider: 'gemini-local',
        permission: 'read-only',
        sessionStrategy: 'fresh',
        userMessage: [
          `这是刚从 ClaudeWeb 导入到本地的早期历史对话（共 ${payload.turns.length} 轮，最近 ${recentSlice.length} 轮原话已单独冻结保留）。`,
          '请你以只读架构师视角，把下面早期历史提炼成一份精确、无遗漏的结构化交接摘要（保留关键目标、已定架构决策及否决原因、关键参数/文件路径/术语、未完成事项与风险），供 Claude / Gemini / Codex 三模型共同接力：',
          '',
          digest,
        ].join('\n'),
        contextOverrides: [
          { id: 'imported-full', enabled: false },
          { id: 'git-diff', enabled: false },
        ],
        requireStructuredHandoff: true,
      });
      distillRunId = distillRun.id;
    }

    return {
      task,
      importedTurns: payload.turns.length,
      recentTurnsSaved: recentSlice.length,
      transcriptPath,
      recentPath,
      memoryMerged,
      distillRunId,
    };
  }

  private emitEvent(event: NormalizedEvent): void {
    if (event.type === 'quota.updated') {
      this.store.saveProviderQuota(event.quota);
    }
    this.store.appendRunEvent(event);
    this.emit('event', event);
  }

  private async prepareRun(input: StartRunInput, extra?: { dispatch?: RunRequest['dispatch'] }) {
    const ws = this.store.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${input.workspaceId}`);
    const task = this.store.getTask(input.taskId);
    if (!task) throw new Error(`Task not found: ${input.taskId}`);
    const adapter = this.adapters.get(input.provider);
    if (!adapter) throw new Error(`Unsupported provider: ${input.provider}`);

    const contextPack = await this.context.buildPack(input.workspaceId, input.taskId, {
      overrides: input.contextOverrides,
      extraFilePaths: input.extraFilePaths,
    });

    // Auto-title generic "新对话" / "默认任务" tasks from the user's first message (like Antigravity / Claude Code)
    const isGenericTitle = task.title === '新对话' || task.title === '默认任务';
    if (isGenericTitle && !input.userMessage.startsWith('[')) {
      const cleanedTitle = input.userMessage.replace(/\s+/g, ' ').trim().slice(0, 28);
      if (cleanedTitle.length >= 2) {
        this.store.renameTask(task.id, cleanedTitle);
      }
    }

    // Resolve any explicitly passed skillNames or leading /skill-name slash invocations
    const slashMatches = Array.from(input.userMessage.matchAll(/(?:^|\s)\/([a-zA-Z0-9\u4e00-\u9fa5_-]{2,48})\b/g)).map(
      (m) => m[1],
    );
    const requestedSkills = Array.from(new Set([...(input.skillNames ?? []), ...slashMatches]));
    const skillInstructions =
      requestedSkills.length > 0 ? this.skills.resolveEnabledSkills(requestedSkills, ws.rootPath) : undefined;

    const runId = randomUUID();
    const request: RunRequest = {
      runId,
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      provider: input.provider,
      model: input.model,
      effort: input.effort,
      permission: input.permission,
      sessionStrategy: input.sessionStrategy,
      userMessage: input.userMessage,
      attachments: input.attachments,
      skillInstructions: skillInstructions?.length ? skillInstructions : undefined,
      contextPack,
      requireStructuredHandoff: input.requireStructuredHandoff ?? true,
      dispatch: extra?.dispatch,
    };

    const record: RunRecord = {
      id: runId,
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      provider: input.provider,
      model: input.model,
      effort: input.effort,
      permission: input.permission,
      sessionStrategy: input.sessionStrategy,
      userMessage: input.userMessage,
      attachments: input.attachments && input.attachments.length > 0 ? input.attachments : undefined,
      finalText: '',
      status: 'running',
      startedAt: new Date().toISOString(),
    };
    this.store.createRunRecord(record);
    this.emitEvent({ type: 'run.created', runId, record, ts: Date.now() });

    const abortController = new AbortController();
    this.activeControllers.set(runId, abortController);
    return { record, request, adapter, abortController };
  }

  private async consultPeerInternal(
    parentRequest: RunRequest,
    peerReq: PeerConsultRequest,
    parentAbort: AbortSignal,
  ): Promise<PeerConsultResult> {
    const displayParent = PROVIDER_DISPLAY[parentRequest.provider];
    const prompt = [
      `[跨模型实时协商 · 来自 ${displayParent} 的求助]`,
      peerReq.question,
      '',
      '请以只读顾问视角直接给出清晰、有建设性的回复（指出盲区、权衡、具体建议或反驳意见），不需要输出 Handoff 标记。',
    ].join('\n');

    const { record, request, adapter, abortController } = await this.prepareRun({
      workspaceId: parentRequest.workspaceId,
      taskId: parentRequest.taskId,
      provider: peerReq.peer,
      permission: 'read-only',
      sessionStrategy: 'fresh',
      userMessage: prompt,
      extraFilePaths: peerReq.files,
      contextOverrides: [{ id: 'git-diff', enabled: Boolean(peerReq.includeGitDiff) }],
      requireStructuredHandoff: false,
    });

    const onParentAbort = () => abortController.abort();
    parentAbort.addEventListener('abort', onParentAbort, { once: true });

    try {
      // Peer runs strictly read-only while parent is paused on MCP tool call -> bypass lock to prevent deadlock
      const outcome = await this.executeRun(request, adapter, abortController, {
        acquireLock: false,
        enablePeerConsult: false,
      });
      return {
        peer: peerReq.peer,
        runId: record.id,
        ok: outcome.ok,
        response: outcome.finalText || outcome.errorMessage || '(no output)',
      };
    } finally {
      parentAbort.removeEventListener('abort', onParentAbort);
    }
  }

  /**
   * peer_dispatch: start a real run for another model in the same chat, with the parent's permission.
   * Fire-and-forget so the parent turn never blocks on long work; the run takes its own provider lane.
   */
  private async dispatchPeerInternal(parentRequest: RunRequest, req: PeerDispatchRequest): Promise<PeerDispatchResult> {
    if (req.peer === parentRequest.provider) throw new Error('A model cannot dispatch work to itself.');
    if (parentRequest.permission === 'read-only') throw new Error('Read-only runs cannot dispatch work.');
    const fromDisplay = PROVIDER_DISPLAY[parentRequest.provider];
    const { record, request, adapter, abortController } = await this.prepareRun(
      {
        workspaceId: parentRequest.workspaceId,
        taskId: parentRequest.taskId,
        provider: req.peer,
        permission: parentRequest.permission,
        sessionStrategy: req.sessionStrategy ?? 'fresh',
        userMessage: formatDispatchMessage(fromDisplay, req.instruction, false),
        requireStructuredHandoff: true,
      },
      {
        dispatch: {
          fromDisplay,
          userIntent: parentRequest.userMessage.slice(0, 4000),
          confirmed: false,
        },
      },
    );
    void this.executeRun(request, adapter, abortController, { acquireLock: true, enablePeerConsult: false });
    return { peer: req.peer, runId: record.id };
  }

  private getPeerRunStatusInternal(parentRequest: RunRequest, runId: string): PeerRunStatus | null {
    const rec = this.store.getRun(runId);
    if (!rec || rec.taskId !== parentRequest.taskId) return null;
    return {
      runId: rec.id,
      provider: rec.provider,
      status: rec.status,
      needsConfirmation: dispatchNeedsConfirmation(rec),
      finalText: rec.finalText ?? '',
      errorMessage: rec.errorMessage,
    };
  }

  /**
   * The user confirmed a dispatch the executing model had flagged as off-intent / unnecessary:
   * re-run the same instruction on the same model, this time without the intent self-check.
   */
  async confirmDispatch(runId: string): Promise<RunRecord> {
    const rec = this.store.getRun(runId);
    if (!rec) throw new Error(`Run not found: ${runId}`);
    const parsed = parseDispatchMessage(rec.userMessage);
    if (!parsed || !dispatchNeedsConfirmation(rec)) {
      throw new Error('这一轮不是等待确认的派发任务。');
    }
    const confirmedMessage = formatDispatchMessage(parsed.fromDisplay, parsed.instruction, true);
    const alreadyConfirmed = this.store
      .listRuns(rec.taskId)
      .some((r) => r.provider === rec.provider && r.userMessage === confirmedMessage && r.startedAt >= rec.startedAt);
    if (alreadyConfirmed) throw new Error('这条派发已经确认过了。');

    const concern = rec.finalText.replace(DISPATCH_NEEDS_CONFIRMATION_MARKER, '').trim();
    const { record, request, adapter, abortController } = await this.prepareRun(
      {
        workspaceId: rec.workspaceId,
        taskId: rec.taskId,
        provider: rec.provider,
        model: rec.model,
        effort: rec.effort,
        permission: rec.permission,
        sessionStrategy: 'fresh',
        userMessage: confirmedMessage,
        requireStructuredHandoff: true,
      },
      { dispatch: { fromDisplay: parsed.fromDisplay, userIntent: '', confirmed: true, priorConcern: concern } },
    );
    void this.executeRun(request, adapter, abortController, { acquireLock: true, enablePeerConsult: false });
    return record;
  }

  private async executeRoundtable(params: {
    roundtableId: string;
    input: RoundtableInput;
    participants: ProviderId[];
    moderator: ProviderId;
    debateRounds: number;
  }): Promise<void> {
    const { input, participants, moderator, debateRounds } = params;
    const roundTranscripts: Array<{ round: number; label: string; entries: Array<{ provider: ProviderId; text: string; ok: boolean }> }> = [];

    // Round 1..debateRounds
    for (let round = 1; round <= debateRounds; round++) {
      const isFirst = round === 1;
      const label = isFirst ? `第 ${round} 轮 · 背靠背独立提案` : `第 ${round} 轮 · 交叉质询与辩论`;
      const prevRound = roundTranscripts[roundTranscripts.length - 1];

      const roundTasks = participants.map(async (provider) => {
        let prompt: string;
        if (isFirst) {
          prompt = [
            `[多模型圆桌协商 · ${label}]`,
            `议题：${input.topic}`,
            '',
            '这是第 1 轮背靠背独立提案，你尚未看到其他模型的意见。请基于项目上下文给出：',
            '1. 你的核心方案与关键设计理由；',
            '2. 你认为最容易踩的坑或边界风险；',
            '3. 如果存在不同技术路线，你推荐的取舍依据。',
          ].join('\n');
        } else {
          const peersDigest = (prevRound?.entries ?? [])
            .map((e) => {
              const tag = e.provider === provider ? `${PROVIDER_DISPLAY[e.provider]}（你上一轮的观点）` : PROVIDER_DISPLAY[e.provider];
              return `### ${tag}\n${e.ok ? e.text.slice(0, 3500) : `(本轮执行失败: ${e.text})`}`;
            })
            .join('\n\n');

          prompt = [
            `[多模型圆桌协商 · ${label}]`,
            `原始议题：${input.topic}`,
            '',
            '下面是上一轮各参与模型的完整观点：',
            peersDigest,
            '',
            '请你认真审阅其他模型的方案，进行直接的同行质询与协商：',
            '1. **吸收与认同**：对方有哪些比你更好的点？',
            '2. **反驳与挑刺**：对方方案中存在哪些漏洞、过度设计或隐性风险？',
            '3. **修订立场**：综合讨论后，你更新后的具体建议是什么？',
          ].join('\n');
        }

        const { request, adapter, abortController } = await this.prepareRun({
          workspaceId: input.workspaceId,
          taskId: input.taskId,
          provider,
          model: input.models?.[provider],
          effort: input.efforts?.[provider],
          permission: 'read-only',
          sessionStrategy: 'fresh',
          userMessage: prompt,
          contextOverrides: [{ id: 'git-diff', enabled: Boolean(input.includeGitDiff) }],
          requireStructuredHandoff: false,
        });

        const outcome = await this.executeRun(request, adapter, abortController, {
          acquireLock: true,
          enablePeerConsult: false,
        });

        return {
          provider,
          ok: outcome.ok,
          text: outcome.finalText || outcome.errorMessage || '(无输出)',
        };
      });

      const entries = await Promise.all(roundTasks);
      roundTranscripts.push({ round, label, entries });
    }

    // Final Synthesis Round by Moderator
    const fullTranscript = roundTranscripts
      .map(
        (r) =>
          `## ${r.label}\n\n` +
          r.entries
            .map((e) => `### ${PROVIDER_DISPLAY[e.provider]}\n${e.text.slice(0, 3500)}`)
            .join('\n\n'),
      )
      .join('\n\n---\n\n');

    const synthesisPrompt = [
      `[多模型圆桌协商 · 终局收敛与拍板总结]`,
      `原始议题：${input.topic}`,
      `参与模型：${participants.map((p) => PROVIDER_DISPLAY[p]).join(' / ')}`,
      '',
      '以下是全部圆桌讨论纪要：',
      fullTranscript,
      '',
      '请你作为本场圆桌主持人，输出结构化的最终协商结论：',
      '1. **已达成共识的最终方案**（明确具体、可直接落地）；',
      '2. **各模型的核心分歧与权衡**（如果有尚未收敛的分歧，列出清晰选项供用户拍板）；',
      '3. **下一步执行分工建议**（例如哪步交给 Claude、哪步交给 Codex / Antigravity）。',
    ].join('\n');

    const { request, adapter, abortController } = await this.prepareRun({
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      provider: moderator,
      model: input.models?.[moderator],
      effort: input.efforts?.[moderator],
      permission: 'read-only',
      sessionStrategy: 'fresh',
      userMessage: synthesisPrompt,
      contextOverrides: [{ id: 'git-diff', enabled: Boolean(input.includeGitDiff) }],
      requireStructuredHandoff: true,
    });

    await this.executeRun(request, adapter, abortController, {
      acquireLock: true,
      enablePeerConsult: false,
    });
  }

  private async executeRun(
    request: RunRequest,
    adapter: WorkerAdapter,
    abortController: AbortController,
    opts: { acquireLock: boolean; enablePeerConsult: boolean; persistSession?: boolean },
  ): Promise<{ ok: boolean; finalText: string; errorMessage?: string }> {
    // Per-(workspace, provider) lane so Claude, Gemini, and Codex run 100% in parallel
    // and never block each other; only back-to-back writes on the SAME provider serialize.
    const lockLane = `${request.workspaceId}::${request.provider}`;
    const lockMode = request.permission === 'read-only' ? 'read' : 'write';
    let release = () => {};

    try {
      if (opts.acquireLock) {
        release = await this.concurrency.acquire(lockLane, lockMode, request.runId, {
          signal: abortController.signal,
          onQueued: () => {
            this.emitEvent({
              type: 'thinking.delta',
              runId: request.runId,
              delta: `[排队中] 同模型 ${PROVIDER_DISPLAY[request.provider]} 上一轮仍在执行，等待完成后将自动开始（可随时点击停止取消）...\n`,
              ts: Date.now(),
            });
          },
        });
      }

      const ws = this.store.getWorkspace(request.workspaceId)!;
      const task = this.store.getTask(request.taskId)!;
      const vpsProfile = ws.vpsProfileId ? this.store.getVpsProfile(ws.vpsProfileId) ?? undefined : undefined;
      const vpsPassword = vpsProfile ? this.store.getVpsProfilePassword(vpsProfile.id) : null;
      const previousSessionId = task.providerSessions[request.provider];

      // Smart Resume Prompt Caching Strategy:
      // When resuming an existing provider session, avoid re-injecting static <myharness_context>
      // on consecutive turns so the provider's prefix cache stays 100% intact (85-95% cache hit).
      // If other models spoke in between, append only a compact <peer_updates> delta!
      let resumeMode: 'full' | 'same-model-delta' | 'peer-delta' = 'full';
      let peerUpdates: string | undefined;
      if (request.sessionStrategy === 'resume' && previousSessionId) {
        const taskRuns = this.store
          .listRuns(request.taskId)
          .filter((r) => r.id !== request.runId && r.status === 'completed');
        let lastOwnIdx = -1;
        for (let i = taskRuns.length - 1; i >= 0; i--) {
          if (taskRuns[i].provider === request.provider && taskRuns[i].sessionId === previousSessionId) {
            lastOwnIdx = i;
            break;
          }
        }
        if (lastOwnIdx >= 0) {
          const intervening = taskRuns.slice(lastOwnIdx + 1).filter((r) => r.provider !== request.provider);
          if (intervening.length === 0) {
            resumeMode = 'same-model-delta';
          } else {
            resumeMode = 'peer-delta';
            peerUpdates = [
              '自你上一轮回复以来，群聊中其他模型有以下新进展（无需重复前面已知静态背景）：',
              ...intervening.slice(-4).map(
                (r) =>
                  `### ${PROVIDER_DISPLAY[r.provider]}\n用户问：${r.userMessage.slice(0, 260)}\n回复要点：${r.finalText.slice(0, 1400)}`,
              ),
            ].join('\n\n');
          }
        }
      }

      // Research DAG resume sync: a resumed session only saw the research layers from when it last
      // received them. If the path / pitfalls / node card changed since, push a compact <context_update>.
      const researchHash = request.contextPack.researchHash;
      const storedHash = this.store.getTaskContextHashes(request.taskId)[request.provider];
      let contextUpdate: string | undefined;
      if (resumeMode !== 'full' && researchHash && storedHash !== researchHash) {
        contextUpdate = request.contextPack.researchRendered;
      }

      const renderedPrompt = this.context.renderDispatchPrompt(request, { resumeMode, peerUpdates, contextUpdate });

      const emit = (ev: NormalizedEvent) => this.emitEvent(ev);
      emit({
        type: 'run.started',
        runId: request.runId,
        provider: request.provider,
        sessionId: request.sessionStrategy === 'resume' ? previousSessionId : undefined,
        ts: Date.now(),
      });

      const allMcps = this.store.listMcpServers();
      const enabledMcps = allMcps.filter((m) => m.enabled);
      const enabledMcpNames = enabledMcps.map((m) => m.name);
      const extraHttpMcps = enabledMcps
        .filter((m) => m.transport === 'http' && m.url)
        .map((m) => ({ name: m.name, url: m.url! }));

      const result = await adapter.run(request, {
        workspace: ws,
        attachmentsDir: this.store.getWorkspaceAttachmentsDir(ws.id),
        extraHttpMcps,
        enabledMcpNames,
        vpsProfile,
        vpsPassword,
        previousSessionId,
        renderedPrompt,
        abortSignal: abortController.signal,
        emit,
        requestApproval: (req) => this.approvals.request(req, emit, abortController.signal),
        consultPeer: opts.enablePeerConsult
          ? (peerReq) => this.consultPeerInternal(request, peerReq, abortController.signal)
          : undefined,
        // Only top-level user runs may dispatch; dispatched/peer runs get neither tool, so depth is capped at 1.
        dispatchPeer:
          opts.enablePeerConsult && request.permission !== 'read-only'
            ? (req) => this.dispatchPeerInternal(request, req)
            : undefined,
        getPeerRunStatus: opts.enablePeerConsult
          ? (runId) => this.getPeerRunStatusInternal(request, runId)
          : undefined,
      });

      const finalStatus = abortController.signal.aborted
        ? 'aborted'
        : result.exitCode === 0
          ? 'completed'
          : 'error';

      // Side-runs (e.g. AI drafts) and failed/aborted runs must not hijack or poison the user's
      // resumable provider session (resuming an aborted empty thread snowballs corrupted history).
      if (result.sessionId && opts.persistSession !== false && finalStatus === 'completed') {
        this.store.updateTaskProviderSession(request.taskId, request.provider, result.sessionId);
        // This session has now seen the current research layers (via full context or <context_update>).
        // null clears the entry for linear tasks.
        this.store.setTaskContextHash(request.taskId, request.provider, researchHash ?? null);
      }

      if (result.finalText) {
        const handoff = this.context.extractAndPersistHandoff(
          request.taskId,
          result.finalText,
          PROVIDER_DISPLAY[request.provider],
        );
        if (handoff) {
          emit({
            type: 'handoff.extracted',
            runId: request.runId,
            markdown: handoff,
            ts: Date.now(),
          });
        }

        const artifacts = scanTextForArtifacts(
          result.finalText,
          ws.rootPath,
          request.runId,
          request.workspaceId,
        );
        for (const artifact of artifacts) {
          this.store.saveArtifact(artifact);
          emit({ type: 'artifact.detected', runId: request.runId, artifact, ts: Date.now() });
        }
      }

      this.store.finishRunRecord(request.runId, {
        status: finalStatus,
        finalText: result.finalText,
        sessionId: result.sessionId,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        cachedTokens: result.cachedTokens,
        contextTokens: result.contextTokens,
      });

      emit({
        type: 'run.completed',
        runId: request.runId,
        sessionId: result.sessionId,
        exitCode: result.exitCode,
        ts: Date.now(),
      });

      return { ok: finalStatus === 'completed', finalText: result.finalText };
    } catch (err) {
      const wasAborted = abortController.signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      this.store.finishRunRecord(request.runId, {
        status: wasAborted ? 'aborted' : 'error',
        finalText: '',
        errorMessage: wasAborted ? undefined : message,
      });
      if (!wasAborted) {
        this.emitEvent({
          type: 'run.error',
          runId: request.runId,
          code: 'ORCHESTRATOR_ERROR',
          message,
          recoverable: true,
          ts: Date.now(),
        });
      }
      this.emitEvent({
        type: 'run.completed',
        runId: request.runId,
        exitCode: wasAborted ? 130 : 1,
        ts: Date.now(),
      });
      return { ok: false, finalText: '', errorMessage: wasAborted ? undefined : message };
    } finally {
      this.activeControllers.delete(request.runId);
      release();
    }
  }
}
