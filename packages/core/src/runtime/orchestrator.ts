import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type {
  ActiveRunSummary,
  ApprovalDecision,
  ApprovalRequest,
  BlindProposalInput,
  ComputeJobKind,
  ComputePolicy,
  ComputeWatchNotifyMode,
  ComputeWatchRecord,
  DailyActivityOverview,
  DailyDigestRecord,
  GoalSession,
  GoalUpdatedEvent,
  ImportVpsSessionInput,
  ImportVpsSessionResult,
  InteractiveQuestionRequest,
  InteractiveQuestionResolution,
  LabEntryStatus,
  LabNotebookDocument,
  LabNotebookEntry,
  NormalizedEvent,
  ParallelReviewInput,
  ProviderHealth,
  ProviderId,
  ReasoningEffort,
  ResearchGraph,
  ResearchNodeProposal,
  ResearchNodeStatus,
  ResearchOrganizeMode,
  ResearchOrganizeProposal,
  ResearchStageProposal,
  RewindPreviewResult,
  RewindTaskResult,
  RoundtableInput,
  RunRecord,
  RunRequest,
  SaveLabEntryInput,
  SideAskInput,
  StartGoalInput,
  StartRunInput,
  VpsClaudeSessionSummary,
  WorkspaceConfig,
} from '@theteam/shared';
import {
  BLIND_PROPOSAL_PREFIX,
  COLAB_COMPUTE_NODE_ID,
  DISPATCH_NEEDS_CONFIRMATION_MARKER,
  dispatchNeedsConfirmation,
  formatDispatchMessage,
  parseDispatchMessage,
  type ColabAccelerator,
} from '@theteam/shared';
import type {
  ComputeToolBridge,
  ConnectorToolBridge,
  ContextMemoryBridge,
  LiteratureToolBridge,
  PeerConsultHandler,
  PeerConsultRequest,
  PeerConsultResult,
  PeerDispatchCancelHandler,
  PeerDispatchCancelResult,
  PeerDispatchHandler,
  PeerDispatchRequest,
  PeerDispatchResult,
  PeerRunStatus,
  PeerRunStatusHandler,
  WorkerAdapter,
} from '../adapters/types.js';
import { ComputeManager, computeWorkspaceSubdir } from '../bridge/compute-manager.js';
import { ComputeWatchdog } from '../bridge/compute-watchdog.js';
import { LiteratureService } from '../bridge/literature-service.js';
import { ConnectorManager } from '../bridge/connector-manager.js';
import { NasStorageManager } from '../bridge/nas-storage.js';
import { GDriveStorageManager } from '../bridge/gdrive-storage.js';
import {
  extractReferencedPs1Paths,
  lintPowerShellScript,
  resolveWorkspacePs1Path,
} from '../bridge/ps-lint.js';
import { FileCheckpointManager } from './file-checkpoint.js';
import { extractDocumentTextAsync, isExtractableDocumentPath } from './document-extractor.js';
import { LocalCodexAdapter } from '../adapters/local-codex.js';
import { LocalGeminiAdapter } from '../adapters/local-gemini.js';
import { VpsClaudeAdapter } from '../adapters/vps-claude.js';
import {
  fetchVpsClaudeSessionPayload,
  formatTurnsMarkdown,
  formatVpsMemorySection,
  listVpsClaudeSessions,
} from '../bridge/claudeweb-importer.js';
import {
  ContextEngine,
  GRILL_ME_PROTOCOL_PROMPT,
  extractHandoffBlock,
  stripHandoffBlock,
} from '../context/context-engine.js';
import { ContextMemoryIndex } from '../context/context-memory-index.js';
import { VirtualPathMapper } from '../bridge/virtual-fs.js';
import {
  DEFAULT_LAB_SECTION,
  buildWorkspaceImageResolver,
  getLocalDateKey,
  normalizeLabEntryFigures,
  readLabNotebook,
  upsertLabEntry,
} from '../storage/lab-notebook-store.js';
import { HarnessStore } from '../storage/workspace-store.js';
import { ApprovalGate } from './approval-gate.js';
import { QuestionGate } from './question-gate.js';
import {
  GOAL_VERIFY_NEEDS_FIX_MARKER,
  buildGoalIterationHiddenContext,
  buildGoalPeerVerifyPrompt,
  parseGoalControlSignals,
} from './goal-engine.js';
import { detectArtifactFromPath, scanTextForArtifacts } from './artifact-detector.js';
import { ConcurrencyController } from './concurrency.js';
import { SkillRegistry } from './skill-registry.js';

export const RESEARCH_DRAFT_START = '<!-- RESEARCH_DRAFT_START -->';
export const RESEARCH_DRAFT_END = '<!-- RESEARCH_DRAFT_END -->';

export const RESEARCH_ORGANIZE_START = '<!-- RESEARCH_ORGANIZE_START -->';
export const RESEARCH_ORGANIZE_END = '<!-- RESEARCH_ORGANIZE_END -->';

const VALID_RESEARCH_STATUSES = new Set<ResearchNodeStatus>(['exploring', 'active', 'verified', 'rejected']);

export function parseResearchOrganizeProposal(
  rawText: string,
  graph: ResearchGraph,
  meta: {
    workspaceId: string;
    mode: ResearchOrganizeMode;
    provider: ProviderId;
    model?: string;
  },
): ResearchOrganizeProposal | null {
  const end = rawText.lastIndexOf(RESEARCH_ORGANIZE_END);
  if (end === -1) return null;
  const start = rawText.lastIndexOf(RESEARCH_ORGANIZE_START, end);
  if (start === -1) return null;
  let inner = rawText.slice(start + RESEARCH_ORGANIZE_START.length, end).trim();
  inner = inner.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(inner);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    parsed = obj as Record<string, unknown>;
  } catch {
    return null;
  }

  const existingStageById = new Map(graph.stages.map((s) => [s.id, s]));
  const existingNodeById = new Map(graph.nodes.map((n) => [n.id, n]));

  const stagesOut: ResearchStageProposal[] = [];
  const rawStages = Array.isArray(parsed.stages) ? parsed.stages : [];
  rawStages.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const o = item as Record<string, unknown>;
    const rawId = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : undefined;
    const existingStage = rawId ? existingStageById.get(rawId) : undefined;
    const title = typeof o.title === 'string' ? o.title.trim().slice(0, 40) : '';
    const rawAction = typeof o.action === 'string' ? o.action.trim() : '';
    const orderIndex = typeof o.orderIndex === 'number' && Number.isFinite(o.orderIndex) ? o.orderIndex : idx;
    const color = typeof o.color === 'string' && o.color.trim() ? o.color.trim().slice(0, 24) : existingStage?.color;

    if (rawAction === 'remove' && existingStage) {
      stagesOut.push({
        id: existingStage.id,
        title: existingStage.title,
        orderIndex,
        color: existingStage.color,
        action: 'remove',
        previousTitle: existingStage.title,
      });
      return;
    }
    if (!title) return;
    if (existingStage) {
      const action: ResearchStageProposal['action'] = title !== existingStage.title ? 'rename' : 'keep';
      stagesOut.push({
        id: existingStage.id,
        title,
        orderIndex,
        color,
        action,
        previousTitle: existingStage.title,
      });
    } else {
      stagesOut.push({
        title,
        orderIndex,
        color,
        action: 'create',
      });
    }
  });

  const nodesOut: ResearchNodeProposal[] = [];
  const rawNodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  rawNodes.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const o = item as Record<string, unknown>;
    const rawId = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : undefined;
    const existingNode = rawId ? existingNodeById.get(rawId) : undefined;
    if (meta.mode === 'simplify' && !existingNode) return;

    const title = typeof o.title === 'string' ? o.title.trim().slice(0, 60) : '';
    if (!title) return;
    const summary = typeof o.summary === 'string' ? o.summary.trim().slice(0, 80) : '';
    const stageTitle = typeof o.stageTitle === 'string' ? o.stageTitle.trim().slice(0, 40) : '';
    const rawStatus = typeof o.status === 'string' ? (o.status.trim() as ResearchNodeStatus) : undefined;
    const status: ResearchNodeStatus =
      rawStatus && VALID_RESEARCH_STATUSES.has(rawStatus)
        ? rawStatus
        : existingNode?.status ?? 'exploring';
    const refKey =
      (typeof o.refKey === 'string' && o.refKey.trim()) ||
      existingNode?.id ||
      `new-node-${idx + 1}`;

    let metrics: Record<string, string | number | boolean> | undefined;
    if (o.metrics && typeof o.metrics === 'object' && !Array.isArray(o.metrics)) {
      const cleanM: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(o.metrics as Record<string, unknown>)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          cleanM[k] = v;
        }
      }
      if (Object.keys(cleanM).length > 0) metrics = cleanM;
    }

    const parentRefs = Array.isArray(o.parentRefs)
      ? o.parentRefs.map((p) => String(p ?? '').trim()).filter(Boolean)
      : undefined;

    const prevStageTitle = existingNode?.stageId
      ? existingStageById.get(existingNode.stageId)?.title ?? ''
      : '';

    nodesOut.push({
      id: existingNode?.id,
      refKey,
      title,
      summary,
      stageTitle: stageTitle || prevStageTitle,
      status,
      cardMd: typeof o.cardMd === 'string' ? o.cardMd.trim() : undefined,
      metrics,
      rejectReason: typeof o.rejectReason === 'string' ? o.rejectReason.trim() : undefined,
      reconsiderWhen: typeof o.reconsiderWhen === 'string' ? o.reconsiderWhen.trim() : undefined,
      parentRefs,
      action: existingNode ? 'update' : 'create',
      ...(existingNode
        ? {
            previousTitle: existingNode.title,
            previousSummary: existingNode.summary ?? '',
            previousStageTitle: prevStageTitle,
            previousStatus: existingNode.status,
          }
        : {}),
    });
  });

  const edgesOut: Array<{ fromRef: string; toRef: string }> = [];
  const rawEdges = Array.isArray(parsed.edges) ? parsed.edges : [];
  for (const e of rawEdges) {
    if (!e || typeof e !== 'object') continue;
    const o = e as Record<string, unknown>;
    const fromRef = typeof o.fromRef === 'string' ? o.fromRef.trim() : typeof o.from === 'string' ? o.from.trim() : '';
    const toRef = typeof o.toRef === 'string' ? o.toRef.trim() : typeof o.to === 'string' ? o.to.trim() : '';
    if (fromRef && toRef && fromRef !== toRef) {
      edgesOut.push({ fromRef, toRef });
    }
  }

  return {
    workspaceId: meta.workspaceId,
    mode: meta.mode,
    rationale: typeof parsed.rationale === 'string' ? parsed.rationale.trim().slice(0, 400) : '',
    stages: stagesOut,
    nodes: nodesOut,
    edges: edgesOut,
    provider: meta.provider,
    model: meta.model,
    generatedAt: new Date().toISOString(),
  };
}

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

const DOC_SYNC_START = '<!-- THETEAM_DOC_START -->';
const DOC_SYNC_END = '<!-- THETEAM_DOC_END -->';
export const DOC_SYNC_SPEC_START = '<!-- THETEAM_SPEC_START -->';
export const DOC_SYNC_SPEC_END = '<!-- THETEAM_SPEC_END -->';
export const DOC_SYNC_MEMORY_START = '<!-- THETEAM_MEMORY_START -->';
export const DOC_SYNC_MEMORY_END = '<!-- THETEAM_MEMORY_END -->';
export const DAILY_DIGEST_START = '<!-- THETEAM_DIGEST_START -->';
export const DAILY_DIGEST_END = '<!-- THETEAM_DIGEST_END -->';
export const LAB_EXTRACT_START = '<!-- THETEAM_LAB_START -->';
export const LAB_EXTRACT_END = '<!-- THETEAM_LAB_END -->';
export const LAB_POLISH_START = '<!-- THETEAM_LAB_POLISH_START -->';
export const LAB_POLISH_END = '<!-- THETEAM_LAB_POLISH_END -->';

export function extractMarkedMarkdown(raw: string, startMarker: string, endMarker: string): string {
  const end = raw.lastIndexOf(endMarker);
  if (end !== -1) {
    const start = raw.lastIndexOf(startMarker, end);
    if (start !== -1) {
      let inner = raw.slice(start + startMarker.length, end).trim();
      inner = inner.replace(/^```(?:markdown|md)?\s*/i, '').replace(/\s*```$/, '').trim();
      if (inner) return inner;
    }
  }
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/^```(?:markdown|md)?\s*/i, '').replace(/\s*```$/, '').trim();
  return stripped;
}

export function parseExtractedLabEntries(raw: string): SaveLabEntryInput[] {
  let jsonText = '';
  const end = raw.lastIndexOf(LAB_EXTRACT_END);
  if (end !== -1) {
    const start = raw.lastIndexOf(LAB_EXTRACT_START, end);
    if (start !== -1) {
      jsonText = raw.slice(start + LAB_EXTRACT_START.length, end).trim();
    }
  }
  if (!jsonText) {
    const firstBracket = raw.indexOf('[');
    const lastBracket = raw.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket > firstBracket) {
      jsonText = raw.slice(firstBracket, lastBracket + 1).trim();
    }
  }
  jsonText = jsonText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!jsonText) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown }).entries)
      ? ((parsed as { entries: unknown[] }).entries)
      : [];

  const validStatuses = new Set<LabEntryStatus>(['verified', 'exploring', 'inconclusive', 'rejected']);
  const out: SaveLabEntryInput[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 120) : '';
    const bodyMd = typeof obj.bodyMd === 'string' ? obj.bodyMd.trim() : '';
    if (!title || !bodyMd) continue;
    const statusRaw = typeof obj.status === 'string' ? obj.status.trim() : 'exploring';
    const status: LabEntryStatus = validStatuses.has(statusRaw as LabEntryStatus)
      ? (statusRaw as LabEntryStatus)
      : 'exploring';
    const section = typeof obj.section === 'string' && obj.section.trim()
      ? obj.section.trim().slice(0, 60)
      : DEFAULT_LAB_SECTION;
    const tags = Array.isArray(obj.tags)
      ? obj.tags.map((t) => String(t ?? '').trim()).filter(Boolean).slice(0, 8)
      : [];
    const figures = Array.isArray(obj.figures)
      ? obj.figures
          .map((f) => String(f ?? '').trim().replace(/\\/g, '/'))
          .filter(
            (f) =>
              Boolean(f) &&
              !/^[a-zA-Z]:\//.test(f) &&
              !f.startsWith('//') &&
              !f.includes('..') &&
              (f.startsWith('/workspace/') ||
                f.startsWith('/extra/') ||
                (!f.startsWith('/') && /\.(?:png|jpg|jpeg|webp|gif|svg)$/i.test(f))),
          )
          .slice(0, 12)
      : [];
    out.push({
      title,
      date: typeof obj.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.date.trim()) ? obj.date.trim() : undefined,
      section,
      status,
      tags,
      bodyMd,
      figures,
      sourceTaskId: typeof obj.sourceTaskId === 'string' && obj.sourceTaskId.trim() ? obj.sourceTaskId.trim() : undefined,
      sourceTaskTitle: typeof obj.sourceTaskTitle === 'string' && obj.sourceTaskTitle.trim() ? obj.sourceTaskTitle.trim() : undefined,
    });
  }
  return out;
}
const DEFAULT_MAX_DISPATCH_DEPTH = 3;
const DEFAULT_MAX_CHAIN_DISPATCHES = 4;

interface DispatchChainState {
  chainId: string;
  rootUserIntent: string;
  maxDepth: number;
  maxDispatches: number;
  totalDispatches: number;
  aborted: boolean;
  computeDecision?: {
    route: 'remote' | 'local';
    notifyMode: ComputeWatchNotifyMode;
  };
}

function stripMarkdownFence(text: string): string {
  return text
    .trim()
    .replace(/^```(?:markdown|md)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function extractMarkedBlock(raw: string, startMarker: string, endMarker: string): string | null {
  const end = raw.lastIndexOf(endMarker);
  if (end === -1) return null;
  const start = raw.lastIndexOf(startMarker, end);
  if (start === -1 || end <= start) return null;
  const inner = stripMarkdownFence(raw.slice(start + startMarker.length, end));
  return inner || null;
}

function extractSyncedDocMarkdown(raw: string): string | null {
  const marked = extractMarkedBlock(raw, DOC_SYNC_START, DOC_SYNC_END);
  if (marked) return marked;
  const stripped = stripMarkdownFence(raw);
  if (stripped.startsWith('#') && stripped.length >= 20) {
    return stripped;
  }
  return null;
}

export function extractSyncedBothDocs(raw: string): { spec: string | null; memory: string | null } {
  return {
    spec: extractMarkedBlock(raw, DOC_SYNC_SPEC_START, DOC_SYNC_SPEC_END),
    memory: extractMarkedBlock(raw, DOC_SYNC_MEMORY_START, DOC_SYNC_MEMORY_END),
  };
}

const HEAVY_CODEX_EFFORTS = new Set<ReasoningEffort>(['high', 'xhigh', 'max', 'ultra', 'persistent']);
const EXPLICIT_DEEP_REASONING_RE = /(?:深度推理|极限思考|严格证明|高强度推理|xhigh|ultra|max\s*effort)/i;

const DROPPED_ASK_CARD_TAIL_RE =
  /(?:下方|弹出|点击|在).{0,18}(?:交互选择卡|交互式选择|选择卡片|选项卡片|交互卡片|原生.{0,8}选择卡|卡片中(?:拍板|选择|确认))|(?:现在|下面|接下来).{0,12}调用.{0,12}(?:交互选择卡|原生.{0,8}卡|ask_question)/i;

/**
 * Detects when Gemini (`agy`) finished a long text response promising a docked interactive
 * choice card below, yet dropped the trailing `ask_question` tool call.
 */
export function looksLikeDroppedAskCardPromise(finalText: string): boolean {
  const trimmed = (finalText || '').trim();
  if (trimmed.length < 12) return false;
  const tail = trimmed.slice(-260);
  if (/```ask-user\b/i.test(trimmed)) return false;
  return DROPPED_ASK_CARD_TAIL_RE.test(tail);
}

/**
 * Resolves the reasoning effort for a `peer_dispatch` run.
 * For `codex-local`, defaults/caps heavy efforts (`high`/`xhigh`/`max`/`ultra` or unset CLI default)
 * to `medium` so I/O-heavy search/asset/literature dispatches don't sit silently for ~6 minutes
 * and trigger upstream/proxy SSE reconnect loops, unless the instruction explicitly requests deep reasoning.
 */
export function resolvePeerDispatchEffort(
  peer: ProviderId,
  inheritedEffort: ReasoningEffort | undefined,
  instruction: string,
): ReasoningEffort | undefined {
  if (peer !== 'codex-local') return inheritedEffort;
  if (EXPLICIT_DEEP_REASONING_RE.test(instruction)) {
    return inheritedEffort;
  }
  if (!inheritedEffort || HEAVY_CODEX_EFFORTS.has(inheritedEffort)) {
    return 'medium';
  }
  return inheritedEffort;
}

export class HarnessOrchestrator extends EventEmitter {
  readonly store: HarnessStore;
  readonly context: ContextEngine;
  readonly contextMemory: ContextMemoryIndex;
  readonly skills: SkillRegistry;
  readonly compute: ComputeManager;
  readonly literature: LiteratureService;
  readonly connectors: ConnectorManager;
  readonly nasStorage: NasStorageManager;
  readonly gdriveStorage: GDriveStorageManager;
  readonly computeWatchdog: ComputeWatchdog;
  readonly fileCheckpoints: FileCheckpointManager;
  readonly concurrency = new ConcurrencyController();
  readonly approvals = new ApprovalGate();
  readonly questions = new QuestionGate();
  private readonly adapters: Map<ProviderId, WorkerAdapter>;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activeRunStreams = new Map<
    string,
    { text: string; thinking: string; liveStatus?: string; updatedAt: number }
  >();
  private readonly activeComputeBridges = new Map<string, ComputeToolBridge>();
  private readonly activePeerBridges = new Map<
    string,
    {
      token: string;
      provider: ProviderId;
      consultPeer?: PeerConsultHandler;
      dispatchPeer?: PeerDispatchHandler;
      getPeerRunStatus?: PeerRunStatusHandler;
      cancelPeerDispatch?: PeerDispatchCancelHandler;
    }
  >();
  private readonly activeQuestionBridges = new Map<
    string,
    {
      token: string;
      provider: ProviderId;
      abortSignal: AbortSignal;
    }
  >();
  private readonly dispatchedChildrenByParent = new Map<string, Set<string>>();
  private readonly consultChildrenByParent = new Map<string, Set<string>>();
  private readonly sessionGuidanceHashes = new Map<string, Map<string, string>>();
  private readonly peerCancelledReasons = new Map<string, string>();
  private readonly runDispatchChains = new Map<string, DispatchChainState>();
  private readonly runLaneMeta = new Map<
    string,
    {
      laneKey: string;
      workspaceId: string;
      taskId: string;
      provider: ProviderId;
      contextOverrides?: StartRunInput['contextOverrides'];
      extraFilePaths?: string[];
    }
  >();
  private readonly discardedQueuedRuns = new Set<string>();
  private readonly lastProviderPrefs = new Map<ProviderId, { model?: string; effort?: ReasoningEffort }>();
  private readonly inspectedFinishedJobKeys = new Set<string>();
  private readonly deferredAutoWakeWatchIds = new Map<string, string>();

  private isLaneActive(laneKey: string): boolean {
    for (const [runId, meta] of this.runLaneMeta.entries()) {
      if (this.discardedQueuedRuns.has(runId)) continue;
      if (meta.laneKey === laneKey) return true;
    }
    return false;
  }

  private markFinishedJobInspected(nodeId: string, jobId: string): void {
    const key = `${nodeId}::${jobId}`;
    this.inspectedFinishedJobKeys.add(key);
    if (this.inspectedFinishedJobKeys.size > 200) {
      const oldest = this.inspectedFinishedJobKeys.values().next().value;
      if (oldest) this.inspectedFinishedJobKeys.delete(oldest);
    }
  }

  private async handleWatchAutoWake(watch: ComputeWatchRecord): Promise<void> {
    const jobKey = `${watch.nodeId}::${watch.jobId}`;
    if (this.inspectedFinishedJobKeys.has(jobKey)) {
      // Originating AI turn already polled and read the finished job logs — no redundant wake turn needed.
      return;
    }
    const laneKey = `${watch.taskId}::${watch.provider}`;
    if (this.isLaneActive(laneKey)) {
      // Originating conversation turn is still actively running (e.g. writing scripts / waiting on jobs).
      // Defer wake check until that turn completes instead of stacking a redundant queued message!
      this.deferredAutoWakeWatchIds.set(watch.id, laneKey);
      return;
    }
    await this.triggerWatchAiAnalysis(watch.id);
  }

  private flushDeferredAutoWakes(laneKey: string): void {
    if (this.isLaneActive(laneKey)) return;
    const readyWatchIds: string[] = [];
    for (const [watchId, lane] of this.deferredAutoWakeWatchIds.entries()) {
      if (lane === laneKey) {
        readyWatchIds.push(watchId);
        this.deferredAutoWakeWatchIds.delete(watchId);
      }
    }
    for (const watchId of readyWatchIds) {
      const latest = this.store.getComputeWatch(watchId);
      if (!latest || latest.dismissed || latest.notifyMode !== 'wake-ai') continue;
      if (this.inspectedFinishedJobKeys.has(`${latest.nodeId}::${latest.jobId}`)) continue;
      void this.triggerWatchAiAnalysis(watchId).catch(() => {});
    }
  }

  constructor(store?: HarnessStore, adapters?: WorkerAdapter[]) {
    super();
    this.store = store ?? new HarnessStore();
    // Any row still marked `running` on a fresh orchestrator boot is an orphan from a previous process
    this.store.markStaleRunningRunsAborted();
    this.store.pauseOrphanedRunningGoals();
    this.context = new ContextEngine(this.store);
    this.contextMemory = new ContextMemoryIndex(this.store);
    this.skills = new SkillRegistry(this.store);
    this.compute = new ComputeManager(this.store);
    this.literature = new LiteratureService(this.store);
    this.connectors = new ConnectorManager(this.store);
    this.nasStorage = new NasStorageManager(this.store, this.compute);
    this.gdriveStorage = new GDriveStorageManager(this.store, this.compute);
    this.fileCheckpoints = new FileCheckpointManager(this.store.dataDir);
    this.computeWatchdog = new ComputeWatchdog(this.store, this.compute, {
      onWatchUpdated: (ev) => {
        this.emit('compute-watch', ev);
        if (ev.watch.status !== 'watching') {
          void this.handleGoalWatchFinished(ev.watch).catch(() => {});
        }
      },
      onFilesPulled: (watch, localHostPaths) => {
        for (const hostPath of localHostPaths) {
          const art = detectArtifactFromPath(hostPath, `compute-${watch.jobId}`, watch.workspaceId);
          if (art) this.store.saveArtifact(art);
        }
      },
      onJobCompleted: async (watch) => {
        // Never recursively auto-archive a finished NAS/GDrive transfer watch job!
        if (watch.jobId.startsWith('nas-') || watch.jobId.startsWith('gdrive-')) return null;
        const backend = this.gdriveStorage.resolveBackendForNode(watch.nodeId, 'auto');
        if (!backend) return null;
        const ws = this.store.getWorkspace(watch.workspaceId);
        if (backend === 'gdrive') {
          const mode = this.gdriveStorage.getEffectiveNodeSyncMode(watch.nodeId);
          if (mode === 'off') return null;
          const cfg = this.gdriveStorage.getConfig();
          try {
            const res = await this.gdriveStorage.pushToGDrive({
              nodeId: watch.nodeId,
              jobId: watch.jobId,
              projectName: ws?.name,
              label: watch.label,
              localDir: watch.nodeId === 'local' ? ws?.rootPath : undefined,
              minFileSizeMb: mode === 'large-only' ? cfg.largeFileThresholdMb : 0,
              waitSeconds: 30,
            });
            if (res.ok && res.background && res.transferJobId) {
              return `[Google Drive 后台自动归档已启动] ${res.remoteNasDir}（后台传输任务 ${res.transferJobId}，无时间上限）`;
            }
            if (res.ok) {
              return `[Google Drive 已自动归档] ${res.remoteNasDir}（${res.transferredFiles.length} 个文件，${res.speedMBps} MB/s）`;
            }
            return `[Google Drive 自动归档未执行] ${res.error ?? '未连通'}（计算结果已安全保留在节点本地盘）`;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return `[Google Drive 自动归档跳过] ${msg}（计算结果已安全保留在节点本地盘）`;
          }
        }
        const mode = this.nasStorage.getEffectiveNodeSyncMode(watch.nodeId);
        if (mode === 'off') return null;
        const cfg = this.nasStorage.getConfig();
        try {
          const res = await this.nasStorage.pushToNas({
            nodeId: watch.nodeId,
            jobId: watch.jobId,
            projectName: ws?.name,
            label: watch.label,
            localDir: watch.nodeId === 'local' ? ws?.rootPath : undefined,
            minFileSizeMb: mode === 'large-only' ? cfg.largeFileThresholdMb : 0,
            waitSeconds: 30,
          });
          if (res.ok && res.background && res.transferJobId) {
            return `[NAS 后台自动归档已启动] ${res.remoteNasDir}（后台传输任务 ${res.transferJobId}，无时间上限）`;
          }
          if (res.ok) {
            return `[NAS 已自动归档] ${res.remoteNasDir}（${res.transferredFiles.length} 个文件，${res.speedMBps} MB/s）`;
          }
          return `[NAS 自动归档未执行] ${res.error ?? '未连通'}（计算结果已安全保留在节点本地盘）`;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return `[NAS 自动归档跳过] ${msg}（计算结果已安全保留在节点本地盘）`;
        }
      },
      onAutoWakeAi: async (watch) => {
        await this.handleWatchAutoWake(watch);
      },
    });
    const list = adapters ?? [
      new VpsClaudeAdapter(),
      new LocalCodexAdapter(),
      new LocalGeminiAdapter(),
    ];
    this.adapters = new Map(list.map((a) => [a.id, a]));
  }

  previewRewind(taskId: string, runId: string): RewindPreviewResult {
    const runIds = this.store.listRewindRunIds(taskId, runId);
    for (const rid of runIds) {
      this.fileCheckpoints.finalizeAfterRun(rid);
    }
    return this.fileCheckpoints.previewRewind(runIds);
  }

  rewindTask(taskId: string, runId: string, opts?: { revertFiles?: boolean }): RewindTaskResult {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const ws = this.store.getWorkspace(task.workspaceId);
    const targetRunIds = this.store.listRewindRunIds(taskId, runId);

    for (const rid of targetRunIds) {
      this.abortRun(rid);
      this.fileCheckpoints.finalizeAfterRun(rid);
    }

    let revertedFiles: string[] | undefined;
    let failedRevertFiles: Array<{ relPath: string; error: string }> | undefined;
    if (opts?.revertFiles && ws) {
      const rev = this.fileCheckpoints.revertFilesForRuns(targetRunIds, ws.rootPath);
      revertedFiles = rev.revertedFiles;
      if (rev.failedFiles.length > 0) {
        failedRevertFiles = rev.failedFiles;
      }
    }

    const result = this.store.rewindTaskFromRun(taskId, runId);
    this.fileCheckpoints.deleteRunCheckpoints(result.deletedRunIds);
    const activeGoal = this.store.getActiveGoalForTask(taskId);
    if (activeGoal && activeGoal.activeRunId && result.deletedRunIds.includes(activeGoal.activeRunId)) {
      const updated = this.store.updateGoalSession(activeGoal.id, {
        status: 'paused',
        activeRunId: null,
        lastSummary: '已撤回本轮对话，Goal 已自动暂停',
      });
      if (updated) this.emitGoalUpdated(updated);
    }
    return {
      ...result,
      ...(revertedFiles ? { revertedFiles } : {}),
      ...(failedRevertFiles ? { failedRevertFiles } : {}),
    };
  }

  listActiveRuns(): ActiveRunSummary[] {
    const out: ActiveRunSummary[] = [];
    for (const [runId, meta] of this.runLaneMeta.entries()) {
      if (this.discardedQueuedRuns.has(runId)) continue;
      const isQueued = this.concurrency.getQueuedRunIds(meta.laneKey).includes(runId);
      out.push({
        runId,
        taskId: meta.taskId,
        workspaceId: meta.workspaceId,
        provider: meta.provider,
        status: isQueued ? 'queued' : 'running',
      });
    }
    return out;
  }

  invalidateProviderHealthCache(profileId?: string): void {
    const claude = this.adapters.get('claude-vps');
    if (claude instanceof VpsClaudeAdapter) {
      claude.invalidateHealthCache(profileId);
    }
  }

  async checkProvidersHealth(
    workspaceId?: string,
    opts?: { force?: boolean },
  ): Promise<ProviderHealth[]> {
    const ws = workspaceId ? this.store.getWorkspace(workspaceId) : null;
    const vpsProfile = ws?.vpsProfileId
      ? this.store.getVpsProfile(ws.vpsProfileId) ?? undefined
      : this.store.listVpsProfiles()[0];
    const vpsPassword = vpsProfile ? this.store.getVpsProfilePassword(vpsProfile.id) : null;

    const checks = Array.from(this.adapters.values()).map((a) =>
      a.checkHealth(vpsProfile, vpsPassword, opts),
    );
    return await Promise.all(checks);
  }

  private resolvePeerModelPrefs(
    provider: ProviderId,
    taskId: string,
  ): { model?: string; effort?: ReasoningEffort } {
    const cached = this.lastProviderPrefs.get(provider);
    if (cached && (cached.model || cached.effort)) return cached;
    const recent = this.store
      .listRuns(taskId)
      .slice()
      .reverse()
      .find((r) => r.provider === provider && (r.model || r.effort));
    if (recent) {
      return { model: recent.model, effort: recent.effort };
    }
    return {};
  }

  async startRun(input: StartRunInput): Promise<RunRecord> {
    if (input.model || input.effort) {
      this.lastProviderPrefs.set(input.provider, {
        model: input.model,
        effort: input.effort,
      });
    }

    // If the user sends a message starting with `/goal <text>`, launch Goal Mode directly
    if (/^\s*\/goal(?:\s+|$)/i.test(input.userMessage)) {
      const goalText = input.userMessage.replace(/^\s*\/goal\s*/i, '').trim();
      if (goalText) {
        const { firstRun } = await this.startGoal({
          workspaceId: input.workspaceId,
          taskId: input.taskId,
          provider: input.provider,
          model: input.model,
          effort: input.effort,
          permission: input.permission,
          goalText,
          computePolicy: input.computePolicy,
          preferredComputeNodeId: input.preferredComputeNodeId,
          attachments: input.attachments,
        });
        return firstRun;
      }
    }

    // Seamless resume when user answers a waiting-user Goal (e.g. via AskUserCard or chat reply)
    const waitingGoal = this.store.getActiveGoalForTask(input.taskId);
    if (
      waitingGoal &&
      waitingGoal.status === 'waiting-user' &&
      waitingGoal.provider === input.provider
    ) {
      const nextIter = waitingGoal.currentIteration + 1;
      const bumpedMax = Math.max(waitingGoal.maxIterations, nextIter + 2);
      const goalHidden = buildGoalIterationHiddenContext(
        { ...waitingGoal, maxIterations: bumpedMax },
        { iteration: nextIter, reason: 'user-reply' },
      );
      const effectiveInput: StartRunInput = {
        ...input,
        hiddenContext: [goalHidden, input.hiddenContext].filter(Boolean).join('\n\n'),
      };
      const { record, request, adapter, abortController } = await this.prepareRun(effectiveInput);
      const updated = this.store.updateGoalSession(waitingGoal.id, {
        status: 'running',
        currentIteration: nextIter,
        maxIterations: bumpedMax,
        activeRunId: record.id,
        waitingWatchId: null,
        lastSummary: '已收到你的回复，继续推进 Goal...',
      });
      if (updated) this.emitGoalUpdated(updated);
      void this.executeRun(request, adapter, abortController, { acquireLock: true, enablePeerConsult: true });
      return record;
    }

    const { record, request, adapter, abortController } = await this.prepareRun(input);
    void this.executeRun(request, adapter, abortController, { acquireLock: true, enablePeerConsult: true });
    return record;
  }

  // ---- Goal Mode (Long-Running Autonomous Verification Loop) ----

  private emitGoalUpdated(goal: GoalSession): void {
    const ev: GoalUpdatedEvent = {
      type: 'goal.updated',
      goal,
      ts: Date.now(),
    };
    this.emit('goal-updated', ev);
  }

  async startGoal(input: StartGoalInput): Promise<{ goal: GoalSession; firstRun: RunRecord }> {
    const goalText = input.goalText.trim();
    if (!goalText) throw new Error('请填写 Goal 目标描述');
    const ws = this.store.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${input.workspaceId}`);
    if (!fs.existsSync(ws.rootPath) || !fs.statSync(ws.rootPath).isDirectory()) {
      throw new Error(
        `项目「${ws.name}」绑定的本地目录不存在：${ws.rootPath}。请恢复该文件夹，或在项目设置中重新指定有效的本地根目录。`,
      );
    }
    const task = this.store.getTask(input.taskId);
    if (!task) throw new Error(`Task not found: ${input.taskId}`);
    if (!this.adapters.has(input.provider)) {
      throw new Error(`Unsupported provider: ${input.provider}`);
    }

    // Stop any previous active goal in this task so there is at most one active Goal per task
    const existing = this.store.getActiveGoalForTask(input.taskId);
    if (existing) {
      this.stopGoal(existing.id);
    }

    const now = new Date().toISOString();
    const maxIterations = Math.min(30, Math.max(1, Math.round(input.maxIterations ?? 8)));
    const prefs = this.resolvePeerModelPrefs(input.provider, input.taskId);
    const goal = this.store.createGoalSession({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      provider: input.provider,
      model: input.model || prefs.model,
      effort: input.effort || prefs.effort,
      permission: input.permission ?? 'full-auto',
      goalText,
      maxIterations,
      currentIteration: 0,
      status: 'running',
      steps: [],
      verifyPeerProvider:
        input.verifyPeerProvider && input.verifyPeerProvider !== input.provider && this.adapters.has(input.verifyPeerProvider)
          ? input.verifyPeerProvider
          : undefined,
      verifyDone: false,
      computePolicy: input.computePolicy,
      preferredComputeNodeId: input.preferredComputeNodeId,
      consecutiveErrors: 0,
      lastSummary: 'Goal 模式已启动，正在规划并推进第 1 轮...',
      createdAt: now,
      updatedAt: now,
    });
    this.emitGoalUpdated(goal);

    const firstRun = await this.launchGoalIteration(goal.id, 'start', {
      attachments: input.attachments,
    });
    const latest = this.store.getGoalSession(goal.id) ?? goal;
    return { goal: latest, firstRun };
  }

  pauseGoal(goalId: string): GoalSession | null {
    const goal = this.store.getGoalSession(goalId);
    if (!goal) return null;
    if (['completed', 'failed', 'stopped'].includes(goal.status)) return goal;
    const updated = this.store.updateGoalSession(goal.id, {
      status: 'paused',
      waitingWatchId: null,
      lastSummary: goal.activeRunId ? '已暂停自动续推（当前轮结束后停下）' : '已暂停，可随时点击继续',
    });
    if (updated) this.emitGoalUpdated(updated);
    return updated;
  }

  async resumeGoal(
    goalId: string,
    opts?: { addIterations?: number; note?: string },
  ): Promise<{ goal: GoalSession; run?: RunRecord } | null> {
    const goal = this.store.getGoalSession(goalId);
    if (!goal) return null;
    if (goal.status === 'completed' || goal.status === 'stopped') {
      return { goal };
    }
    const add = Math.max(0, Math.min(20, Math.round(opts?.addIterations ?? (goal.currentIteration >= goal.maxIterations ? 5 : 0))));
    const nextMax = Math.min(40, goal.maxIterations + add);
    const resumed = this.store.updateGoalSession(goal.id, {
      status: 'running',
      maxIterations: nextMax,
      waitingWatchId: null,
      consecutiveErrors: 0,
      lastSummary: opts?.note?.trim() ? `已恢复：${opts.note.trim().slice(0, 80)}` : '已恢复 Goal 自动推进...',
    });
    if (!resumed) return null;
    this.emitGoalUpdated(resumed);
    if (resumed.activeRunId && this.activeControllers.has(resumed.activeRunId)) {
      return { goal: resumed };
    }
    const run = await this.launchGoalIteration(resumed.id, opts?.note?.trim() ? 'user-reply' : 'continue', {
      userNote: opts?.note?.trim(),
    });
    return { goal: this.store.getGoalSession(resumed.id) ?? resumed, run };
  }

  stopGoal(goalId: string): GoalSession | null {
    const goal = this.store.getGoalSession(goalId);
    if (!goal) return null;
    if (goal.activeRunId) {
      this.abortRun(goal.activeRunId);
    }
    const updated = this.store.updateGoalSession(goal.id, {
      status: 'stopped',
      activeRunId: null,
      waitingWatchId: null,
      finishedAt: new Date().toISOString(),
      lastSummary: '已手动终止 Goal',
    });
    if (updated) this.emitGoalUpdated(updated);
    return updated;
  }

  private async launchGoalIteration(
    goalId: string,
    reason: 'start' | 'continue' | 'compute-finished' | 'user-reply' | 'verify-feedback',
    extra?: {
      watchSummary?: string;
      peerFeedback?: string;
      userNote?: string;
      attachments?: StartGoalInput['attachments'];
    },
  ): Promise<RunRecord> {
    const goal = this.store.getGoalSession(goalId);
    if (!goal) throw new Error(`Goal not found: ${goalId}`);

    const nextIter = goal.currentIteration + 1;
    const task = this.store.getTask(goal.taskId);
    const hasPriorSession = Boolean(task?.providerSessions?.[goal.provider]);

    // Anti-context-rot auto-Fresh: if the provider's latest completed run exceeded 160k context tokens,
    // transparently Fresh into the next iteration carrying Handoff + Spec + Goal steps.
    let sessionStrategy: 'resume' | 'fresh' = hasPriorSession ? 'resume' : 'fresh';
    if (nextIter > 1 && hasPriorSession) {
      const lastOwnRun = this.store
        .listRuns(goal.taskId)
        .slice()
        .reverse()
        .find((r) => r.provider === goal.provider && r.status === 'completed');
      const softLimit = Math.max(
        40_000,
        Number(process.env.THETEAM_GOAL_AUTO_FRESH_TOKENS ?? 160_000) || 160_000,
      );
      if (lastOwnRun?.contextTokens && lastOwnRun.contextTokens >= softLimit) {
        sessionStrategy = 'fresh';
      }
    }

    const userMessage =
      reason === 'start'
        ? `[Goal 模式 · 目标启动] ${goal.goalText}`
        : reason === 'compute-finished'
          ? `[Goal 自动续推 · 第 ${nextIter}/${goal.maxIterations} 轮 · 算力完成]\n${extra?.watchSummary ?? '后台算力任务已完成，请验收结果并推进剩余步骤。'}`
          : reason === 'verify-feedback'
            ? `[Goal 自动续推 · 第 ${nextIter}/${goal.maxIterations} 轮 · 队友复核修复]\n请核查并修复队友复核指出的问题，然后重新实测验证。`
            : extra?.userNote
              ? `[Goal 恢复 · 第 ${nextIter}/${goal.maxIterations} 轮] ${extra.userNote}`
              : `[Goal 自动续推 · 第 ${nextIter}/${goal.maxIterations} 轮] 请承接上轮进度继续执行剩余步骤并做真实验证，直到目标全部达成。`;

    const hiddenContext = buildGoalIterationHiddenContext(goal, {
      iteration: nextIter,
      reason,
      watchSummary: extra?.watchSummary,
      peerFeedback: extra?.peerFeedback,
    });

    const { record, request, adapter, abortController } = await this.prepareRun({
      workspaceId: goal.workspaceId,
      taskId: goal.taskId,
      provider: goal.provider,
      model: goal.model,
      effort: goal.effort,
      permission: goal.permission,
      sessionStrategy,
      userMessage,
      hiddenContext,
      attachments: extra?.attachments,
      computePolicy: goal.computePolicy,
      preferredComputeNodeId: goal.preferredComputeNodeId,
      requireStructuredHandoff: true,
    });

    const updated = this.store.updateGoalSession(goal.id, {
      status: 'running',
      currentIteration: nextIter,
      activeRunId: record.id,
      waitingWatchId: null,
      lastSummary:
        sessionStrategy === 'fresh' && nextIter > 1
          ? `第 ${nextIter}/${goal.maxIterations} 轮执行中（已自动轻装 Fresh）`
          : `第 ${nextIter}/${goal.maxIterations} 轮执行中...`,
    });
    if (updated) this.emitGoalUpdated(updated);

    void this.executeRun(request, adapter, abortController, {
      acquireLock: true,
      enablePeerConsult: true,
    });
    return record;
  }

  private async handleGoalWatchFinished(watch: ComputeWatchRecord): Promise<void> {
    const goal = this.store.getActiveGoalForTask(watch.taskId);
    if (!goal || goal.status !== 'waiting-compute') return;
    if (goal.waitingWatchId && goal.waitingWatchId !== watch.id) return;

    // Atomically claim wakeup before async work to avoid duplicate iterations
    const claimed = this.store.updateGoalSession(goal.id, {
      status: 'running',
      waitingWatchId: null,
      lastSummary: `后台算力任务「${watch.label}」已结束（${watch.status}），正在唤醒继续推进...`,
    });
    if (!claimed) return;
    this.emitGoalUpdated(claimed);

    const lines = [
      `算力节点：${watch.nodeName}（jobId=${watch.jobId}）`,
      `任务名称：${watch.label}（${watch.kind}）`,
      `最终状态：${watch.status}${watch.exitCode !== null && watch.exitCode !== undefined ? `（exitCode=${watch.exitCode}）` : ''}`,
    ];
    if (watch.pulledFiles.length > 0) {
      lines.push(`已回传文件：${watch.pulledFiles.join(', ')}`);
    }
    if (watch.logTail?.trim()) {
      lines.push(`日志末尾节选：\n${watch.logTail.trim().slice(-2400)}`);
    }

    if (claimed.currentIteration >= claimed.maxIterations) {
      // Give Goal at least 1 extra post-compute analysis turn so overnight results aren't stranded
      this.store.updateGoalSession(claimed.id, { maxIterations: claimed.currentIteration + 2 });
    }
    await this.launchGoalIteration(claimed.id, 'compute-finished', {
      watchSummary: lines.join('\n'),
    });
  }

  private async handleGoalRunFinished(
    request: RunRequest,
    finalStatus: 'completed' | 'error' | 'aborted',
    finalText: string,
    errorMessage: string | undefined,
    runStartedAtMs: number,
  ): Promise<void> {
    const goal = this.store.getActiveGoalForTask(request.taskId);
    if (!goal || goal.activeRunId !== request.runId) return;

    // If user paused/stopped the goal mid-run, honor that state without auto-advancing
    if (goal.status !== 'running') {
      const cleaned = this.store.updateGoalSession(goal.id, { activeRunId: null });
      if (cleaned) this.emitGoalUpdated(cleaned);
      return;
    }

    if (finalStatus === 'aborted') {
      const paused = this.store.updateGoalSession(goal.id, {
        status: 'paused',
        activeRunId: null,
        lastSummary: '本轮已手动中断，可点击继续恢复 Goal',
      });
      if (paused) this.emitGoalUpdated(paused);
      return;
    }

    if (finalStatus === 'error') {
      const nextErrs = goal.consecutiveErrors + 1;
      if (nextErrs >= 2 || goal.currentIteration >= goal.maxIterations) {
        const failed = this.store.updateGoalSession(goal.id, {
          status: 'failed',
          activeRunId: null,
          consecutiveErrors: nextErrs,
          lastSummary: errorMessage ? `连续异常已熔断：${errorMessage.slice(0, 140)}` : '连续执行异常已自动熔断',
          finishedAt: new Date().toISOString(),
        });
        if (failed) this.emitGoalUpdated(failed);
        return;
      }
      const retrying = this.store.updateGoalSession(goal.id, {
        activeRunId: null,
        consecutiveErrors: nextErrs,
        lastSummary: `第 ${goal.currentIteration} 轮异常，正在自动重试一轮...`,
      });
      if (retrying) this.emitGoalUpdated(retrying);
      await this.launchGoalIteration(goal.id, 'continue');
      return;
    }

    const signals = parseGoalControlSignals(finalText);
    const nextSteps = signals.steps ?? goal.steps;
    const summaryText = signals.summary || goal.lastSummary || `已完成第 ${goal.currentIteration} 轮`;

    // 1. Check if a detached background compute job was just launched during this run
    const activeWatch = this.store
      .listComputeWatches(30)
      .find(
        (w) =>
          w.taskId === goal.taskId &&
          w.status === 'watching' &&
          !w.dismissed &&
          new Date(w.startedAt).getTime() >= runStartedAtMs - 5000,
      );
    if (activeWatch) {
      // Goal Mode takes ownership of wakeup so ComputeWatchdog won't fire a duplicate turn
      if (activeWatch.notifyMode === 'wake-ai') {
        this.computeWatchdog.updateWatchNotifyMode(activeWatch.id, 'notify');
      }
      const waiting = this.store.updateGoalSession(goal.id, {
        status: 'waiting-compute',
        steps: nextSteps,
        activeRunId: null,
        waitingWatchId: activeWatch.id,
        consecutiveErrors: 0,
        lastSummary: `0 Token 等待算力任务「${activeWatch.label}」（${activeWatch.nodeName}）完成...`,
      });
      if (waiting) this.emitGoalUpdated(waiting);
      return;
    }

    // 2. Check if the model explicitly paused for user decision or emitted an ask-user card
    if (signals.blocked) {
      const waitingUser = this.store.updateGoalSession(goal.id, {
        status: 'waiting-user',
        steps: nextSteps,
        activeRunId: null,
        consecutiveErrors: 0,
        lastSummary: signals.hasAskUserCard
          ? '等待你在上方选择卡做出决策，提交后自动续推'
          : '遇到需拍板事项已暂停，回复后自动续推',
      });
      if (waitingUser) this.emitGoalUpdated(waitingUser);
      return;
    }

    // 3. Check if model declared verified completion
    if (signals.complete) {
      if (
        goal.verifyPeerProvider &&
        goal.verifyPeerProvider !== goal.provider &&
        !goal.verifyDone &&
        this.adapters.has(goal.verifyPeerProvider)
      ) {
        const verifying = this.store.updateGoalSession(goal.id, {
          steps: nextSteps,
          activeRunId: null,
          consecutiveErrors: 0,
          lastSummary: `正在请 ${PROVIDER_DISPLAY[goal.verifyPeerProvider]} 做只读最终验收...`,
        });
        if (verifying) this.emitGoalUpdated(verifying);

        try {
          const peerPrefs = this.resolvePeerModelPrefs(goal.verifyPeerProvider, goal.taskId);
          const verifyPrompt = buildGoalPeerVerifyPrompt(goal, finalText);
          const { record: verifyRec, request: verifyReq, adapter: verifyAdapter, abortController: verifyAc } =
            await this.prepareRun(
              {
                workspaceId: goal.workspaceId,
                taskId: goal.taskId,
                provider: goal.verifyPeerProvider,
                model: peerPrefs.model,
                effort: peerPrefs.effort,
                permission: 'read-only',
                sessionStrategy: 'fresh',
                userMessage: `[Goal 只读最终验收] ${goal.goalText.slice(0, 120)}`,
                hiddenContext: verifyPrompt,
                requireStructuredHandoff: false,
              },
              { noSessionPersistence: true },
            );
          this.store.updateGoalSession(goal.id, { activeRunId: verifyRec.id });
          const outcome = await this.executeRun(verifyReq, verifyAdapter, verifyAc, {
            acquireLock: true,
            enablePeerConsult: false,
            persistSession: false,
            skipGoalHook: true,
          });
          const latestGoal = this.store.getGoalSession(goal.id);
          if (!latestGoal || latestGoal.status !== 'running') return;

          if (outcome.ok && outcome.finalText.includes(GOAL_VERIFY_NEEDS_FIX_MARKER)) {
            const fixing = this.store.updateGoalSession(goal.id, {
              verifyDone: true,
              activeRunId: null,
              lastSummary: '队友验收发现待修问题，正在自动退回修复...',
            });
            if (fixing) this.emitGoalUpdated(fixing);
            if (latestGoal.currentIteration < latestGoal.maxIterations) {
              await this.launchGoalIteration(goal.id, 'verify-feedback', {
                peerFeedback: outcome.finalText,
              });
            } else {
              const paused = this.store.updateGoalSession(goal.id, {
                status: 'paused',
                lastSummary: '队友验收发现待修项，已达最大轮数，点击继续 +5 轮修复',
              });
              if (paused) this.emitGoalUpdated(paused);
            }
            return;
          }
        } catch {
          // Non-fatal: fall through to complete if peer verifier unavailable
        }
      }

      const completed = this.store.updateGoalSession(goal.id, {
        status: 'completed',
        steps: nextSteps.map((s) => (s.status === 'in_progress' ? { ...s, status: 'done' } : s)),
        verifyDone: true,
        activeRunId: null,
        waitingWatchId: null,
        consecutiveErrors: 0,
        lastSummary: summaryText,
        finishedAt: new Date().toISOString(),
      });
      if (completed) this.emitGoalUpdated(completed);
      return;
    }

    // 4. Not yet complete: check max iterations or auto-continue to next iteration
    if (goal.currentIteration >= goal.maxIterations) {
      const paused = this.store.updateGoalSession(goal.id, {
        status: 'paused',
        steps: nextSteps,
        activeRunId: null,
        consecutiveErrors: 0,
        lastSummary: `已达 ${goal.maxIterations} 轮上限，点击「继续 +5 轮」可接着推进`,
      });
      if (paused) this.emitGoalUpdated(paused);
      return;
    }

    const updated = this.store.updateGoalSession(goal.id, {
      steps: nextSteps,
      activeRunId: null,
      consecutiveErrors: 0,
      lastSummary: summaryText,
    });
    if (updated) this.emitGoalUpdated(updated);
    await this.launchGoalIteration(goal.id, 'continue');
  }

  async startParallelReview(input: ParallelReviewInput): Promise<RunRecord[]> {
    const providers = input.providers.length > 0 ? input.providers : (['codex-local', 'gemini-local'] as ProviderId[]);
    const prompt =
      input.userMessage?.trim() ||
      '请以只读架构师/代码审阅者视角审阅当前 Task 的 Spec 与 Working Tree Git Diff，指出潜在 Bug、边界条件遗漏、安全风险与可改进点，并给出清晰优先级。';

    const records: RunRecord[] = [];
    for (const provider of providers) {
      const { record, request, adapter, abortController } = await this.prepareRun(
        {
          workspaceId: input.workspaceId,
          taskId: input.taskId,
          provider,
          permission: 'read-only',
          sessionStrategy: 'fresh',
          userMessage: prompt,
          hiddenContext: input.hiddenContext,
          contextOverrides: [{ id: 'git-diff', enabled: input.includeGitDiff ?? true }],
          requireStructuredHandoff: false,
        },
        { noSessionPersistence: true },
      );
      void this.executeRun(request, adapter, abortController, {
        acquireLock: true,
        enablePeerConsult: false,
        persistSession: false,
      });
      records.push(record);
    }
    return records;
  }

  /**
   * Anti-anchoring Blind Dual/Multi Proposal + Auto-Synthesis:
   * 1) Sends ONLY the user's raw prompt + objective workspace context to all selected providers
   *    simultaneously in isolated read-only ephemeral sessions so zero draft/bias leaks across models.
   * 2) Once all blind proposals finish (when `autoSynthesize !== false`), automatically runs a
   *    synthesizer turn (default: Claude) to compare diffs, surface blind spots, and fuse a final plan.
   */
  async startBlindProposal(input: BlindProposalInput): Promise<RunRecord[]> {
    const rawPrompt = input.prompt.trim();
    if (!rawPrompt) throw new Error('请输入要背靠背盲出方案的需求或问题');
    const requested = input.providers?.length ? input.providers : (['claude-vps', 'gemini-local'] as ProviderId[]);
    const providers = Array.from(new Set(requested.filter((p) => this.adapters.has(p))));
    if (providers.length === 0) throw new Error('请至少选择 1 个参与模型');

    const userMsg = [
      `${BLIND_PROPOSAL_PREFIX} · 独立视角]`,
      rawPrompt,
      '',
      '（协作规则：当前为「背靠背盲出方案」，其他模型正在彼此隔离的条件下同步独立作答。请你完全从第一性原理出发，仅基于上述用户原话与客观项目背景，给出清晰可执行的独立方案、核心权衡与容易忽略的盲区；不需要输出 Handoff 标记。）',
    ].join('\n');

    const records: RunRecord[] = [];
    const blindPromises: Array<
      Promise<{ provider: ProviderId; ok: boolean; text: string }>
    > = [];

    for (const provider of providers) {
      const prefs = this.resolvePeerModelPrefs(provider, input.taskId);
      const { record, request, adapter, abortController } = await this.prepareRun(
        {
          workspaceId: input.workspaceId,
          taskId: input.taskId,
          provider,
          model: input.models?.[provider] || prefs.model,
          effort: input.efforts?.[provider] || prefs.effort,
          permission: 'read-only',
          sessionStrategy: 'fresh',
          userMessage: userMsg,
          attachments: input.attachments,
          contextOverrides: [
            { id: 'git-diff', enabled: Boolean(input.includeGitDiff) },
          ],
          requireStructuredHandoff: false,
        },
        {
          noSessionPersistence: true,
          // Strict anti-anchoring isolation: never leak sibling blind runs started in this batch
          excludeRecentTurnRunIds: records.map((r) => r.id),
        },
      );
      records.push(record);
      blindPromises.push(
        this.executeRun(request, adapter, abortController, {
          acquireLock: true,
          enablePeerConsult: false,
          persistSession: false,
        }).then((outcome) => ({
          provider,
          ok: outcome.ok,
          text: outcome.finalText || outcome.errorMessage || '(无输出)',
        })),
      );
    }

    if (input.autoSynthesize !== false && providers.length >= 2) {
      const preferredSynth = input.synthesizer && this.adapters.has(input.synthesizer)
        ? input.synthesizer
        : providers.includes('claude-vps')
          ? 'claude-vps'
          : providers[0];

      const blindRunIds = records.map((r) => r.id);

      void Promise.all(blindPromises).then(async (results) => {
        const succeeded = results.filter((r) => r.ok && r.text.trim());
        if (succeeded.length === 0) return;

        const BLIND_SYNTH_MAX_CHARS_PER_MODEL = 80_000;
        const digest = results
          .map((r) => {
            const body =
              r.text.length > BLIND_SYNTH_MAX_CHARS_PER_MODEL
                ? `${r.text.slice(0, BLIND_SYNTH_MAX_CHARS_PER_MODEL)}\n\n[...内容过长，已保留前 ${BLIND_SYNTH_MAX_CHARS_PER_MODEL} 字符，原全文共 ${r.text.length} 字符]`
                : r.text;
            return `### ${PROVIDER_DISPLAY[r.provider]}（独立盲出方案 · ${r.ok ? '完成' : '异常'}）\n${body}`;
          })
          .join('\n\n---\n\n');

        const synthPrompt = [
          `${BLIND_PROPOSAL_PREFIX} · 自动汇总融合]`,
          `原始需求：${rawPrompt}`,
          '',
          '以下是各位协作者在彼此完全隔离下独立给出的方案：',
          '',
          digest,
          '',
          '请你作为总管对以上背靠背独立方案进行综合对比与融合，输出清晰紧凑的最终结论：',
          '1. **共同共识**：各独立方案不谋而合的核心思路；',
          '2. **各自独到点与盲区**：明确指出哪些亮点或风险是某一方独自发现、另一方遗漏的；',
          '3. **最终融合方案**：吸收各方优点合成一份可直接落地的推荐方案（若有需要用户拍板的关键权衡，列出简明选项）。',
        ].join('\n');

        try {
          const synthPrefs = this.resolvePeerModelPrefs(preferredSynth, input.taskId);
          const { request, adapter, abortController } = await this.prepareRun(
            {
              workspaceId: input.workspaceId,
              taskId: input.taskId,
              provider: preferredSynth,
              model: input.models?.[preferredSynth] || synthPrefs.model,
              effort: input.efforts?.[preferredSynth] || synthPrefs.effort,
              permission: 'read-only',
              sessionStrategy: 'fresh',
              userMessage: synthPrompt,
              attachments: input.attachments,
              contextOverrides: [{ id: 'git-diff', enabled: Boolean(input.includeGitDiff) }],
              requireStructuredHandoff: true,
            },
            {
              // Exclude Phase 1 blind runs from recent-turns so <myharness_context> never injects
              // duplicate 8k-truncated copies of proposals already embedded verbatim in synthPrompt.
              excludeRecentTurnRunIds: blindRunIds,
            },
          );
          await this.executeRun(request, adapter, abortController, {
            acquireLock: true,
            enablePeerConsult: false,
            persistSession: true,
          });
        } catch {
          // Best-effort synthesis; blind results are already visible in the timeline
        }
      });
    }

    return records;
  }

  /**
   * Builds a compact, read-only snapshot of the main conversation (project docs +
   * full surrounding context of the highlighted reply + recent hot turns) for Side-Ask,
   * without touching the main session state or prompt cache.
   */
  private buildSideAskMainContext(
    taskId: string,
    selectedText: string,
    sourceRunId?: string,
  ): string {
    const task = this.store.getTask(taskId);
    if (!task) return '';

    const sections: string[] = [];

    // 1. Project & task docs (spec / memory / handoff)
    try {
      const docs = this.store.readTaskDocs(taskId);
      const docParts: string[] = [];
      if (docs.spec?.trim()) {
        docParts.push(`### Task Spec (spec.md)\n${docs.spec.trim().slice(0, 1500)}`);
      }
      if (docs.memory?.trim()) {
        docParts.push(`### Project Memory (memory.md)\n${docs.memory.trim().slice(0, 1500)}`);
      }
      if (docs.handoff?.trim()) {
        docParts.push(`### Latest Handoff (handoff.md)\n${docs.handoff.trim().slice(0, 1500)}`);
      }
      if (docParts.length > 0) {
        sections.push(`<project_docs>\n${docParts.join('\n\n')}\n</project_docs>`);
      }
    } catch {
      // non-fatal
    }

    // 2. Main conversation source message + recent turns
    try {
      const allRuns = this.store.listRuns(taskId);
      const needle = selectedText.trim().slice(0, 80);
      const sourceRun =
        (sourceRunId ? allRuns.find((r) => r.id === sourceRunId) : undefined) ??
        (needle.length >= 4
          ? [...allRuns].reverse().find((r) => (r.finalText || '').includes(needle))
          : undefined);

      if (sourceRun?.finalText?.trim()) {
        const full = sourceRun.finalText.trim();
        const maxChars = 4200;
        let excerpt = full;
        if (full.length > maxChars) {
          const hit = needle ? full.indexOf(needle) : -1;
          if (hit >= 0) {
            const start = Math.max(0, hit - Math.floor(maxChars * 0.45));
            const end = Math.min(full.length, start + maxChars);
            excerpt = `${start > 0 ? '...(前文略)...\n' : ''}${full.slice(start, end)}${end < full.length ? '\n...(后文略)...' : ''}`;
          } else {
            excerpt = `${full.slice(0, maxChars)}\n...(后文略)...`;
          }
        }
        const srcLabel = PROVIDER_DISPLAY[sourceRun.provider] ?? sourceRun.provider;
        const userQ = sourceRun.userMessage?.trim()
          ? `用户当时提问：${sourceRun.userMessage.trim().slice(0, 500)}\n\n`
          : '';
        sections.push(
          `<source_message provider="${srcLabel}">\n${userQ}${excerpt}\n</source_message>`,
        );
      }

      const recentRuns = allRuns
        .filter((r) => r.id !== sourceRun?.id && (r.userMessage?.trim() || r.finalText?.trim()))
        .slice(-6);
      if (recentRuns.length > 0) {
        const turnBlocks: string[] = [];
        let budget = 6000;
        for (const r of recentRuns) {
          const who = PROVIDER_DISPLAY[r.provider] ?? r.provider;
          const u = r.userMessage?.trim().slice(0, 500) || '';
          const a = r.finalText?.trim().slice(0, 1100) || '';
          const block = [
            u ? `用户: ${u}` : '',
            a ? `${who}: ${a}${r.finalText && r.finalText.trim().length > 1100 ? ' ...(略)' : ''}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          if (!block) continue;
          if (block.length > budget && turnBlocks.length > 0) break;
          turnBlocks.push(block);
          budget -= block.length;
        }
        if (turnBlocks.length > 0) {
          sections.push(
            `<main_conversation_recent task="${task.title}">\n${turnBlocks.join('\n\n---\n\n')}\n</main_conversation_recent>`,
          );
        }
      }
    } catch {
      // non-fatal
    }

    if (sections.length === 0) return '';
    return `<main_context>\n${sections.join('\n\n')}\n</main_context>`;
  }

  /**
   * Ephemeral, completely isolated Side-Ask micro-thread:
   * - Never touches SQLite main timeline, never acquires the main provider lane lock,
   *   never breaks main Prompt Caching, and always uses `--no-session-persistence`.
   */
  async sideAsk(
    input: SideAskInput,
    callbacks: {
      signal: AbortSignal;
      onDelta: (delta: string) => void;
      onStatus?: (status: string) => void;
    },
  ): Promise<{ text: string }> {
    const ws = this.store.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${input.workspaceId}`);
    if (!fs.existsSync(ws.rootPath) || !fs.statSync(ws.rootPath).isDirectory()) {
      throw new Error(
        `项目「${ws.name}」绑定的本地目录不存在：${ws.rootPath}。请恢复该文件夹，或在项目设置中重新指定有效的本地根目录。`,
      );
    }
    const adapter = this.adapters.get(input.provider);
    if (!adapter) throw new Error(`Unsupported provider: ${input.provider}`);

    const vpsProfile = ws.vpsProfileId
      ? this.store.getVpsProfile(ws.vpsProfileId) ?? this.store.listVpsProfiles()[0]
      : this.store.listVpsProfiles()[0];
    const vpsPassword = vpsProfile ? this.store.getVpsProfilePassword(vpsProfile.id) : null;
    const sourceLabel = input.sourceProvider ? PROVIDER_DISPLAY[input.sourceProvider] : '主对话';

    const includeMainContext = input.includeMainContext !== false;
    const mainContextBlock =
      includeMainContext && input.taskId
        ? this.buildSideAskMainContext(input.taskId, input.selectedText, input.sourceRunId)
        : '';

    const historyBlock =
      input.history && input.history.length > 0
        ? [
            '<side_ask_history>',
            ...input.history
              .slice(-12)
              .map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${m.content.slice(0, 3500)}`),
            '</side_ask_history>',
          ].join('\n')
        : '';

    const prompt = [
      '这是用户在主对话中通过「划词侧边问」发起的轻量追问（不影响主线任务，只读、无痕）。',
      '【严格要求】不要调用任何外部工具（禁止读写/搜索文件、禁止运行命令、禁止打开浏览器、禁止调用 ask_question 提问工具），不要输出 Handoff 标记。',
      '所需的主对话上下文、原回复段落与引用片段均已提供在下方，请紧扣主对话语境和引用片段，直接、简洁、准确地用文字解答用户问题（支持 Markdown 与 LaTeX 公式）。',
      ...(mainContextBlock ? ['', mainContextBlock] : []),
      '',
      `<quoted_excerpt source="${sourceLabel}">`,
      input.selectedText.trim().slice(0, 6000),
      '</quoted_excerpt>',
      ...(historyBlock ? ['', historyBlock] : []),
      '',
      `<side_question>\n${input.question.trim()}\n</side_question>`,
    ].join('\n');

    // Guard against retired or heavy orchestrator Gemini models that stall or fail in lightweight Side-Ask
    let effectiveModel = input.model?.trim() || undefined;
    if (input.provider === 'gemini-local' && effectiveModel) {
      if (
        effectiveModel === 'gemini-4-argon' ||
        effectiveModel === 'gemini-3.8-flash' ||
        effectiveModel === 'gpt-oss-120b' ||
        effectiveModel.startsWith('gemini-pro-orchestrator')
      ) {
        effectiveModel = 'gemini-4-neon';
      }
    }

    const dummyRunId = `side-ask-${randomUUID()}`;
    let streamed = '';
    let capturedError = '';
    let notifiedThinking = false;

    const result = await adapter.run(
      {
        runId: dummyRunId,
        workspaceId: input.workspaceId,
        taskId: input.taskId || 'side-ask',
        provider: input.provider,
        model: effectiveModel,
        effort: input.effort || (input.provider === 'codex-local' ? 'medium' : 'low'),
        permission: 'read-only',
        sessionStrategy: 'fresh',
        noSessionPersistence: true,
        userMessage: prompt,
        contextPack: {
          taskId: input.taskId || 'side-ask',
          items: [],
          totalEstimatedTokens: 0,
          renderedPromptPrefix: '',
        },
        requireStructuredHandoff: false,
      },
      {
        workspace: ws,
        vpsProfile,
        vpsPassword,
        renderedPrompt: prompt,
        abortSignal: callbacks.signal,
        emit: (ev) => {
          if (ev.type === 'text.delta' && ev.delta) {
            streamed += ev.delta;
            callbacks.onDelta(ev.delta);
          } else if (ev.type === 'status.updated' && ev.status) {
            callbacks.onStatus?.(ev.status);
          } else if (ev.type === 'run.started') {
            callbacks.onStatus?.(`${PROVIDER_DISPLAY[input.provider]} 已连接，正在读取上下文...`);
          } else if (ev.type === 'thinking.delta' && !notifiedThinking) {
            notifiedThinking = true;
            callbacks.onStatus?.(`${PROVIDER_DISPLAY[input.provider]} 正在思考回答...`);
          } else if (ev.type === 'tool.started') {
            callbacks.onStatus?.(`${PROVIDER_DISPLAY[input.provider]} 正在检索参考（${ev.toolName}）...`);
          } else if (ev.type === 'run.error' && ev.message) {
            capturedError = capturedError ? `${capturedError}\n${ev.message}` : ev.message;
          }
        },
        requestApproval: async () => 'deny',
      },
    );

    const finalText = (result.finalText || streamed).trim();
    if (!streamed && finalText) {
      callbacks.onDelta(finalText);
    }
    if (!finalText) {
      const reason =
        capturedError.trim() ||
        (result.exitCode !== 0
          ? `${PROVIDER_DISPLAY[input.provider]} exit=${result.exitCode}`
          : `${PROVIDER_DISPLAY[input.provider]} 未返回文本内容（请重试或切换其他成员）`);
      throw new Error(`侧边问调用未完成：${reason}`);
    }
    return { text: finalText };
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
    if (!fs.existsSync(ws.rootPath) || !fs.statSync(ws.rootPath).isDirectory()) {
      throw new Error(
        `项目「${ws.name}」绑定的本地目录不存在：${ws.rootPath}。请恢复该文件夹，或在项目设置中重新指定有效的本地根目录。`,
      );
    }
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

    const { record, request, adapter, abortController } = await this.prepareRun(
      {
        workspaceId,
        taskId,
        provider,
        permission: 'read-only',
        sessionStrategy: 'fresh',
        userMessage: `请结合当前 Spec、Git Diff 与最近多轮执行记录，重新提炼一份精简、准确、可直接供下一个模型接手的 Handoff 交接摘要。\n\n最近执行记录：\n${digest}`,
        contextOverrides: [{ id: 'git-diff', enabled: true }],
        requireStructuredHandoff: true,
      },
      { noSessionPersistence: true },
    );
    void this.executeRun(request, adapter, abortController, {
      acquireLock: true,
      enablePeerConsult: false,
      persistSession: false,
    });
    return record;
  }

  /**
   * Manually triggered, silent read-only AI sync for `spec.md`, `memory.md`, or both in one call.
   * Runs completely off-thread (never writes a chat bubble or mutates any provider session)
   * so active Prompt Caching stays 100% intact until the user intentionally refreshes the static prefix.
   */
  async syncTaskDoc(
    workspaceId: string,
    taskId: string,
    target: 'spec' | 'memory' | 'both',
    preferredProvider?: ProviderId,
  ): Promise<{
    target: 'spec' | 'memory' | 'both';
    updatedTargets: Array<'spec' | 'memory'>;
    provider: ProviderId;
    content: string;
    docs: { spec: string; memory: string; handoff: string };
  }> {
    const ws = this.store.getWorkspace(workspaceId);
    const task = this.store.getTask(taskId);
    if (!ws || !task) throw new Error('工作区或对话不存在');

    const vpsProfile = ws.vpsProfileId ? this.store.getVpsProfile(ws.vpsProfileId) ?? undefined : undefined;
    const vpsPassword = vpsProfile ? this.store.getVpsProfilePassword(vpsProfile.id) : null;

    const candidates: ProviderId[] = [];
    if (preferredProvider) candidates.push(preferredProvider);
    for (const p of ['gemini-local', 'codex-local', 'claude-vps'] as ProviderId[]) {
      if (!candidates.includes(p)) candidates.push(p);
    }

    let chosenProvider: ProviderId | null = null;
    let chosenAdapter: WorkerAdapter | null = null;
    for (const p of candidates) {
      const adapter = this.adapters.get(p);
      if (!adapter) continue;
      if (p === 'claude-vps' && !vpsProfile) continue;
      try {
        const health = await adapter.checkHealth(vpsProfile, vpsPassword);
        if (health.available) {
          chosenProvider = p;
          chosenAdapter = adapter;
          break;
        }
      } catch {
        // try next candidate
      }
    }
    if (!chosenProvider || !chosenAdapter) {
      throw new Error('当前没有可用的模型来执行 AI 同步更新，请先确认本地 Gemini/Codex 或 VPS Claude 已连通。');
    }

    const docs = this.store.readTaskDocs(taskId);
    let handoffLogTail = '';
    try {
      const logPath = path.join(path.dirname(task.handoffPath), 'handoff-log.md');
      if (fs.existsSync(logPath)) {
        const fullLog = fs.readFileSync(logPath, 'utf8');
        handoffLogTail = fullLog.slice(-6000);
      }
    } catch {
      // ignore missing log
    }

    const recentRuns = this.store
      .listRuns(taskId)
      .filter((r) => r.status === 'completed')
      .slice(-6);
    const runDigest = recentRuns
      .map(
        (r) =>
          `### [${PROVIDER_DISPLAY[r.provider]}]\nUser: ${r.userMessage.slice(0, 300)}\nAssistant:\n${r.finalText.slice(0, 1200)}`,
      )
      .join('\n\n')
      .slice(0, 12000);

    const prompt =
      target === 'both'
        ? [
            '你正在为「奇迹小组 · The Team」在单次调用中同时同步更新两份静态上下文文档：`spec.md`（当前对话任务规格书）与 `memory.md`（整个项目共享长期记忆）。',
            '两者都作为低频静态缓存前缀注入给所有模型，请让两份文档各司其职、避免重复堆砌：',
            '',
            '【1. `spec.md` 要求（建议 250~450 字）】',
            '- 保留当前任务的核心总目标与不可违背的边界条件；',
            '- 把已经完成的旧阶段精简为 1~2 行「已完成里程碑」，把当前正在推进的最新阶段、核心问题与验收标准写清楚；',
            '',
            '【2. `memory.md` 要求（建议 400~800 字）】',
            '- 完整保留旧版 `memory.md` 中仍然有效的约定，不要无故丢失；',
            '- 合并近期新确立的长期技术栈、目录结构、硬件/工具约定、已拍板的长期规则与避坑结论，不要写一次性过程日志；',
            '',
            '【共同要求】',
            '- 只基于下方真实记录，不要编造任何未出现的文件名、参数或数值；',
            '- 严格按以下两对标记分别输出更新后的完整 Markdown，不要输出任何额外解释：',
            DOC_SYNC_SPEC_START,
            '# Task Spec: ...',
            DOC_SYNC_SPEC_END,
            DOC_SYNC_MEMORY_START,
            `# Project Memory — ${ws.name}`,
            DOC_SYNC_MEMORY_END,
            '',
            '--- 当前旧版 spec.md ---',
            docs.spec || '（空）',
            '',
            '--- 当前旧版 memory.md ---',
            docs.memory || '（空）',
            '',
            '--- 当前最新 handoff.md ---',
            docs.handoff || '（空）',
            '',
            handoffLogTail ? `--- 近期 handoff-log.md 尾部 ---\n${handoffLogTail}\n` : '',
            runDigest ? `--- 最近几轮对话摘要 ---\n${runDigest}` : '',
          ]
            .filter(Boolean)
            .join('\n')
        : target === 'spec'
          ? [
              '你正在为「奇迹小组 · The Team」同步更新当前对话的静态任务规格书 `spec.md`。',
              '注意：`spec.md` 作为低频静态缓存前缀注入给所有模型，因此必须精炼、准确、聚焦当前最新阶段（建议 250~450 字）。',
              '要求：',
              '1. 保留核心总目标与不可违背的边界条件；',
              '2. 把已经完成的旧阶段精简为 1~2 行「已完成里程碑」，把当前正在推进的最新阶段、核心问题与验收标准写清楚；',
              '3. 只基于下方真实记录，不要编造任何未出现的文件名、参数或数值；',
              '4. 严格把更新后的完整 Markdown 放在如下标记之间，不要输出任何额外解释：',
              DOC_SYNC_START,
              '# Task Spec: ...',
              DOC_SYNC_END,
              '',
              '--- 当前旧版 spec.md ---',
              docs.spec || '（空）',
              '',
              '--- 当前最新 handoff.md ---',
              docs.handoff || '（空）',
              '',
              handoffLogTail ? `--- 近期 handoff-log.md 尾部 ---\n${handoffLogTail}\n` : '',
              runDigest ? `--- 最近几轮对话摘要 ---\n${runDigest}` : '',
            ]
              .filter(Boolean)
              .join('\n')
          : [
              '你正在为「奇迹小组 · The Team」同步更新整个项目共享的长期记忆 `memory.md`。',
              '注意：`memory.md` 会跨对话作为低频静态缓存前缀注入给所有模型，只保留长期有效的技术栈、目录结构、工具/环境约定、已拍板的长期规则与避坑记录（建议 400~800 字），不要写一次性过程日志。',
              '要求：',
              '1. 完整保留旧版 `memory.md` 中仍然有效的约定，不要无故丢失；',
              '2. 合并近期新确立的长期决策、关键路径约定与已确认的避坑结论；',
              '3. 只基于下方真实记录，不要编造任何内容；',
              '4. 严格把更新后的完整 Markdown 放在如下标记之间，不要输出任何额外解释：',
              DOC_SYNC_START,
              `# Project Memory — ${ws.name}`,
              DOC_SYNC_END,
              '',
              '--- 当前旧版 memory.md ---',
              docs.memory || '（空）',
              '',
              '--- 当前最新 handoff.md ---',
              docs.handoff || '（空）',
              '',
              handoffLogTail ? `--- 近期 handoff-log.md 尾部 ---\n${handoffLogTail}\n` : '',
              runDigest ? `--- 最近几轮对话摘要 ---\n${runDigest}` : '',
            ]
              .filter(Boolean)
              .join('\n');

    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), target === 'both' ? 120000 : 90000);
    const dummyRunId = `doc-sync-${randomUUID()}`;
    const docSyncPrompt =
      chosenProvider === 'gemini-local'
        ? `【纯文本直答模式】严禁调用任何工具、严禁读写或创建任何文件，直接按下方要求输出文本。\n\n${prompt}`
        : prompt;

    try {
      let lastSyncError = '';
      const result = await chosenAdapter.run(
        {
          runId: dummyRunId,
          workspaceId,
          taskId,
          provider: chosenProvider,
          // Note: agy `--mode plan` forces Antigravity into writing implementation_plan.md instead of answering.
          permission: chosenProvider === 'gemini-local' ? 'guided' : 'read-only',
          sessionStrategy: 'fresh',
          noSessionPersistence: true,
          userMessage: docSyncPrompt,
          contextPack: {
            taskId,
            items: [],
            totalEstimatedTokens: 0,
            renderedPromptPrefix: '',
          },
          requireStructuredHandoff: false,
        },
        {
          workspace: ws,
          vpsProfile,
          vpsPassword,
          renderedPrompt: docSyncPrompt,
          abortSignal: abortController.signal,
          emit: (ev) => {
            if (ev.type === 'run.error' && ev.message) lastSyncError = ev.message;
          },
          requestApproval: async () => 'deny',
        },
      );

      if (result.exitCode !== 0 || !result.finalText.trim()) {
        const detail = lastSyncError ? `：${lastSyncError.slice(0, 240)}` : '';
        throw new Error(`AI 同步执行未完成（${PROVIDER_DISPLAY[chosenProvider]} exit=${result.exitCode}${detail}）`);
      }

      if (target === 'both') {
        const extracted = extractSyncedBothDocs(result.finalText);
        const patch: { spec?: string; memory?: string } = {};
        const updatedTargets: Array<'spec' | 'memory'> = [];
        if (extracted.spec) {
          patch.spec = `${extracted.spec}\n`;
          updatedTargets.push('spec');
        }
        if (extracted.memory) {
          patch.memory = `${extracted.memory}\n`;
          updatedTargets.push('memory');
        }
        if (updatedTargets.length === 0) {
          throw new Error('模型未返回规范的 Spec / Memory Markdown 文档内容，请重试。');
        }
        this.store.writeTaskDocs(taskId, patch);
        const updatedDocs = this.store.readTaskDocs(taskId);
        return {
          target: 'both',
          updatedTargets,
          provider: chosenProvider,
          content: updatedDocs.spec,
          docs: updatedDocs,
        };
      }

      const extracted = extractSyncedDocMarkdown(result.finalText);
      if (!extracted) {
        throw new Error('模型未返回规范的 Markdown 文档内容，请重试。');
      }

      this.store.writeTaskDocs(
        taskId,
        target === 'spec' ? { spec: `${extracted}\n` } : { memory: `${extracted}\n` },
      );
      const updatedDocs = this.store.readTaskDocs(taskId);

      return {
        target,
        updatedTargets: [target],
        provider: chosenProvider,
        content: target === 'spec' ? updatedDocs.spec : updatedDocs.memory,
        docs: updatedDocs,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Runs a lightweight, read-only, off-thread AI call for summaries, lab notebook extraction,
   * and typography polishing. Defaults to local `Gemini 3.8 Flash` to preserve Claude Opus quota,
   * and never pollutes chat timelines or active conversation caches.
   */
  private async runCheapSummaryAi(opts: {
    prompt: string;
    workspace?: WorkspaceConfig;
    preferredProvider?: ProviderId;
    preferredModel?: string;
    timeoutMs?: number;
  }): Promise<{ text: string; provider: ProviderId; model?: string }> {
    const allWorkspaces = this.store.listWorkspaces();
    const execWorkspace: WorkspaceConfig = opts.workspace ?? allWorkspaces[0] ?? {
      id: 'journal-ephemeral',
      name: 'The Team',
      rootPath: os.tmpdir(),
      storageMode: 'external',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const allVps = this.store.listVpsProfiles();
    const vpsProfile =
      (execWorkspace.vpsProfileId ? this.store.getVpsProfile(execWorkspace.vpsProfileId) : null) ??
      allVps.find((p) => Boolean(p.runAsUser?.trim())) ??
      allVps[0] ??
      undefined;
    const vpsPassword = vpsProfile ? this.store.getVpsProfilePassword(vpsProfile.id) : null;

    const candidates: ProviderId[] = [];
    if (opts.preferredProvider) candidates.push(opts.preferredProvider);
    for (const p of ['gemini-local', 'claude-vps', 'codex-local'] as ProviderId[]) {
      if (!candidates.includes(p)) candidates.push(p);
    }

    let chosenProvider: ProviderId | null = null;
    let chosenAdapter: WorkerAdapter | null = null;
    for (const p of candidates) {
      const adapter = this.adapters.get(p);
      if (!adapter) continue;
      if (p === 'claude-vps' && !vpsProfile) continue;
      try {
        const health = await adapter.checkHealth(vpsProfile, vpsPassword);
        if (health.available) {
          chosenProvider = p;
          chosenAdapter = adapter;
          break;
        }
      } catch {
        // try next candidate
      }
    }

    if (!chosenProvider || !chosenAdapter) {
      throw new Error('当前没有可用的模型来执行总结排版，请确认本地 Gemini/Codex 或 VPS Claude 已连通。');
    }

    const explicitModel =
      opts.preferredModel?.trim() && (!opts.preferredProvider || opts.preferredProvider === chosenProvider)
        ? opts.preferredModel.trim()
        : undefined;

    let chosenModel = explicitModel;
    let chosenEffort: ReasoningEffort | undefined;
    if (chosenProvider === 'gemini-local') {
      // Default & retired agy model IDs normalize to the new lightweight Gemini Helium tier
      if (
        !chosenModel ||
        chosenModel.toLowerCase().startsWith('gemini-3.8-flash') ||
        chosenModel.toLowerCase().startsWith('gemini-4-argon')
      ) {
        chosenModel = 'gemini-helium';
      }
      chosenEffort = 'low';
    } else if (chosenProvider === 'claude-vps') {
      chosenModel = chosenModel || 'haiku';
      chosenEffort = 'low';
    } else if (chosenProvider === 'codex-local') {
      chosenEffort = 'low';
    }

    let promptToSend = opts.prompt;
    if (chosenProvider === 'gemini-local') {
      promptToSend = `【纯文本直答模式】严禁调用任何工具、严禁读写或创建任何文件，不要写 implementation_plan，仅根据下方已提供的素材直接按指定格式输出文本。\n\n${promptToSend}`;
    } else if (chosenProvider === 'claude-vps') {
      try {
        const mapper = new VirtualPathMapper(execWorkspace.rootPath, execWorkspace.extraRootPaths);
        promptToSend = mapper.sanitizeOutput(promptToSend);
      } catch {
        // continue with regex scrubbing below
      }
      // Also redact any remaining Windows drive paths before sending to remote VPS
      promptToSend = promptToSend.replace(/[A-Za-z]:\\[^\s"'`<>|)\]]+/g, '<local-path>');
    }

    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), opts.timeoutMs ?? 120_000);

    const invokeOnce = async (modelToUse?: string) => {
      let lastError = '';
      const result = await chosenAdapter.run(
        {
          runId: `journal-ai-${randomUUID()}`,
          workspaceId: execWorkspace.id,
          taskId: 'journal-ephemeral',
          provider: chosenProvider,
          model: modelToUse,
          effort: modelToUse ? chosenEffort : undefined,
          // Note: for agy, `--mode plan` hijacks replies into creating implementation_plan.md;
          // use `guided` (`--mode accept-edits`) + explicit no-tool text-only instruction.
          permission: chosenProvider === 'gemini-local' ? 'guided' : 'read-only',
          sessionStrategy: 'fresh',
          noSessionPersistence: true,
          userMessage: promptToSend,
          contextPack: {
            taskId: 'journal-ephemeral',
            items: [],
            totalEstimatedTokens: 0,
            renderedPromptPrefix: '',
          },
          requireStructuredHandoff: false,
        },
        {
          workspace: execWorkspace,
          vpsProfile,
          vpsPassword,
          renderedPrompt: promptToSend,
          abortSignal: abortController.signal,
          emit: (ev) => {
            if (ev.type === 'run.error' && ev.message) {
              lastError = ev.message;
            }
          },
          requestApproval: async () => 'deny',
        },
      );
      return { result, lastError };
    };

    try {
      let attempt = await invokeOnce(chosenModel);

      // Auto-recover if agy ever renames/retires a pinned model ID: retry once with CLI default model
      if (
        chosenProvider === 'gemini-local' &&
        chosenModel &&
        (attempt.result.exitCode !== 0 || !attempt.result.finalText.trim()) &&
        /invalid model|not recognized|unknown model/i.test(attempt.lastError)
      ) {
        chosenModel = undefined;
        attempt = await invokeOnce(undefined);
      }

      if (attempt.result.exitCode !== 0 || !attempt.result.finalText.trim()) {
        const detail = attempt.lastError ? `：${attempt.lastError.slice(0, 260)}` : '';
        throw new Error(
          `摘要模型执行未完成（${PROVIDER_DISPLAY[chosenProvider]} exit=${attempt.result.exitCode}${detail}）`,
        );
      }

      return {
        text: attempt.result.finalText,
        provider: chosenProvider,
        model: chosenModel,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Generates and saves a daily (or 7-day weekly) work digest across all active projects.
   * Uses completed runs, handoffs, compute jobs, artifacts, research node updates, and
   * brief memory.md as background context. Defaults to Gemini 3.8 Flash.
   */
  async generateDailyDigest(opts?: {
    dateKey?: string;
    kind?: 'daily' | 'weekly';
    provider?: ProviderId;
    model?: string;
  }): Promise<{ digest: DailyDigestRecord; overview: DailyActivityOverview }> {
    const dateKey = opts?.dateKey?.trim() || getLocalDateKey();
    const kind: 'daily' | 'weekly' = opts?.kind === 'weekly' ? 'weekly' : 'daily';
    const days = kind === 'weekly' ? 7 : 1;
    const storageKey = kind === 'weekly' ? `week:${dateKey}` : dateKey;

    const material = this.store.collectDigestMaterial({ dateKey, days });
    const hasResearchUpdates = material.workspaces.some((w) => w.researchNodes.length > 0);
    if (
      material.stats.runCount === 0 &&
      material.stats.computeJobCount === 0 &&
      material.stats.artifactCount === 0 &&
      !hasResearchUpdates
    ) {
      throw new Error(
        kind === 'weekly'
          ? `截至 ${dateKey} 的近 7 天内暂无已完成的对话、算力作业或实验产物记录。`
          : `${dateKey} 当天暂无已完成的对话、算力作业或实验产物记录，无需生成总结。`,
      );
    }

    const sections: string[] = [];
    for (const w of material.workspaces) {
      let mapper: VirtualPathMapper | null = null;
      try {
        mapper = new VirtualPathMapper(w.workspace.rootPath, w.workspace.extraRootPaths);
      } catch {
        mapper = null;
      }

      const lines: string[] = [`## 项目：${w.workspace.name}`];
      if (w.memorySnippet) {
        lines.push('【项目长期背景（memory.md 节选，仅作背景理解，不要当成今日新增工作）】');
        lines.push(w.memorySnippet.slice(0, 700));
      }
      for (const t of w.tasks) {
        lines.push(`\n### 对话：${t.taskTitle}（共 ${t.runs.length} 轮）`);
        if (t.handoffSnippet) {
          lines.push(`最新 Handoff 摘要：\n${t.handoffSnippet.slice(0, 900)}`);
        }
        const recentRuns = t.runs.slice(-10);
        for (const r of recentRuns) {
          const tStr = new Date(r.startedAt).toLocaleTimeString('zh-CN', {
            hour12: false,
            hour: '2-digit',
            minute: '2-digit',
          });
          lines.push(
            `- [${tStr} · ${PROVIDER_DISPLAY[r.provider]}] 用户：${r.userMessage.replace(/\s+/g, ' ').slice(0, 260)}\n  回复要点：${r.finalText.slice(0, 850)}`,
          );
        }
      }
      if (w.computeWatches.length > 0) {
        lines.push('\n### 远程算力作业');
        for (const cw of w.computeWatches) {
          const pulled = cw.pulledFiles.length > 0 ? `，拉回文件：${cw.pulledFiles.slice(0, 5).join(', ')}` : '';
          lines.push(`- ${cw.label}（${cw.nodeName} · ${cw.kind} · 状态 ${cw.status}${pulled}）`);
        }
      }
      if (w.artifacts.length > 0) {
        lines.push('\n### 生成文件与图表');
        for (const a of w.artifacts.slice(0, 15)) {
          const vp = mapper ? mapper.toVirtualPath(a.localPath) : a.title;
          lines.push(`- ${a.title}（${a.kind} · ${vp}）`);
        }
      }
      if (w.researchNodes.length > 0) {
        lines.push('\n### 研究树节点更新');
        for (const n of w.researchNodes) {
          const detail = n.rejectReason ? `淘汰原因：${n.rejectReason}` : n.cardMd.slice(0, 240);
          lines.push(`- ${n.title} [${n.status}] ${detail}`);
        }
      }
      sections.push(lines.join('\n'));
    }

    const materialText = sections.join('\n\n---\n\n').slice(0, 22_000);
    const periodLabel = kind === 'weekly' ? `${dateKey} 本周工作手记` : `${dateKey} 工作日记`;
    const prompt = [
      kind === 'weekly'
        ? `请根据下方这 7 天的真实对话与工作记录，用第一人称（「这周…」「主要把…」）代我写一篇自然、精炼、像真人在笔记本里复盘的「本周工作手记」（截至 ${dateKey}）。`
        : `请根据下方今天的真实对话与工作记录，用第一人称（「今天…」「顺手把…」）代我写一篇自然、精炼、像真人随手记下的「工作日记」（${dateKey}）。`,
      '',
      '【写作风格——非常重要，请严格遵守】',
      '1. 像一个真实的科研/工程研究者晚上随手写的日记，说人话、自然顺口、有主次有节奏；',
      '2. 严禁 AI 汇报腔与公文套话：不要写「核心进展总览」「分项目工作明细」「算力与关键产出」「待推进与明日建议」「赋能」「显著提升」「整体来看」「综上所述」这类标题或词；',
      '3. 不要写成冰冷的嵌套清单或「- **完成内容**：xxx / **关键产出**：xxx」这种机器模板！直接写干净流畅的自然段；',
      '4. 抓大放小、不要啰嗦：',
      kind === 'weekly'
        ? '   - 全文严格控制在 **350~600 字**；只讲这周真正推进的主线、拍板的方向变化、踩过的大坑和最有意义的收获；'
        : '   - 全文严格控制在 **200~420 字**；只写今天真正推进了什么、想通了什么、解决了什么烦心事或卡在哪；',
      '   - 详细的公式推导、完整数据表、代码细节和一长串文件路径都留给「科研实验记录本」，日记里不用罗列，必要时提一句最核心的结果就行；',
      '5. 排版简洁清爽：',
      '   - 开头 1~2 句话自然带出今天/这周的主线；',
      '   - 如果涉及 2 个以上不同项目，可以用极简短的小标题（如 `### 非视域重建`）分段，否则直接分 2~4 个自然段即可；',
      '   - 结尾用 1~2 句自然收尾，顺手记下接下来最想先动手的一两件事；',
      '6. 严守事实：绝对不要把 `memory.md` 里的旧背景写成今天刚做完的事，不要编造任何素材里没有的数字、事件或结论；',
      '7. 严格把日记正文放在以下标记之间，不要输出额外解释：',
      DAILY_DIGEST_START,
      '日记正文...',
      DAILY_DIGEST_END,
      '',
      '===== 真实工作素材 =====',
      materialText,
    ].join('\n');

    const aiRes = await this.runCheapSummaryAi({
      prompt,
      preferredProvider: opts?.provider ?? 'gemini-local',
      preferredModel: opts?.model,
      timeoutMs: 120_000,
    });

    const markdown = extractMarkedMarkdown(aiRes.text, DAILY_DIGEST_START, DAILY_DIGEST_END);
    if (!markdown) {
      throw new Error('模型未返回有效的工作总结内容，请重试。');
    }

    const digest = this.store.saveDailyDigest({
      dateKey: storageKey,
      kind,
      title: periodLabel,
      markdown,
      provider: aiRes.provider,
      model: aiRes.model,
      stats: material.stats,
    });
    const overview = this.store.getDailyActivityOverview(dateKey);
    return { digest, overview };
  }

  /**
   * AI-extracts structured, report-ready research experiment entries from a project's
   * recent runs/handoffs/compute jobs/figures into the project-local lab notebook.
   */
  async extractLabNotebookEntries(opts: {
    workspaceId: string;
    dateKey?: string;
    days?: number;
    taskId?: string;
    provider?: ProviderId;
    model?: string;
  }): Promise<{
    added: LabNotebookEntry[];
    notebook: LabNotebookDocument;
    provider: ProviderId;
    model?: string;
  }> {
    const ws = this.store.getWorkspace(opts.workspaceId);
    if (!ws) throw new Error('项目不存在');

    const dateKey = opts.dateKey?.trim() || getLocalDateKey();
    const days = Math.max(1, Math.min(30, opts.days ?? 1));
    const material = this.store.collectDigestMaterial({
      dateKey,
      days,
      workspaceId: ws.id,
      taskId: opts.taskId,
    });
    const wsMat = material.workspaces.find((w) => w.workspace.id === ws.id);
    if (
      !wsMat ||
      (wsMat.tasks.length === 0 && wsMat.computeWatches.length === 0 && wsMat.researchNodes.length === 0)
    ) {
      throw new Error('选定范围内该项目暂无已完成的对话或算力记录可供提炼实验记录。');
    }

    const existing = readLabNotebook(ws);
    const artifactHostPaths = wsMat.artifacts.map((a) => a.localPath);
    const computePulledPaths = wsMat.computeWatches.flatMap((cw) => cw.pulledFiles);
    const resolver = buildWorkspaceImageResolver(ws, [...artifactHostPaths, ...computePulledPaths]);
    let mapper: VirtualPathMapper | null = null;
    try {
      mapper = new VirtualPathMapper(ws.rootPath, ws.extraRootPaths);
    } catch {
      mapper = null;
    }

    // Track verified figures explicitly mentioned/produced inside the selected conversations
    const mentionedFigureOrder: string[] = [];
    const mentionedFigureContext = new Map<string, string>();
    const recordMentionedFigure = (vp: string, contextLabel: string) => {
      if (!mentionedFigureContext.has(vp)) {
        mentionedFigureOrder.push(vp);
        mentionedFigureContext.set(vp, contextLabel);
      }
    };

    const matLines: string[] = [];
    for (const t of wsMat.tasks) {
      matLines.push(`### 对话 [${t.taskId}] ${t.taskTitle}`);
      if (t.handoffSnippet) {
        matLines.push(`Handoff 摘要：\n${t.handoffSnippet.slice(0, 1200)}`);
      }

      // Annotate EVERY run with verified figures extracted from FULL text + run artifacts BEFORE truncation
      const annotatedRuns = t.runs.map((r) => {
        const runFigs: string[] = [];
        const addRunFig = (vp: string | null) => {
          if (vp && !runFigs.includes(vp)) runFigs.push(vp);
        };
        for (const ap of r.artifactPaths) addRunFig(resolver.resolve(ap));
        for (const vp of resolver.extractFromText(`${r.userMessage}\n${r.finalText}`)) addRunFig(vp);
        const topicHint = r.userMessage.replace(/\s+/g, ' ').slice(0, 60);
        for (const vp of runFigs) {
          recordMentionedFigure(vp, `${t.taskTitle} · ${r.startedAt.slice(0, 10)} · ${topicHint}`);
        }
        return { run: r, figures: runFigs };
      });

      // Smart run selection: never drop earlier plot-bearing runs on multi-day or long tasks!
      let chosenRuns = annotatedRuns;
      if (annotatedRuns.length > 26) {
        const recentSet = new Set(annotatedRuns.slice(-12).map((x) => x.run.id));
        const earlierWithFigs = annotatedRuns
          .slice(0, -12)
          .filter((x) => x.figures.length > 0)
          .slice(-14);
        const keepIds = new Set([...recentSet, ...earlierWithFigs.map((x) => x.run.id)]);
        chosenRuns = annotatedRuns.filter((x) => keepIds.has(x.run.id));
      }

      const replyCap = chosenRuns.length > 16 ? 1050 : 1650;
      for (const { run: r, figures: runFigs } of chosenRuns) {
        const figTag = runFigs.length > 0 ? `\n  ★ 本轮生成/讨论的真实图表（如提炼本轮实验请务必插入）：${runFigs.join(' , ')}` : '';
        matLines.push(
          `- [${r.startedAt.slice(0, 10)} · ${PROVIDER_DISPLAY[r.provider]}] 提问：${r.userMessage.replace(/\s+/g, ' ').slice(0, 320)}${figTag}\n  回复：\n${r.finalText.slice(0, replyCap)}`,
        );
      }
    }
    if (wsMat.computeWatches.length > 0) {
      matLines.push('\n### 远程算力作业');
      for (const cw of wsMat.computeWatches) {
        const cwFigs = cw.pulledFiles.map((f) => resolver.resolve(f)).filter((v): v is string => Boolean(v));
        for (const vp of cwFigs) recordMentionedFigure(vp, `算力任务 ${cw.label}`);
        matLines.push(
          `- ${cw.label}（${cw.nodeName} · ${cw.kind} · ${cw.status}${cw.pulledFiles.length ? ` · 结果文件: ${cw.pulledFiles.join(', ')}` : ''}）`,
        );
      }
    }
    if (wsMat.artifacts.length > 0) {
      matLines.push('\n### 本期产物文件');
      for (const a of wsMat.artifacts) {
        const vp = resolver.resolve(a.localPath) ?? (mapper ? mapper.toVirtualPath(a.localPath) : a.title);
        if (a.kind === 'image' && (vp.startsWith('/workspace/') || vp.startsWith('/extra/'))) {
          recordMentionedFigure(vp, `产物 ${a.title}`);
        }
        matLines.push(`- ${a.title}（${a.kind} · ${vp}）`);
      }
    }
    if (wsMat.researchNodes.length > 0) {
      matLines.push('\n### 研究树节点');
      for (const n of wsMat.researchNodes) {
        matLines.push(`- ${n.title} [${n.status}] ${n.cardMd || n.rejectReason}`);
      }
    }

    const existingSectionsText = existing.sectionOrder.length > 0
      ? existing.sectionOrder.join('、')
      : '（暂无已有专题，请根据实验主题拟定简洁的中文专题名，如「正演敏感性分析」「反演重构实验」「硬件与标定」）';
    const existingTitlesText = existing.entries.slice(0, 12).map((e) => `- [${e.section}] ${e.title} (${e.date})`).join('\n');

    const mentionedListText =
      mentionedFigureOrder.length > 0
        ? mentionedFigureOrder
            .slice(-30)
            .map((vp) => `- ${vp}（来源：${mentionedFigureContext.get(vp) || '对话'}）`)
            .join('\n')
        : '';
    const extraWorkspaceImgs = resolver.allImages
      .filter((img) => !mentionedFigureContext.has(img.virtualPath))
      .slice(0, 24)
      .map((img) => `- ${img.virtualPath}`)
      .join('\n');

    const prompt = [
      `你是科研实验记录整理专家，正在为项目「${ws.name}」自动整理、排版可直接查看与汇报的「科研实验记录本」。`,
      '',
      '【核心要求】',
      '1. 从下方素材中提炼 1~5 条有实质科研/实验/分析价值的独立实验记录（纯寒暄或无实质实验结论的对话不要强行成条）；',
      '2. 每条记录必须高度忠实于原始数据、参数、公式、误差和结论，严禁编造或篡改任何数值；',
      '3. 尽量复用下方「已有专题」名称将同类分析归到一块；如属新专题，请取简洁明确的中文专题名；不要重复提炼「已有记录标题」里明显已经记录过的同一项实验；',
      '4. `bodyMd` 要排版成可直接用于组会/论文整理的规范科研 Markdown：',
      '   - 清晰分块：**实验目的与参数**、**核心定量结果**（优先使用 Markdown 表格展示多组工况对比，数学公式用 `$...$` / `$$...$$`）、**结论与机制解释**、**遗留问题与下一步**；',
      '   - **【配图非常重要】**：下方「对话中实际生成/讨论的图表」和各轮标注的 `★ 本轮生成/讨论的真实图表` 都是真实存在的图片！只要某条实验记录涉及对应实验或图表，**必须**把对应的完整虚拟路径（如 `/workspace/output/.../fig.png`）填入 `figures` 数组，并在 `bodyMd` 正文对应位置用 `![简洁中文图注](/workspace/...)` 直接插图展示，不要留空！',
      '5. `status` 只能是 `"verified"`（已验证结论）、`"exploring"`（探索/推进中）、`"inconclusive"`（结果待补测）、`"rejected"`（已证伪/淘汰方案）；',
      '6. 如果能明确对应到某条源对话，填入其 `sourceTaskId` 和 `sourceTaskTitle`（来自 `### 对话 [taskId] 标题`）；',
      '7. 严格只输出一个合法 JSON 数组，放在以下标记之间，不要附加任何多余文字：',
      LAB_EXTRACT_START,
      '[{"title":"简洁明确的实验标题","date":"YYYY-MM-DD","section":"所属专题名","status":"verified","tags":["关键词1","关键词2"],"bodyMd":"排版完整的科研 Markdown 正文（含 ![图注](/workspace/...) 插图）","figures":["/workspace/path/to/fig.png"],"sourceTaskId":"可选","sourceTaskTitle":"可选"}]',
      LAB_EXTRACT_END,
      '',
      `默认记录日期：${dateKey}`,
      `已有专题：${existingSectionsText}`,
      existingTitlesText ? `已有近期记录（避免重复）：\n${existingTitlesText}` : '',
      mentionedListText
        ? `★ 对话中实际生成/讨论的真实图表（请优先精准配入对应的实验记录）：\n${mentionedListText}`
        : '',
      extraWorkspaceImgs
        ? `项目目录中其他近期图表（仅在主题明确对应时引用）：\n${extraWorkspaceImgs}`
        : '',
      '',
      '===== 项目真实工作素材 =====',
      matLines.join('\n').slice(0, 30_000),
    ]
      .filter(Boolean)
      .join('\n');

    const aiRes = await this.runCheapSummaryAi({
      prompt,
      workspace: ws,
      preferredProvider: opts.provider ?? 'gemini-local',
      preferredModel: opts.model,
      timeoutMs: 120_000,
    });

    const parsed = parseExtractedLabEntries(aiRes.text);
    if (parsed.length === 0) {
      throw new Error('模型未能从当前素材中提取出结构化的实验记录（可能该时段不含明确实验数据，或输出格式异常），请稍后重试。');
    }

    const added: LabNotebookEntry[] = [];
    let notebook = existing;
    // Insert in reverse so the first extracted entry ends up at the top of the notebook
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const item = parsed[i];
      const normalized = normalizeLabEntryFigures(item.bodyMd, item.figures ?? [], resolver);
      const res = upsertLabEntry(ws, {
        ...item,
        bodyMd: normalized.bodyMd,
        figures: normalized.figures,
        date: item.date || dateKey,
      });
      added.unshift(res.entry);
      notebook = res.notebook;
    }

    return {
      added,
      notebook,
      provider: aiRes.provider,
      model: aiRes.model,
    };
  }

  /**
   * AI-polishes a single (or freshly merged) lab notebook entry's Markdown layout
   * for cleaner tables, KaTeX math, and presentation readiness without changing any numbers.
   */
  async polishLabNotebookEntry(opts: {
    workspaceId: string;
    entryId: string;
    instruction?: string;
    provider?: ProviderId;
    model?: string;
  }): Promise<{
    entry: LabNotebookEntry;
    notebook: LabNotebookDocument;
    provider: ProviderId;
    model?: string;
  }> {
    const ws = this.store.getWorkspace(opts.workspaceId);
    if (!ws) throw new Error('项目不存在');
    const doc = readLabNotebook(ws);
    const target = doc.entries.find((e) => e.id === opts.entryId);
    if (!target) throw new Error('该实验记录不存在');

    const wsImageArtifacts = this.store
      .listArtifacts(ws.id)
      .filter((a) => a.kind === 'image')
      .map((a) => a.localPath);
    const resolver = buildWorkspaceImageResolver(ws, wsImageArtifacts);
    const availableFigs = resolver.allImages
      .slice(0, 40)
      .map((img) => `- ${img.virtualPath}`)
      .join('\n');

    const prompt = [
      '你是科研论文与组会汇报排版专家。请将下方这条实验记录的 Markdown 正文重新整理排版，使其结构更清晰、适合直接阅读与汇报。',
      '',
      '【严格要求】',
      '1. 严禁修改、删减或编造任何实验参数、数值、误差、结论或文件路径；',
      '2. 完整保留原文中所有的图片链接 `![...](/workspace/...)` 或 `![...](/extra/...)`；如果下方「项目已有图表」中存在与本条实验主题高度匹配的真实图片且原文尚未嵌入，请顺手以 `![简洁图注](/workspace/...)` 插入最合适的小节中（不要强行塞无关图片）；',
      '3. 把散落的参数/对比数据整理成规整的 Markdown 表格，数学符号和公式统一用规范 LaTeX（`$...$` / `$$...$$`）；',
      '4. 如果这是由多条记录合并而来的综合分析，请把它们融合成连贯统一的对比分析结构（目的与设置 → 综合数据对比 → 关键发现与机制 → 下一步建议），消除重复废话；',
      opts.instruction?.trim() ? `5. 用户补充排版要求：${opts.instruction.trim()}` : '',
      '6. 严格只输出排版后的 Markdown 正文，放在以下标记之间：',
      LAB_POLISH_START,
      '排版后的 Markdown 正文...',
      LAB_POLISH_END,
      '',
      `记录标题：${target.title}`,
      `所属专题：${target.section} · 日期：${target.date}`,
      availableFigs ? `\n项目已有图表（仅在主题明确匹配时插入）：\n${availableFigs}` : '',
      '',
      '===== 原始正文 =====',
      target.bodyMd,
    ]
      .filter(Boolean)
      .join('\n');

    const aiRes = await this.runCheapSummaryAi({
      prompt,
      workspace: ws,
      preferredProvider: opts.provider ?? 'gemini-local',
      preferredModel: opts.model,
      timeoutMs: 90_000,
    });

    const polished = extractMarkedMarkdown(aiRes.text, LAB_POLISH_START, LAB_POLISH_END);
    if (!polished) {
      throw new Error('模型未返回有效的排版正文，请重试。');
    }

    const normalized = normalizeLabEntryFigures(polished, target.figures, resolver);
    const updated = upsertLabEntry(ws, {
      id: target.id,
      title: target.title,
      date: target.date,
      section: target.section,
      status: target.status,
      tags: target.tags,
      bodyMd: normalized.bodyMd,
      figures: normalized.figures,
      sourceTaskId: target.sourceTaskId,
      sourceTaskTitle: target.sourceTaskTitle,
    });

    return {
      entry: updated.entry,
      notebook: updated.notebook,
      provider: aiRes.provider,
      model: aiRes.model,
    };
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

    const { record, request, abortController } = await this.prepareRun(
      {
        workspaceId: node.workspaceId,
        taskId,
        provider,
        permission: 'read-only',
        sessionStrategy: 'fresh',
        userMessage: [`[研究树 · AI 起草${kind === 'tombstone' ? '淘汰墓碑' : '结论卡片'}]`, ...instructions, '', '节点对话记录：', digest || '（暂无完成的对话）'].join('\n'),
        contextOverrides: [{ id: 'git-diff', enabled: false }],
        requireStructuredHandoff: false,
      },
      { noSessionPersistence: true },
    );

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

  /**
   * AI Research Organizer:
   * - `auto`: Analyzes the project's tasks, docs, handoffs, and lab notebook to propose
   *   project-specific stages (3-6 natural phases) + plain-language nodes & DAG edges.
   * - `simplify`: Keeps existing nodes & detailed cards intact while rewriting all node titles
   *   into crisp 4-10 char human labels + ≤28 char plain-language summaries (with optional stage cleanup).
   * - `incremental`: Reads the latest Spec/Memory/Handoff/runs (especially for `taskId`) and
   *   proposes only minimal incremental updates/additions to the research graph.
   */
  async proposeResearchOrganization(opts: {
    workspaceId: string;
    mode: ResearchOrganizeMode;
    taskId?: string;
    provider?: ProviderId;
    model?: string;
    userHint?: string;
  }): Promise<ResearchOrganizeProposal> {
    const ws = this.store.getWorkspace(opts.workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${opts.workspaceId}`);
    const graph = this.store.getResearchGraph(ws.id);
    const stageById = new Map(graph.stages.map((s) => [s.id, s]));

    const existingStagesText = graph.stages.length
      ? [...graph.stages]
          .sort((a, b) => a.orderIndex - b.orderIndex)
          .map((s, i) => `${i}. [id=${s.id}] ${s.title}`)
          .join('\n')
      : '（暂无阶段）';

    const existingNodesText = graph.nodes.length
      ? graph.nodes
          .map((n) => {
            const stTitle = n.stageId ? stageById.get(n.stageId)?.title ?? '未分阶段' : '未分阶段';
            const parents = graph.edges.filter((e) => e.toId === n.id).map((e) => e.fromId);
            const snippet = (n.rejectReason || n.cardMd || '').replace(/\s+/g, ' ').slice(0, 220);
            const mText = Object.keys(n.metrics).length ? ` | metrics=${JSON.stringify(n.metrics)}` : '';
            return `- [id=${n.id}] stage="${stTitle}" status=${n.status} title="${n.title}" summary="${n.summary ?? ''}"${parents.length ? ` parents=[${parents.join(',')}]` : ''}${mText}${snippet ? `\n  详情摘录: ${snippet}` : ''}`;
          })
          .join('\n')
      : '（暂无节点）';

    const materialParts: string[] = [];
    if (opts.mode !== 'simplify') {
      const allTasks = this.store.listTasks(ws.id).filter((t) => t.status !== 'trashed');
      const focusedTasks = opts.taskId
        ? [
            ...allTasks.filter((t) => t.id === opts.taskId),
            ...allTasks.filter((t) => t.id !== opts.taskId).slice(0, 4),
          ]
        : allTasks.slice(0, 8);

      for (const task of focusedTasks) {
        const docs = this.store.readTaskDocs(task.id);
        const runs = this.store
          .listRuns(task.id)
          .filter((r) => r.status === 'completed')
          .slice(opts.taskId === task.id ? -8 : -3);
        const isPrimary = opts.taskId === task.id;
        materialParts.push(`### 对话${isPrimary ? '（当前最新同步）' : ''}：${task.title}${task.nodeId ? ` [关联节点=${task.nodeId}]` : ''}`);
        if (docs.spec.trim()) materialParts.push(`Spec:\n${docs.spec.trim().slice(0, isPrimary ? 1600 : 700)}`);
        if (docs.memory.trim()) materialParts.push(`Memory:\n${docs.memory.trim().slice(0, isPrimary ? 2400 : 1000)}`);
        if (docs.handoff.trim()) materialParts.push(`最新 Handoff:\n${docs.handoff.trim().slice(0, isPrimary ? 1600 : 700)}`);
        if (runs.length > 0) {
          materialParts.push(
            '近期对话摘录:\n' +
              runs
                .map(
                  (r) =>
                    `- [${r.startedAt.slice(0, 10)}] 问：${r.userMessage.replace(/\s+/g, ' ').slice(0, 140)} → 答：${r.finalText.replace(/\s+/g, ' ').slice(0, isPrimary ? 420 : 220)}`,
                )
                .join('\n'),
          );
        }
      }

      try {
        const nb = readLabNotebook(ws);
        if (nb.entries.length > 0) {
          materialParts.push(
            '### 科研实验记录本条目\n' +
              nb.entries
                .slice(0, 20)
                .map(
                  (e) =>
                    `- [${e.date} · ${e.section} · ${e.status}] ${e.title}：${e.bodyMd.replace(/\s+/g, ' ').slice(0, 180)}`,
                )
                .join('\n'),
          );
        }
      } catch {
        // ignore notebook read errors
      }
    }

    const modeInstructions =
      opts.mode === 'simplify'
        ? [
            '【当前任务：一键人话精简现有研究树】',
            '1. 目标：让每个节点扫一眼就明白在干嘛、结果如何！必须覆盖现有全部节点（每个现有节点输出一条 action="update" 且保留原 id，不要凭空新增节点）。',
            '2. `title` 必须是 **4～10 个汉字的直白人话短标题**（例如「旧仿真基线」「盲区剩余信息量」「双色测温方案」「三工况验收」）：',
            '   - 严禁放 `.mat`/`.py` 文件名、变量名、长英文缩写串或括号补充说明！',
            '   - 如果原名本身很长，把核心动作/问题提炼成 4～10 个字（系统会自动保留原专业详情在卡片正文里，不丢信息）。',
            '3. `summary` 必须是 **≤ 28 字的一句话大白话进展或结论**（例如「先定视域再解盲区，SSIM 升到 0.66」「壁面反射污染比值，已放弃」「正在对比 33 组窗口参数」），直接展示在流程图卡片第二行！',
            '4. `stages`：如果现有阶段名太生硬或不够贴合项目，可以提出更自然贴切的改名或重分（保留原有 id 或合理增减），并在 nodes 的 `stageTitle` 中对应归类；如果现有阶段已经合适，action 填 `"keep"`。',
          ]
        : opts.mode === 'incremental'
          ? [
              '【当前任务：将最新对话 / Spec / Memory 进展增量同步到研究树】',
              '1. 仔细比对「当前最新同步对话」的 Spec / Memory / Handoff 与「现有研究树」。',
              '2. **克制增量原则**：只输出真正有新进展/新结论/新分支/状态变化的 1～5 个节点（要么 `action="update"` 更新已有节点的 `status`/`summary`/`cardMd`/`metrics`，要么 `action="create"` 新增刚刚开展的分支并用 `parentRefs` 连到最相关的已有节点 id）。',
              '3. 如果最新进展已经完全涵盖在现有研究树中、没有值得新增或改动的地方，请返回空数组 `"nodes": []` 并在 `rationale` 里用一句人话说明原因。',
              '4. 所有输出节点的 `title` 必须 **4～10 个汉字说人话**，`summary` 必须 **≤ 28 字一句大白话结论**；除非确实出现了现有阶段装不下的新大阶段，否则 `stages` 保持 `"keep"` 即可。',
            ]
          : [
              '【当前任务：自动分析项目性质，动态划分阶段并梳理全量研究树】',
              '1. **不要套用固定模板！** 请根据本项目的真实内容（无论是科研建模、软件开发、信号处理、硬件实验还是论文撰写），自动归纳出 **3～6 个最自然贴切的推进阶段**（阶段名 3～6 个字，清晰直白）。',
              '   - 若现有阶段已存在但命名不贴合本项目，可输出 `action="rename"`（复用原 id）或 `action="create"` / `action="remove"` 合理重整。',
              '2. 结合项目全部对话、Spec/Memory、Handoff 与实验本，梳理出清晰的主线与关键分支（如有现有节点请尽量复用原 `id` + `action="update"`，不要丢失已有绑定，再为缺失的关键节点补充 `action="create"`）。',
              '3. **严格说人话**：',
              '   - `title`：**4～10 个汉字**，一眼看懂这个节点在干嘛（禁止放文件名、代码标识、冗长括号）。',
              '   - `summary`：**≤ 28 字一句话大白话结论/当前进展**，扫一眼流程图卡片就知道成了没、卡在哪。',
              '   - `cardMd`：放专业细节、核心参数、公式与依据（供点开详情抽屉和 AI 注入用）。',
              '4. 用 `parentRefs` 标明因果演进关系（可以是已有节点 id，或本提案里新建节点的 `refKey`），形成干净的无环有向图（DAG）；已走不通的分支标 `status="rejected"` 并写清 `rejectReason` 与 `reconsiderWhen`。',
            ];

    const prompt = [
      `你是「奇迹小组」的科研/项目脉络架构师，正在为项目「${ws.name}」梳理直观易懂的研究进度树。`,
      '',
      ...modeInstructions,
      opts.userHint?.trim() ? `\n【用户补充要求】\n${opts.userHint.trim()}` : '',
      '',
      '【严格输出格式】只输出一个合法 JSON 对象，放在以下标记之间，不要附加任何解释或 Markdown 废话：',
      RESEARCH_ORGANIZE_START,
      JSON.stringify(
        {
          rationale: '用1-2句大白话说明本次分阶段和梳理的思路',
          stages: [
            { id: '已有阶段id（新建则省略）', title: '4-6字阶段名', orderIndex: 0, action: 'keep|rename|create|remove' },
          ],
          nodes: [
            {
              id: '已有节点id（新建则省略）',
              refKey: '唯一引用键（已有节点填其id，新建填如 n1/n2）',
              action: 'update|create',
              title: '4-10字人话短标题',
              summary: '≤28字一句大白话进展或结论',
              stageTitle: '对应stages里的阶段title',
              status: 'exploring|active|verified|rejected',
              parentRefs: ['父节点id或refKey'],
              cardMd: '（新建或补充时填写专业详情，精简模式下可省略以保留原文）',
              metrics: { '可选关键指标': '数值' },
              rejectReason: '（仅 rejected 时填淘汰原因）',
              reconsiderWhen: '（仅 rejected 时填重开条件）',
            },
          ],
          edges: [{ fromRef: '可选额外连线起点refKey', toRef: '终点refKey' }],
        },
        null,
        2,
      ),
      RESEARCH_ORGANIZE_END,
      '',
      '===== 现有阶段 =====',
      existingStagesText,
      '',
      '===== 现有研究树节点 =====',
      existingNodesText.slice(0, 14_000),
      materialParts.length > 0 ? '\n===== 项目真实文档与对话素材 =====\n' + materialParts.join('\n\n').slice(0, 24_000) : '',
    ]
      .filter(Boolean)
      .join('\n');

    const aiRes = await this.runCheapSummaryAi({
      prompt,
      workspace: ws,
      preferredProvider: opts.provider ?? 'gemini-local',
      preferredModel: opts.model,
      timeoutMs: 120_000,
    });

    const proposal = parseResearchOrganizeProposal(aiRes.text, graph, {
      workspaceId: ws.id,
      mode: opts.mode,
      provider: aiRes.provider,
      model: aiRes.model,
    });
    if (!proposal) {
      throw new Error('模型未能输出有效的研究树梳理提案（JSON 格式解析失败），请重试或切换模型。');
    }
    return proposal;
  }

  abortRun(runId: string, opts?: { abortChain?: boolean }): boolean {
    if (opts?.abortChain !== false) {
      const chain = this.runDispatchChains.get(runId);
      if (chain) {
        chain.aborted = true;
      }
    }
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      ctrl.abort();
      return true;
    }
    // Fallback for orphaned/stale `running` or `queued` runs whose controller is no longer in memory:
    // force-finalize them in SQLite and notify connected clients so the UI Stop button always works!
    const existing = this.store.getRun(runId);
    if (existing && (existing.status === 'running' || existing.status === 'queued')) {
      const cancelNote = this.peerCancelledReasons.get(runId);
      this.peerCancelledReasons.delete(runId);
      this.store.finishRunRecord(runId, {
        status: 'aborted',
        finalText: existing.finalText,
        sessionId: existing.sessionId,
        errorMessage: cancelNote,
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

  private broadcastQueuePositions(laneKey: string, provider: ProviderId): void {
    const ids = this.concurrency.getQueuedRunIds(laneKey);
    const now = Date.now();
    for (let i = 0; i < ids.length; i++) {
      this.emit('event', {
        type: 'run.queued',
        runId: ids[i],
        provider,
        position: i + 1,
        ts: now,
      } satisfies NormalizedEvent);
    }
  }

  /**
   * Promotes a queued run to position #1 in its (task, provider) lane.
   * When `interruptActive` is true (default, "立即插队"), also aborts the currently active run(s)
   * on that lane so the promoted run begins immediately as soon as the active run releases the lock.
   */
  promoteQueuedRun(
    runId: string,
    options?: { interruptActive?: boolean },
  ): { ok: boolean; interruptedRunIds: string[] } {
    const meta = this.runLaneMeta.get(runId);
    if (!meta) return { ok: false, interruptedRunIds: [] };
    const promoted = this.concurrency.promoteToFront(meta.laneKey, runId);
    if (!promoted) return { ok: false, interruptedRunIds: [] };

    this.broadcastQueuePositions(meta.laneKey, meta.provider);

    const interruptedRunIds: string[] = [];
    if (options?.interruptActive !== false) {
      for (const active of this.concurrency.getActiveRuns(meta.laneKey)) {
        if (active.runId !== runId && this.abortRun(active.runId)) {
          interruptedRunIds.push(active.runId);
        }
      }
    }
    return { ok: true, interruptedRunIds };
  }

  /**
   * Cleanly cancels a run that is still waiting in queue (never started), removing its DB row
   * so no empty aborted card clutters the timeline and returning its original user message for editing.
   */
  cancelQueuedRun(runId: string): { ok: boolean; userMessage?: string } {
    const existing = this.store.getRun(runId);
    const meta = this.runLaneMeta.get(runId);
    const isQueuedInMemory = Boolean(meta && this.concurrency.getQueuedRunIds(meta.laneKey).includes(runId));

    if (isQueuedInMemory) {
      const ctrl = this.activeControllers.get(runId);
      if (ctrl) {
        this.discardedQueuedRuns.add(runId);
        ctrl.abort();
        return { ok: true, userMessage: existing?.userMessage };
      }
    }

    if (existing && existing.status === 'queued') {
      this.store.deleteSingleRun(existing.taskId, runId);
      this.emit('event', {
        type: 'run.cancelled',
        runId,
        ts: Date.now(),
      } satisfies NormalizedEvent);
      return { ok: true, userMessage: existing.userMessage };
    }

    return { ok: false };
  }

  resolveApproval(approvalId: string, decision: ApprovalDecision): boolean {
    return this.approvals.resolve(approvalId, decision);
  }

  answerQuestion(questionId: string, resolution: InteractiveQuestionResolution): boolean {
    return this.questions.resolve(questionId, resolution);
  }

  pauseApprovalAutoResolve(approvalId: string): ApprovalRequest | null {
    return this.approvals.pauseAutoResolve(approvalId);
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
    if (!fs.existsSync(ws.rootPath) || !fs.statSync(ws.rootPath).isDirectory()) {
      throw new Error(
        `项目「${ws.name}」绑定的本地目录不存在：${ws.rootPath}。请恢复该文件夹，或在项目设置中重新指定有效的本地根目录。`,
      );
    }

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
    const rawRecentSlice = payload.turns.slice(sliceStart);
    // Enforce strict total budget (<=24k chars) so imported-recent stays a lean hot window distinct from full transcript
    const MAX_IMPORT_RECENT_CHARS = 24_000;
    const recentSlice: typeof rawRecentSlice = [];
    let recentChars = 0;
    for (let i = rawRecentSlice.length - 1; i >= 0; i--) {
      const t = rawRecentSlice[i];
      const rankFromEnd = rawRecentSlice.length - 1 - i;
      const userClip = t.userMessage.length > (rankFromEnd < 2 ? 1800 : 1000)
        ? `${t.userMessage.slice(0, rankFromEnd < 2 ? 1800 : 1000).trimEnd()}\n…（已精简，完整原话见导入完整底稿）`
        : t.userMessage;
      const assistantClip = t.assistantText.length > (rankFromEnd < 2 ? 4800 : 2400)
        ? `${t.assistantText.slice(0, rankFromEnd < 2 ? 4800 : 2400).trimEnd()}\n…（已精简，完整原话见导入完整底稿）`
        : t.assistantText;
      const est = userClip.length + assistantClip.length + 64;
      if (recentSlice.length > 0 && recentChars + est > MAX_IMPORT_RECENT_CHARS) break;
      recentSlice.push({ ...t, userMessage: userClip, assistantText: assistantClip });
      recentChars += est;
    }
    recentSlice.reverse();
    const effectiveSliceStart = Math.max(0, payload.turns.length - recentSlice.length);
    const recentMd = formatTurnsMarkdown(
      `导入对话最近 ${recentSlice.length} 轮原话（冻结缓存前缀）`,
      recentSlice,
      `第 ${effectiveSliceStart + 1}~${payload.turns.length} 轮精简原话热窗口（冻结不改写，硬上限 ≤24k 字符，完整记录见无损底稿）`,
      effectiveSliceStart + 1,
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

      const { record: distillRun, request, adapter, abortController } = await this.prepareRun(
        {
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
        },
        { noSessionPersistence: true },
      );
      void this.executeRun(request, adapter, abortController, {
        acquireLock: true,
        enablePeerConsult: false,
        persistSession: false,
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

  /**
   * Returns persisted run events plus an in-memory snapshot of already-streamed `thinking` and `text`
   * for runs that are still in flight. This keeps SQLite free of per-token delta bloat while ensuring
   * switching chats, refreshing, or WS reconnecting mid-stream never truncates the opening of a reply
   * (e.g. losing the opening ```html-widget fence or live thought stream).
   */
  private appendLiveSnapshotEvents(runId: string, persisted: NormalizedEvent[]): NormalizedEvent[] {
    const live = this.activeRunStreams.get(runId);
    if (!live || (!live.thinking && !live.text && !live.liveStatus)) {
      return persisted;
    }
    const out: NormalizedEvent[] = [...persisted];
    if (live.liveStatus) {
      out.push({
        type: 'status.updated',
        runId,
        status: live.liveStatus,
        ts: live.updatedAt,
      });
    }
    if (live.thinking) {
      out.push({
        type: 'thinking.delta',
        runId,
        delta: live.thinking,
        ts: live.updatedAt,
      });
    }
    if (live.text) {
      out.push({
        type: 'text.delta',
        runId,
        delta: live.text,
        ts: live.updatedAt,
      });
    }
    return out;
  }

  getRunEventsWithLiveSnapshot(runId: string): NormalizedEvent[] {
    const persisted = this.store.listRunEvents(runId);
    return this.appendLiveSnapshotEvents(runId, persisted);
  }

  getRunEventsBatchWithLiveSnapshots(runIds: string[]): Record<string, NormalizedEvent[]> {
    const batch = this.store.listRunEventsBatch(runIds);
    for (const rid of Object.keys(batch)) {
      batch[rid] = this.appendLiveSnapshotEvents(rid, batch[rid]);
    }
    return batch;
  }

  private emitEvent(event: NormalizedEvent): void {
    if (event.type === 'quota.updated') {
      this.store.saveProviderQuota(event.quota);
      this.emit('event', event);
      return;
    }
    // High-frequency streaming token deltas and ephemeral status/usage ticks are kept in memory / WS only;
    // final text & token totals live on `runs`, preventing tens of thousands of noise rows in `run_events`.
    if (event.type === 'text.delta' || event.type === 'thinking.delta' || event.type === 'status.updated') {
      let buf = this.activeRunStreams.get(event.runId);
      if (!buf) {
        buf = { text: '', thinking: '', updatedAt: event.ts };
        this.activeRunStreams.set(event.runId, buf);
      }
      if (event.type === 'text.delta' && event.delta) {
        buf.text += event.delta;
        buf.updatedAt = event.ts;
      } else if (event.type === 'thinking.delta' && event.delta) {
        buf.thinking += event.delta;
        buf.updatedAt = event.ts;
      } else if (event.type === 'status.updated') {
        buf.liveStatus = event.status;
        buf.updatedAt = event.ts;
      }
    } else if (event.type === 'usage.updated') {
      // Broadcast live only; final usage numbers are persisted on `runs` when the run finishes.
    } else {
      if (event.type === 'run.completed' || event.type === 'run.cancelled') {
        this.activeRunStreams.delete(event.runId);
      }
      // Keep run_events lean: runs.final_text already persists full finalText on completion.
      const eventToPersist =
        event.type === 'run.completed' && event.finalText !== undefined
          ? {
              type: event.type,
              runId: event.runId,
              sessionId: event.sessionId,
              exitCode: event.exitCode,
              ts: event.ts,
            }
          : event;
      this.store.appendRunEvent(eventToPersist);
    }
    this.emit('event', event);
  }

  private async prepareRun(
    input: StartRunInput,
    extra?: {
      dispatch?: RunRequest['dispatch'];
      noSessionPersistence?: boolean;
      excludeRecentTurnRunIds?: string[];
    },
  ) {
    const ws = this.store.getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${input.workspaceId}`);
    if (!fs.existsSync(ws.rootPath) || !fs.statSync(ws.rootPath).isDirectory()) {
      throw new Error(
        `项目「${ws.name}」绑定的本地目录不存在：${ws.rootPath}。请恢复该文件夹，或在项目设置中重新指定有效的本地根目录。`,
      );
    }
    const task = this.store.getTask(input.taskId);
    if (!task) throw new Error(`Task not found: ${input.taskId}`);
    const adapter = this.adapters.get(input.provider);
    if (!adapter) throw new Error(`Unsupported provider: ${input.provider}`);

    const contextPack = await this.context.buildPack(input.workspaceId, input.taskId, {
      overrides: input.contextOverrides,
      extraFilePaths: input.extraFilePaths,
      excludeRecentTurnRunIds: extra?.excludeRecentTurnRunIds,
    });

    // Auto-title generic "新对话" / "默认任务" tasks from the user's first message (including Blind Proposal & Roundtable Round 1)
    const isGenericTitle = task.title === '新对话' || task.title === '默认任务';
    if (isGenericTitle) {
      let titleSource = input.userMessage;
      if (titleSource.startsWith(`${BLIND_PROPOSAL_PREFIX} · 独立视角]`)) {
        const nl = titleSource.indexOf('\n');
        titleSource = nl >= 0 ? titleSource.slice(nl + 1).replace(/\n\n（协作规则：[\s\S]*$/, '') : '';
      } else if (titleSource.startsWith('[多模型圆桌协商 · 第 1 轮')) {
        const nl = titleSource.indexOf('\n');
        titleSource =
          nl >= 0
            ? titleSource
                .slice(nl + 1)
                .replace(/^议题：\s*/, '')
                .replace(/\n\n这是第 1 轮背靠背独立提案[\s\S]*$/, '')
            : '';
      } else if (titleSource.startsWith('[')) {
        titleSource = '';
      }
      const cleanedTitle = titleSource.replace(/\s+/g, ' ').trim().slice(0, 28);
      if (cleanedTitle.length >= 2) {
        this.store.renameTask(task.id, cleanedTitle);
      }
    }

    // Built-in /grill-me interview mode (1:1 Antigravity /grill-me across Claude, Gemini, Codex)
    const isGrillMe = /^\s*\/grill-me(?:\s+|$)/i.test(input.userMessage);
    const cleanedUserMessage = isGrillMe
      ? input.userMessage.replace(/^\s*\/grill-me\s*/i, '').trim() || '请按 /grill-me 流程对我当前构想逐分支深入拷问，帮我敲定完整方案。'
      : input.userMessage;
    const effectiveHiddenContext = isGrillMe
      ? [GRILL_ME_PROTOCOL_PROMPT, input.hiddenContext].filter(Boolean).join('\n\n')
      : input.hiddenContext;

    // Resolve any explicitly passed skillNames or leading /skill-name slash invocations
    const slashMatches = Array.from(cleanedUserMessage.matchAll(/(?:^|\s)\/([a-zA-Z0-9\u4e00-\u9fa5_-]{2,48})\b/g))
      .map((m) => m[1])
      .filter((name) => name.toLowerCase() !== 'grill-me' && name.toLowerCase() !== 'goal');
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
      userMessage: cleanedUserMessage,
      hiddenContext: effectiveHiddenContext,
      attachments: input.attachments,
      skillInstructions: skillInstructions?.length ? skillInstructions : undefined,
      contextPack,
      requireStructuredHandoff: input.requireStructuredHandoff ?? true,
      teamRoleMode: input.teamRoleMode,
      computePolicy: input.computePolicy,
      preferredComputeNodeId: input.preferredComputeNodeId,
      noSessionPersistence: extra?.noSessionPersistence,
      dispatch: extra?.dispatch,
    };

    const lockLane = `${input.taskId}::${input.provider}`;
    const lockMode = input.permission === 'read-only' ? 'read' : 'write';
    const initialStatus: RunRecord['status'] = this.concurrency.wouldQueue(lockLane, lockMode) ? 'queued' : 'running';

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
      status: initialStatus,
      startedAt: new Date().toISOString(),
    };
    this.store.createRunRecord(record);
    this.emitEvent({ type: 'run.created', runId, record, ts: Date.now() });

    const abortController = new AbortController();
    this.activeControllers.set(runId, abortController);
    this.runLaneMeta.set(runId, {
      laneKey: lockLane,
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      provider: input.provider,
      contextOverrides: input.contextOverrides,
      extraFilePaths: input.extraFilePaths,
    });
    return { record, request, adapter, abortController };
  }

  private async consultPeerInternal(
    parentRequest: RunRequest,
    peerReq: PeerConsultRequest,
    parentAbort: AbortSignal,
  ): Promise<PeerConsultResult> {
    if (peerReq.peer === parentRequest.provider) {
      return {
        peer: peerReq.peer,
        runId: '',
        ok: false,
        response: '模型不能向自己发起 peer_consult，请选择其他协作者模型。',
      };
    }
    if (parentRequest.teamRoleMode === 'duo' && peerReq.peer === 'codex-local') {
      return {
        peer: 'codex-local',
        runId: '',
        ok: false,
        response:
          '当前协作模式为「双核模式 (Claude × Gemini)」，用户已关闭 Codex 参与。请直接自行处理，或改为向 gemini-local 发起 peer_consult。',
      };
    }

    const displayParent = PROVIDER_DISPLAY[parentRequest.provider];
    const prompt = peerReq.blind
      ? [
          `[背靠背盲评求助 · 来自 ${displayParent} 的无偏见第二视角请求]`,
          peerReq.question,
          '',
          '请完全从第一性原理独立思考并给出你的方案、盲区或反例（不要预设上游结论），不需要输出 Handoff 标记。',
        ].join('\n')
      : [
          `[跨模型实时协商 · 来自 ${displayParent} 的求助]`,
          peerReq.question,
          '',
          '请以只读顾问视角直接给出清晰、有建设性的回复（指出盲区、权衡、具体建议或反驳意见），不需要输出 Handoff 标记。',
        ].join('\n');

    const peerPrefs = this.resolvePeerModelPrefs(peerReq.peer, parentRequest.taskId);
    const { record, request, adapter, abortController } = await this.prepareRun(
      {
        workspaceId: parentRequest.workspaceId,
        taskId: parentRequest.taskId,
        provider: peerReq.peer,
        model: peerPrefs.model,
        effort: peerPrefs.effort,
        permission: 'read-only',
        sessionStrategy: 'fresh',
        teamRoleMode: parentRequest.teamRoleMode,
        userMessage: prompt,
        extraFilePaths: peerReq.files,
        contextOverrides: [
          { id: 'imported-recent', enabled: false },
          { id: 'imported-full', enabled: false },
          ...(peerReq.blind ? [{ id: 'recent-turns', enabled: false }] : []),
          { id: 'git-diff', enabled: Boolean(peerReq.includeGitDiff) },
        ],
        requireStructuredHandoff: false,
      },
      { noSessionPersistence: true },
    );

    let consultOwned = this.consultChildrenByParent.get(parentRequest.runId);
    if (!consultOwned) {
      consultOwned = new Set<string>();
      this.consultChildrenByParent.set(parentRequest.runId, consultOwned);
    }
    consultOwned.add(record.id);

    const onParentAbort = () => abortController.abort();
    parentAbort.addEventListener('abort', onParentAbort, { once: true });

    try {
      // Peer runs strictly read-only while parent is paused on MCP tool call -> bypass lock to prevent deadlock
      const outcome = await this.executeRun(request, adapter, abortController, {
        acquireLock: false,
        enablePeerConsult: false,
        persistSession: false,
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
   * Bounded by chain maxDepth (default 3) and maxDispatches (default 4) to prevent infinite loops.
   */
  private async dispatchPeerInternal(
    parentRequest: RunRequest,
    req: PeerDispatchRequest,
    chain: DispatchChainState,
    parentDepth: number,
  ): Promise<PeerDispatchResult> {
    if (req.peer === parentRequest.provider) throw new Error('A model cannot dispatch work to itself.');
    if (parentRequest.permission === 'read-only') throw new Error('Read-only runs cannot dispatch work.');
    if (parentRequest.teamRoleMode === 'duo' && req.peer === 'codex-local') {
      throw new Error(
        '当前协作模式为「双核模式 (Claude × Gemini)」，用户已关闭 Codex 参与；请直接自行处理或改为派发给 gemini-local。',
      );
    }
    if (chain.aborted) {
      throw new Error('当前多模型协作链已被用户停止，不再继续派发。');
    }
    const nextDepth = parentDepth + 1;
    if (nextDepth > chain.maxDepth) {
      throw new Error(
        `已达到多模型协作链最大跳数上限 (${chain.maxDepth} 跳)，请直接向用户汇总结论，不再继续派发。`,
      );
    }
    if (chain.totalDispatches >= chain.maxDispatches) {
      throw new Error(
        `已达到本次多模型协作链总派发上限 (${chain.maxDispatches} 次)，请直接向用户汇总结论，不再继续派发。`,
      );
    }
    chain.totalDispatches += 1;

    const fromDisplay = PROVIDER_DISPLAY[parentRequest.provider];
    const peerPrefs = this.resolvePeerModelPrefs(req.peer, parentRequest.taskId);
    const dispatchEffort = resolvePeerDispatchEffort(req.peer, peerPrefs.effort, req.instruction);
    const { record, request, adapter, abortController } = await this.prepareRun(
      {
        workspaceId: parentRequest.workspaceId,
        taskId: parentRequest.taskId,
        provider: req.peer,
        model: peerPrefs.model,
        effort: dispatchEffort,
        permission: parentRequest.permission,
        computePolicy: parentRequest.computePolicy,
        preferredComputeNodeId: parentRequest.preferredComputeNodeId,
        sessionStrategy: req.sessionStrategy ?? 'fresh',
        userMessage: formatDispatchMessage(fromDisplay, req.instruction, false),
        // Exclude bulky imported verbatim history (often 50KB+) from cold fresh dispatched tasks;
        // concise memory/spec/handoff + research layers + the dispatch brief are already injected.
        contextOverrides: [
          { id: 'imported-recent', enabled: false },
          { id: 'imported-full', enabled: false },
        ],
        requireStructuredHandoff: true,
      },
      {
        dispatch: {
          fromDisplay,
          userIntent: chain.rootUserIntent,
          confirmed: false,
          depth: nextDepth,
          maxDepth: chain.maxDepth,
        },
      },
    );
    let owned = this.dispatchedChildrenByParent.get(parentRequest.runId);
    if (!owned) {
      owned = new Set<string>();
      this.dispatchedChildrenByParent.set(parentRequest.runId, owned);
    }
    owned.add(record.id);

    void this.executeRun(request, adapter, abortController, {
      acquireLock: true,
      enablePeerConsult: false,
      persistSession: req.sessionStrategy === 'resume',
      dispatchChain: chain,
      dispatchDepth: nextDepth,
    });
    return { peer: req.peer, runId: record.id };
  }

  private async cancelPeerDispatchInternal(
    parentRequest: RunRequest,
    childRunId: string,
    reason?: string,
  ): Promise<PeerDispatchCancelResult> {
    const owned = this.dispatchedChildrenByParent.get(parentRequest.runId);
    if (!owned || !owned.has(childRunId)) {
      throw new Error(
        `Permission denied: runId '${childRunId}' was not dispatched by this run. You can only cancel sub-runs that you yourself dispatched via peer_dispatch.`,
      );
    }
    const rec = this.store.getRun(childRunId);
    if (!rec || rec.taskId !== parentRequest.taskId) {
      throw new Error(`Dispatched run not found: ${childRunId}`);
    }
    const prevStatus = rec.status;
    if (prevStatus !== 'running' && prevStatus !== 'queued') {
      return {
        runId: rec.id,
        peer: rec.provider,
        cancelled: false,
        previousStatus: prevStatus,
        message: `该子任务已结束（status=${prevStatus}），无需撤回。`,
      };
    }

    const fromDisplay = PROVIDER_DISPLAY[parentRequest.provider];
    const cleanReason = reason?.trim() ? reason.trim().slice(0, 200) : '派发方调整方案';
    const notice = `已由 ${fromDisplay} 主动撤回（原因：${cleanReason}）`;
    this.peerCancelledReasons.set(rec.id, notice);
    this.emitEvent({
      type: 'status.updated',
      runId: rec.id,
      status: notice,
      ts: Date.now(),
    });
    // Abort ONLY this child run — keep the parent's dispatchChain alive so it can issue a revised dispatch if needed
    const aborted = this.abortRun(rec.id, { abortChain: false });
    return {
      runId: rec.id,
      peer: rec.provider,
      cancelled: aborted,
      previousStatus: prevStatus,
      message: aborted ? notice : `未能终止子任务（当前状态：${prevStatus}）`,
    };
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
    const confirmedChain: DispatchChainState = {
      chainId: randomUUID(),
      rootUserIntent: parsed.instruction.slice(0, 4000),
      maxDepth: DEFAULT_MAX_DISPATCH_DEPTH,
      maxDispatches: DEFAULT_MAX_CHAIN_DISPATCHES,
      totalDispatches: 1,
      aborted: false,
    };
    const { record, request, adapter, abortController } = await this.prepareRun(
      {
        workspaceId: rec.workspaceId,
        taskId: rec.taskId,
        provider: rec.provider,
        model: rec.model,
        effort: resolvePeerDispatchEffort(rec.provider, rec.effort, parsed.instruction),
        permission: rec.permission,
        sessionStrategy: 'fresh',
        userMessage: confirmedMessage,
        contextOverrides: [
          { id: 'imported-recent', enabled: false },
          { id: 'imported-full', enabled: false },
        ],
        requireStructuredHandoff: true,
      },
      {
        dispatch: {
          fromDisplay: parsed.fromDisplay,
          userIntent: '',
          confirmed: true,
          priorConcern: concern,
          depth: 1,
          maxDepth: confirmedChain.maxDepth,
        },
      },
    );
    void this.executeRun(request, adapter, abortController, {
      acquireLock: true,
      enablePeerConsult: false,
      persistSession: false,
      dispatchChain: confirmedChain,
      dispatchDepth: 1,
    });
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
    const roundtableRunIds: string[] = [];

    // Round 1..debateRounds
    for (let round = 1; round <= debateRounds; round++) {
      const isFirst = round === 1;
      const label = isFirst ? `第 ${round} 轮 · 背靠背独立提案` : `第 ${round} 轮 · 交叉质询与辩论`;
      const prevRound = roundTranscripts[roundTranscripts.length - 1];
      const excludeSnapshot = [...roundtableRunIds];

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
          const ROUNDTABLE_MAX_CHARS_PER_ENTRY = 40_000;
          const peersDigest = (prevRound?.entries ?? [])
            .map((e) => {
              const tag = e.provider === provider ? `${PROVIDER_DISPLAY[e.provider]}（你上一轮的观点）` : PROVIDER_DISPLAY[e.provider];
              const body = !e.ok
                ? `(本轮执行失败: ${e.text})`
                : e.text.length > ROUNDTABLE_MAX_CHARS_PER_ENTRY
                  ? `${e.text.slice(0, ROUNDTABLE_MAX_CHARS_PER_ENTRY)}\n\n[...内容过长，已保留前 ${ROUNDTABLE_MAX_CHARS_PER_ENTRY} 字符，原全文共 ${e.text.length} 字符]`
                  : e.text;
              return `### ${tag}\n${body}`;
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

        const { record, request, adapter, abortController } = await this.prepareRun(
          {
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
          },
          {
            noSessionPersistence: true,
            excludeRecentTurnRunIds: excludeSnapshot,
          },
        );
        roundtableRunIds.push(record.id);

        const outcome = await this.executeRun(request, adapter, abortController, {
          acquireLock: true,
          enablePeerConsult: false,
          persistSession: false,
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
    const ROUNDTABLE_SYNTH_MAX_CHARS_PER_ENTRY = 40_000;
    const fullTranscript = roundTranscripts
      .map(
        (r) =>
          `## ${r.label}\n\n` +
          r.entries
            .map((e) => {
              const body =
                e.text.length > ROUNDTABLE_SYNTH_MAX_CHARS_PER_ENTRY
                  ? `${e.text.slice(0, ROUNDTABLE_SYNTH_MAX_CHARS_PER_ENTRY)}\n\n[...内容过长，已保留前 ${ROUNDTABLE_SYNTH_MAX_CHARS_PER_ENTRY} 字符，原全文共 ${e.text.length} 字符]`
                  : e.text;
              return `### ${PROVIDER_DISPLAY[e.provider]}\n${body}`;
            })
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

    const { request, adapter, abortController } = await this.prepareRun(
      {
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
      },
      {
        noSessionPersistence: true,
        excludeRecentTurnRunIds: [...roundtableRunIds],
      },
    );

    await this.executeRun(request, adapter, abortController, {
      acquireLock: true,
      enablePeerConsult: false,
      persistSession: false,
    });
  }

  private async executeRun(
    request: RunRequest,
    adapter: WorkerAdapter,
    abortController: AbortController,
    opts: {
      acquireLock: boolean;
      enablePeerConsult: boolean;
      persistSession?: boolean;
      dispatchChain?: DispatchChainState;
      dispatchDepth?: number;
      skipGoalHook?: boolean;
    },
  ): Promise<{ ok: boolean; finalText: string; errorMessage?: string }> {
    // Per-(task, provider) lane so:
    // - Back-to-back turns for the SAME provider in the SAME conversation serialize (protecting shared sessionId).
    // - Different conversations / branched chats (even in the same workspace) and different providers run in parallel!
    const lockLane = `${request.taskId}::${request.provider}`;
    const lockMode = request.permission === 'read-only' ? 'read' : 'write';
    let release = () => {};

    const dispatchDepth = opts.dispatchDepth ?? 0;
    const dispatchChain: DispatchChainState | undefined =
      opts.dispatchChain ??
      (opts.enablePeerConsult && request.permission !== 'read-only'
        ? {
            chainId: randomUUID(),
            rootUserIntent: request.userMessage.slice(0, 4000),
            maxDepth: DEFAULT_MAX_DISPATCH_DEPTH,
            maxDispatches: DEFAULT_MAX_CHAIN_DISPATCHES,
            totalDispatches: 0,
            aborted: false,
          }
        : undefined);
    if (dispatchChain) {
      this.runDispatchChains.set(request.runId, dispatchChain);
    }

    try {
      let wasQueued = false;
      if (opts.acquireLock) {
        release = await this.concurrency.acquire(lockLane, lockMode, request.runId, {
          signal: abortController.signal,
          onQueued: (position) => {
            wasQueued = true;
            this.store.setRunStatus(request.runId, 'queued');
            this.emitEvent({
              type: 'run.queued',
              runId: request.runId,
              provider: request.provider,
              position,
              ts: Date.now(),
            });
          },
        });
      }

      if (wasQueued) {
        this.store.setRunStatus(request.runId, 'running');
        this.broadcastQueuePositions(lockLane, request.provider);
        // Rebuild ContextPack after waiting in queue so Fresh runs see the latest handoff & recent-turns
        const laneMeta = this.runLaneMeta.get(request.runId);
        try {
          request.contextPack = await this.context.buildPack(request.workspaceId, request.taskId, {
            overrides: laneMeta?.contextOverrides,
            extraFilePaths: laneMeta?.extraFilePaths,
          });
        } catch {
          // keep initial contextPack if rebuild fails
        }
      }

      const ws = this.store.getWorkspace(request.workspaceId)!;
      const task = this.store.getTask(request.taskId)!;
      const runStartedAtMs = Date.now();
      const vpsProfile = ws.vpsProfileId ? this.store.getVpsProfile(ws.vpsProfileId) ?? undefined : undefined;
      const vpsPassword = vpsProfile ? this.store.getVpsProfilePassword(vpsProfile.id) : null;
      const previousSessionId = task.providerSessions[request.provider];

      // Smart Resume Prompt Caching Strategy:
      // When resuming an existing provider session, avoid re-injecting static <myharness_context>
      // on consecutive turns so the provider's prefix cache stays 100% intact (85-95% cache hit).
      // If other models (or isolated fresh peer-dispatched runs) spoke in between, append only a
      // compact <peer_updates> delta — never re-injecting same-turn peer_consult calls the model
      // already received inline as tool results!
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
          const lastOwnRun = taskRuns[lastOwnIdx];
          const ownConsultIds = this.consultChildrenByParent.get(lastOwnRun.id);
          const ownDisplay = PROVIDER_DISPLAY[request.provider];
          const ownConsultPrefixes = [
            `[跨模型实时协商 · 来自 ${ownDisplay}`,
            `[背靠背盲评求助 · 来自 ${ownDisplay}`,
          ];
          const isOwnSameTurnConsult = (r: RunRecord): boolean => {
            if (ownConsultIds?.has(r.id)) return true;
            const trimmed = r.userMessage.trimStart();
            if (!ownConsultPrefixes.some((p) => trimmed.startsWith(p))) return false;
            return Boolean(lastOwnRun.finishedAt && r.startedAt <= lastOwnRun.finishedAt);
          };

          const intervening = taskRuns.slice(lastOwnIdx + 1).filter((r) => {
            if (isOwnSameTurnConsult(r)) return false;
            return r.provider !== request.provider || Boolean(r.sessionId && r.sessionId !== previousSessionId);
          });
          if (intervening.length === 0) {
            resumeMode = 'same-model-delta';
          } else {
            resumeMode = 'peer-delta';
            const recentIntervening = intervening.slice(-4);
            const perReplyLimit = recentIntervening.length === 1 ? 24_000 : 12_000;
            const totalBudget = 32_000;
            const maxUserChars = 1_000;
            const blocks: string[] = [];
            let usedChars = 0;
            // Prioritize newest peer turns so the most recent teammate reply is preserved intact
            for (let idx = recentIntervening.length - 1; idx >= 0; idx--) {
              const r = recentIntervening[idx];
              const remaining = Math.max(3_000, totalBudget - usedChars);
              const replyCap = Math.min(perReplyLimit, remaining);
              const rawUser = r.userMessage.trim();
              const userPart =
                rawUser.length > maxUserChars
                  ? `${rawUser.slice(0, maxUserChars)}\n[...用户原话过长，已保留前 ${maxUserChars} 字符]`
                  : rawUser;
              const rawReply = r.finalText.trim();
              let replyPart: string;
              if (rawReply.length > 6_000) {
                const handoff = extractHandoffBlock(rawReply);
                if (handoff) {
                  const bodyExcerpt = stripHandoffBlock(rawReply).slice(0, 1_800).trim();
                  const combined = [
                    bodyExcerpt ? `${bodyExcerpt}\n[...正文已精简]` : '',
                    `#### 交接摘要\n${handoff}`,
                    `[...完整长回复共 ${rawReply.length} 字符，如需细节请调用 project_memory_search 或查看对应输出文件]`,
                  ]
                    .filter(Boolean)
                    .join('\n\n');
                  replyPart = combined.length > replyCap ? `${combined.slice(0, replyCap)}…` : combined;
                } else {
                  replyPart =
                    rawReply.length > replyCap
                      ? `${rawReply.slice(0, replyCap)}\n\n[...内容过长，已保留前 ${replyCap} 字符，原全文共 ${rawReply.length} 字符；如需细节请用 project_memory_search]`
                      : rawReply;
                }
              } else {
                replyPart =
                  rawReply.length > replyCap
                    ? `${rawReply.slice(0, replyCap)}\n\n[...内容过长，已保留前 ${replyCap} 字符，原全文共 ${rawReply.length} 字符]`
                    : rawReply;
              }
              const heading =
                r.provider === request.provider
                  ? `${PROVIDER_DISPLAY[r.provider]}（独立派发子会话）`
                  : PROVIDER_DISPLAY[r.provider];
              const block = `### ${heading}\n用户问：${userPart}\n回复内容：\n${replyPart}`;
              if (blocks.length > 0 && usedChars + block.length > totalBudget) break;
              blocks.push(block);
              usedChars += block.length + 4;
            }
            blocks.reverse();
            peerUpdates = [
              '自你上一轮回复以来，群聊中其他模型有以下新进展（无需重复前面已知静态背景）：',
              ...blocks,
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

      const canDispatchNext =
        Boolean(dispatchChain) &&
        !dispatchChain!.aborted &&
        request.permission !== 'read-only' &&
        dispatchDepth < dispatchChain!.maxDepth;

      const consultPeerFn: PeerConsultHandler | undefined = opts.enablePeerConsult
        ? (peerReq) => this.consultPeerInternal(request, peerReq, abortController.signal)
        : undefined;
      const dispatchPeerFn: PeerDispatchHandler | undefined = canDispatchNext
        ? (req) => this.dispatchPeerInternal(request, req, dispatchChain!, dispatchDepth)
        : undefined;
      const getPeerRunStatusFn: PeerRunStatusHandler | undefined =
        opts.enablePeerConsult || Boolean(dispatchChain)
          ? (runId) => this.getPeerRunStatusInternal(request, runId)
          : undefined;
      const cancelPeerDispatchFn: PeerDispatchCancelHandler | undefined = canDispatchNext
        ? (childRunId, reason) => this.cancelPeerDispatchInternal(request, childRunId, reason)
        : undefined;

      // Expose The Team's internal peer_consult / peer_dispatch bridge to local Gemini & Codex runs
      // so ALL 3 models (Claude <-> Gemini <-> Codex) can collaborate natively inside the timeline!
      const daemonPort = Number(process.env.THETEAM_PORT ?? process.env.MYHARNESS_PORT ?? 47821);
      if (request.provider !== 'claude-vps' && (consultPeerFn || dispatchPeerFn)) {
        const peerToken = randomBytes(16).toString('hex');
        this.activePeerBridges.set(request.runId, {
          token: peerToken,
          provider: request.provider,
          consultPeer: consultPeerFn,
          dispatchPeer: dispatchPeerFn,
          getPeerRunStatus: getPeerRunStatusFn,
          cancelPeerDispatch: cancelPeerDispatchFn,
        });
        const availablePeers = (['claude-vps', 'gemini-local', 'codex-local'] as ProviderId[]).filter(
          (p) => p !== request.provider && !(request.teamRoleMode === 'duo' && p === 'codex-local'),
        );
        const apiBase = `http://127.0.0.1:${daemonPort}/api/runs/${request.runId}`;
        const peerListStr = availablePeers
          .map((p) => `"${p}" (${PROVIDER_DISPLAY[p]})`)
          .join(', ');
        const lines = [
          '<team_peer_bridge>',
          `You are running inside The Team (奇迹小组) alongside live teammates: ${peerListStr}.`,
          'CRITICAL RULE: Whenever the user asks you to ask, consult, or delegate work to a teammate (e.g. "让 codex 搜一下...", "叫 claude 审阅一下..."), NEVER invoke raw `codex exec`, `claude`, or `agy` CLI subprocesses in your shell! ALWAYS use The Team internal Peer Bridge HTTP API below so the teammate runs natively inside the user\'s chat timeline with their configured model, permissions, Handoff, and intent self-check:',
          `- Auth Header: Authorization: Bearer ${peerToken}`,
        ];
        if (dispatchPeerFn) {
          lines.push(
            `- Dispatch real work (teammate executes in timeline & returns { peer, runId }): POST ${apiBase}/peer-dispatch with JSON {"peer":"<peerId>","instruction":"<self-contained work order>","sessionStrategy":"fresh"}`,
          );
        }
        if (consultPeerFn) {
          lines.push(
            `- Read-only consultation / second opinion (blocks and returns teammate reply): POST ${apiBase}/peer-consult with JSON {"peer":"<peerId>","question":"<question>","blind":false}`,
          );
        }
        if (getPeerRunStatusFn) {
          lines.push(
            `- Check dispatched teammate progress: GET ${apiBase}/peer-status/<peerRunId>`,
          );
        }
        if (cancelPeerDispatchFn) {
          lines.push(
            `- Cancel ONLY a sub-run you yourself dispatched in this turn: POST ${apiBase}/peer-cancel with JSON {"peerRunId":"<peerRunId>","reason":"<brief reason>"}`,
          );
        }
        lines.push(
          'Example (PowerShell, UTF-8 safe for Chinese): $body = [Text.Encoding]::UTF8.GetBytes((@{ peer = "' +
            (availablePeers[0] ?? 'codex-local') +
            '"; instruction = "..." } | ConvertTo-Json -Compress)); Invoke-RestMethod -Method Post -Uri "' +
            apiBase +
            '/peer-dispatch" -Headers @{ Authorization = "Bearer ' +
            peerToken +
            '" } -ContentType "application/json; charset=utf-8" -Body $body',
          '</team_peer_bridge>',
        );
        request.peerBridgePrompt = lines.join('\n');
      }

      // Session-scoped guidance hash deduplication: on resumed turns, skip re-injecting static
      // tool/storage/literature/connector/memory manuals that this provider session has already seen
      // unchanged (~7.6k chars saved per resumed turn!).
      const hashGuidance = (text: string): string =>
        createHash('sha256').update(text).digest('hex').slice(0, 16);
      const normalizeComputeFingerprint = (text: string): string => {
        const structuralLines = text
          .split(/\r?\n/)
          .filter((l) => l.startsWith('Routing policy:') || l.startsWith('- nodeId='))
          .map((l) =>
            l
              .replace(/^Routing policy:\s*([a-z-]+).*$/i, 'Routing policy:$1')
              .replace(/\d+(?:\.\d+)?%\s*busy/g, '?% busy')
              .replace(/util\s*\d+(?:\.\d+)?%/g, 'util ?%')
              .replace(/\d+(?:\.\d+)?\/\d+(?:\.\d+)?GB\s*(?:RAM|VRAM)\s*free/g, '?GB free')
              .replace(/activeJobs=\d+/g, 'activeJobs=?')
              .replace(/balance=[\d.]+\s*CCU/g, 'balance=? CCU')
              .replace(/burn=[\d.]+\/hr/g, 'burn=?/hr')
              .replace(/activeSessions=\d+/g, 'activeSessions=?')
              .replace(/\s+/g, ' ')
              .trim(),
          );
        return structuralLines.join('\n');
      };

      const isResumedSession = resumeMode !== 'full' && Boolean(previousSessionId);
      const prevGuidanceKey = isResumedSession
        ? `${request.taskId}:${request.provider}:${previousSessionId}`
        : null;
      const seenGuidance = prevGuidanceKey ? this.sessionGuidanceHashes.get(prevGuidanceKey) : undefined;
      const pendingGuidanceHashes = new Map<string, string>(seenGuidance ?? []);
      const shouldInjectGuidance = (slot: string, content: string, hashBasis = content): boolean => {
        const h = hashGuidance(hashBasis);
        if (isResumedSession && seenGuidance?.get(slot) === h) {
          return false;
        }
        pendingGuidanceHashes.set(slot, h);
        return true;
      };

      // Always build strictly sanitized <compute_nodes> overview (covers local background queue + optional remote nodes)
      const effectiveComputePolicy: ComputePolicy =
        request.computePolicy ??
        (this.store.listComputeNodes().length > 0 ? 'ask' : 'local-only');
      if (!request.noSessionPersistence) {
        try {
          const computeSummary =
            (await this.compute.buildSanitizedComputeSummary({
              policy: effectiveComputePolicy,
              preferredNodeId: request.preferredComputeNodeId,
              provider: request.provider,
              daemonPort,
              runId: request.runId,
              workspaceId: request.workspaceId,
              compact: isResumedSession,
            })) ?? undefined;
          const nasSummary = this.nasStorage.buildSanitizedPromptSummary();
          const gdriveSummary = this.gdriveStorage.buildSanitizedPromptSummary(
            this.store.listComputeNodes(),
            Boolean(nasSummary),
          );
          const summaryParts: string[] = [];
          if (computeSummary) {
            const computeFp = normalizeComputeFingerprint(computeSummary);
            // Local Gemini/Codex need the fresh per-run `runId` endpoint line (already compact on resume),
            // whereas VPS Claude uses MCP tools directly and can skip unchanged <compute_nodes> completely!
            if (request.provider !== 'claude-vps') {
              pendingGuidanceHashes.set('compute', hashGuidance(computeFp));
              summaryParts.push(computeSummary);
            } else if (shouldInjectGuidance('compute', computeSummary, computeFp)) {
              summaryParts.push(computeSummary);
            }
          }
          if (nasSummary && shouldInjectGuidance('nas', nasSummary)) {
            summaryParts.push(`<nas_storage>\n${nasSummary}\n</nas_storage>`);
          }
          if (gdriveSummary && shouldInjectGuidance('gdrive', gdriveSummary)) {
            summaryParts.push(`<gdrive_storage>\n${gdriveSummary}\n</gdrive_storage>`);
          }
          if (summaryParts.length > 0) {
            request.computeContextSummary = summaryParts.join('\n\n');
          }
        } catch {
          // non-fatal if telemetry probe fails
        }
      }

      let literatureBridge: LiteratureToolBridge | undefined;
      if (!request.noSessionPersistence && this.literature.getConfig().enabled) {
        const litPrompt = this.literature.buildPromptGuidance({
          provider: request.provider,
          daemonPort,
          workspaceId: request.workspaceId,
        });
        if (litPrompt && shouldInjectGuidance('literature', litPrompt)) {
          request.literaturePrompt = litPrompt;
        }
        literatureBridge = {
          search: async (req) => {
            const res = await this.literature.search({
              query: req.query,
              limit: req.limit,
              yearFrom: req.yearFrom,
              yearTo: req.yearTo,
              providers: req.providers as Array<
                'openalex' | 'crossref' | 'semantic-scholar' | 'arxiv' | 'unpaywall' | 'elsevier' | 'springer' | 'ieee'
              > | undefined,
              openAccessOnly: req.openAccessOnly,
              preferNonOa: req.preferNonOa,
            });
            return JSON.stringify(res, null, 2);
          },
          resolveDoi: async (req) => {
            const res = await this.literature.resolveDoi(req.doi);
            return JSON.stringify(res, null, 2);
          },
          fetchFullText: async (req) => {
            const res = await this.literature.fetchFullText({
              doi: req.doi,
              arxivId: req.arxivId,
              workspaceRoot: ws.rootPath,
              subdir: req.subdir,
              filename: req.filename,
            });
            if (res.ok && res.localPath) {
              const art = detectArtifactFromPath(res.localPath, request.runId, request.workspaceId);
              if (art) {
                const saved = this.store.saveArtifact(art);
                emit({ type: 'artifact.detected', runId: request.runId, artifact: saved, ts: Date.now() });
              }
            }
            const { localPath: _omitted, ...sanitized } = res;
            return JSON.stringify(sanitized, null, 2);
          },
        };
      }

      let connectorBridge: ConnectorToolBridge | undefined;
      if (!request.noSessionPersistence) {
        const connectorPrompt = this.connectors.buildPromptGuidance({
          provider: request.provider,
          daemonPort,
        });
        if (connectorPrompt && shouldInjectGuidance('connectors', connectorPrompt)) {
          request.connectorPrompt = connectorPrompt;
        }
        if (this.connectors.getEnabledConnectorIds().length > 0) {
          connectorBridge = {
            listTools: async (req) => {
              const tools = await this.connectors.listTools(req.connectorId, {
                query: req.query,
                forceRefresh: req.forceRefresh,
              });
              return JSON.stringify(
                {
                  connectorId: req.connectorId,
                  count: tools.length,
                  tools: tools.map((t) => ({
                    name: t.name,
                    description: t.description,
                    inputSchema: t.inputSchema,
                  })),
                },
                null,
                2,
              );
            },
            callTool: async (req) => {
              const res = await this.connectors.callTool(req.connectorId, req.toolName, req.arguments ?? {});
              return JSON.stringify(res, null, 2);
            },
          };
        }
      }

      let contextMemoryBridge: ContextMemoryBridge | undefined;
      if (!request.noSessionPersistence) {
        const cmPrompt = this.contextMemory.buildPromptGuidance({
          provider: request.provider,
          daemonPort,
          workspaceId: request.workspaceId,
        });
        if (cmPrompt && shouldInjectGuidance('contextMemory', cmPrompt)) {
          request.contextMemoryPrompt = cmPrompt;
        }
        contextMemoryBridge = {
          virtualizeOutput: (req) =>
            this.contextMemory.virtualizeOutput({
              workspaceId: request.workspaceId,
              taskId: request.taskId,
              runId: request.runId,
              provider: request.provider,
              daemonPort,
              sourceTool: req.sourceTool,
              label: req.label,
              content: req.content,
              thresholdChars: req.thresholdChars,
            }),
          searchContext: async (req) => {
            const res = this.contextMemory.searchOutputs({
              workspaceId: request.workspaceId,
              outputId: req.outputId,
              query: req.query,
              chunkIndex: req.chunkIndex,
              chunkCount: req.chunkCount,
              limit: req.limit,
            });
            return JSON.stringify(res, null, 2);
          },
          searchProjectMemory: async (req) => {
            const res = this.contextMemory.searchProjectMemory({
              workspaceId: request.workspaceId,
              query: req.query,
              sources: req.sources,
              statusFilter: req.statusFilter,
              sinceDays: req.sinceDays,
              limit: req.limit,
              excludeRunId: request.runId,
            });
            return JSON.stringify(res, null, 2);
          },
        };
      }

      // Native mid-turn interactive question bridge for local Gemini (agy PostToolUse hook)
      // and legacy Gemini CLI fallback: works in EVERY permission mode including read-only!
      let askBridgeEnv: { url: string; token: string } | undefined;
      if (!request.noSessionPersistence && request.provider === 'gemini-local') {
        const questionToken = randomBytes(16).toString('hex');
        const qUrl = `http://127.0.0.1:${daemonPort}/api/runs/${request.runId}/ask-question`;
        this.activeQuestionBridges.set(request.runId, {
          token: questionToken,
          provider: request.provider,
          abortSignal: abortController.signal,
        });
        askBridgeEnv = { url: qUrl, token: questionToken };
      }

      // Pre-extract Office/PDF attachments asynchronously so PDF subprocesses never block the daemon event loop.
      let preExtractedAttachments: Map<string, { format: string; text: string }> | undefined;
      if (request.attachments?.length) {
        const extractables = request.attachments.filter(
          (att) =>
            !att.isImage &&
            fs.existsSync(att.localPath) &&
            (isExtractableDocumentPath(att.name) || isExtractableDocumentPath(att.localPath)),
        );
        if (extractables.length > 0) {
          preExtractedAttachments = new Map();
          await Promise.all(
            extractables.map(async (att) => {
              try {
                const extracted = await extractDocumentTextAsync(att.localPath, att.name);
                if (extracted && extracted.text.trim()) {
                  preExtractedAttachments!.set(att.id, extracted);
                }
              } catch {
                // ignore unreadable attachment
              }
            }),
          );
        }
      }

      const renderedPrompt = this.context.renderDispatchPrompt(request, {
        resumeMode,
        peerUpdates,
        contextUpdate,
        preExtractedAttachments,
      });

      let askedQuestionInRun = false;
      const emit = (ev: NormalizedEvent) => {
        if (ev.type === 'question.required') {
          askedQuestionInRun = true;
        }
        this.emitEvent(ev);
      };
      emit({
        type: 'run.started',
        runId: request.runId,
        provider: request.provider,
        sessionId: request.sessionStrategy === 'resume' ? previousSessionId : undefined,
        ts: Date.now(),
      });

      const computeBridge = !request.noSessionPersistence
        ? this.createComputeBridgeForRun(
            request,
            ws,
            effectiveComputePolicy,
            emit,
            abortController.signal,
            dispatchChain,
          )
        : undefined;
      if (computeBridge) {
        this.activeComputeBridges.set(request.runId, computeBridge);
      }

      const allMcps = this.store.listMcpServers();
      const enabledMcps = allMcps.filter((m) => m.enabled);
      const enabledMcpNames = enabledMcps.map((m) => m.name);
      const extraHttpMcps = enabledMcps
        .filter((m) => m.transport === 'http' && m.url)
        .map((m) => ({ name: m.name, url: m.url! }));

      if (request.permission !== 'read-only' && !request.noSessionPersistence) {
        this.fileCheckpoints.captureBeforeRun({
          runId: request.runId,
          taskId: request.taskId,
          workspaceId: request.workspaceId,
          workspaceRoot: ws.rootPath,
        });
      }

      const runExecCtx = {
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
        requestApproval: (req: Omit<ApprovalRequest, 'approvalId' | 'createdAt'>) =>
          this.approvals.request(req, emit, abortController.signal),
        askUserQuestion: (req: Omit<InteractiveQuestionRequest, 'questionId' | 'createdAt'>) =>
          this.questions.request(req, emit, abortController.signal),
        askBridgeEnv,
        consultPeer: consultPeerFn,
        // Bounded multi-hop relay: top-level and intermediate dispatched runs can hand off up to maxDepth (3)
        // and maxDispatches (4) per chain, preventing infinite loops while letting models relay & review.
        dispatchPeer: dispatchPeerFn,
        getPeerRunStatus: getPeerRunStatusFn,
        cancelPeerDispatch: cancelPeerDispatchFn,
        computeBridge,
        literatureBridge,
        connectorBridge,
        contextMemoryBridge,
      };

      let result = await adapter.run(request, runExecCtx);

      // Automatic single-shot recovery when Gemini (`agy`) writes a long report promising a popup
      // choice card below but drops the trailing `ask_question` tool call.
      if (
        request.provider === 'gemini-local' &&
        !request.noSessionPersistence &&
        !abortController.signal.aborted &&
        result.exitCode === 0 &&
        result.sessionId &&
        !askedQuestionInRun &&
        looksLikeDroppedAskCardPromise(result.finalText)
      ) {
        emit({
          type: 'status.updated',
          runId: request.runId,
          status: '检测到模型未发出交互选择卡，正在自动补发原生提问...',
          ts: Date.now(),
        });
        const nudgePrompt = [
          '<system_recovery_notice>',
          '你刚才在正文末尾提到已弹出交互选择卡，但实际上未发出任何 `ask_question` 工具调用（用户界面未收到卡片）。',
          '请不要重复刚才的长篇正文，立刻直接调用一次 `ask_question` 工具（正文留空或仅写极简过渡）提出你需要用户拍板的 1~4 个关键选择；拿到用户选择后直接继续推进或给出简洁回应。',
          '</system_recovery_notice>',
        ].join('\n');
        const recoveryReq: RunRequest = {
          ...request,
          sessionStrategy: 'resume',
        };
        const recovery = await adapter.run(recoveryReq, {
          ...runExecCtx,
          previousSessionId: result.sessionId,
          renderedPrompt: nudgePrompt,
        });
        const mergedText = recovery.finalText.trim()
          ? `${result.finalText.trimEnd()}\n\n${recovery.finalText.trimStart()}`
          : result.finalText;
        result = {
          ...result,
          sessionId: recovery.sessionId || result.sessionId,
          finalText: mergedText,
          exitCode: recovery.exitCode === 0 ? 0 : result.exitCode,
          inputTokens: (result.inputTokens ?? 0) + (recovery.inputTokens ?? 0) || undefined,
          outputTokens: (result.outputTokens ?? 0) + (recovery.outputTokens ?? 0) || undefined,
          cachedTokens: recovery.cachedTokens ?? result.cachedTokens,
          contextTokens: recovery.contextTokens ?? result.contextTokens,
        };
      }

      this.fileCheckpoints.finalizeAfterRun(request.runId);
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
        // Record the guidance block hashes delivered to this session so subsequent resumed turns skip duplicates
        if (pendingGuidanceHashes.size > 0) {
          if (this.sessionGuidanceHashes.size >= 400) {
            const oldestKey = this.sessionGuidanceHashes.keys().next().value;
            if (oldestKey) this.sessionGuidanceHashes.delete(oldestKey);
          }
          this.sessionGuidanceHashes.set(
            `${request.taskId}:${request.provider}:${result.sessionId}`,
            pendingGuidanceHashes,
          );
        }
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
      }

      const artifacts = scanTextForArtifacts(
        result.finalText || '',
        ws.rootPath,
        request.runId,
        request.workspaceId,
        {
          runStartedAtMs,
          includeModifiedWorkspaceFiles: request.permission !== 'read-only',
        },
      );
      for (const artifact of artifacts) {
        const saved = this.store.saveArtifact(artifact);
        emit({ type: 'artifact.detected', runId: request.runId, artifact: saved, ts: Date.now() });
      }

      const cancelNote = finalStatus === 'aborted' ? this.peerCancelledReasons.get(request.runId) : undefined;
      this.store.finishRunRecord(request.runId, {
        status: finalStatus,
        finalText: result.finalText,
        sessionId: result.sessionId,
        errorMessage: cancelNote,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        cachedTokens: result.cachedTokens,
        contextTokens: result.contextTokens,
      });
      this.contextMemory.markWorkspaceDirty(request.workspaceId);

      emit({
        type: 'run.completed',
        runId: request.runId,
        sessionId: result.sessionId,
        exitCode: result.exitCode,
        finalText: result.finalText,
        ts: Date.now(),
      });

      if (!opts.skipGoalHook) {
        const goalFinalStatus = finalStatus;
        const goalFinalText = result.finalText;
        const goalStartedAtMs = runStartedAtMs;
        queueMicrotask(() => {
          void this.handleGoalRunFinished(request, goalFinalStatus, goalFinalText, undefined, goalStartedAtMs).catch(
            () => {},
          );
        });
      }

      return { ok: finalStatus === 'completed', finalText: result.finalText };
    } catch (err) {
      if (this.discardedQueuedRuns.delete(request.runId)) {
        this.store.deleteSingleRun(request.taskId, request.runId);
        this.emit('event', {
          type: 'run.cancelled',
          runId: request.runId,
          ts: Date.now(),
        } satisfies NormalizedEvent);
        this.broadcastQueuePositions(lockLane, request.provider);
        return { ok: false, finalText: '' };
      }
      const wasAborted = abortController.signal.aborted;
      const cancelNote = wasAborted ? this.peerCancelledReasons.get(request.runId) : undefined;
      this.fileCheckpoints.finalizeAfterRun(request.runId);
      const message = err instanceof Error ? err.message : String(err);
      this.store.finishRunRecord(request.runId, {
        status: wasAborted ? 'aborted' : 'error',
        finalText: '',
        errorMessage: wasAborted ? cancelNote : message,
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
      if (!opts.skipGoalHook) {
        const errGoalStatus: 'aborted' | 'error' = wasAborted ? 'aborted' : 'error';
        queueMicrotask(() => {
          void this.handleGoalRunFinished(
            request,
            errGoalStatus,
            '',
            wasAborted ? undefined : message,
            Date.now(),
          ).catch(() => {});
        });
      }
      return { ok: false, finalText: '', errorMessage: wasAborted ? undefined : message };
    } finally {
      this.activeControllers.delete(request.runId);
      this.activeRunStreams.delete(request.runId);
      this.activeComputeBridges.delete(request.runId);
      this.activePeerBridges.delete(request.runId);
      this.activeQuestionBridges.delete(request.runId);
      this.dispatchedChildrenByParent.delete(request.runId);
      this.peerCancelledReasons.delete(request.runId);
      this.runDispatchChains.delete(request.runId);
      this.runLaneMeta.delete(request.runId);
      this.discardedQueuedRuns.delete(request.runId);
      release();
      this.flushDeferredAutoWakes(lockLane);
    }
  }

  private resolveTargetComputeNode(
    requestedNodeId?: string,
    preferredNodeId?: string,
  ): { id: string; name: string } | null {
    const reqClean = requestedNodeId?.trim();
    if (
      reqClean === COLAB_COMPUTE_NODE_ID ||
      reqClean?.toLowerCase() === 'colab' ||
      reqClean === 'Google Colab 云端 GPU'
    ) {
      return { id: COLAB_COMPUTE_NODE_ID, name: 'Google Colab 云端 GPU' };
    }
    const nodes = this.store.listComputeNodes();
    if (reqClean) {
      const exact = nodes.find((n) => n.id === reqClean || n.name === reqClean);
      if (exact) return { id: exact.id, name: exact.name };
    }
    if (preferredNodeId === COLAB_COMPUTE_NODE_ID && this.store.getColabComputePreferences().enabled) {
      return { id: COLAB_COMPUTE_NODE_ID, name: 'Google Colab 云端 GPU' };
    }
    if (preferredNodeId) {
      const pref = nodes.find((n) => n.id === preferredNodeId);
      if (pref) return { id: pref.id, name: pref.name };
    }
    if (nodes.length > 0) {
      return { id: nodes[0].id, name: nodes[0].name };
    }
    if (this.store.getColabComputePreferences().enabled) {
      return { id: COLAB_COMPUTE_NODE_ID, name: 'Google Colab 云端 GPU' };
    }
    return null;
  }

  private createComputeBridgeForRun(
    request: RunRequest,
    workspace: WorkspaceConfig,
    policy: ComputePolicy,
    emit: (ev: NormalizedEvent) => void,
    abortSignal: AbortSignal,
    dispatchChain?: DispatchChainState,
  ): ComputeToolBridge {
    const localPrefs = this.store.getLocalComputePreferences();
    let rememberedRoute: 'remote' | 'local' | null = dispatchChain?.computeDecision?.route ?? null;
    let rememberedNotifyMode: ComputeWatchNotifyMode =
      dispatchChain?.computeDecision?.notifyMode ?? localPrefs.defaultNotifyMode;
    let rememberedLocalLongNotifyMode: ComputeWatchNotifyMode | null = null;
    let routingGate: Promise<void> = Promise.resolve();
    const remoteSubdir = computeWorkspaceSubdir(workspace.id, workspace.name);
    const HIGH_RISK_LOCAL_COMPUTE_RE =
      /\b(rm\s+-rf\s+\/|format\s+[a-z]:|mkfs\b|diskpart\b|del\s+\/s\s+\/q\s+[a-z]:\\|remove-item\b[^\n]*-recurse[^\n]*-force[^\n]*[a-z]:\\|shutdown\b|reboot\b)/i;

    const resolveNode = (nodeId?: string, jobId?: string): { id: string; name: string } => {
      if (nodeId === 'local' || (!nodeId && jobId?.startsWith('loc-'))) {
        return { id: 'local', name: '本机设备' };
      }
      if (nodeId === COLAB_COMPUTE_NODE_ID || (!nodeId && jobId?.startsWith('colab-'))) {
        return { id: COLAB_COMPUTE_NODE_ID, name: 'Google Colab 云端 GPU' };
      }
      const target = this.resolveTargetComputeNode(nodeId, request.preferredComputeNodeId);
      if (!target) {
        if (jobId?.startsWith('loc-')) return { id: 'local', name: '本机设备' };
        if (jobId?.startsWith('colab-')) return { id: COLAB_COMPUTE_NODE_ID, name: 'Google Colab 云端 GPU' };
        throw new Error('尚未配置任何远程算力节点。');
      }
      return { id: target.id, name: target.name };
    };

    const sanitizeMetricsForModel = (m: Awaited<ReturnType<ComputeManager['getNodeMetrics']>>) => ({
      nodeId: m.nodeId,
      name: m.name,
      online: m.online,
      cpuCores: m.cpuCores,
      cpuPercent: m.cpuPercent,
      memoryUsedGB: m.memoryUsedMB !== undefined ? Number((m.memoryUsedMB / 1024).toFixed(1)) : undefined,
      memoryTotalGB: m.memoryTotalMB !== undefined ? Number((m.memoryTotalMB / 1024).toFixed(1)) : undefined,
      diskFreeGB: m.diskFreeGB,
      gpus: m.gpus.map((g) => ({
        index: g.index,
        name: g.name,
        vramUsedGB: Number((g.memoryUsedMiB / 1024).toFixed(2)),
        vramTotalGB: Number((g.memoryTotalMiB / 1024).toFixed(1)),
        utilizationPct: g.utilizationPct,
        temperatureC: g.temperatureC,
      })),
      hasMatlab: Boolean(m.runtimes.matlab),
      hasPython: Boolean(m.runtimes.python),
      activeJobsCount: m.activeJobsCount,
      ...(m.colab
        ? {
            colabBalanceUnits: m.colab.balanceUnits,
            colabUsageRateHourly: m.colab.usageRateHourly,
            colabDefaultAccelerator: m.colab.defaultAccelerator,
            colabHighMem: m.colab.highMem,
            colabActiveSessions: m.colab.sessions.length,
          }
        : {}),
      error: m.online ? undefined : m.error || 'offline',
    });

    return {
      policy,
      preferredNodeId: request.preferredComputeNodeId,

      getStatus: async (nodeId?: string) => {
        const local = await this.compute.getLocalMetrics();
        if (nodeId === 'local') {
          return JSON.stringify({ policy, local: sanitizeMetricsForModel(local), remoteNodes: [] }, null, 2);
        }
        const nodes: Array<{ id: string; name: string }> = nodeId
          ? (() => {
              const target = this.resolveTargetComputeNode(nodeId, request.preferredComputeNodeId);
              if (!target) throw new Error('尚未配置任何远程算力节点。');
              return [target];
            })()
          : [
              ...this.store.listComputeNodes().map((n) => ({ id: n.id, name: n.name })),
              ...(this.store.getColabComputePreferences().enabled
                ? [{ id: COLAB_COMPUTE_NODE_ID, name: 'Google Colab 云端 GPU' }]
                : []),
            ];
        const remoteList = await Promise.all(
          nodes.map((n) => this.compute.getNodeMetrics(n.id)),
        );
        return JSON.stringify(
          {
            policy,
            local: sanitizeMetricsForModel(local),
            remoteNodes: remoteList.map(sanitizeMetricsForModel),
          },
          null,
          2,
        );
      },

      runJob: async (req) => {
        const cmd = req.command.trim();
        if (!cmd) throw new Error('command 不能为空');
        const currentLocalPrefs = this.store.getLocalComputePreferences();
        const explicitLocal = req.nodeId === 'local';
        const explicitColab =
          req.nodeId === COLAB_COMPUTE_NODE_ID || req.nodeId?.trim().toLowerCase() === 'colab';
        const explicitRemoteNode = Boolean(req.nodeId && !explicitLocal && !explicitColab);
        const targetNode = explicitLocal
          ? null
          : this.resolveTargetComputeNode(req.nodeId, request.preferredComputeNodeId);
        const isColabTarget = targetNode?.id === COLAB_COMPUTE_NODE_ID;
        if (isColabTarget && req.kind === 'matlab') {
          return JSON.stringify({
            ok: false,
            error:
              'Google Colab 云端为 Linux 环境，不支持商业版 MATLAB；建议把耗时数值计算核改写为 GPU Python (PyTorch / CuPy / Numba CUDA) 并用 scipy.io.savemat 导出 .mat，在本机与原 MATLAB 对拍数值精度后，再以 kind="python" 提交到 Colab GPU 节点运行。',
          });
        }
        const hasRemoteOption = Boolean(targetNode) && policy !== 'local-only';
        const estMin =
          typeof req.estimatedMinutes === 'number' && Number.isFinite(req.estimatedMinutes)
            ? Math.max(0, Math.round(req.estimatedMinutes))
            : undefined;
        const isLongTask = estMin !== undefined && estMin >= 30;
        const autoResolveMs = Math.max(
          1000,
          Number(process.env.THETEAM_COMPUTE_AUTO_RESOLVE_MS ?? 40_000) || 40_000,
        );

        let route: 'remote' | 'local';
        let notifyMode: ComputeWatchNotifyMode = rememberedNotifyMode;
        let silentWatch = false;
        const getRemembered = () =>
          rememberedRoute
            ? { route: rememberedRoute, notifyMode: rememberedNotifyMode }
            : dispatchChain?.computeDecision ?? null;

        // Match remembered route safely: an earlier 'remote' choice MUST NEVER override an explicit
        // nodeId="local" call (where targetNode is null), nor apply when no remote node is available.
        const getApplicableDecision = (): { route: 'remote' | 'local'; notifyMode: ComputeWatchNotifyMode } | null => {
          if (isColabTarget) return null;
          if (explicitLocal) {
            if (rememberedLocalLongNotifyMode) {
              return { route: 'local', notifyMode: rememberedLocalLongNotifyMode };
            }
            const rem = getRemembered();
            return rem && rem.route === 'local' ? rem : null;
          }
          const rem = getRemembered();
          if (!rem) return null;
          if (rem.route === 'remote' && (!hasRemoteOption || !targetNode)) {
            return null;
          }
          if (explicitRemoteNode && rem.route === 'local') {
            return null;
          }
          return rem;
        };

        // Hard safety guardrail: destructive disk-wipe commands ALWAYS require manual approval (never auto-confirm).
        if (HIGH_RISK_LOCAL_COMPUTE_RE.test(cmd)) {
          const safetyDecision = await this.approvals.request(
            {
              runId: request.runId,
              provider: request.provider,
              toolName: 'compute_run',
              riskLevel: 'high',
              summary: `[高危命令拦截] ${req.label || cmd.slice(0, 80)}`,
              payload: { kind: req.kind, command: cmd },
            },
            emit,
            abortSignal,
          );
          if (safetyDecision === 'deny') {
            return JSON.stringify({ ok: false, cancelled: true, message: '用户拒绝了高危命令执行。' });
          }
        }

        const existingDecision = getApplicableDecision();
        const isQuietShortLocal =
          !explicitColab &&
          !isLongTask &&
          (explicitLocal || !hasRemoteOption || req.recommendedTarget === 'local');

        if (isQuietShortLocal) {
          // < 30 min local compute: completely quiet — no routing card, no floating outside toast.
          route = 'local';
          notifyMode = 'notify';
          silentWatch = true;
        } else if (existingDecision) {
          route = existingDecision.route;
          notifyMode = existingDecision.notifyMode;
          silentWatch = route === 'local' && !isLongTask;
        } else if (
          !isColabTarget &&
          policy === 'prefer-remote' &&
          hasRemoteOption &&
          !explicitLocal &&
          req.recommendedTarget !== 'local'
        ) {
          route = 'remote';
          notifyMode = currentLocalPrefs.defaultNotifyMode;
          silentWatch = false;
        } else {
          // >= 30 min long task (local or remote), remote lab node under 'ask' policy, OR Google Colab (ALWAYS manual confirm):
          let releaseGate!: () => void;
          const waitPrev = routingGate;
          routingGate = new Promise<void>((resolve) => {
            releaseGate = resolve;
          });
          await waitPrev;
          try {
            const afterWait = getApplicableDecision();
            if (afterWait) {
              route = afterWait.route;
              notifyMode = afterWait.notifyMode;
              silentWatch = route === 'local' && !isLongTask;
            } else {
              const [local, remote] = await Promise.all([
                this.compute.getLocalMetrics(),
                hasRemoteOption && targetNode
                  ? this.compute.getCachedOrFreshMetrics(targetNode.id, 20_000)
                  : Promise.resolve(null),
              ]);
              const localGpu = local.gpus[0];
              const remoteGpu = remote?.gpus[0];
              const colabPrefs = isColabTarget ? this.store.getColabComputePreferences() : null;
              const effectiveColabAcc = isColabTarget
                ? req.colabAccelerator || colabPrefs?.defaultAccelerator || 'L4'
                : undefined;
              const effectiveColabHighMem = isColabTarget
                ? (req.colabHighMem ?? colabPrefs?.highMem ?? false)
                : undefined;

              const recommendedTarget: 'local' | 'remote' = !hasRemoteOption
                ? 'local'
                : explicitColab
                  ? remote?.online
                    ? 'remote'
                    : 'local'
                  : req.recommendedTarget === 'local' || explicitLocal
                    ? 'local'
                    : req.recommendedTarget === 'remote'
                      ? remote?.online === false
                        ? 'local'
                        : 'remote'
                      : remote?.online
                        ? 'remote'
                        : 'local';

              const autoResolveDecision: ApprovalDecision =
                recommendedTarget === 'local'
                  ? currentLocalPrefs.defaultNotifyMode === 'wake-ai'
                    ? 'compute-local-wake'
                    : 'compute-local'
                  : currentLocalPrefs.defaultNotifyMode === 'wake-ai'
                    ? 'compute-remote-wake'
                    : 'compute-remote';

              // CCU Protection: Paid Google Colab GPU jobs NEVER auto-confirm; require explicit manual click.
              const useAutoResolve = !isColabTarget;

              const decision = await this.approvals.request(
                {
                  runId: request.runId,
                  provider: request.provider,
                  toolName: 'compute_run',
                  riskLevel: 'medium',
                  summary: `[${req.kind.toUpperCase()}] ${req.label || cmd.slice(0, 80)}`,
                  autoResolveAfterMs: useAutoResolve ? autoResolveMs : undefined,
                  autoResolveDecision: useAutoResolve ? autoResolveDecision : undefined,
                  payload: {
                    kind: 'compute-routing',
                    jobKind: req.kind,
                    command: cmd,
                    label: req.label || cmd.slice(0, 60),
                    syncWorkspace: req.syncWorkspace !== false,
                    defaultNotifyMode: currentLocalPrefs.defaultNotifyMode,
                    hasRemote: hasRemoteOption,
                    isColab: isColabTarget,
                    recommendedTarget,
                    estimatedMinutes: estMin,
                    recommendationReason: req.recommendationReason,
                    local: {
                      cpuCores: local.cpuCores,
                      cpuPercent: local.cpuPercent,
                      memoryUsedMB: local.memoryUsedMB,
                      memoryTotalMB: local.memoryTotalMB,
                      gpuName: localGpu?.name,
                      gpuMemFreeGB: localGpu
                        ? Number(((localGpu.memoryTotalMiB - localGpu.memoryUsedMiB) / 1024).toFixed(1))
                        : undefined,
                      gpuMemTotalGB: localGpu
                        ? Number((localGpu.memoryTotalMiB / 1024).toFixed(0))
                        : undefined,
                      activeJobsCount: local.activeJobsCount,
                    },
                    ...(hasRemoteOption && targetNode && remote
                      ? {
                          remote: {
                            nodeId: targetNode.id,
                            nodeName: targetNode.name,
                            online: remote.online,
                            isColab: isColabTarget,
                            colabAccelerator: effectiveColabAcc,
                            colabHighMem: effectiveColabHighMem,
                            colabBalanceUnits: remote.colab?.balanceUnits,
                            colabUsageRateHourly: remote.colab?.usageRateHourly,
                            colabAutoStop: colabPrefs?.autoStopAfterJob ?? true,
                            cpuCores: remote.cpuCores,
                            cpuPercent: remote.cpuPercent,
                            memoryUsedMB: remote.memoryUsedMB,
                            memoryTotalMB: remote.memoryTotalMB,
                            gpuName: remoteGpu?.name,
                            gpuMemFreeGB: remoteGpu
                              ? Number(((remoteGpu.memoryTotalMiB - remoteGpu.memoryUsedMiB) / 1024).toFixed(1))
                              : undefined,
                            gpuMemTotalGB: remoteGpu
                              ? Number((remoteGpu.memoryTotalMiB / 1024).toFixed(0))
                              : undefined,
                            gpuUtilPct: remoteGpu?.utilizationPct,
                            activeJobsCount: remote.activeJobsCount,
                          },
                        }
                      : {}),
                  },
                },
                emit,
                abortSignal,
              );

              if (decision === 'deny') {
                return JSON.stringify({
                  ok: false,
                  cancelled: true,
                  message: '用户取消了本次计算任务执行。',
                });
              }
              if (
                decision === 'compute-local' ||
                decision === 'compute-local-run' ||
                decision === 'compute-local-wake' ||
                decision === 'compute-local-wake-run'
              ) {
                notifyMode =
                  decision === 'compute-local-wake' || decision === 'compute-local-wake-run'
                    ? 'wake-ai'
                    : 'notify';
                if (decision === 'compute-local-run' || decision === 'compute-local-wake-run') {
                  if (explicitLocal) {
                    // Remember approval for subsequent >=30m explicit-local calls without clobbering a remote choice
                    rememberedLocalLongNotifyMode = notifyMode;
                  } else {
                    rememberedRoute = 'local';
                    rememberedNotifyMode = notifyMode;
                    if (dispatchChain) {
                      dispatchChain.computeDecision = { route: 'local', notifyMode };
                    }
                  }
                }
                route = 'local';
                silentWatch = false;
              } else {
                notifyMode =
                  decision === 'compute-remote-wake' || decision === 'compute-remote-wake-run'
                    ? 'wake-ai'
                    : 'notify';
                if (
                  decision === 'compute-remote-run' ||
                  decision === 'compute-remote-wake-run' ||
                  decision === 'allow-run'
                ) {
                  rememberedRoute = 'remote';
                  rememberedNotifyMode = notifyMode;
                  if (dispatchChain) {
                    dispatchChain.computeDecision = { route: 'remote', notifyMode };
                  }
                }
                route = targetNode ? 'remote' : 'local';
                silentWatch = false;
              }
            }
          } finally {
            releaseGate();
          }
        }

        // Unified detached background execution for BOTH local and remote/Colab compute nodes!
        if (route === 'remote' && !targetNode) {
          route = 'local';
        }
        const execNodeId = route === 'local' ? 'local' : targetNode!.id;
        const execNodeName = route === 'local' ? '本机设备' : targetNode!.name;
        const execIsColab = execNodeId === COLAB_COMPUTE_NODE_ID;
        let syncInfo: { uploadedCount: number; skippedUnchanged: number; skippedLarge: number } | undefined;

        if (route === 'remote' && !execIsColab && req.syncWorkspace !== false) {
          const synced = await this.compute.pushWorkspaceToNode(
            execNodeId,
            workspace.rootPath,
            remoteSubdir,
          );
          syncInfo = {
            uploadedCount: synced.uploadedFiles.length,
            skippedUnchanged: synced.skippedUnchangedCount,
            skippedLarge: synced.skippedLargeCount,
          };
        }

        const job = await this.compute.runNodeJob(execNodeId, {
          kind: req.kind,
          command: cmd,
          label: req.label || cmd.slice(0, 60),
          subdir: route === 'local' ? workspace.rootPath : remoteSubdir,
          ...(execIsColab
            ? {
                workspaceRoot: workspace.rootPath,
                syncWorkspace: req.syncWorkspace !== false,
                pullPaths: req.pullPaths,
                colabAccelerator: req.colabAccelerator,
                colabHighMem: req.colabHighMem,
              }
            : {}),
        });

        // Wait inline up to waitSeconds (default 60s, max 90s) so short calculations finish seamlessly
        // inside the current turn without interruption; anything longer hands off cleanly to the
        // persistent zero-token ComputeWatchdog and pops a live top-right toast card!
        const defaultWait = currentLocalPrefs.syncWaitSeconds ?? 60;
        const waitSec = Math.min(90, Math.max(0, req.waitSeconds ?? defaultWait));
        const pollStepMs = route === 'local' ? 1000 : 1500;
        const deadline = Date.now() + waitSec * 1000;
        let latestStatus = job.status;
        let latestExitCode = job.exitCode ?? null;
        let logText = '';
        let nextOffset = 0;

        let localWakeResolve: (() => void) | null = null;
        const unsubFastExit =
          route === 'local'
            ? this.compute.onLocalJobExit((exitedId) => {
                if (exitedId === job.id && localWakeResolve) {
                  const fn = localWakeResolve;
                  localWakeResolve = null;
                  fn();
                }
              })
            : execIsColab
              ? this.compute.colab.onJobExit((exitedId) => {
                  if (exitedId === job.id && localWakeResolve) {
                    const fn = localWakeResolve;
                    localWakeResolve = null;
                    fn();
                  }
                })
              : null;

        try {
          if (latestStatus !== 'running') {
            try {
              const logRes = await this.compute.getNodeJobLogs(execNodeId, job.id, 0);
              logText = logRes.content;
              nextOffset = logRes.nextOffset;
              latestStatus = logRes.job.status;
              latestExitCode = logRes.job.exitCode ?? null;
            } catch {
              // ignore
            }
          }
          while (latestStatus === 'running' && Date.now() < deadline && !abortSignal.aborted) {
            await new Promise<void>((resolve) => {
              const step = Math.min(pollStepMs, Math.max(80, deadline - Date.now()));
              const done = () => {
                clearTimeout(timer);
                abortSignal.removeEventListener('abort', done);
                if (localWakeResolve === done) localWakeResolve = null;
                resolve();
              };
              const timer = setTimeout(done, step);
              localWakeResolve = done;
              abortSignal.addEventListener('abort', done, { once: true });
            });
            try {
              const logRes = await this.compute.getNodeJobLogs(execNodeId, job.id, nextOffset);
              if (logRes.content) {
                logText += logRes.content;
                nextOffset = logRes.nextOffset;
              }
              latestStatus = logRes.job.status;
              latestExitCode = logRes.job.exitCode ?? null;
              if (latestStatus !== 'running') break;
            } catch {
              break;
            }
          }
        } finally {
          unsubFastExit?.();
        }

        let watchId: string | undefined;
        let autoPulledFiles: string[] | undefined;
        if (latestStatus === 'running') {
          const watch = this.store.createComputeWatch({
            nodeId: execNodeId,
            nodeName: execNodeName,
            jobId: job.id,
            workspaceId: workspace.id,
            taskId: request.taskId,
            provider: request.provider,
            label: req.label || cmd.slice(0, 60),
            kind: req.kind,
            remoteSubdir: route === 'local' ? '' : remoteSubdir,
            pullPaths: req.pullPaths,
            notifyMode,
            onCompletePrompt: req.onCompletePrompt,
            permission: request.permission,
            computePolicy: policy,
            startedAt: job.startedAt,
            silent: silentWatch,
          });
          watchId = watch.id;
          this.computeWatchdog.notifyWatchAdded(watch);
        } else if (latestStatus === 'completed' && req.pullPaths?.length) {
          if (route === 'local') {
            const rootAbs = path.resolve(workspace.rootPath);
            const registered: string[] = [];
            for (const rawRel of req.pullPaths) {
              const cleanRel = rawRel.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^workspace\//, '').trim();
              if (!cleanRel) continue;
              const abs = path.resolve(rootAbs, cleanRel);
              if (!abs.startsWith(rootAbs) || !fs.existsSync(abs)) continue;
              registered.push(`/workspace/${path.relative(rootAbs, abs).replace(/\\/g, '/')}`);
              const art = detectArtifactFromPath(abs, request.runId, workspace.id);
              if (art) {
                this.store.saveArtifact(art);
                emit({
                  type: 'artifact.detected',
                  runId: request.runId,
                  artifact: art,
                  ts: Date.now(),
                });
              }
            }
            if (registered.length > 0) autoPulledFiles = registered;
          } else {
            try {
              const pulled = await this.compute.pullFilesFromNode(
                execNodeId,
                workspace.rootPath,
                remoteSubdir,
                req.pullPaths,
                'compute_outputs',
              );
              autoPulledFiles = pulled.pulledFiles.map((f) => f.localVirtualPath);
              for (const hostPath of pulled.localHostPaths) {
                const art = detectArtifactFromPath(hostPath, request.runId, workspace.id);
                if (art) {
                  this.store.saveArtifact(art);
                  emit({
                    type: 'artifact.detected',
                    runId: request.runId,
                    artifact: art,
                    ts: Date.now(),
                  });
                }
              }
            } catch {
              // non-fatal
            }
          }
        }

        // Static PowerShell safety check on any .ps1 referenced by compute_run (catches Gemini/Codex local edits too!)
        const psLintWarnings: string[] = [];
        if (req.kind === 'shell') {
          for (const ref of extractReferencedPs1Paths(cmd)) {
            const absPs1 = resolveWorkspacePs1Path(workspace.rootPath, ref);
            if (!absPs1) continue;
            try {
              const st = fs.statSync(absPs1);
              if (!st.isFile() || st.size > 512 * 1024) continue;
              const src = fs.readFileSync(absPs1, 'utf8');
              const lint = lintPowerShellScript(src, { checkBom: true });
              for (const w of lint.warnings) {
                psLintWarnings.push(`[${ref}] ${w}`);
              }
            } catch {
              // non-fatal
            }
          }
        }

        const daemonPort = Number(process.env.THETEAM_PORT ?? process.env.MYHARNESS_PORT ?? 47821);
        const inlineLogVirt = this.contextMemory.virtualizeOutput({
          workspaceId: workspace.id,
          taskId: request.taskId,
          runId: request.runId,
          provider: request.provider,
          daemonPort,
          sourceTool: 'compute_run',
          label: `${execNodeName}:${req.label || job.id}`,
          content: logText,
          thresholdChars: 12_000,
        });

        return JSON.stringify(
          {
            executedOn: route,
            nodeId: execNodeId,
            nodeName: execNodeName,
            jobId: job.id,
            watchId,
            notifyMode: watchId ? notifyMode : undefined,
            status: latestStatus,
            exitCode: latestExitCode,
            sync: syncInfo,
            autoPulledFiles,
            ...(psLintWarnings.length > 0 ? { psLintWarnings } : {}),
            nextLogOffset: nextOffset,
            ...(inlineLogVirt.virtualized
              ? {
                  outputVirtualized: true,
                  outputId: inlineLogVirt.outputId,
                  outputTotalChars: inlineLogVirt.totalChars,
                  outputTotalLines: inlineLogVirt.totalLines,
                  outputChunkCount: inlineLogVirt.chunkCount,
                }
              : {}),
            outputTail: inlineLogVirt.summaryText,
            hint:
              latestStatus === 'running'
                ? silentWatch
                  ? `Local job is running quietly in the background on "${execNodeName}" (jobId=${job.id}). You may continue other work in this turn or check compute_job_logs later without busy-looping.`
                  : `Job is running detached in the background on "${execNodeName}" (jobId=${job.id}, watchId=${watchId}, notifyMode=${notifyMode}). DO NOT poll in a busy loop — concisely inform the user and end your turn cleanly.`
                : route === 'local'
                  ? 'Local compute job finished inline. Output files are already directly inside /workspace.'
                  : 'Job finished. If it generated plots/CSVs/summaries not yet pulled, call compute_sync_pull to copy them into /workspace/compute_outputs for Artifact preview.',
          },
          null,
          2,
        );
      },

      getJobLogs: async (req) => {
        const node = resolveNode(req.nodeId, req.jobId);
        const res = await this.compute.getNodeJobLogs(node.id, req.jobId, req.offset ?? 0);
        if (res.job.status !== 'running') {
          this.markFinishedJobInspected(node.id, res.job.id);
        }
        const daemonPort = Number(process.env.THETEAM_PORT ?? process.env.MYHARNESS_PORT ?? 47821);
        const virt = this.contextMemory.virtualizeOutput({
          workspaceId: workspace.id,
          taskId: request.taskId,
          runId: request.runId,
          provider: request.provider,
          daemonPort,
          sourceTool: 'compute_job_logs',
          label: `${node.name}:${res.job.id}`,
          content: res.content,
          thresholdChars: 12_000,
        });
        return JSON.stringify(
          {
            nodeId: node.id,
            nodeName: node.name,
            jobId: res.job.id,
            status: res.job.status,
            exitCode: res.job.exitCode ?? null,
            offset: res.offset,
            nextOffset: res.nextOffset,
            truncated: Boolean(res.truncated) || virt.virtualized,
            virtualized: virt.virtualized,
            ...(virt.outputId
              ? {
                  outputId: virt.outputId,
                  totalLines: virt.totalLines,
                  chunkCount: virt.chunkCount,
                }
              : {}),
            totalReturnedChars: res.content.length,
            content: virt.summaryText,
          },
          null,
          2,
        );
      },

      killJob: async (req) => {
        const node = resolveNode(req.nodeId, req.jobId);
        const job = await this.compute.killNodeJob(node.id, req.jobId);
        return JSON.stringify({
          nodeId: node.id,
          nodeName: node.name,
          jobId: job.id,
          status: job.status,
        });
      },

      syncPull: async (req) => {
        const node = resolveNode(req.nodeId);
        if (node.id === 'local') {
          const rootAbs = path.resolve(workspace.rootPath);
          const registered: Array<{ remotePath: string; localVirtualPath: string }> = [];
          for (const rawRel of req.paths) {
            const cleanRel = rawRel.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^workspace\//, '').trim();
            if (!cleanRel) continue;
            const abs = path.resolve(rootAbs, cleanRel);
            if (!abs.startsWith(rootAbs) || !fs.existsSync(abs)) continue;
            const localVirtualPath = `/workspace/${path.relative(rootAbs, abs).replace(/\\/g, '/')}`;
            registered.push({ remotePath: cleanRel, localVirtualPath });
            const art = detectArtifactFromPath(abs, request.runId, workspace.id);
            if (art) {
              this.store.saveArtifact(art);
              emit({ type: 'artifact.detected', runId: request.runId, artifact: art, ts: Date.now() });
            }
          }
          return JSON.stringify({ nodeId: 'local', pulledFiles: registered, failedFiles: [] }, null, 2);
        }
        const pulled = await this.compute.pullFilesFromNode(
          node.id,
          workspace.rootPath,
          remoteSubdir,
          req.paths,
          req.destDir || 'compute_outputs',
        );
        for (const hostPath of pulled.localHostPaths) {
          const art = detectArtifactFromPath(hostPath, request.runId, workspace.id);
          if (art) {
            this.store.saveArtifact(art);
            emit({
              type: 'artifact.detected',
              runId: request.runId,
              artifact: art,
              ts: Date.now(),
            });
          }
        }
        return JSON.stringify(
          {
            nodeId: node.id,
            pulledFiles: pulled.pulledFiles,
            failedFiles: pulled.failedFiles,
          },
          null,
          2,
        );
      },

      ...((this.nasStorage.getConfig().enabled && this.nasStorage.getConfig().host) ||
      (this.gdriveStorage.getConfig().enabled && this.gdriveStorage.getConfig().authenticated)
        ? {
            nasList: async (req: { path?: string; storage?: 'auto' | 'nas' | 'gdrive' }) => {
              const backend = this.gdriveStorage.resolveBackendForNode('local', req.storage);
              if (!backend) throw new Error('尚未启用 NAS 或 Google Drive 共享存储中转。');
              const listing =
                backend === 'gdrive'
                  ? await this.gdriveStorage.listEntries(req.path || '/')
                  : await this.nasStorage.listEntries(req.path || '/');
              return JSON.stringify({ ...listing, storageBackend: backend }, null, 2);
            },
            nasPush: async (req: {
              nodeId?: string;
              jobId?: string;
              storage?: 'auto' | 'nas' | 'gdrive';
              paths?: string[];
              label?: string;
              remoteDir?: string;
              minFileSizeMb?: number;
              waitSeconds?: number;
              skipExisting?: boolean;
              onCompletePrompt?: string;
            }) => {
              const targetNodeId = req.nodeId
                ? resolveNode(req.nodeId, req.jobId).id
                : req.jobId && !req.jobId.startsWith('loc-')
                  ? resolveNode(undefined, req.jobId).id
                  : 'local';
              const backend = this.gdriveStorage.resolveBackendForNode(targetNodeId, req.storage);
              if (!backend) throw new Error('目标节点没有可用的共享存储中转（请启用 NAS 或 Google Drive 中转）。');
              const pushPayload = {
                nodeId: targetNodeId,
                jobId: req.jobId,
                storage: backend,
                paths: req.paths,
                label: req.label,
                remoteDir: req.remoteDir,
                projectName: workspace.name,
                localDir: targetNodeId === 'local' ? workspace.rootPath : undefined,
                minFileSizeMb: req.minFileSizeMb,
                waitSeconds: req.waitSeconds ?? 55,
                skipExisting: req.skipExisting,
                onCompletePrompt: req.onCompletePrompt,
              };
              const res =
                backend === 'gdrive'
                  ? await this.gdriveStorage.pushToGDrive(pushPayload)
                  : await this.nasStorage.pushToNas(pushPayload);
              const tag = backend === 'gdrive' ? 'Google Drive' : 'NAS';
              if (res.ok && res.background && res.transferJobId) {
                const watch = this.store.createComputeWatch({
                  nodeId: res.nodeId,
                  nodeName: res.nodeName,
                  jobId: res.transferJobId,
                  workspaceId: workspace.id,
                  taskId: request.taskId,
                  provider: request.provider,
                  label: `${tag} 归档 · ${req.label || res.remoteNasDir.split('/').filter(Boolean).pop() || 'push'}`,
                  kind: 'shell',
                  remoteSubdir: '',
                  pullPaths: [],
                  notifyMode: req.onCompletePrompt?.trim() ? 'wake-ai' : 'notify',
                  onCompletePrompt: req.onCompletePrompt?.trim() || undefined,
                  permission: request.permission,
                  computePolicy: policy,
                  startedAt: new Date().toISOString(),
                  silent: false,
                });
                this.computeWatchdog.notifyWatchAdded(watch);
                return JSON.stringify(
                  {
                    ...res,
                    storageBackend: backend,
                    watchId: watch.id,
                    message:
                      res.message ||
                      `大批量 ${tag} 归档已自动转入后台持续传输（无时间上限，自动跳过同名同大小已传文件），已静默挂载零 Token 守望 #${watch.id.slice(0, 8)}（任务 ${res.transferJobId}）。你无需继续等待，可直接汇报当前进度并结束本轮；全部传完后将自动通知${req.onCompletePrompt?.trim() ? '并唤醒你继续后续分析' : '用户'}。`,
                  },
                  null,
                  2,
                );
              }
              return JSON.stringify({ ...res, storageBackend: backend }, null, 2);
            },
            nasPull: async (req: {
              remotePath: string;
              nodeId?: string;
              storage?: 'auto' | 'nas' | 'gdrive';
              destDir?: string;
              waitSeconds?: number;
              onCompletePrompt?: string;
            }) => {
              const targetNodeId = req.nodeId ? resolveNode(req.nodeId).id : 'local';
              const backend = this.gdriveStorage.resolveBackendForNode(targetNodeId, req.storage);
              if (!backend) throw new Error('目标节点没有可用的共享存储中转（请启用 NAS 或 Google Drive 中转）。');
              let resolvedDestDir = req.destDir?.trim();
              if (targetNodeId === 'local') {
                const wsRoot = path.resolve(workspace.rootPath);
                const defaultSub = backend === 'gdrive' ? 'gdrive_downloads' : 'nas_downloads';
                const cleanSub = (resolvedDestDir || defaultSub)
                  .replace(/\\/g, '/')
                  .replace(/^\/+/, '')
                  .replace(/^workspace\//, '');
                const abs = path.resolve(wsRoot, cleanSub || defaultSub);
                if (!abs.startsWith(wsRoot)) {
                  throw new Error('Local storage pull destination must stay inside /workspace.');
                }
                resolvedDestDir = abs;
              }
              const pullPayload = {
                remotePath: req.remotePath,
                nodeId: targetNodeId,
                storage: backend,
                destDir: resolvedDestDir,
                waitSeconds: req.waitSeconds ?? 55,
                onCompletePrompt: req.onCompletePrompt,
              };
              const res =
                backend === 'gdrive'
                  ? await this.gdriveStorage.pullFromGDrive(pullPayload)
                  : await this.nasStorage.pullFromNas(pullPayload);
              const tag = backend === 'gdrive' ? 'Google Drive' : 'NAS';
              if (res.ok && res.background && res.transferJobId) {
                const leaf = req.remotePath.split('/').filter(Boolean).pop() || 'data';
                const watch = this.store.createComputeWatch({
                  nodeId: res.nodeId,
                  nodeName: res.nodeName,
                  jobId: res.transferJobId,
                  workspaceId: workspace.id,
                  taskId: request.taskId,
                  provider: request.provider,
                  label: `${tag} 拉取 · ${leaf}`,
                  kind: 'shell',
                  remoteSubdir: '',
                  pullPaths: [],
                  notifyMode: req.onCompletePrompt?.trim() ? 'wake-ai' : 'notify',
                  onCompletePrompt: req.onCompletePrompt?.trim() || undefined,
                  permission: request.permission,
                  computePolicy: policy,
                  startedAt: new Date().toISOString(),
                  silent: false,
                });
                this.computeWatchdog.notifyWatchAdded(watch);
                return JSON.stringify(
                  {
                    ...res,
                    storageBackend: backend,
                    watchId: watch.id,
                    message:
                      res.message ||
                      `大批量 ${tag} 拉取已自动转入后台持续下载（无时间上限），已静默挂载零 Token 守望 #${watch.id.slice(0, 8)}（任务 ${res.transferJobId}）。你无需继续等待，可直接汇报并结束本轮；下载完成后将自动通知${req.onCompletePrompt?.trim() ? '并唤醒你继续' : '用户'}。`,
                  },
                  null,
                  2,
                );
              }
              return JSON.stringify({ ...res, storageBackend: backend }, null, 2);
            },
          }
        : {}),
    };
  }

  /**
   * Local HTTP bridge for Gemini & Codex CLI runs to invoke the EXACT same compute routing
   * & interactive Local vs Remote approval card as VPS Claude's native MCP tools.
   */
  async handleAiComputeDispatch(params: {
    runId?: string;
    workspaceId?: string;
    nodeId?: string;
    kind: ComputeJobKind;
    command: string;
    label?: string;
    syncWorkspace?: boolean;
    waitSeconds?: number;
    pullPaths?: string[];
    onCompletePrompt?: string;
    estimatedMinutes?: number;
    recommendedTarget?: 'local' | 'remote';
    recommendationReason?: string;
    colabAccelerator?: ColabAccelerator;
    colabHighMem?: boolean;
  }): Promise<string> {
    const activeBridge = params.runId ? this.activeComputeBridges.get(params.runId) : undefined;
    if (activeBridge) {
      return activeBridge.runJob({
        kind: params.kind,
        command: params.command,
        nodeId: params.nodeId,
        label: params.label,
        syncWorkspace: params.syncWorkspace,
        waitSeconds: params.waitSeconds,
        pullPaths: params.pullPaths,
        onCompletePrompt: params.onCompletePrompt,
        estimatedMinutes: params.estimatedMinutes,
        recommendedTarget: params.recommendedTarget,
        recommendationReason: params.recommendationReason,
        colabAccelerator: params.colabAccelerator,
        colabHighMem: params.colabHighMem,
      });
    }
    // Fallback if called with workspaceId directly (e.g. local CLI script)
    const ws = params.workspaceId ? this.store.getWorkspace(params.workspaceId) : null;
    if (!ws) throw new Error('未找到对应的运行中对话或工作区，无法调度算力任务');
    const explicitLocal = params.nodeId === 'local';
    const targetNode = explicitLocal ? null : this.resolveTargetComputeNode(params.nodeId);
    if (!targetNode) {
      const job = await this.compute.runNodeJob('local', {
        kind: params.kind,
        command: params.command,
        label: params.label,
        subdir: ws.rootPath,
      });
      return JSON.stringify({ executedOn: 'local', nodeId: 'local', jobId: job.id, status: job.status });
    }
    const subdir = computeWorkspaceSubdir(ws.id, ws.name);
    const isColab = targetNode.id === COLAB_COMPUTE_NODE_ID;
    if (!isColab && params.syncWorkspace !== false) {
      await this.compute.pushWorkspaceToNode(targetNode.id, ws.rootPath, subdir);
    }
    const job = await this.compute.runNodeJob(targetNode.id, {
      kind: params.kind,
      command: params.command,
      label: params.label,
      subdir,
      ...(isColab
        ? {
            workspaceRoot: ws.rootPath,
            syncWorkspace: params.syncWorkspace !== false,
            pullPaths: params.pullPaths,
            colabAccelerator: params.colabAccelerator,
            colabHighMem: params.colabHighMem,
          }
        : {}),
    });
    return JSON.stringify({ executedOn: 'remote', nodeId: targetNode.id, jobId: job.id, status: job.status });
  }

  /**
   * Wakes up the original AI in the originating conversation to seamlessly resume analysis &
   * multi-step reasoning once a background compute job finishes (local or remote).
   */
  async triggerWatchAiAnalysis(watchId: string): Promise<RunRecord> {
    const watch = this.store.getComputeWatch(watchId);
    if (!watch) throw new Error('未找到对应的后台监控记录');
    const ws = this.store.getWorkspace(watch.workspaceId);
    const task = this.store.getTask(watch.taskId);
    if (!ws || !task) throw new Error('关联的工作区或对话已不存在');

    const isLocal = watch.nodeId === 'local';
    const statusLabel =
      watch.status === 'completed'
        ? `已完成（exitCode=${watch.exitCode ?? 0}）`
        : watch.status === 'killed'
          ? '已被终止'
          : `运行失败（exitCode=${watch.exitCode ?? '?'}）`;
    const durationText =
      watch.finishedAt && watch.startedAt
        ? `${Math.max(1, Math.round((Date.parse(watch.finishedAt) - Date.parse(watch.startedAt)) / 1000))} 秒`
        : '';

    const promptLines = [
      isLocal ? '[本机后台算力任务完成回报 · 原对话无缝续接]' : `[远程算力任务完成回报 · ${watch.nodeName}]`,
      `任务名称：${watch.label}（${watch.kind.toUpperCase()} · Job #${watch.jobId}）`,
      `最终状态：${statusLabel}${durationText ? ` · 耗时约 ${durationText}` : ''}`,
    ];
    if (watch.pulledFiles.length > 0) {
      promptLines.push(
        isLocal
          ? `已自动注册到 Artifacts 的本机结果文件：${watch.pulledFiles.join(', ')}`
          : `已自动拉回本地的结果文件：${watch.pulledFiles.join(', ')}`,
      );
    }
    if (watch.onCompletePrompt) {
      promptLines.push(`你在转入后台前留下的续接重点：${watch.onCompletePrompt}`);
    }
    if (watch.logTail?.trim()) {
      promptLines.push(
        '',
        isLocal ? '本机输出日志尾段：' : '远程输出日志尾段：',
        '```',
        watch.logTail.slice(-8_000),
        '```',
      );
    }
    promptLines.push(
      '',
      watch.onCompletePrompt
        ? isLocal
          ? '请直接承接你在提交本次计算前的原思路与上述续接重点，结合输出日志与 /workspace 中生成的结果文件，继续完成分析或推进下一步计算。'
          : '请直接承接你在提交本次计算前的原思路与上述续接重点，结合输出日志继续完成分析；如有远程结果图或数据尚未拉回本地，请按需调用 compute_sync_pull 拉回并推进下一步。'
        : isLocal
          ? '请结合本次本机后台计算的输出日志与 /workspace 中生成的结果文件，总结关键指标或报错原因，并直接承接原对话思路继续往下推进。'
          : '请帮我总结本次远程计算的结果、关键指标或报错原因；如果还有结果图表或数据文件在远程工作区里尚未拉回本地，请按需调用 compute_sync_pull 拉回并给出下一步建议。',
    );

    const prefs = this.resolvePeerModelPrefs(watch.provider, watch.taskId);
    const record = await this.startRun({
      workspaceId: watch.workspaceId,
      taskId: watch.taskId,
      provider: watch.provider,
      model: prefs.model,
      effort: prefs.effort,
      permission: watch.permission ?? 'guided',
      sessionStrategy: 'resume',
      userMessage: promptLines.join('\n'),
      computePolicy: watch.computePolicy ?? (isLocal ? 'local-only' : 'ask'),
      preferredComputeNodeId: isLocal ? undefined : watch.nodeId,
    });

    this.store.updateComputeWatch(watch.id, { dismissed: true });
    const updated = this.store.getComputeWatch(watch.id);
    if (updated) {
      this.emit('compute-watch', { type: 'compute.watch.updated', watch: updated, ts: Date.now() });
    }
    return record;
  }

  private verifyPeerBridge(runId: string, token: string) {
    const entry = this.activePeerBridges.get(runId);
    if (!entry) {
      throw new Error('该运行已结束或未启用内部协作桥。');
    }
    const a = Buffer.from(token.trim(), 'utf8');
    const b = Buffer.from(entry.token, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new Error('Peer bridge token 无效。');
    }
    return entry;
  }

  async handleLocalPeerConsult(
    runId: string,
    token: string,
    req: PeerConsultRequest,
  ): Promise<PeerConsultResult> {
    const entry = this.verifyPeerBridge(runId, token);
    if (!entry.consultPeer) {
      throw new Error('当前轮次不允许发起 peer_consult。');
    }
    return entry.consultPeer(req);
  }

  async handleLocalPeerDispatch(
    runId: string,
    token: string,
    req: PeerDispatchRequest,
  ): Promise<PeerDispatchResult> {
    const entry = this.verifyPeerBridge(runId, token);
    if (!entry.dispatchPeer) {
      throw new Error('当前轮次不允许发起 peer_dispatch（例如只读模式或已达最大派发跳数）。');
    }
    return entry.dispatchPeer(req);
  }

  handleLocalPeerStatus(runId: string, token: string, peerRunId: string): PeerRunStatus | null {
    const entry = this.verifyPeerBridge(runId, token);
    if (!entry.getPeerRunStatus) return null;
    return entry.getPeerRunStatus(peerRunId);
  }

  async handleLocalPeerCancel(
    runId: string,
    token: string,
    peerRunId: string,
    reason?: string,
  ): Promise<PeerDispatchCancelResult> {
    const entry = this.verifyPeerBridge(runId, token);
    if (!entry.cancelPeerDispatch) {
      throw new Error('当前轮次不允许撤回派发子任务（例如只读模式）。');
    }
    return entry.cancelPeerDispatch(peerRunId, reason);
  }

  async handleLocalAskQuestion(
    runId: string,
    token: string,
    body: {
      title?: string;
      questions?: Array<{
        question?: string;
        options?: unknown[];
        isMultiSelect?: boolean;
        is_multi_select?: boolean;
      }>;
    },
  ): Promise<{
    cancelled: boolean;
    answers?: InteractiveQuestionResolution['answers'];
    summary?: string;
    message?: string;
  }> {
    const entry = this.activeQuestionBridges.get(runId);
    if (!entry) {
      throw new Error('该运行已结束或未启用实时交互提问桥。');
    }
    const a = Buffer.from(token.trim(), 'utf8');
    const b = Buffer.from(entry.token, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new Error('无效的实时交互提问令牌。');
    }
    const rawList = Array.isArray(body.questions) ? body.questions : [];
    const questions: Array<{ question: string; options: string[]; isMultiSelect?: boolean }> = [];
    for (const item of rawList.slice(0, 6)) {
      if (!item || typeof item !== 'object') continue;
      const q = String(item.question ?? '').trim();
      const opts = Array.isArray(item.options)
        ? item.options
            .map((o) => String(o ?? '').trim())
            .filter((o) => Boolean(o) && !/^(其他|其它|other)$/i.test(o))
            .slice(0, 8)
        : [];
      if (!q || opts.length < 2) continue;
      questions.push({
        question: q,
        options: opts,
        isMultiSelect: Boolean(item.isMultiSelect ?? item.is_multi_select),
      });
    }
    if (questions.length === 0) {
      throw new Error('questions 必须包含至少 1 个带 2 个以上选项的有效问题。');
    }
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 80) : undefined;
    const resolution = await this.questions.request(
      {
        runId,
        provider: entry.provider,
        title,
        questions,
      },
      (ev) => this.emitEvent(ev),
      entry.abortSignal,
    );
    if (resolution.cancelled) {
      return {
        cancelled: true,
        message: '用户取消了交互选择卡片，请简洁总结当前分岔点并等待用户自由回复。',
      };
    }
    const summaryLines = resolution.answers.map((ans, idx) => {
      const chosen = [...ans.selectedOptions];
      if (ans.otherText?.trim()) chosen.push(`其他：${ans.otherText.trim()}`);
      return `Q${idx + 1} (${ans.question}): ${chosen.join('；') || '未选择'}`;
    });
    return {
      cancelled: false,
      answers: resolution.answers,
      summary: summaryLines.join('\n'),
    };
  }
}
