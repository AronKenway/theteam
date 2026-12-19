import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AttachmentItem,
  MiracleAskInput,
  MiracleComputeBrief,
  MiracleDesktopWindow,
  MiracleDiaryAddInput,
  MiracleDiaryNote,
  MiracleQuotaBrief,
  MiracleReplyCard,
  MiracleScreenWatchConfig,
  MiracleScreenWatchStartInput,
  MiracleSessionSnapshot,
  MiracleSopStep,
  MiracleSopUpdateInput,
  MiracleTelemetryInput,
  MiracleTelemetryLevel,
  MiracleTelemetryMetric,
  MiracleTelemetryPayload,
  MiracleUpdatedEvent,
  NormalizedEvent,
  ProviderId,
  StartMiracleSessionInput,
} from '@theteam/shared';
import { getLocalDateKey, upsertLabEntry } from '../storage/lab-notebook-store.js';
import { normalizeStoredQuota, readCodexLocalQuota } from './quota-reader.js';
import type { HarnessOrchestrator } from './orchestrator.js';

const execFileAsync = promisify(execFile);

const PROVIDER_SPEAKERS: Record<ProviderId, string> = {
  'gemini-local': '@Gemini',
  'claude-vps': '@Claude',
  'codex-local': '@Codex',
};

const MAX_REPLIES = 12;
const MAX_DIARY_NOTES = 40;
const MAX_STEPS = 24;

function nowIso(): string {
  return new Date().toISOString();
}

function clampText(raw: string, maxLen: number): string {
  const s = String(raw ?? '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trim()}…`;
}

/**
 * Extracts crisp 1~2 sentence glasses-friendly text from a full AI reply.
 * Recognizes explicit `【镜显】...` directive first, then gracefully falls back
 * to stripping Markdown/code fences and summarizing the opening actionable lines.
 */
export function extractHudSummary(fullText: string, maxChars = 76): string {
  const raw = String(fullText ?? '').trim();
  if (!raw) return '已收到回复，可在手机或电脑查看详情。';

  // 1. Explicit 【镜显】 marker (supports single-line or multi-line until blank line / next heading)
  const explicitMatch = raw.match(/【镜显】[:：\s]*([^\n]+(?:\n(?![#\-\*`>]|【)[^\n]+)?)/);
  if (explicitMatch && explicitMatch[1]?.trim()) {
    return clampText(explicitMatch[1].replace(/[*`#_~]/g, ''), maxChars);
  }

  // 2. Fallback: strip code blocks, headings, markdown formatting, take first meaningful text
  const stripped = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\[MIRACLE_SOP_[^\]]+\]/g, ' ')
    .replace(/^#+\s*/gm, '')
    .replace(/[*`_~>]/g, '')
    .replace(/\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return clampText(stripped || raw, maxChars);
}

/**
 * Parses optional dynamic SOP mutation directives embedded by The Team agents:
 * - `[MIRACLE_SOP_ADD: 步骤标题]`
 * - `[MIRACLE_SOP_NEXT]`
 */
export function parseDynamicSopDirectives(fullText: string): {
  addSteps: string[];
  advanceNext: boolean;
} {
  const addSteps: string[] = [];
  const addRe = /\[MIRACLE_SOP_ADD\s*[:：]\s*([^\]]{2,64})\]/gi;
  let m: RegExpExecArray | null = addRe.exec(fullText);
  while (m !== null) {
    const title = m[1].trim();
    if (title) addSteps.push(title);
    m = addRe.exec(fullText);
  }
  const advanceNext = /\[MIRACLE_SOP_NEXT\]/i.test(fullText);
  return { addSteps, advanceNext };
}

/**
 * Extracts numbered or bulleted experiment SOP steps from freeform Markdown text.
 */
export function extractSopStepsFromMarkdown(markdown: string): Array<{ title: string; detail?: string }> {
  const text = String(markdown ?? '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\r\n/g, '\n');

  const lines = text.split('\n');
  const candidates: Array<{ title: string; detail?: string }> = [];
  const seen = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // Match numbered steps (1. xxx / 1) xxx / 步骤1：xxx / Step 1: xxx) or checkboxes (- [ ] xxx)
    const numMatch = line.match(
      /^(?:(?:\d{1,2}[.、)]\s+)|(?:步骤\s*\d{1,2}\s*[:：]\s*)|(?:Step\s*\d{1,2}\s*[:：.]\s*)|(?:[-*•]\s+\[[ xX]?\]\s+))(.+)$/i,
    );
    if (!numMatch) continue;

    const clean = numMatch[1]
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();

    if (clean.length < 3 || clean.length > 180) continue;

    // Split "Short Title: longer detail" when helpful
    let title = clean;
    let detail: string | undefined;
    const splitMatch = clean.match(/^([^：:。]{3,30})[：:]\s*(.{4,})$/);
    if (splitMatch) {
      title = splitMatch[1].trim();
      detail = splitMatch[2].trim();
    } else if (clean.length > 34) {
      title = `${clean.slice(0, 32).trim()}…`;
      detail = clean;
    }

    const dedupeKey = title.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    candidates.push({ title, detail });
    if (candidates.length >= MAX_STEPS) break;
  }

  return candidates;
}

function parseEnvFileKey(envPath: string, keyName: string): string | null {
  try {
    if (!fs.existsSync(envPath)) return null;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const ln of lines) {
      const trimmed = ln.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx <= 0) continue;
      if (trimmed.slice(0, idx).trim() === keyName) {
        const val = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
        if (val) return val;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function discoverGeminiApiKey(): string | null {
  const fromEnv =
    process.env.MIRACLE_GEMINI_API_KEY?.trim() ||
    process.env.GEMINI_API_KEY?.trim() ||
    process.env.GOOGLE_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  const home = os.homedir();
  const candidates = [
    path.join(home, 'Desktop', 'rayneo_dev', 'PaperLens', 'nas-kit', '.env'),
    path.join(home, '.theteam', '.env'),
  ];
  for (const p of candidates) {
    const val = parseEnvFileKey(p, 'GEMINI_API_KEY');
    if (val) return val;
  }
  return null;
}

function buildDefaultComputeBrief(): MiracleComputeBrief {
  return {
    summaryLine: '算力待读取',
    activeJobs: 0,
    onlineNodes: 0,
    updatedAt: nowIso(),
  };
}

export class MiracleSessionManager extends EventEmitter {
  private readonly orchestrator: HarnessOrchestrator;
  private readonly localDaemonPort: number;

  private active = false;
  private sessionId: string | undefined;
  private title = '奇迹时间';
  private workspaceId: string | undefined;
  private taskId: string | undefined;
  private defaultProvider: ProviderId = 'gemini-local';
  private startedAt: string | undefined;
  private jarvisAutoListen = true;

  private steps: MiracleSopStep[] = [];
  private currentStepIndex = 0;
  private telemetry: MiracleTelemetryPayload | null = null;
  private latestReply: MiracleReplyCard | null = null;
  private recentReplies: MiracleReplyCard[] = [];
  private diaryNotes: MiracleDiaryNote[] = [];
  private compute: MiracleComputeBrief = buildDefaultComputeBrief();
  private quotas: MiracleQuotaBrief = {
    claudePct: null,
    geminiPct: null,
    codexPct: null,
    summaryLine: 'C:-- G:-- X:--',
    updatedAt: nowIso(),
  };

  private screenWatch: MiracleScreenWatchConfig = {
    enabled: false,
    windowHandle: 'screen',
    windowTitle: '主显示器全屏',
    goal: '帮我监测当前画面中的关键指标，并给出简洁的调节方向建议',
    intervalSec: 5,
    running: false,
  };

  private trackedRunIds = new Set<string>();
  private runMetaById = new Map<string, { taskId: string; provider: ProviderId }>();
  private screenWatchTimer: ReturnType<typeof setInterval> | null = null;
  private screenWatchBusy = false;
  private computeTimer: ReturnType<typeof setInterval> | null = null;
  private lastComputeRefreshMs = 0;
  private closed = false;

  private readonly onOrchestratorEventBound: (event: NormalizedEvent) => void;
  private readonly onComputeWatchBound: () => void;

  constructor(orchestrator: HarnessOrchestrator, localDaemonPort: number) {
    super();
    this.orchestrator = orchestrator;
    this.localDaemonPort = localDaemonPort;

    this.onOrchestratorEventBound = (event) => this.handleOrchestratorEvent(event);
    this.onComputeWatchBound = () => {
      void this.refreshComputeBrief(true);
    };

    this.orchestrator.on('event', this.onOrchestratorEventBound);
    this.orchestrator.on('compute-watch', this.onComputeWatchBound);
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopScreenWatchTimer();
    this.stopComputeTimer();
    this.orchestrator.off('event', this.onOrchestratorEventBound);
    this.orchestrator.off('compute-watch', this.onComputeWatchBound);
  }

  public getSnapshot(): MiracleSessionSnapshot {
    return {
      active: this.active,
      sessionId: this.sessionId,
      title: this.title,
      workspaceId: this.workspaceId,
      taskId: this.taskId,
      defaultProvider: this.defaultProvider,
      startedAt: this.startedAt,
      jarvisAutoListen: this.jarvisAutoListen,
      steps: this.steps.map((s) => ({ ...s })),
      currentStepIndex: this.currentStepIndex,
      telemetry: this.telemetry ? { ...this.telemetry, metrics: this.telemetry.metrics.map((m) => ({ ...m })) } : null,
      screenWatch: { ...this.screenWatch },
      latestReply: this.latestReply ? { ...this.latestReply } : null,
      recentReplies: this.recentReplies.map((r) => ({ ...r })),
      diaryNotes: this.diaryNotes.map((n) => ({ ...n })),
      compute: { ...this.compute },
      quotas: { ...this.quotas },
      pendingApprovals: this.orchestrator.approvals.listPending(),
      telemetryEndpointUrl: `http://127.0.0.1:${this.localDaemonPort}/api/miracle/telemetry`,
      updatedAt: nowIso(),
    };
  }

  private reconcilePendingReplyFromStore(): void {
    const pendingRunId =
      this.latestReply?.id.startsWith('pending-') && this.latestReply.runId
        ? this.latestReply.runId
        : undefined;
    if (!pendingRunId) return;
    const run = this.orchestrator.store.getRun(pendingRunId);
    if (!run || run.status === 'running' || run.status === 'queued') return;
    this.trackedRunIds.delete(run.id);
    this.runMetaById.delete(run.id);
    const fullText = run.finalText?.trim() || '';
    if (!fullText) return;
    const card: MiracleReplyCard = {
      id: `rep-${run.id.slice(0, 8)}`,
      runId: run.id,
      provider: run.provider,
      speaker: PROVIDER_SPEAKERS[run.provider] ?? '@AI',
      hudText: extractHudSummary(fullText, 76),
      fullText: fullText.slice(0, 4000),
      createdAt: nowIso(),
    };
    this.latestReply = card;
    this.recentReplies = [card, ...this.recentReplies.filter((r) => r.runId !== run.id)].slice(0, MAX_REPLIES);
  }

  public async getFreshSnapshot(): Promise<MiracleSessionSnapshot> {
    this.reconcilePendingReplyFromStore();
    if (Date.now() - this.lastComputeRefreshMs > 5000) {
      await this.refreshComputeBrief(false);
    }
    return this.getSnapshot();
  }

  private emitUpdated(): void {
    if (this.closed) return;
    const evt: MiracleUpdatedEvent = {
      type: 'miracle.updated',
      snapshot: this.getSnapshot(),
      ts: Date.now(),
    };
    this.emit('miracle', evt);
  }

  private resolveTargetWorkspaceAndTask(
    preferredWsId?: string,
    preferredTaskId?: string,
  ): { workspaceId?: string; taskId?: string } {
    let wsId = preferredWsId || this.workspaceId;
    let taskId = preferredTaskId || this.taskId;

    if (taskId) {
      const t = this.orchestrator.store.getTask(taskId);
      if (t) {
        wsId = t.workspaceId;
        return { workspaceId: wsId, taskId: t.id };
      }
      taskId = undefined;
    }

    if (!wsId) {
      const workspaces = this.orchestrator.store.listWorkspaces();
      wsId = workspaces[0]?.id;
    }

    if (wsId && !taskId) {
      const tasks = this.orchestrator.store.listTasks(wsId);
      taskId = tasks[0]?.id;
    }

    return { workspaceId: wsId, taskId };
  }

  public extractSopFromTask(taskId?: string, rawMarkdown?: string): Array<{ title: string; detail?: string }> {
    if (rawMarkdown && rawMarkdown.trim()) {
      return extractSopStepsFromMarkdown(rawMarkdown);
    }
    const target = this.resolveTargetWorkspaceAndTask(undefined, taskId);
    if (!target.taskId) return [];

    const runs = this.orchestrator.store.listRuns(target.taskId);
    // Walk newest-to-oldest completed assistant runs until we find actionable steps
    for (let i = runs.length - 1; i >= 0; i--) {
      const r = runs[i];
      if (!r.finalText?.trim()) continue;
      const steps = extractSopStepsFromMarkdown(r.finalText);
      if (steps.length >= 2) return steps;
    }
    // Fallback to single-step match or task spec
    for (let i = runs.length - 1; i >= 0; i--) {
      const r = runs[i];
      if (!r.finalText?.trim()) continue;
      const steps = extractSopStepsFromMarkdown(r.finalText);
      if (steps.length > 0) return steps;
    }
    const task = this.orchestrator.store.getTask(target.taskId);
    if (task?.specPath && fs.existsSync(task.specPath)) {
      try {
        const specText = fs.readFileSync(task.specPath, 'utf8');
        if (specText.trim()) return extractSopStepsFromMarkdown(specText);
      } catch {
        // ignore
      }
    }
    return [];
  }

  public async startSession(input: StartMiracleSessionInput = {}): Promise<MiracleSessionSnapshot> {
    const resolved = this.resolveTargetWorkspaceAndTask(input.workspaceId, input.taskId);
    this.active = true;
    this.sessionId = randomUUID();
    this.workspaceId = resolved.workspaceId;
    this.taskId = resolved.taskId;
    this.defaultProvider = input.defaultProvider ?? this.defaultProvider ?? 'gemini-local';
    this.jarvisAutoListen = input.jarvisAutoListen !== false;
    this.startedAt = nowIso();
    this.diaryNotes = [];
    this.recentReplies = [];
    this.latestReply = null;
    this.trackedRunIds.clear();

    const taskTitle = this.taskId ? this.orchestrator.store.getTask(this.taskId)?.title : undefined;
    this.title = (input.title?.trim() || taskTitle || '奇迹时间实验').slice(0, 48);

    const rawSteps =
      input.steps && input.steps.length > 0
        ? input.steps
        : this.extractSopFromTask(this.taskId);

    const ts = nowIso();
    this.steps = rawSteps.slice(0, MAX_STEPS).map((s, idx) => ({
      id: `step-${idx + 1}-${randomUUID().slice(0, 6)}`,
      title: clampText(s.title, 44),
      detail: s.detail ? clampText(s.detail, 240) : undefined,
      status: idx === 0 ? 'active' : 'pending',
      updatedAt: ts,
    }));
    this.currentStepIndex = 0;

    this.latestReply = {
      id: `sys-${randomUUID().slice(0, 6)}`,
      provider: 'system',
      speaker: '奇迹时刻',
      hudText:
        this.steps.length > 0
          ? `已开启「${this.title}」，共 ${this.steps.length} 步。说「问小组…」或「看屏幕」随时呼唤。`
          : `已开启「${this.title}」。可直接语音说「问小组…」或「记日记…」。`,
      fullText: `奇迹时刻已启动，共载入 ${this.steps.length} 个实验步骤。`,
      createdAt: ts,
    };

    this.startComputeTimer();
    await this.refreshComputeBrief(false);

    if (input.screenWatch?.enabled && input.screenWatch.goal?.trim()) {
      this.startScreenWatch({
        windowHandle: input.screenWatch.windowHandle,
        windowTitle: input.screenWatch.windowTitle,
        goal: input.screenWatch.goal,
        intervalSec: input.screenWatch.intervalSec,
      });
    } else {
      this.stopScreenWatch();
    }

    this.emitUpdated();
    return this.getSnapshot();
  }

  public stopSession(archiveToNotebook = true): {
    snapshot: MiracleSessionSnapshot;
    archivedEntryTitle?: string;
    archivedEntryId?: string;
  } {
    const wasActive = this.active;
    const prevTitle = this.title;
    const prevStartedAt = this.startedAt;
    const prevWsId = this.workspaceId;
    const prevTaskId = this.taskId;
    const prevSteps = [...this.steps];
    const prevNotes = [...this.diaryNotes];
    const prevReplies = [...this.recentReplies];
    const prevTelemetry = this.telemetry;

    this.stopScreenWatchTimer();
    this.stopComputeTimer();
    this.screenWatch = { ...this.screenWatch, enabled: false, running: false };
    this.active = false;
    this.emitUpdated();

    let archivedEntryTitle: string | undefined;
    let archivedEntryId: string | undefined;

    if (wasActive && archiveToNotebook && prevWsId) {
      const ws = this.orchestrator.store.getWorkspace(prevWsId);
      if (ws) {
        const elapsedMin = prevStartedAt
          ? Math.max(1, Math.round((Date.now() - Date.parse(prevStartedAt)) / 60_000))
          : 1;
        const doneCount = prevSteps.filter((s) => s.status === 'done').length;

        const mdLines: string[] = [
          `> 奇迹时间自动归档 · 时长约 **${elapsedMin} 分钟** · 完成步骤 **${doneCount}/${prevSteps.length}**`,
          '',
        ];

        if (prevSteps.length > 0) {
          mdLines.push('### 实验步骤执行情况');
          for (const st of prevSteps) {
            const mark = st.status === 'done' ? 'x' : ' ';
            const suffix = st.status === 'active' ? ' *(结束时停留)*' : st.status === 'skipped' ? ' *(已跳过)*' : '';
            mdLines.push(`- [${mark}] ${st.title}${suffix}`);
          }
          mdLines.push('');
        }

        if (prevTelemetry) {
          const metricStr = prevTelemetry.metrics.map((m) => `${m.k}: ${m.v}`).join(' · ');
          mdLines.push('### 最后一次实时监测快照');
          mdLines.push(`- **${prevTelemetry.label}**：${metricStr || '无数值'}`);
          if (prevTelemetry.cue) mdLines.push(`- 指引：${prevTelemetry.cue}`);
          mdLines.push('');
        }

        if (prevNotes.length > 0) {
          mdLines.push('### 现场语音/文字记录');
          for (const n of prevNotes) {
            const stepPrefix = n.stepTitle ? `[${n.stepTitle}] ` : '';
            const metricSuffix = n.telemetrySummary ? ` *(${n.telemetrySummary})*` : '';
            mdLines.push(`- ${stepPrefix}${n.text}${metricSuffix}`);
          }
          mdLines.push('');
        }

        if (prevReplies.length > 0) {
          mdLines.push('### 三剑客现场指导摘要');
          for (const r of prevReplies.slice(0, 8)) {
            mdLines.push(`- **${r.speaker}**：${r.hudText}`);
          }
          mdLines.push('');
        }

        const entryTitle = `奇迹时间 · ${prevTitle}`;
        const saved = upsertLabEntry(ws, {
          title: entryTitle,
          date: getLocalDateKey(),
          section: '奇迹时间记录',
          status: doneCount > 0 && doneCount === prevSteps.length ? 'verified' : 'exploring',
          tags: ['奇迹时间', 'RayNeo-iO'],
          bodyMd: mdLines.join('\n').trim(),
          sourceTaskId: prevTaskId,
          sourceTaskTitle: prevTaskId ? this.orchestrator.store.getTask(prevTaskId)?.title : undefined,
        });
        archivedEntryTitle = saved.entry.title;
        archivedEntryId = saved.entry.id;
      }
    }

    return {
      snapshot: this.getSnapshot(),
      archivedEntryTitle,
      archivedEntryId,
    };
  }

  public updateSop(input: MiracleSopUpdateInput): MiracleSessionSnapshot {
    const ts = nowIso();
    const syncActiveIndex = (nextIdx: number) => {
      if (this.steps.length === 0) {
        this.currentStepIndex = 0;
        return;
      }
      const clamped = Math.max(0, Math.min(this.steps.length - 1, nextIdx));
      this.currentStepIndex = clamped;
      this.steps = this.steps.map((s, idx) => {
        if (idx === clamped && s.status !== 'done') {
          return { ...s, status: 'active', updatedAt: ts };
        }
        if (idx !== clamped && s.status === 'active') {
          return { ...s, status: 'pending', updatedAt: ts };
        }
        return s;
      });
    };

    if (input.action === 'replace' && Array.isArray(input.steps)) {
      this.steps = input.steps.slice(0, MAX_STEPS).map((s, idx) => ({
        id: `step-${idx + 1}-${randomUUID().slice(0, 6)}`,
        title: clampText(s.title, 44),
        detail: s.detail ? clampText(s.detail, 240) : undefined,
        status: s.status ?? (idx === 0 ? 'active' : 'pending'),
        updatedAt: ts,
      }));
      const activeIdx = this.steps.findIndex((s) => s.status === 'active');
      this.currentStepIndex = activeIdx >= 0 ? activeIdx : 0;
    } else if (input.action === 'next' || input.action === 'complete') {
      if (this.steps.length > 0) {
        const cur = this.steps[this.currentStepIndex];
        if (cur) {
          this.steps[this.currentStepIndex] = { ...cur, status: 'done', updatedAt: ts };
        }
        if (this.currentStepIndex + 1 < this.steps.length) {
          syncActiveIndex(this.currentStepIndex + 1);
        }
      }
    } else if (input.action === 'prev') {
      if (this.steps.length > 0 && this.currentStepIndex > 0) {
        const prevIdx = this.currentStepIndex - 1;
        this.steps[prevIdx] = { ...this.steps[prevIdx], status: 'active', updatedAt: ts };
        syncActiveIndex(prevIdx);
      }
    } else if (input.action === 'select') {
      const targetIdx =
        typeof input.stepIndex === 'number'
          ? input.stepIndex
          : input.stepId
            ? this.steps.findIndex((s) => s.id === input.stepId)
            : -1;
      if (targetIdx >= 0 && targetIdx < this.steps.length) {
        if (this.steps[targetIdx].status === 'done') {
          this.steps[targetIdx] = { ...this.steps[targetIdx], status: 'active', updatedAt: ts };
        }
        syncActiveIndex(targetIdx);
      }
    } else if (input.action === 'add' && input.title?.trim()) {
      const newStep: MiracleSopStep = {
        id: `step-${randomUUID().slice(0, 8)}`,
        title: clampText(input.title.trim(), 44),
        detail: input.detail ? clampText(input.detail, 240) : undefined,
        status: this.steps.length === 0 ? 'active' : 'pending',
        updatedAt: ts,
      };
      if (typeof input.stepIndex === 'number' && input.stepIndex >= 0 && input.stepIndex <= this.steps.length) {
        this.steps.splice(input.stepIndex, 0, newStep);
      } else {
        this.steps.push(newStep);
      }
      this.steps = this.steps.slice(0, MAX_STEPS);
    } else if (input.action === 'remove') {
      const idx =
        typeof input.stepIndex === 'number'
          ? input.stepIndex
          : input.stepId
            ? this.steps.findIndex((s) => s.id === input.stepId)
            : -1;
      if (idx >= 0 && idx < this.steps.length) {
        this.steps.splice(idx, 1);
        syncActiveIndex(Math.min(this.currentStepIndex, Math.max(0, this.steps.length - 1)));
      }
    }

    this.emitUpdated();
    return this.getSnapshot();
  }

  public pushTelemetry(input: MiracleTelemetryInput): MiracleSessionSnapshot {
    const metrics: MiracleTelemetryMetric[] = Array.isArray(input.metrics)
      ? input.metrics
          .slice(0, 4)
          .map((m) => ({
            k: clampText(String(m?.k ?? ''), 12),
            v: clampText(String(m?.v ?? ''), 16),
          }))
          .filter((m) => m.k.length > 0 || m.v.length > 0)
      : [];

    const level: MiracleTelemetryLevel =
      input.level === 'alert' || input.level === 'warn' ? input.level : 'ok';

    this.telemetry = {
      source: clampText(input.source || 'script', 24),
      label: clampText(input.label || '实时监测', 24),
      metrics,
      cue: clampText(input.cue || '指标更新中', 56),
      level,
      updatedAt: nowIso(),
    };

    this.emitUpdated();
    return this.getSnapshot();
  }

  public addDiaryNote(input: MiracleDiaryAddInput): {
    note: MiracleDiaryNote;
    snapshot: MiracleSessionSnapshot;
  } {
    const clean = String(input.text ?? '').trim();
    if (!clean) {
      throw new Error('实验日记内容不能为空');
    }

    const activeStep = this.steps[this.currentStepIndex];
    const telemetrySummary = this.telemetry
      ? [
          this.telemetry.label,
          ...this.telemetry.metrics.map((m) => `${m.k}=${m.v}`),
        ]
          .filter(Boolean)
          .join(' ')
      : undefined;

    const note: MiracleDiaryNote = {
      id: `md-${randomUUID().slice(0, 8)}`,
      text: clean.slice(0, 500),
      stepTitle: activeStep?.title,
      telemetrySummary,
      createdAt: nowIso(),
      savedToNotebook: false,
    };

    this.diaryNotes = [note, ...this.diaryNotes].slice(0, MAX_DIARY_NOTES);
    this.latestReply = {
      id: `sys-diary-${randomUUID().slice(0, 6)}`,
      provider: 'system',
      speaker: '科研日记',
      hudText: `已记录：${clampText(clean, 54)}`,
      fullText: clean,
      createdAt: note.createdAt,
    };
    this.emitUpdated();
    return { note, snapshot: this.getSnapshot() };
  }

  public async askTeam(input: MiracleAskInput): Promise<{
    ok: boolean;
    runIds: string[];
    snapshot: MiracleSessionSnapshot;
  }> {
    const question = String(input.question ?? '').trim();
    if (!question) {
      throw new Error('提问内容不能为空');
    }

    const resolved = this.resolveTargetWorkspaceAndTask();
    if (!resolved.workspaceId || !resolved.taskId) {
      throw new Error('当前没有可关联的奇迹小组项目或对话，请先在电脑端打开一个项目对话');
    }
    this.workspaceId = resolved.workspaceId;
    this.taskId = resolved.taskId;

    const attachments: AttachmentItem[] = [];
    if (input.photoBase64 && input.photoBase64.trim()) {
      const ws = this.orchestrator.store.getWorkspace(resolved.workspaceId);
      if (ws) {
        const dir = path.join(ws.rootPath, '.theteam', 'miracle-captures');
        fs.mkdirSync(dir, { recursive: true });
        const ext = input.photoMime?.includes('png') ? '.png' : '.jpg';
        const fileName = input.photoName?.trim() || `miracle_${Date.now()}${ext}`;
        const safeName = fileName.replace(/[^A-Za-z0-9._-]/g, '_');
        const dest = path.join(dir, safeName);
        const rawB64 = input.photoBase64.replace(/^data:[^;]+;base64,/, '').trim();
        const buf = Buffer.from(rawB64, 'base64');
        fs.writeFileSync(dest, buf);
        attachments.push({
          id: randomUUID(),
          name: safeName,
          localPath: dest,
          mimeType: input.photoMime || 'image/jpeg',
          size: buf.length,
          isImage: true,
        });
      }
    }

    const activeStep = this.steps[this.currentStepIndex];
    const telemetryLine = this.telemetry
      ? `${this.telemetry.label}: ${this.telemetry.metrics.map((m) => `${m.k}=${m.v}`).join(', ')} (${this.telemetry.cue})`
      : '暂无实时指标';

    const miracleHiddenContext = [
      '[奇迹时间 · RayNeo AR 眼镜隐式现场上下文]',
      `- 当前实验：${this.title}`,
      activeStep
        ? `- 当前步骤（${this.currentStepIndex + 1}/${this.steps.length}）：${activeStep.title}${activeStep.detail ? `（详述：${activeStep.detail}）` : ''}`
        : '- 当前步骤：自由实验模式',
      `- 实时监测：${telemetryLine}`,
      `- 通用指标推流口：如需编写 Python/MATLAB 实时监测脚本，可直接 POST http://127.0.0.1:${this.localDaemonPort}/api/miracle/telemetry（JSON: {label, metrics:[{k,v}], cue, level:"ok"|"warn"|"alert"}），即可零延迟显示在眼镜左上舱。`,
      '- 镜显输出规范：请务必在回复第一行输出 `【镜显】` + 不超过 55 字的直接可执行动作结论（供眼镜单绿屏秒读），换行后再写详细分析；若需往眼镜实验清单动态追加下一步，可另起一行写 `[MIRACLE_SOP_ADD: 新步骤标题]`。',
    ].join('\n');

    const visibleUserMessage = `🥽 ${question}`;

    const runIds: string[] = [];
    if (input.provider === 'trio') {
      const runs = await this.orchestrator.startParallelReview({
        workspaceId: resolved.workspaceId,
        taskId: resolved.taskId,
        providers: ['gemini-local', 'claude-vps', 'codex-local'],
        userMessage: visibleUserMessage,
        hiddenContext: miracleHiddenContext,
      });
      for (const r of runs) {
        this.trackedRunIds.add(r.id);
        runIds.push(r.id);
      }
    } else {
      const targetProvider: ProviderId = input.provider ?? this.defaultProvider;
      const run = await this.orchestrator.startRun({
        workspaceId: resolved.workspaceId,
        taskId: resolved.taskId,
        provider: targetProvider,
        permission: 'guided',
        sessionStrategy: 'resume',
        userMessage: visibleUserMessage,
        hiddenContext: miracleHiddenContext,
        attachments: attachments.length > 0 ? attachments : undefined,
      });
      this.trackedRunIds.add(run.id);
      runIds.push(run.id);
    }

    const speakerLabel =
      input.provider === 'trio' ? '三剑客并行' : PROVIDER_SPEAKERS[input.provider ?? this.defaultProvider];
    this.latestReply = {
      id: `pending-${randomUUID().slice(0, 6)}`,
      runId: runIds[0],
      provider: input.provider === 'trio' ? 'system' : (input.provider ?? this.defaultProvider),
      speaker: speakerLabel,
      hudText: `思考中：${clampText(question, 42)}`,
      fullText: `正在等待 ${speakerLabel} 响应：${question}`,
      createdAt: nowIso(),
    };
    this.emitUpdated();
    return { ok: true, runIds, snapshot: this.getSnapshot() };
  }

  public async listDesktopWindows(): Promise<MiracleDesktopWindow[]> {
    const base: MiracleDesktopWindow[] = [
      { handle: 'screen', title: '主显示器全屏', processName: 'Desktop' },
    ];
    if (process.platform !== 'win32') return base;

    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle.Trim().Length -gt 0 } | ForEach-Object {',
      '  [PSCustomObject]@{ handle = $_.MainWindowHandle.ToInt64().ToString(); title = $_.MainWindowTitle.Trim(); processName = $_.ProcessName }',
      '} | ConvertTo-Json -Compress',
    ].join('\n');

    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-Command', ps],
        { timeout: 8000, windowsHide: true },
      );
      const raw = stdout.trim();
      if (!raw) return base;
      const parsed = JSON.parse(raw) as MiracleDesktopWindow | MiracleDesktopWindow[];
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const w of arr) {
        if (w?.handle && w?.title) {
          base.push({
            handle: String(w.handle),
            title: String(w.title).slice(0, 72),
            processName: String(w.processName || ''),
          });
        }
      }
    } catch {
      // Return primary screen fallback
    }
    return base;
  }

  public startScreenWatch(input: MiracleScreenWatchStartInput): MiracleSessionSnapshot {
    const intervalSec = Math.max(3, Math.min(30, Math.round(input.intervalSec ?? 5)));
    this.screenWatch = {
      enabled: true,
      windowHandle: input.windowHandle?.trim() || 'screen',
      windowTitle: clampText(input.windowTitle?.trim() || '主显示器全屏', 48),
      goal: clampText(input.goal.trim() || '监测画面关键指标并给出简洁调节指引', 160),
      intervalSec,
      running: true,
      lastRunAt: this.screenWatch.lastRunAt,
      lastError: undefined,
    };

    this.stopScreenWatchTimer();
    this.screenWatchTimer = setInterval(() => {
      void this.snapScreenWatchNow();
    }, intervalSec * 1000);
    this.screenWatchTimer.unref?.();

    this.emitUpdated();
    void this.snapScreenWatchNow();
    return this.getSnapshot();
  }

  public stopScreenWatch(): MiracleSessionSnapshot {
    this.stopScreenWatchTimer();
    this.screenWatch = {
      ...this.screenWatch,
      enabled: false,
      running: false,
    };
    if (this.telemetry?.source === 'screen-watch') {
      this.telemetry = null;
    }
    this.emitUpdated();
    return this.getSnapshot();
  }

  private stopScreenWatchTimer(): void {
    if (this.screenWatchTimer) {
      clearInterval(this.screenWatchTimer);
      this.screenWatchTimer = null;
    }
  }

  public async snapScreenWatchNow(overrideGoal?: string): Promise<MiracleSessionSnapshot> {
    if (this.screenWatchBusy || this.closed) return this.getSnapshot();
    this.screenWatchBusy = true;

    const goal = overrideGoal?.trim() || this.screenWatch.goal || '监测当前画面指标并给出一句简洁调节指引';
    const handle = this.screenWatch.windowHandle || 'screen';
    const tmpFile = path.join(os.tmpdir(), `miracle_watch_${Date.now()}.jpg`);

    try {
      const captured = await this.captureWindowsScreenOrWindow(handle, tmpFile);
      if (!captured) {
        this.screenWatch = {
          ...this.screenWatch,
          lastError: '窗口截图失败，请确认目标窗口未最小化',
        };
        this.emitUpdated();
        return this.getSnapshot();
      }

      const result = await this.analyzeWatchImage(tmpFile, goal, this.screenWatch.windowTitle);
      this.screenWatch = {
        ...this.screenWatch,
        lastRunAt: nowIso(),
        lastError: undefined,
      };
      this.pushTelemetry({
        source: 'screen-watch',
        label: result.label || this.screenWatch.windowTitle || '视觉监测',
        metrics: result.metrics,
        cue: result.cue,
        level: result.level,
      });
      return this.getSnapshot();
    } catch (err) {
      this.screenWatch = {
        ...this.screenWatch,
        lastRunAt: nowIso(),
        lastError: clampText(err instanceof Error ? err.message : String(err), 64),
      };
      this.emitUpdated();
      return this.getSnapshot();
    } finally {
      this.screenWatchBusy = false;
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
    }
  }

  private async captureWindowsScreenOrWindow(handle: string, outJpegPath: string): Promise<boolean> {
    if (process.platform !== 'win32') return false;
    const safeOut = outJpegPath.replace(/'/g, "''");
    const isWindow = /^\d+$/.test(handle);

    const ps = [
      'Add-Type -AssemblyName System.Drawing',
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type @"',
      'using System;',
      'using System.Runtime.InteropServices;',
      'public class WinRectHelper {',
      '  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }',
      '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);',
      '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
      '}',
      '"@',
      '$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
      '$x = $bounds.X; $y = $bounds.Y; $w = $bounds.Width; $h = $bounds.Height',
      isWindow
        ? [
            `$hwnd = [IntPtr]::new([Int64]${handle})`,
            '$rect = New-Object WinRectHelper+RECT',
            'if (-not [WinRectHelper]::IsIconic($hwnd) -and [WinRectHelper]::GetWindowRect($hwnd, [ref]$rect)) {',
            '  $rw = $rect.Right - $rect.Left; $rh = $rect.Bottom - $rect.Top',
            '  if ($rw -gt 40 -and $rh -gt 40) { $x = $rect.Left; $y = $rect.Top; $w = $rw; $h = $rh }',
            '}',
          ].join('\n')
        : '',
      '$bmp = New-Object System.Drawing.Bitmap($w, $h)',
      '$g = [System.Drawing.Graphics]::FromImage($bmp)',
      '$g.CopyFromScreen($x, $y, 0, 0, $bmp.Size)',
      '$g.Dispose()',
      '$maxW = 1024',
      'if ($w -gt $maxW) {',
      '  $nh = [int]([Math]::Round($h * ($maxW / [double]$w)))',
      '  $resized = New-Object System.Drawing.Bitmap($maxW, $nh)',
      '  $g2 = [System.Drawing.Graphics]::FromImage($resized)',
      '  $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
      '  $g2.DrawImage($bmp, 0, 0, $maxW, $nh)',
      '  $g2.Dispose(); $bmp.Dispose(); $bmp = $resized',
      '}',
      `$bmp.Save('${safeOut}', [System.Drawing.Imaging.ImageFormat]::Jpeg)`,
      '$bmp.Dispose()',
      'Write-Output "OK"',
    ].join('\n');

    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-Command', ps],
        { timeout: 10_000, windowsHide: true },
      );
      return stdout.includes('OK') && fs.existsSync(outJpegPath);
    } catch {
      return false;
    }
  }

  private async analyzeWatchImage(
    jpegPath: string,
    goal: string,
    windowTitle: string,
  ): Promise<{ label: string; metrics: MiracleTelemetryMetric[]; cue: string; level: MiracleTelemetryLevel }> {
    const apiKey = discoverGeminiApiKey();

    if (apiKey) {
      // Fast isolated track via official google-genai Interactions API (zero main-chat pollution)
      const pyScript = `
import base64, json, os, sys, winreg
from google import genai

def detect_win_proxy():
    for k in ('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'):
        if os.environ.get(k):
            return
    try:
        key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
        enabled, _ = winreg.QueryValueEx(key, "ProxyEnable")
        server, _ = winreg.QueryValueEx(key, "ProxyServer")
        if enabled and server:
            url = server if "://" in server else f"http://{server}"
            os.environ["HTTPS_PROXY"] = url
            os.environ["HTTP_PROXY"] = url
    except Exception:
        pass

detect_win_proxy()
img_path, goal, win_title = sys.argv[1], sys.argv[2], sys.argv[3]
with open(img_path, "rb") as f:
    b64 = base64.b64encode(f.read()).decode("ascii")

prompt = (
    "你是戴在科研人员眼前的 AR 眼镜视觉监测助手。请观察这张实验室软件/仪器画面，"
    f"窗口名：{win_title}，监测目标：{goal}。\\n"
    "严格只输出一行纯 JSON，不要任何 Markdown 代码块或多余解释：\\n"
    '{"label":"短标题(<=12字)","metrics":[{"k":"键(<=8字)","v":"值(<=12字)"}],"cue":"一句话直接可执行调节方向(<=38字，如光斑偏左请右旋微调)","level":"ok|warn|alert"}'
)

client = genai.Client(api_key=os.environ["MIRACLE_VISION_KEY"])
text = ""
for model in ("gemini-helium", "gemini-4-hydrogen", "gemini-3.5-flash-lite"):
    try:
        resp = client.interactions.create(
            model=model,
            input=[
                {"type": "text", "text": prompt},
                {"type": "image", "data": b64, "mime_type": "image/jpeg"},
            ],
            generation_config={"thinking_level": "low"},
        )
        parts = [getattr(o, "text", "") for o in (getattr(resp, "outputs", None) or []) if getattr(o, "type", "") == "text"]
        text = "\\n".join(p for p in parts if p).strip()
        if text:
            break
    except Exception as exc:
        err_s = str(exc)
        if any(k in err_s for k in ("503", "UNAVAILABLE", "404", "NOT_FOUND")):
            continue
        raise

print(text)
`;
      try {
        const { stdout } = await execFileAsync(
          'python',
          ['-c', pyScript, jpegPath, goal, windowTitle],
          {
            timeout: 25_000,
            windowsHide: true,
            env: {
              ...process.env,
              MIRACLE_VISION_KEY: apiKey,
              PYTHONUTF8: '1',
            },
          },
        );
        const parsed = this.parseVisionJson(stdout, windowTitle);
        if (parsed) return parsed;
      } catch (err) {
        // Fall through to ephemeral sideAsk fallback if Python/Gemini fails
        console.warn('[MiracleTime] Fast Gemini vision watch error, trying fallback:', err);
      }
    }

    // Fallback track: isolated ephemeral sideAsk (zero main-chat pollution)
    const resolved = this.resolveTargetWorkspaceAndTask();
    if (resolved.workspaceId) {
      const out = await this.orchestrator.sideAsk(
        {
          workspaceId: resolved.workspaceId,
          taskId: resolved.taskId,
          provider: this.defaultProvider,
          selectedText: `窗口：${windowTitle}\n截图路径：${jpegPath}`,
          question: `请读取截图 ${jpegPath} 并按目标「${goal}」输出一行纯 JSON：{"label":"<=12字","metrics":[{"k":"键","v":"值"}],"cue":"<=38字调节指引","level":"ok|warn|alert"}`,
        },
        { signal: new AbortController().signal, onDelta: () => {} },
      );
      const parsed = this.parseVisionJson(out.text, windowTitle);
      if (parsed) return parsed;
      return {
        label: clampText(windowTitle, 16),
        metrics: [],
        cue: extractHudSummary(out.text, 48),
        level: 'ok',
      };
    }

    throw new Error('未检测到可用视觉通道（请配置 GEMINI_API_KEY 或打开奇迹小组项目）');
  }

  private parseVisionJson(
    raw: string,
    fallbackLabel: string,
  ): { label: string; metrics: MiracleTelemetryMetric[]; cue: string; level: MiracleTelemetryLevel } | null {
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      const obj = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
      const metrics: MiracleTelemetryMetric[] = Array.isArray(obj.metrics)
        ? obj.metrics.slice(0, 3).map((m) => {
            const mo = (m ?? {}) as Record<string, unknown>;
            return {
              k: clampText(String(mo.k ?? ''), 10),
              v: clampText(String(mo.v ?? ''), 14),
            };
          })
        : [];
      const lv = obj.level === 'alert' || obj.level === 'warn' ? obj.level : 'ok';
      return {
        label: clampText(String(obj.label ?? fallbackLabel), 18),
        metrics,
        cue: clampText(String(obj.cue ?? '画面稳定'), 50),
        level: lv,
      };
    } catch {
      return null;
    }
  }

  private startComputeTimer(): void {
    this.stopComputeTimer();
    this.computeTimer = setInterval(() => {
      void this.refreshComputeBrief(true);
    }, 10_000);
    this.computeTimer.unref?.();
  }

  private stopComputeTimer(): void {
    if (this.computeTimer) {
      clearInterval(this.computeTimer);
      this.computeTimer = null;
    }
  }

  public async refreshComputeBrief(emitAfter = false): Promise<MiracleComputeBrief> {
    this.lastComputeRefreshMs = Date.now();
    try {
      const [localMetrics, nodes, watches] = await Promise.all([
        this.orchestrator.compute.getLocalMetrics().catch(() => null),
        Promise.resolve(this.orchestrator.store.listComputeNodes()),
        Promise.resolve(this.orchestrator.store.listActiveComputeWatches()),
      ]);

      const firstGpu = localMetrics?.gpus?.[0];
      const gpuPct = typeof firstGpu?.utilizationPct === 'number' ? Math.round(firstGpu.utilizationPct) : undefined;
      const gpuTempC = typeof firstGpu?.temperatureC === 'number' ? Math.round(firstGpu.temperatureC) : undefined;
      const vramUsedGb =
        typeof firstGpu?.memoryUsedMiB === 'number' ? Number((firstGpu.memoryUsedMiB / 1024).toFixed(1)) : undefined;
      const vramTotalGb =
        typeof firstGpu?.memoryTotalMiB === 'number' ? Number((firstGpu.memoryTotalMiB / 1024).toFixed(1)) : undefined;
      const cpuPct = typeof localMetrics?.cpuPercent === 'number' ? Math.round(localMetrics.cpuPercent) : undefined;
      const activeWatches = watches.filter((w) => w.status === 'watching');
      const activeJobs = activeWatches.length;
      const primaryWatch = activeWatches[0];
      const runningJobLabel = primaryWatch?.label;
      const runningJobNode = primaryWatch?.nodeName;
      const runningJobElapsedMin = primaryWatch?.startedAt
        ? Math.max(0, Math.round((Date.now() - Date.parse(primaryWatch.startedAt)) / 60_000))
        : undefined;
      const onlineNodes = Math.max(1, nodes.length);

      const parts: string[] = [];
      if (gpuPct !== undefined) {
        parts.push(gpuTempC !== undefined ? `GPU ${gpuPct}% ${gpuTempC}°C` : `GPU ${gpuPct}%`);
      } else if (cpuPct !== undefined) {
        parts.push(`CPU ${cpuPct}%`);
      }
      if (activeJobs > 0) {
        parts.push(runningJobLabel ? `${clampText(runningJobLabel, 10)} 跑中` : `${activeJobs} 任务运行`);
      } else {
        parts.push('算力空闲');
      }

      this.compute = {
        summaryLine: parts.join(' · ') || '算力在线',
        gpuPct,
        gpuTempC,
        vramUsedGb,
        vramTotalGb,
        cpuPct,
        activeJobs,
        runningJobLabel,
        runningJobNode,
        runningJobElapsedMin,
        onlineNodes,
        updatedAt: nowIso(),
      };
      this.refreshQuotaBrief();
      if (emitAfter) {
        this.emitUpdated();
      }
    } catch {
      // Keep last known compute brief
    }
    return this.compute;
  }

  private refreshQuotaBrief(): void {
    try {
      const stored = this.orchestrator.store.listProviderQuotas();
      const byId = new Map(stored.map((q) => [q.provider, normalizeStoredQuota(q)]));
      if (!byId.has('codex-local')) {
        const localCodex = readCodexLocalQuota();
        if (localCodex) byId.set('codex-local', localCodex);
      }

      const pickPct = (id: ProviderId): number | null => {
        const q = byId.get(id);
        if (!q) return null;
        const val = q.fiveHourRemainingPct ?? q.remainingPct;
        return typeof val === 'number' && Number.isFinite(val) ? Math.round(val) : null;
      };

      const claudePct = pickPct('claude-vps');
      const geminiPct = pickPct('gemini-local');
      const codexPct = pickPct('codex-local');
      const fmt = (name: string, v: number | null) => `${name} ${v === null ? '--' : `${v}%`}`;

      this.quotas = {
        claudePct,
        geminiPct,
        codexPct,
        summaryLine: `${fmt('Claude', claudePct)} ${fmt('Gemini', geminiPct)} ${fmt('Codex', codexPct)}`,
        updatedAt: nowIso(),
      };
    } catch {
      // Keep previous quota brief
    }
  }

  private handleOrchestratorEvent(event: NormalizedEvent): void {
    if (this.closed) return;

    // 1. Always forward approval updates immediately when Miracle Time is active (or any approval arrives)
    if (
      event.type === 'approval.required' ||
      event.type === 'approval.updated' ||
      event.type === 'approval.resolved'
    ) {
      this.emitUpdated();
      return;
    }

    if (event.type === 'quota.updated') {
      this.refreshQuotaBrief();
      this.emitUpdated();
      return;
    }

    if (event.type === 'run.created') {
      this.runMetaById.set(event.runId, {
        taskId: event.record.taskId,
        provider: event.record.provider,
      });
      return;
    }

    if (event.type === 'run.error' && this.trackedRunIds.has(event.runId)) {
      const meta = this.runMetaById.get(event.runId);
      const speaker = meta ? (PROVIDER_SPEAKERS[meta.provider] ?? '@AI') : '@AI';
      this.latestReply = {
        id: `err-${event.runId.slice(0, 8)}`,
        runId: event.runId,
        provider: meta?.provider ?? 'system',
        speaker,
        hudText: `调用异常：${clampText(event.message || '请检查模型状态', 56)}`,
        fullText: event.message || '模型返回异常',
        createdAt: nowIso(),
      };
      this.emitUpdated();
      return;
    }

    // 2. Capture completed runs belonging to glasses questions (even if PC session wasn't formally started!)
    //    or belonging to the active bound Miracle Time task
    if (event.type === 'run.completed') {
      const meta = this.runMetaById.get(event.runId);
      const isTracked = this.trackedRunIds.has(event.runId);
      const lookupTaskId = meta?.taskId ?? this.taskId;
      const belongsToActiveTask = Boolean(this.active && this.taskId && lookupTaskId === this.taskId);
      this.runMetaById.delete(event.runId);
      if (!isTracked && !belongsToActiveTask) return;
      this.trackedRunIds.delete(event.runId);

      const run =
        this.orchestrator.store.getRun(event.runId) ??
        (lookupTaskId ? this.orchestrator.store.listRuns(lookupTaskId).find((r) => r.id === event.runId) : undefined);
      if (!run) return;

      const fullText = run.finalText?.trim() || '';
      if (!fullText) {
        if (this.latestReply?.runId === run.id && this.latestReply.id.startsWith('pending-')) {
          this.latestReply = {
            id: `done-${run.id.slice(0, 8)}`,
            runId: run.id,
            provider: run.provider,
            speaker: PROVIDER_SPEAKERS[run.provider] ?? '@AI',
            hudText: '本轮已完成，未返回文本内容。',
            fullText: '本轮已完成，未返回文本内容。',
            createdAt: nowIso(),
          };
          this.emitUpdated();
        }
        return;
      }

      const card: MiracleReplyCard = {
        id: `rep-${run.id.slice(0, 8)}`,
        runId: run.id,
        provider: run.provider,
        speaker: PROVIDER_SPEAKERS[run.provider] ?? '@AI',
        hudText: extractHudSummary(fullText, 76),
        fullText: fullText.slice(0, 4000),
        createdAt: nowIso(),
      };
      this.latestReply = card;
      this.recentReplies = [card, ...this.recentReplies.filter((r) => r.runId !== run.id)].slice(0, MAX_REPLIES);

      // Apply any dynamic SOP directives emitted by The Team agents!
      const directives = parseDynamicSopDirectives(fullText);
      for (const newTitle of directives.addSteps) {
        this.steps.push({
          id: `step-ai-${randomUUID().slice(0, 6)}`,
          title: clampText(newTitle, 44),
          status: this.steps.length === 0 ? 'active' : 'pending',
          updatedAt: nowIso(),
        });
      }
      if (this.steps.length > MAX_STEPS) {
        this.steps = this.steps.slice(0, MAX_STEPS);
      }
      if (directives.advanceNext && this.steps.length > 0) {
        this.updateSop({ action: 'next' });
        return;
      }

      this.emitUpdated();
    }
  }
}
