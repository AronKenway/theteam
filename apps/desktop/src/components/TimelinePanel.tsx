import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowUp,
  ArrowUpToLine,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  EyeOff,
  FileText,
  GitBranch,
  History,
  ImagePlus,
  Loader2,
  Maximize2,
  MessageCircleQuestion,
  MessagesSquare,
  Minimize2,
  Pause,
  Pencil,
  Play,
  Plug,
  Plus,
  RotateCcw,
  Sparkles,
  Square,
  Target,
  Terminal,
  Trash2,
  Undo2,
  Upload,
  Users,
  X,
  Zap,
} from 'lucide-react';
import type {
  ApprovalDecision,
  ApprovalRequest,
  ArtifactItem,
  AttachmentItem,
  ConnectorId,
  ConnectorStatusItem,
  ContextPack,
  GoalSession,
  InteractiveQuestionRequest,
  InteractiveQuestionResolution,
  McpServerConfig,
  PermissionTier,
  ProviderHealth,
  ProviderId,
  ProviderQuota,
  ResearchNode,
  RunRecord,
  SessionStrategy,
  SideAskNoteRecord,
  SkillItem,
  UserProfile,
} from '@theteam/shared';
import { dispatchNeedsConfirmation } from '@theteam/shared';
import { daemonApi, getDaemonUrl } from '../lib/api';
import { getProviderContextSpec } from '../lib/modelCatalog';
import { parseTimelineMessage, stripHandoffForDisplay } from '../lib/timelineMessage';
import { applyInlineNoteHighlights, groupNotesByRunId } from '../lib/sideAskNotes';
import { useCompactViewport } from '../lib/useCompactViewport';
import { AmbientAuraCanvas } from './AmbientAuraCanvas';
import {
  AskUserCard,
  extractAskUserFromMarkdown,
  formatSilentAskUserReplyText,
} from './AskUserCard';
import { ImageLightbox } from './ImageLightbox';
import { ArtifactContextMenu, type ArtifactMenuState } from './ArtifactContextMenu';
import { ComputeRoutingApprovalCard } from './ComputeRoutingApprovalCard';
import {
  CONNECTORS_CHANGED_EVENT,
  ConnectorBrandIcon,
  emitConnectorsChanged,
} from './ConnectorCard';
import { ContextVialPopover } from './ContextVialPopover';
import { ConversationTurnRail } from './ConversationTurnRail';
import { LiveWorkProcess } from './LiveWorkProcess';
import { AgentAvatar, GROUP_MEMBERS, type MemberConfig } from './MemberAvatars';
import { ModelPickerPopover } from './ModelPickerPopover';
import { PixelMascots, type MascotEveningNudge, type MascotFreshHint } from './PixelMascots';
import { RichMarkdown } from './RichMarkdown';
import type { PrismThemeId } from './SettingsModal';
import { SideAskFloat, type SideAskTarget } from './SideAskFloat';
import { SideAskMarginTips } from './SideAskMarginTips';
import { SmoothCaretTextarea } from './SmoothCaretTextarea';
import { StudioHomeCard } from './StudioHomeCard';

export type CollabModeId =
  | 'duo-blind'
  | 'duo-claude'
  | 'duo-gemini'
  | 'roundtable-trio'
  | 'roundtable-blind'
  | 'free';

export interface ToolCallView {
  callId: string;
  toolName: string;
  inputSummary: string;
  outputSummary?: string;
  ok?: boolean;
  durationMs?: number;
  finished: boolean;
}

export interface LiveRunView {
  record: RunRecord;
  thinking: string;
  text: string;
  tools: ToolCallView[];
  approvals: Array<{ request: ApprovalRequest; decision?: ApprovalDecision }>;
  questions: Array<{ request: InteractiveQuestionRequest; resolution?: InteractiveQuestionResolution }>;
  artifacts: ArtifactItem[];
  handoffUpdated: boolean;
  liveStatus?: string;
  error?: string;
  queuePosition?: number;
}

// Isolated floating selection toolbar (Copy + Side-Ask).
// Keeps its own state so highlighting text NEVER re-renders TimelinePanel or collapses browser selection.
const SelectionSideAskTrigger = memo(function SelectionSideAskTrigger({
  containerRef,
  onAsk,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  onAsk: (target: SideAskTarget) => void;
}) {
  const [pill, setPill] = useState<{
    x: number;
    y: number;
    text: string;
    sourceProvider?: ProviderId;
    sourceRunId?: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const pillRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let timerId: number | null = null;
    const clearTimer = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const handleMouseDown = (e: MouseEvent) => {
      if (pillRef.current && e.target instanceof Node && pillRef.current.contains(e.target)) {
        return;
      }
      setPill((prev) => (prev ? null : prev));
      setCopied(false);
    };

    const handleMouseUp = (e: MouseEvent) => {
      if (pillRef.current && e.target instanceof Node && pillRef.current.contains(e.target)) {
        return;
      }
      clearTimer();
      timerId = window.setTimeout(() => {
        const container = containerRef.current;
        const sel = window.getSelection();
        if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
          setPill((prev) => (prev ? null : prev));
          return;
        }
        const text = sel.toString().trim();
        if (text.length < 2 || text.length > 6000) {
          setPill((prev) => (prev ? null : prev));
          return;
        }
        const anchorNode = sel.anchorNode;
        const focusNode = sel.focusNode;
        if (!anchorNode || !container.contains(anchorNode)) {
          setPill((prev) => (prev ? null : prev));
          return;
        }
        const anchorEl = anchorNode instanceof HTMLElement ? anchorNode : anchorNode.parentElement ?? null;
        const focusEl = focusNode instanceof HTMLElement ? focusNode : focusNode?.parentElement ?? null;
        const bubbleEl = (anchorEl?.closest('[data-side-ask-provider]') ??
          focusEl?.closest('[data-side-ask-provider]')) as HTMLElement | null;
        if (!bubbleEl) {
          setPill((prev) => (prev ? null : prev));
          return;
        }
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
          setPill((prev) => (prev ? null : prev));
          return;
        }
        const srcPid = bubbleEl.getAttribute('data-side-ask-provider') as ProviderId | null;
        const srcRunId = bubbleEl.getAttribute('data-side-ask-run-id') ?? undefined;
        setCopied(false);
        setPill({
          x: Math.max(96, Math.min(window.innerWidth - 96, rect.left + rect.width / 2)),
          y: Math.max(12, rect.top - 40),
          text,
          sourceProvider: srcPid ?? undefined,
          sourceRunId: srcRunId,
        });
      }, 15);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPill((prev) => (prev ? null : prev));
      }
    };

    const handleScroll = () => {
      setPill((prev) => (prev ? null : prev));
    };

    const container = containerRef.current;
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('mouseup', handleMouseUp);
    document.addEventListener('keydown', handleKeyDown);
    container?.addEventListener('scroll', handleScroll, { passive: true });

    return () => {
      clearTimer();
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('mouseup', handleMouseUp);
      document.removeEventListener('keydown', handleKeyDown);
      container?.removeEventListener('scroll', handleScroll);
    };
  }, [containerRef]);

  if (!pill) return null;

  return createPortal(
    <div
      ref={pillRef}
      style={{
        left: pill.x,
        top: pill.y,
        transform: 'translateX(-50%)',
      }}
      onMouseDown={(e) => {
        // Prevent clicking/hovering the floating pill from collapsing the active blue text selection
        e.preventDefault();
        e.stopPropagation();
      }}
      className="animate-prism-pop fixed z-[70] inline-flex items-center overflow-hidden rounded-full border border-[var(--accent)]/60 bg-[var(--bg-elevated)] text-[11px] font-semibold text-[var(--text-primary)] shadow-[0_10px_30px_-6px_rgba(0,0,0,0.65)] backdrop-blur-md"
    >
      <button
        type="button"
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const textToCopy = window.getSelection()?.toString() || pill.text;
          if (navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(textToCopy).catch(() => {
              document.execCommand('copy');
            });
          } else {
            document.execCommand('copy');
          }
          setCopied(true);
          window.setTimeout(() => {
            setCopied(false);
            setPill(null);
          }, 650);
        }}
        className="inline-flex items-center gap-1 px-2.5 py-1 text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
        <span>{copied ? '已复制' : '复制'}</span>
      </button>
      <span className="h-3.5 w-px bg-[var(--border-subtle)]" />
      <button
        type="button"
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onAsk({
            selectedText: pill.text,
            sourceProvider: pill.sourceProvider,
            sourceRunId: pill.sourceRunId,
          });
          setPill(null);
        }}
        className="inline-flex items-center gap-1 px-2.5 py-1 text-[var(--text-primary)] transition hover:bg-[var(--accent-solid)] hover:text-white"
      >
        <MessageCircleQuestion className="h-3.5 w-3.5" />
        <span>侧边问</span>
      </button>
    </div>,
    document.body,
  );
});

interface TimelinePanelProps {
  workspaceId: string;
  taskId?: string;
  taskTitle: string;
  workspaceName: string;
  userProfile?: UserProfile | null;
  researchNodePreview?: ResearchNode | null;
  onEditResearchNode?: () => void;
  runs: LiveRunView[];
  totalRunsCount: number;
  hasMoreRuns: boolean;
  loadingMoreRuns: boolean;
  provider: ProviderId;
  memberConfigs: Record<ProviderId, MemberConfig>;
  permission: PermissionTier;
  sessionStrategy: SessionStrategy;
  oneShotFresh?: boolean;
  requireHandoff: boolean;
  contextPack: ContextPack | null;
  providerHealth: ProviderHealth[];
  providerQuotas?: Record<ProviderId, ProviderQuota>;
  skills: SkillItem[];
  mcpServers: McpServerConfig[];
  theme: PrismThemeId;
  showMascots: boolean;
  showAura: boolean;
  smoothCaret: boolean;
  onChangeProvider: (p: ProviderId) => void;
  onUpdateMemberConfig: (p: ProviderId, patch: Partial<MemberConfig>) => void;
  onChangePermission: (p: PermissionTier) => void;
  onChangeSessionStrategy: (s: SessionStrategy) => void;
  onArmOneShotFresh?: () => void;
  onCancelOneShotFresh?: () => void;
  onToggleRequireHandoff: () => void;
  onToggleMcpServer: (server: McpServerConfig) => Promise<void>;
  onOpenMcpSettings: () => void;
  onSend: (
    message: string,
    targetProviders: ProviderId[],
    attachments?: AttachmentItem[],
    skillNames?: string[],
  ) => Promise<void>;
  onAbort: (runId: string) => Promise<void>;
  onPromoteQueuedRun?: (runId: string, interruptActive: boolean) => Promise<void>;
  onCancelQueuedRun?: (runId: string) => Promise<{ ok: boolean; userMessage?: string }>;
  onEditAndRewind: (
    runId: string,
    nextMessage: string,
    targetProviders: ProviderId[],
    attachments?: AttachmentItem[],
  ) => Promise<void>;
  onRetractFromRun: (runId: string) => Promise<void>;
  onDeleteSingleRun: (runId: string) => Promise<void>;
  onBranchFromRun: (runId: string, includeTargetRun: boolean) => Promise<void>;
  onRetryRun: (
    runId: string,
    originalMessage: string,
    targetProvider: ProviderId,
    attachments?: AttachmentItem[],
  ) => Promise<void>;
  onLoadEarlierRuns: () => Promise<void>;
  onParallelReview: () => Promise<void>;
  onOpenRoundtable: (draftTopic: string) => void;
  collabMode: CollabModeId;
  onChangeCollabMode: (mode: CollabModeId) => void;
  onStartBlindProposal: (
    prompt: string,
    attachments?: AttachmentItem[],
  ) => Promise<void>;
  onResolveApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
  onAnswerQuestion: (questionId: string, resolution: InteractiveQuestionResolution) => Promise<void>;
  activeGoal?: GoalSession | null;
  onStartGoal?: (params: {
    goalText: string;
    provider?: ProviderId;
    maxIterations?: number;
    verifyPeerProvider?: ProviderId;
    attachments?: AttachmentItem[];
  }) => Promise<void>;
  onPauseGoal?: (goalId: string) => Promise<void>;
  onResumeGoal?: (goalId: string, opts?: { addIterations?: number; note?: string }) => Promise<void>;
  onStopGoal?: (goalId: string) => Promise<void>;
  onOpenArtifact: (artifact: ArtifactItem) => void;
  onDropToArtifacts?: (paths: string[]) => Promise<void>;
  onOpenContext: () => void;
  eveningNudge?: MascotEveningNudge | null;
}

const PERMISSION_LABEL: Record<PermissionTier, string> = {
  'read-only': 'PLAN',
  guided: 'GUIDED',
  'full-auto': 'AUTO',
};

/** Shown under a dispatched run whose executor stopped to ask; confirming re-runs the same order without the self-check. */
const DispatchConfirmBar: React.FC<{ runId: string }> = ({ runId }) => {
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'dismissed'>('idle');
  const [error, setError] = useState<string | null>(null);
  if (state === 'dismissed') return null;
  const confirm = async () => {
    setState('sending');
    setError(null);
    try {
      await daemonApi.confirmDispatch(runId);
      setState('sent');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setState('idle');
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
      <span className="min-w-0 flex-1">这条派发被执行方判断为可能偏离你的意图或没有必要，它还没有做任何改动。看完下面的理由后决定是否继续。</span>
      {state === 'sent' ? (
        <span className="font-medium text-emerald-300">已确认，已重新派发</span>
      ) : (
        <>
          <button
            type="button"
            disabled={state === 'sending'}
            onClick={() => void confirm()}
            className="rounded-full border border-amber-400/50 bg-amber-500/20 px-2.5 py-0.5 font-medium hover:bg-amber-500/30 disabled:opacity-50"
          >
            {state === 'sending' ? '派发中…' : '确认执行'}
          </button>
          <button
            type="button"
            onClick={() => setState('dismissed')}
            className="rounded-full px-2 py-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
          >
            不用了
          </button>
        </>
      )}
      {error && <span className="w-full text-rose-300">{error}</span>}
    </div>
  );
};

function formatTime(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const isToday =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (isToday) return hhmm;
    if (d.getFullYear() === now.getFullYear()) {
      return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hhmm}`;
    }
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hhmm}`;
  } catch {
    return '';
  }
}

function formatFullTimestamp(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '';
  }
}

const ALL_ORDERED_PROVIDERS: ProviderId[] = ['claude-vps', 'gemini-local', 'codex-local'];

const MENTION_MENU_ITEMS: Array<{
  key: string;
  insert: string;
  label: string;
  desc: string;
  who: ProviderId | 'all';
}> = [
  { key: 'claude', insert: '@claude ', label: '@Claude', desc: 'VPS · 深度架构与编码', who: 'claude-vps' },
  { key: 'gemini', insert: '@gemini ', label: '@Gemini', desc: 'Antigravity · 全局视野与审阅', who: 'gemini-local' },
  { key: 'codex', insert: '@codex ', label: '@Codex', desc: '本地 · 重构与边界验证', who: 'codex-local' },
  {
    key: 'all',
    insert: '@claude @gemini @codex ',
    label: '@All (全员)',
    desc: '同时点名 Claude + Gemini + Codex 一起回复',
    who: 'all',
  },
];

/**
 * Parses ALL @claude / @gemini / @antigravity / @codex / @all mentions anywhere in the user message,
 * enabling multi-model group chat mentions like "@claude @gemini 对比一下这两个方案".
 */
function parseAllMentions(text: string): { targets: ProviderId[]; cleaned: string } {
  const found: ProviderId[] = [];
  const add = (p: ProviderId) => {
    if (!found.includes(p)) found.push(p);
  };

  const mentionRe = /(?:^|\s)@(claude|gemini|antigravity|agy|codex|all)\b/gi;
  for (const m of text.matchAll(mentionRe)) {
    const tag = m[1].toLowerCase();
    if (tag === 'all') {
      ALL_ORDERED_PROVIDERS.forEach(add);
    } else if (tag === 'claude') {
      add('claude-vps');
    } else if (tag === 'codex') {
      add('codex-local');
    } else {
      add('gemini-local');
    }
  }

  // Strip consecutive leading @mentions cleanly while keeping mid-sentence mentions intact
  const cleaned = text.replace(/^(?:@(?:claude|gemini|antigravity|agy|codex|all)\b[\s,:，：]*)+/i, '').trim();
  return { targets: found, cleaned: cleaned || text };
}

function parseSkillTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|\s)\/([a-zA-Z0-9\u4e00-\u9fa5_-]{2,48})\b/g)) {
    const name = m[1];
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

interface ComposerTrigger {
  kind: 'mention' | 'skill';
  start: number;
  end: number;
  query: string;
}

function detectComposerTrigger(text: string, cursorPos: number): ComposerTrigger | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  const match = before.match(/(?:^|\s)([@/])([^\s@/]*)$/);
  if (!match) return null;
  const symbol = match[1];
  const query = match[2];
  const start = safeCursor - query.length - 1;
  return {
    kind: symbol === '@' ? 'mention' : 'skill',
    start,
    end: safeCursor,
    query,
  };
}

const RunBubbleRow = memo(function RunBubbleRow({
  run,
  daemonBase,
  userProfile,
  hideUserBubble,
  mentionProvidersKey,
  onChangeProvider,
  onAbort,
  onResolveApproval,
  onSubmitAskUserBlock,
  onConnectorContinue,
  onLaunchGoalFromGrillMe,
  onOpenArtifact,
  onArtifactContextMenu,
  onPreviewImage,
  onEditAndRewind,
  onRetractToComposer,
  onDeleteSingleRun,
  onBranchFromRun,
  onRetryRun,
  pinnedNotes,
  floatingRightGutter,
  onOpenPinnedNote,
  onDeletePinnedNote,
}: {
  run: LiveRunView;
  daemonBase: string;
  userProfile?: UserProfile | null;
  hideUserBubble: boolean;
  mentionProvidersKey: string;
  onChangeProvider: (p: ProviderId) => void;
  onAbort: (runId: string) => Promise<void>;
  onResolveApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
  onSubmitAskUserBlock: (provider: ProviderId, resolution: InteractiveQuestionResolution) => Promise<void>;
  onConnectorContinue: (provider: ProviderId, connectorId: ConnectorId, connectorName: string) => Promise<void>;
  onLaunchGoalFromGrillMe?: (provider: ProviderId, conclusionText: string) => Promise<void>;
  onOpenArtifact: (artifact: ArtifactItem) => void;
  onArtifactContextMenu?: (e: React.MouseEvent, artifact: ArtifactItem) => void;
  onPreviewImage: (url: string, name: string) => void;
  onEditAndRewind: (
    runId: string,
    nextMessage: string,
    targetProviders: ProviderId[],
    attachments?: AttachmentItem[],
  ) => Promise<void>;
  onRetractToComposer: (
    runId: string,
    originalText: string,
    originalAttachments?: AttachmentItem[],
  ) => Promise<void>;
  onDeleteSingleRun: (runId: string) => Promise<void>;
  onBranchFromRun: (
    runId: string,
    includeTargetRun: boolean,
    prefillText?: string,
    prefillAttachments?: AttachmentItem[],
  ) => Promise<void>;
  onRetryRun: (
    runId: string,
    originalMessage: string,
    targetProvider: ProviderId,
    attachments?: AttachmentItem[],
  ) => Promise<void>;
  pinnedNotes?: SideAskNoteRecord[];
  floatingRightGutter?: boolean;
  onOpenPinnedNote?: (note: SideAskNoteRecord) => void;
  onDeletePinnedNote?: (noteId: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState('');
  const [busyAction, setBusyAction] = useState(false);
  const [copied, setCopied] = useState(false);
  const [dispatchExpanded, setDispatchExpanded] = useState(false);
  const bubbleBodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = bubbleBodyRef.current;
    if (!el || !pinnedNotes || pinnedNotes.length === 0 || !onOpenPinnedNote) return;
    if (run.record.status === 'running' || run.record.status === 'queued') return;
    return applyInlineNoteHighlights(el, pinnedNotes, onOpenPinnedNote);
  }, [pinnedNotes, run.text, run.record.status, onOpenPinnedNote]);

  const handleRichSubmitAskUser = useCallback(
    (res: InteractiveQuestionResolution) => onSubmitAskUserBlock(run.record.provider, res),
    [onSubmitAskUserBlock, run.record.provider],
  );
  const handleRichConnectorContinue = useCallback(
    (cid: ConnectorId, cname: string) => onConnectorContinue(run.record.provider, cid, cname),
    [onConnectorContinue, run.record.provider],
  );

  const member = GROUP_MEMBERS[run.record.provider];
  const mentionProviders = (
    mentionProvidersKey ? mentionProvidersKey.split(',') : [run.record.provider]
  ) as ProviderId[];
  const isRunning = run.record.status === 'running';
  const msg = run.record.userMessage;
  const parsedMsg = parseTimelineMessage(msg);
  const {
    dispatchInfo,
    systemBanner,
    userCollabBadge,
    displayUserText,
    systemPreview: peerQuestionPreview,
    systemBody: fullSystemPromptBody,
    expandLabel,
  } = parsedMsg;

  const submitInlineEdit = async () => {
    const clean = editDraft.trim();
    if (!clean || busyAction) return;
    setBusyAction(true);
    try {
      setEditing(false);
      await onEditAndRewind(run.record.id, clean, mentionProviders, run.record.attachments);
    } finally {
      setBusyAction(false);
    }
  };

  const handleCopyReply = async () => {
    const raw = run.text || run.record.finalText || '';
    const text = stripHandoffForDisplay(raw);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div data-turn-run-id={run.record.id} className="prism-turn-row space-y-4">
      {systemBanner ? (
        <div className="flex flex-col items-center gap-1.5 py-1">
          <div className="inline-flex flex-wrap items-center justify-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)]/90 px-3 py-1 text-[11px] text-[var(--text-secondary)]">
            <MessagesSquare className="h-3 w-3 shrink-0 text-[#9B72CB]" />
            <span>{systemBanner}</span>
            <span className="text-[var(--text-muted)]">→</span>
            <span className="font-mono font-medium" style={{ color: member.color }}>
              @{member.shortName}
            </span>
            {dispatchInfo?.confirmed && (
              <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.2 text-[10px] font-medium text-emerald-400">
                已确认
              </span>
            )}
            <span
              title={formatFullTimestamp(run.record.startedAt)}
              className="text-[10px] text-[var(--text-muted)]"
            >
              {formatTime(run.record.startedAt)}
            </span>
          </div>
          {fullSystemPromptBody && peerQuestionPreview && (
            <div className="flex max-w-2xl flex-col items-center">
              <button
                type="button"
                onClick={() => setDispatchExpanded((v) => !v)}
                className="max-w-xl truncate rounded-lg px-2 py-0.5 text-[11px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]"
                title={dispatchExpanded ? `收起${expandLabel}` : `点击查看完整${expandLabel}`}
              >
                {dispatchExpanded ? `▾ 收起${expandLabel}` : `▸ “${peerQuestionPreview}”`}
              </button>
              {dispatchExpanded && (
                <div className="mt-1.5 w-full max-h-96 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/80 px-3.5 py-2.5 text-left text-xs leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words">
                  {fullSystemPromptBody}
                </div>
              )}
            </div>
          )}
        </div>
      ) : hideUserBubble ? null : (
        <div className="group/user flex items-start justify-end gap-3">
          <div className={`flex min-w-0 flex-col items-end ${editing ? 'w-[84%]' : 'max-w-[82%]'}`}>
            <div className="mb-1 flex flex-wrap items-center justify-end gap-1.5 text-[11px] text-[var(--text-muted)]">
              <span title={formatFullTimestamp(run.record.startedAt)}>{formatTime(run.record.startedAt)}</span>
              {userCollabBadge && (
                <span className="inline-flex items-center gap-1 rounded-full border border-[#9B72CB]/35 bg-[#9B72CB]/14 px-2 py-0.2 text-[10px] font-medium text-[#C5A5F5]">
                  <EyeOff className="h-2.5 w-2.5 shrink-0" />
                  <span>{userCollabBadge}</span>
                </span>
              )}
              {mentionProviders.map((pid) => {
                const m = GROUP_MEMBERS[pid] ?? member;
                return (
                  <span
                    key={pid}
                    className="rounded px-1.5 py-0.2 font-mono text-[10px]"
                    style={{ background: m.bubbleTint, color: m.color }}
                  >
                    @{m.shortName}
                  </span>
                );
              })}
              <span className="font-medium text-[var(--text-secondary)]">
                {userProfile?.displayName?.trim() || '我'}
              </span>
            </div>

            {editing ? (
              <div className="w-full rounded-2xl rounded-tr-[4px] border border-[var(--accent)]/60 bg-[var(--bg-elevated)] p-3 shadow-lg">
                <textarea
                  autoFocus
                  rows={Math.min(8, Math.max(2, editDraft.split('\n').length + 1))}
                  value={editDraft}
                  onChange={(e) => setEditDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setEditing(false);
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                      e.preventDefault();
                      void submitInlineEdit();
                    }
                  }}
                  className="harness-chat-text w-full resize-none break-all bg-transparent leading-relaxed text-[var(--text-primary)] outline-none [overflow-wrap:anywhere]"
                />
                <div className="mt-2 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2 text-[11px]">
                  <span className="text-[10px] text-[var(--text-muted)]">
                    将撤回此轮及之后消息并重新发送（Ctrl+Enter）
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setEditing(false)}
                      className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={!editDraft.trim() || busyAction}
                      onClick={() => void submitInlineEdit()}
                      className="rounded-lg bg-[var(--accent-solid)] px-3 py-1 font-medium text-white hover:opacity-90 disabled:opacity-45"
                    >
                      保存并重发
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <>
                <div
                  className="harness-chat-text max-w-full rounded-2xl rounded-tr-[4px] border border-[#3186FF]/30 bg-gradient-to-br from-[#3186FF]/22 to-[#5B5CE6]/18 px-4 py-2.5 leading-relaxed text-[var(--text-primary)] shadow-[0_4px_16px_-6px_rgba(49,134,255,0.28)]"
                  style={{ boxShadow: 'var(--specular-top), 0 4px 16px -6px rgba(49,134,255,0.2)' }}
                >
                  {displayUserText && (
                    <div className="whitespace-pre-wrap break-all [overflow-wrap:anywhere]">{displayUserText}</div>
                  )}
                  {run.record.attachments && run.record.attachments.length > 0 && (() => {
                    const imgAtts = run.record.attachments.filter((a) => a.isImage);
                    const fileAtts = run.record.attachments.filter((a) => !a.isImage);
                    return (
                      <div className={displayUserText ? 'mt-2.5 space-y-2' : 'space-y-2'}>
                        {imgAtts.length > 0 && (
                          <div className="flex flex-wrap justify-center gap-2">
                            {imgAtts.map((att, idx) => {
                              const url = att.previewUrl
                                ? att.previewUrl.startsWith('http')
                                  ? att.previewUrl
                                  : `${daemonBase}${att.previewUrl}`
                                : `${daemonBase}/api/workspaces/${encodeURIComponent(run.record.workspaceId)}/attachments/${encodeURIComponent(att.id)}`;
                              return (
                                <button
                                  key={att.id || idx}
                                  type="button"
                                  onClick={() => onPreviewImage(url, att.name || `图片 ${idx + 1}`)}
                                  title={`点击查看大图 · ${att.name}`}
                                  className="group/img relative overflow-hidden rounded-xl border border-white/15 bg-black/30 transition hover:border-[#5CC6FC]/70"
                                >
                                  <img
                                    src={url}
                                    alt={att.name}
                                    loading="lazy"
                                    className="max-h-44 max-w-[220px] object-cover transition-transform duration-200 group-hover/img:scale-[1.03]"
                                  />
                                </button>
                              );
                            })}
                          </div>
                        )}
                        {fileAtts.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {fileAtts.map((att, idx) => (
                              <span
                                key={att.id || idx}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-black/20 px-2.5 py-1 text-[11px] text-[var(--text-primary)]"
                              >
                                <FileText className="h-3.5 w-3.5 text-[#5CC6FC]" />
                                <span className="max-w-[180px] truncate">{att.name}</span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
                {/* Claude Desktop-style hover actions for user message */}
                <div className="mt-1 flex items-center gap-1 opacity-0 transition-opacity group-hover/user:opacity-100">
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => {
                      setEditDraft(displayUserText);
                      setEditing(true);
                    }}
                    title="撤回此轮并修改重发"
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Pencil className="h-3 w-3" />
                    <span>编辑重发</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={async () => {
                      setBusyAction(true);
                      try {
                        await onBranchFromRun(run.record.id, false, displayUserText, run.record.attachments);
                      } finally {
                        setBusyAction(false);
                      }
                    }}
                    title="保留此轮之前的对话并开启新分支，把这句话填回输入框修改"
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[#5CC6FC]"
                  >
                    <GitBranch className="h-3 w-3" />
                    <span>从此分支</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={async () => {
                      setBusyAction(true);
                      try {
                        await onRetractToComposer(run.record.id, displayUserText, run.record.attachments);
                      } finally {
                        setBusyAction(false);
                      }
                    }}
                    title="撤回此轮及之后消息，并把原话放回输入框"
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition hover:bg-rose-500/12 hover:text-rose-400"
                  >
                    <Undo2 className="h-3 w-3" />
                    <span>撤回</span>
                  </button>
                </div>
              </>
            )}
          </div>
          <AgentAvatar who="user" size={36} className="mt-0.5 shrink-0" userProfile={userProfile} />
        </div>
      )}

      <div className="group/ai flex items-start gap-2 sm:gap-3">
        <button
          type="button"
          onClick={() => onChangeProvider(run.record.provider)}
          title={`点击切换到 @${member.shortName} 对话`}
          className="mt-0.5 hidden transition-transform hover:scale-105 sm:block"
        >
          <AgentAvatar who={run.record.provider} size={36} />
        </button>

        <div className="min-w-0 max-w-full flex-1 sm:max-w-[92%]">
          <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] sm:gap-2">
            <button
              type="button"
              onClick={() => onChangeProvider(run.record.provider)}
              className="inline-flex items-center gap-1.5"
            >
              <span className="sm:hidden">
                <AgentAvatar who={run.record.provider} size={20} />
              </span>
              <span className="font-semibold" style={{ color: member.color }}>
                {member.name}
              </span>
            </button>
            {(run.record.model || run.record.effort) && (
              <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                {[run.record.model, run.record.effort?.toUpperCase()].filter(Boolean).join(' · ')}
              </span>
            )}
            <span className="font-mono text-[10px] text-[var(--text-muted)]">
              {PERMISSION_LABEL[run.record.permission]}
            </span>
            {(run.record.finishedAt || run.record.startedAt) && (
              <span
                title={
                  run.record.finishedAt && run.record.startedAt
                    ? `开始于 ${formatFullTimestamp(run.record.startedAt)} · 完成于 ${formatFullTimestamp(run.record.finishedAt)}`
                    : formatFullTimestamp(run.record.finishedAt || run.record.startedAt)
                }
                className="font-mono text-[10px] text-[var(--text-muted)]"
              >
                {formatTime(run.record.finishedAt || run.record.startedAt)}
              </span>
            )}
            {run.handoffUpdated && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.2 text-[10px] font-medium text-emerald-400">
                <CheckCircle2 className="h-3 w-3" />
                Handoff
              </span>
            )}
            {(run.record.inputTokens || run.record.outputTokens || run.record.cachedTokens) && (() => {
              const inTok = run.record.inputTokens ?? 0;
              const outTok = run.record.outputTokens ?? 0;
              const cachedTok = run.record.cachedTokens ?? 0;
              const totalPrompt =
                run.record.provider === 'claude-vps'
                  ? inTok + cachedTok
                  : Math.max(inTok, cachedTok);
              const hitPct =
                cachedTok > 0 && totalPrompt > 0
                  ? Math.min(100, Math.round((cachedTok / totalPrompt) * 100))
                  : 0;
              return (
                <span
                  className="inline-flex items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]"
                  title={`输入 ${totalPrompt} tokens（其中缓存命中 ${cachedTok}） / 输出 ${outTok} tokens`}
                >
                  <span>
                    {totalPrompt >= 1000 ? `${(totalPrompt / 1000).toFixed(1)}k` : totalPrompt}↑/{outTok}↓
                  </span>
                  {hitPct > 0 && (
                    <span className="rounded-full bg-emerald-500/14 px-1.5 py-0.2 font-semibold text-emerald-400">
                      ⚡ {hitPct}% 缓存
                    </span>
                  )}
                </span>
              );
            })()}
            {isRunning && (
              <button
                type="button"
                onClick={() => void onAbort(run.record.id)}
                className="inline-flex items-center gap-1 rounded-full border border-rose-500/35 bg-rose-500/15 px-2 py-0.2 text-[10px] font-medium text-rose-400 hover:bg-rose-500/25"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
                停止
              </button>
            )}
          </div>

          <div
            className="min-w-0 max-w-full space-y-3 overflow-hidden rounded-2xl rounded-tl-[4px] border px-4 py-3.5 backdrop-blur-md"
            style={{
              background: `linear-gradient(165deg, ${member.bubbleTint}, var(--bg-card) 48%)`,
              borderColor: member.bubbleBorder,
              boxShadow: 'var(--specular-top), 0 8px 26px -14px rgba(0, 0, 0, 0.45)',
            }}
          >
            {/* Dynamic Live Thinking & Working Rail (Auto-expands while running with live timer) */}
            <LiveWorkProcess
              thinking={run.thinking}
              tools={run.tools}
              questions={run.questions}
              liveStatus={run.liveStatus}
              isRunning={isRunning}
              startedAt={run.record.startedAt}
              finishedAt={run.record.finishedAt}
              accentColor={member.color}
            />

            {/* peer_dispatch: the executing model judged the order off-intent / unnecessary and asked first */}
            {dispatchNeedsConfirmation(run.record) && <DispatchConfirmBar runId={run.record.id} />}

            {/* Guided Approval & Compute Routing Confirmation Cards */}
            {run.approvals.length > 0 && (
              <div className="space-y-2">
                {run.approvals.map(({ request, decision }) =>
                  request.toolName === 'compute_run' && request.payload?.kind === 'compute-routing' ? (
                    <ComputeRoutingApprovalCard
                      key={request.approvalId}
                      request={request}
                      decision={decision}
                      onResolve={onResolveApproval}
                    />
                  ) : (
                    <div
                      key={request.approvalId}
                      className={`rounded-xl border text-xs ${
                        decision
                          ? 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 px-3 py-2'
                          : 'border-amber-400/50 bg-amber-500/12 p-3'
                      }`}
                    >
                      <div className={`flex justify-between gap-3 ${decision ? 'items-center' : 'items-start'}`}>
                        <div className={`flex min-w-0 flex-1 gap-2 ${decision ? 'items-center' : 'items-start'}`}>
                          <Terminal className={`h-3.5 w-3.5 shrink-0 text-amber-400 ${decision ? '' : 'mt-0.5 h-4 w-4'}`} />
                          {decision ? (
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              <span className="shrink-0 font-semibold text-[var(--text-secondary)]">
                                {request.toolName}
                              </span>
                              <span
                                title={request.summary}
                                className="min-w-0 truncate font-mono text-[11px] text-[var(--text-muted)]"
                              >
                                {request.summary}
                              </span>
                            </div>
                          ) : (
                            <div className="min-w-0 flex-1">
                              <div className="font-semibold text-[var(--text-primary)]">
                                本地沙箱审批 · {request.toolName}
                              </div>
                              <div className="mt-1 break-all font-mono text-[11px] text-[var(--text-secondary)]">
                                {request.summary}
                              </div>
                            </div>
                          )}
                        </div>
                        {decision ? (
                          <span className="shrink-0 whitespace-nowrap rounded-full border border-[var(--border-subtle)] px-2.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                            {decision === 'deny' ? '已拒绝' : decision === 'allow-run' ? '本轮放行' : '已允许'}
                          </span>
                        ) : (
                          <div className="flex shrink-0 gap-1.5">
                            <button
                              type="button"
                              onClick={() => void onResolveApproval(request.approvalId, 'allow-once')}
                              className="whitespace-nowrap rounded-lg bg-[#3186FF] px-2.5 py-1 font-medium text-white hover:bg-[#2563EB]"
                            >
                              允许本次
                            </button>
                            <button
                              type="button"
                              onClick={() => void onResolveApproval(request.approvalId, 'allow-run')}
                              className="whitespace-nowrap rounded-lg bg-[#9B72CB] px-2.5 py-1 font-medium text-white hover:bg-[#8259B5]"
                            >
                              本轮放行
                            </button>
                            <button
                              type="button"
                              onClick={() => void onResolveApproval(request.approvalId, 'deny')}
                              className="whitespace-nowrap rounded-lg border border-[var(--border-strong)] px-2.5 py-1 text-[var(--text-secondary)] hover:text-rose-400"
                            >
                              拒绝
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  ),
                )}
              </div>
            )}

            {/* Bubble Text Content (Markdown + KaTeX + Mermaid + Inline Images + Interactive Widgets) */}
            {run.text ? (
              <div
                ref={bubbleBodyRef}
                data-side-ask-provider={run.record.provider}
                data-side-ask-run-id={run.record.id}
              >
                <RichMarkdown
                  content={run.text}
                  workspaceId={run.record.workspaceId}
                  suppressAskUserBlocks
                  onSubmitAskUser={handleRichSubmitAskUser}
                  onConnectorContinue={handleRichConnectorContinue}
                />
              </div>
            ) : null}

            {/* /grill-me Ready -> One-Click Launch Goal Mode */}
            {!isRunning && onLaunchGoalFromGrillMe && run.text.includes('[[GRILL_ME_READY]]') && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2.5 text-xs">
                <div className="flex items-center gap-2 text-emerald-300">
                  <Target className="h-4 w-4 shrink-0" />
                  <span className="font-medium">方案拷问已收口，可以直接交由 Goal 模式自动执行与验证</span>
                </div>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={async () => {
                    setBusyAction(true);
                    try {
                      const cleanGoal = stripHandoffForDisplay(run.text)
                        .replace(/\[\[GRILL_ME_READY\]\]/g, '')
                        .trim();
                      await onLaunchGoalFromGrillMe(
                        run.record.provider,
                        `严格按以下已定稿的方案落地实现，并完成真实运行/测试验证：\n\n${cleanGoal.slice(0, 3500)}`,
                      );
                    } finally {
                      setBusyAction(false);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500 px-3 py-1 text-[11px] font-semibold text-slate-950 transition hover:brightness-110 disabled:opacity-50"
                >
                  <Target className="h-3.5 w-3.5" />
                  <span>启动 Goal 自动推进</span>
                </button>
              </div>
            )}

            {/* Error */}
            {(run.error || run.record.errorMessage) && (
              <div className="flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <pre className="whitespace-pre-wrap font-mono text-[11px]">
                  {run.error || run.record.errorMessage}
                </pre>
              </div>
            )}

            {/* Artifact Preview Chips */}
            {run.artifacts.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {run.artifacts.map((art) => (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => onOpenArtifact(art)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onArtifactContextMenu?.(e, art);
                    }}
                    title={`${art.localPath}\n左键预览 · 右键：复制文件（可直接粘贴） / 默认打开 / 打开所在文件夹`}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-canvas)]/70 px-3 py-1 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                  >
                    <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>预览 {art.title}</span>
                  </button>
                ))}
              </div>
            )}

            {/* Compact inline Pinned Side-Ask Tips when viewport is narrow / right panel is open */}
            {!floatingRightGutter &&
              pinnedNotes &&
              pinnedNotes.length > 0 &&
              onOpenPinnedNote &&
              onDeletePinnedNote && (
                <SideAskMarginTips
                  notes={pinnedNotes}
                  floatingRightGutter={false}
                  onOpenNote={onOpenPinnedNote}
                  onDeleteNote={onDeletePinnedNote}
                />
              )}
          </div>

          {/* Claude Desktop-style hover action bar under assistant reply */}
          {!isRunning && (
            <div className="mt-1 flex items-center gap-1 opacity-0 transition-opacity group-hover/ai:opacity-100">
              {Boolean(run.text || run.record.finalText) && (
                <button
                  type="button"
                  onClick={() => void handleCopyReply()}
                  title="复制回复全文"
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                  <span>{copied ? '已复制' : '复制'}</span>
                </button>
              )}
              {!systemBanner && (
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={async () => {
                    setBusyAction(true);
                    try {
                      await onRetryRun(run.record.id, displayUserText, run.record.provider, run.record.attachments);
                    } finally {
                      setBusyAction(false);
                    }
                  }}
                  title="撤回此回复并重新生成"
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>重试</span>
                </button>
              )}
              <button
                type="button"
                disabled={busyAction}
                onClick={async () => {
                  setBusyAction(true);
                  try {
                    await onBranchFromRun(run.record.id, true);
                  } finally {
                    setBusyAction(false);
                  }
                }}
                title="保留截至此条回复的全部对话，创建一个独立新分支对话"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[#5CC6FC]"
              >
                <GitBranch className="h-3 w-3" />
                <span>从此开启分支</span>
              </button>
              <button
                type="button"
                disabled={busyAction}
                onClick={async () => {
                  setBusyAction(true);
                  try {
                    await onDeleteSingleRun(run.record.id);
                  } finally {
                    setBusyAction(false);
                  }
                }}
                title="仅删除此条记录（适合清理中断空气泡，不影响后续对话）"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition hover:bg-rose-500/12 hover:text-rose-400"
              >
                <Trash2 className="h-3 w-3" />
                <span>删除此条</span>
              </button>
            </div>
          )}
        </div>

        {/* Wide-viewport floating right-margin comment cards (Google Docs / Feishu style, zero overlap) */}
        {floatingRightGutter &&
          pinnedNotes &&
          pinnedNotes.length > 0 &&
          onOpenPinnedNote &&
          onDeletePinnedNote && (
            <SideAskMarginTips
              notes={pinnedNotes}
              floatingRightGutter
              onOpenNote={onOpenPinnedNote}
              onDeleteNote={onDeletePinnedNote}
            />
          )}
      </div>
    </div>
  );
});

const COMPOSER_HEIGHT_STORAGE_KEY = 'myharness.composerHeight';
const COMPOSER_MIN_HEIGHT = 68;
const COMPOSER_AUTO_MAX_HEIGHT = 280;
const COMPOSER_MAX_HEIGHT = 520;
const FRESH_HINT_DISMISS_STORAGE_KEY = 'myharness.freshHintDismissed';
const COMPOSER_DRAFTS_STORAGE_KEY = 'myharness.composerDrafts';
const MAX_SAVED_COMPOSER_DRAFTS = 80;

type FreshDismissStage = 'soft' | 'high';

function readComposerDraftsMap(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeComposerDraftsMap(map: Record<string, string>): void {
  try {
    const entries = Object.entries(map).filter(([, v]) => v.length > 0);
    const trimmed = entries.length > MAX_SAVED_COMPOSER_DRAFTS
      ? entries.slice(entries.length - MAX_SAVED_COMPOSER_DRAFTS)
      : entries;
    window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    // ignore storage quota errors
  }
}

function readFreshDismissMap(): Record<string, FreshDismissStage> {
  try {
    const raw = window.localStorage.getItem(FRESH_HINT_DISMISS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, FreshDismissStage>) : {};
  } catch {
    return {};
  }
}

function writeFreshDismissMap(map: Record<string, FreshDismissStage>): void {
  try {
    window.localStorage.setItem(FRESH_HINT_DISMISS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function readSavedComposerHeight(): number | null {
  try {
    const raw = window.localStorage.getItem(COMPOSER_HEIGHT_STORAGE_KEY);
    if (!raw) return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    return Math.max(COMPOSER_MIN_HEIGHT, Math.min(COMPOSER_MAX_HEIGHT, Math.round(n)));
  } catch {
    return null;
  }
}

export const TimelinePanel: React.FC<TimelinePanelProps> = ({
  workspaceId,
  taskId = '',
  taskTitle,
  workspaceName,
  userProfile,
  researchNodePreview,
  onEditResearchNode,
  runs,
  totalRunsCount,
  hasMoreRuns,
  loadingMoreRuns,
  provider,
  memberConfigs,
  permission,
  sessionStrategy,
  oneShotFresh = false,
  requireHandoff,
  contextPack,
  providerHealth,
  providerQuotas,
  skills,
  mcpServers,
  theme,
  showMascots,
  showAura,
  smoothCaret,
  onChangeProvider,
  onUpdateMemberConfig,
  onChangePermission,
  onChangeSessionStrategy,
  onArmOneShotFresh,
  onCancelOneShotFresh,
  onToggleRequireHandoff,
  onToggleMcpServer,
  onOpenMcpSettings,
  onSend,
  onAbort,
  onPromoteQueuedRun,
  onCancelQueuedRun,
  onEditAndRewind,
  onRetractFromRun,
  onDeleteSingleRun,
  onBranchFromRun,
  onRetryRun,
  onLoadEarlierRuns,
  onParallelReview,
  onOpenRoundtable,
  collabMode,
  onChangeCollabMode,
  onStartBlindProposal,
  onResolveApproval,
  onAnswerQuestion,
  activeGoal,
  onStartGoal,
  onPauseGoal,
  onResumeGoal,
  onStopGoal,
  onOpenArtifact,
  onDropToArtifacts,
  onOpenContext,
  eveningNudge,
}) => {
  const draftKey = `${workspaceId}:${taskId || (researchNodePreview?.id ? `node:${researchNodePreview.id}` : 'new')}`;
  const draftTextMapRef = useRef<Record<string, string> | null>(null);
  if (draftTextMapRef.current === null) {
    draftTextMapRef.current = readComposerDraftsMap();
  }
  const draftAttachmentsMapRef = useRef<Map<string, Array<AttachmentItem & { thumbUrl?: string }>>>(new Map());
  const activeDraftKeyRef = useRef<string>(draftKey);

  const [input, setInput] = useState<string>(() => draftTextMapRef.current?.[draftKey] ?? '');
  const [cursorPos, setCursorPos] = useState(0);
  const [triggerIndex, setTriggerIndex] = useState(0);
  const [dismissedTriggerPos, setDismissedTriggerPos] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [attachments, setAttachments] = useState<Array<AttachmentItem & { thumbUrl?: string }>>([]);
  const latestInputRef = useRef(input);
  const latestAttachmentsRef = useRef(attachments);
  latestInputRef.current = input;
  latestAttachmentsRef.current = attachments;

  // Persist current conversation's draft text (debounced so typing never triggers sync localStorage I/O per keystroke)
  useEffect(() => {
    const key = activeDraftKeyRef.current;
    const map = draftTextMapRef.current ?? {};
    if (input.length > 0) {
      map[key] = input;
    } else {
      delete map[key];
    }
    draftTextMapRef.current = map;
    const timer = window.setTimeout(() => {
      writeComposerDraftsMap(map);
    }, 350);
    return () => {
      window.clearTimeout(timer);
    };
  }, [input]);

  // Ensure pending draft edits are flushed on unmount
  useEffect(() => {
    return () => {
      if (draftTextMapRef.current) {
        writeComposerDraftsMap(draftTextMapRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const key = activeDraftKeyRef.current;
    if (attachments.length > 0) {
      draftAttachmentsMapRef.current.set(key, attachments);
    } else {
      draftAttachmentsMapRef.current.delete(key);
    }
  }, [attachments]);

  // Swap draft text & attachments seamlessly when switching conversations or projects
  useLayoutEffect(() => {
    const prevKey = activeDraftKeyRef.current;
    if (prevKey === draftKey) return;

    // Flush latest draft for the conversation we are leaving
    const map = draftTextMapRef.current ?? {};
    if (latestInputRef.current.length > 0) {
      map[prevKey] = latestInputRef.current;
    } else {
      delete map[prevKey];
    }
    draftTextMapRef.current = map;
    writeComposerDraftsMap(map);

    if (latestAttachmentsRef.current.length > 0) {
      draftAttachmentsMapRef.current.set(prevKey, latestAttachmentsRef.current);
    } else {
      draftAttachmentsMapRef.current.delete(prevKey);
    }

    // Activate & restore the draft for the conversation we are entering
    activeDraftKeyRef.current = draftKey;
    const restoredText = map[draftKey] ?? '';
    const restoredAtts = draftAttachmentsMapRef.current.get(draftKey) ?? [];
    latestInputRef.current = restoredText;
    latestAttachmentsRef.current = restoredAtts;
    setInput(restoredText);
    setCursorPos(restoredText.length);
    setAttachments(restoredAtts);
    setDismissedTriggerPos(null);
    setUploadError(null);
  }, [draftKey]);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [vialOpen, setVialOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [roleMenuOpen, setRoleMenuOpen] = useState(false);
  const [goalArmed, setGoalArmed] = useState(false);
  const [goalConfigOpen, setGoalConfigOpen] = useState(false);
  const [goalMaxIterations, setGoalMaxIterations] = useState<number>(8);
  const [goalVerifyPeer, setGoalVerifyPeer] = useState<ProviderId | ''>('');
  const [goalStepsExpanded, setGoalStepsExpanded] = useState(false);
  const [dismissedGoalId, setDismissedGoalId] = useState<string | null>(null);

  // Ephemeral Side-Ask micro-thread target & persisted pinned margin notes
  const [sideAskTarget, setSideAskTarget] = useState<SideAskTarget | null>(null);
  const [pinnedNotes, setPinnedNotes] = useState<SideAskNoteRecord[]>([]);
  const [floatingRightGutter, setFloatingRightGutter] = useState(false);
  const pinnedNotesByRunId = useMemo(() => groupNotesByRunId(pinnedNotes), [pinnedNotes]);
  const [daemonBase, setDaemonBase] = useState('http://127.0.0.1:47821');
  const [lightboxImg, setLightboxImg] = useState<{ url: string; name: string } | null>(null);
  const { isCompact: isCompactViewport, isShortLandscape } = useCompactViewport();
  const [artifactMenu, setArtifactMenu] = useState<ArtifactMenuState | null>(null);
  const [artifactToast, setArtifactToast] = useState<string | null>(null);
  const [composerHeight, setComposerHeight] = useState<number | null>(() => readSavedComposerHeight());
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [resizingComposer, setResizingComposer] = useState(false);
  const [freshDismissMap, setFreshDismissMap] = useState<Record<string, FreshDismissStage>>(() =>
    readFreshDismissMap(),
  );
  const [connectors, setConnectors] = useState<ConnectorStatusItem[]>([]);
  const enabledMcpCount = mcpServers.filter((m) => m.enabled).length;
  const enabledConnectorCount = connectors.filter((c) => c.connected && c.enabled).length;
  const totalEnabledExtensions = enabledMcpCount + enabledConnectorCount;

  const refreshConnectors = useCallback(async () => {
    try {
      const res = await daemonApi.listConnectors();
      setConnectors(res.connectors);
    } catch {
      // ignore offline daemon
    }
  }, []);

  useEffect(() => {
    void refreshConnectors();
    const onChanged = () => {
      void refreshConnectors();
    };
    window.addEventListener(CONNECTORS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CONNECTORS_CHANGED_EVENT, onChanged);
  }, [refreshConnectors]);

  useEffect(() => {
    if (mcpOpen) {
      void refreshConnectors();
    }
  }, [mcpOpen, refreshConnectors]);

  const handleToggleConnector = useCallback(async (item: ConnectorStatusItem) => {
    try {
      const res = await daemonApi.setConnectorEnabled(item.id, !item.enabled);
      setConnectors(res.connectors);
      emitConnectorsChanged();
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void getDaemonUrl().then(setDaemonBase);
  }, []);

  // Load persisted pinned side-ask notes for the active conversation (rendered strictly lazily on visibleRuns)
  useEffect(() => {
    if (!taskId) {
      setPinnedNotes([]);
      return;
    }
    let active = true;
    void daemonApi
      .listSideAskNotes(taskId)
      .then((res) => {
        if (active) setPinnedNotes(res.notes);
      })
      .catch(() => {
        if (active) setPinnedNotes([]);
      });
    return () => {
      active = false;
    };
  }, [taskId]);

  // Measure actual chat viewport width so right-margin comment cards auto-fold into inline pills when squeezed
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      setFloatingRightGutter(el.clientWidth >= 960);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleOpenPinnedNote = useCallback((note: SideAskNoteRecord) => {
    setSideAskTarget({
      selectedText: note.selectedText,
      sourceProvider: note.sourceProvider,
      sourceRunId: note.runId,
      note,
    });
  }, []);

  const handleNoteSaved = useCallback((saved: SideAskNoteRecord) => {
    setPinnedNotes((prev) => {
      const idx = prev.findIndex((n) => n.id === saved.id);
      if (idx === -1) return [...prev, saved];
      const next = [...prev];
      next[idx] = saved;
      return next;
    });
  }, []);

  const handleDeletePinnedNote = useCallback(async (noteId: string) => {
    setPinnedNotes((prev) => prev.filter((n) => n.id !== noteId));
    setSideAskTarget((cur) => (cur?.note?.id === noteId ? null : cur));
    try {
      await daemonApi.deleteSideAskNote(noteId);
    } catch {
      // ignore delete error if already gone
    }
  }, []);

  const handlePreviewImage = useCallback((url: string, name: string) => {
    setLightboxImg({ url, name });
  }, []);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const dragDepthRef = useRef(0);
  const prevScrollHeightRef = useRef<number | null>(null);
  const lastTailRunIdRef = useRef<string | null>(null);

  const handleResetComposerHeight = useCallback(() => {
    setComposerExpanded(false);
    setComposerHeight(null);
    try {
      window.localStorage.removeItem(COMPOSER_HEIGHT_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  }, []);

  const handleComposerResizeStart = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const taEl = composerBoxRef.current?.querySelector('textarea');
      const startHeight = taEl?.offsetHeight ?? composerHeight ?? 84;
      const startY = e.clientY;
      const maxAllowed = Math.min(
        COMPOSER_MAX_HEIGHT,
        Math.max(240, Math.floor(window.innerHeight * 0.6)),
      );
      let latestHeight = Math.max(COMPOSER_MIN_HEIGHT, Math.min(maxAllowed, startHeight));

      setComposerExpanded(false);
      setResizingComposer(true);
      document.body.style.cursor = 'ns-resize';
      document.body.style.userSelect = 'none';

      const onMouseMove = (moveEvent: MouseEvent) => {
        const delta = startY - moveEvent.clientY;
        latestHeight = Math.max(
          COMPOSER_MIN_HEIGHT,
          Math.min(maxAllowed, Math.round(startHeight + delta)),
        );
        setComposerHeight(latestHeight);
      };

      const onMouseUp = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        setResizingComposer(false);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        try {
          window.localStorage.setItem(COMPOSER_HEIGHT_STORAGE_KEY, String(latestHeight));
        } catch {
          // ignore storage errors
        }
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [composerHeight],
  );

  const effectiveComposerHeight = composerExpanded
    ? Math.max(280, Math.min(480, Math.floor((typeof window !== 'undefined' ? window.innerHeight : 800) * 0.42)))
    : composerHeight;

  const runningRuns = runs.filter((r) => r.record.status === 'running');
  const isStreaming = runningRuns.length > 0;
  const isSelectedProviderBusy = runningRuns.some((r) => r.record.provider === provider);

  const visibleRuns = useMemo(
    () => runs.filter((r) => r.record.status !== 'queued'),
    [runs],
  );

  const queuedRuns = useMemo(
    () =>
      runs
        .filter((r) => r.record.status === 'queued')
        .slice()
        .sort((a, b) => (a.queuePosition ?? 999) - (b.queuePosition ?? 999)),
    [runs],
  );

  // Optimistic instant dismiss sets so submitted/skipped sheets vanish in 0ms and never linger or allow re-clicking
  const [submittedLiveQuestionIds, setSubmittedLiveQuestionIds] = useState<Set<string>>(() => new Set());
  const [dismissedFallbackRunIds, setDismissedFallbackRunIds] = useState<Set<string>>(() => {
    try {
      const raw = window.sessionStorage.getItem('theteam.dismissedAskUserRuns');
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
    } catch {
      return new Set();
    }
  });

  const markFallbackRunDismissed = useCallback((runId: string) => {
    setDismissedFallbackRunIds((prev) => {
      if (prev.has(runId)) return prev;
      const next = new Set(prev);
      next.add(runId);
      try {
        window.sessionStorage.setItem('theteam.dismissedAskUserRuns', JSON.stringify(Array.from(next).slice(-120)));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  // Active mid-turn hot questions (Antigravity-style floating prompt sheet docked right above the composer)
  const pendingLiveQuestions = useMemo(() => {
    const items: Array<{ run: LiveRunView; request: InteractiveQuestionRequest }> = [];
    for (const r of runs) {
      if (r.record.status !== 'running') continue;
      for (const q of r.questions) {
        if (!q.resolution && !submittedLiveQuestionIds.has(q.request.questionId)) {
          items.push({ run: r, request: q.request });
        }
      }
    }
    return items;
  }, [runs, submittedLiveQuestionIds]);

  // Hoist any unanswered fallback ```ask-user block ONLY from the very latest completed turn
  // (historical / already-answered turns never re-open or stay clickable!)
  const pendingFallbackQuestion = useMemo(() => {
    if (pendingLiveQuestions.length > 0 || isStreaming) return null;
    const lastRun = visibleRuns[visibleRuns.length - 1];
    if (!lastRun || lastRun.record.status !== 'completed') return null;
    if (dismissedFallbackRunIds.has(lastRun.record.id)) return null;
    const parsed = extractAskUserFromMarkdown(lastRun.text || lastRun.record.finalText || '');
    if (!parsed) return null;
    return { run: lastRun, payload: parsed };
  }, [pendingLiveQuestions.length, isStreaming, visibleRuns, dismissedFallbackRunIds]);

  // Compute each provider's TRUE independent single-step context window occupancy (never mixing providers
  // and never miscounting multi-step cumulative tool-call billing totals as window occupancy).
  const perProviderContextTokens = useMemo(() => {
    const map: Partial<Record<ProviderId, number>> = {};
    for (let i = runs.length - 1; i >= 0; i--) {
      const r = runs[i];
      const rec = r.record;
      if (map[rec.provider] !== undefined) continue;
      if (rec.contextTokens && rec.contextTokens > 0) {
        map[rec.provider] = rec.contextTokens;
        continue;
      }
      // Fallback for legacy pre-contextTokens rows: only use raw sum if it wasn't inflated by multi-step tool billing
      const inTok = rec.inputTokens ?? 0;
      const cachedTok = rec.cachedTokens ?? 0;
      const rawTotal = rec.provider === 'claude-vps' ? inTok + cachedTok : Math.max(inTok, cachedTok);
      if (rawTotal > 0 && rawTotal <= 220_000) {
        map[rec.provider] = rawTotal;
      }
    }
    return map;
  }, [runs]);

  const activeContextSpec = getProviderContextSpec(provider);
  const activeProviderContextTokens = perProviderContextTokens[provider] ?? 0;
  const contextTokens = Math.max(contextPack?.totalEstimatedTokens ?? 0, activeProviderContextTokens);
  const contextPct = Math.min(100, Math.round((contextTokens / activeContextSpec.windowTokens) * 100));
  const overSoftFreshThreshold = activeProviderContextTokens >= activeContextSpec.softFreshTokens;
  const overHighFreshThreshold = activeProviderContextTokens > 0 && contextPct >= 70;
  const freshHintKey = `${workspaceId}:${taskId || 'draft'}:${provider}`;
  const dismissedStage = freshDismissMap[freshHintKey];

  // Auto-clear saved dismissal ONLY when context truly drops well below the soft threshold (after a real Fresh reset)
  useEffect(() => {
    const resetCutoff = Math.round(activeContextSpec.softFreshTokens * 0.7);
    if (dismissedStage && activeProviderContextTokens > 0 && activeProviderContextTokens < resetCutoff) {
      setFreshDismissMap((prev) => {
        if (!prev[freshHintKey]) return prev;
        const next = { ...prev };
        delete next[freshHintKey];
        writeFreshDismissMap(next);
        return next;
      });
    }
  }, [dismissedStage, activeProviderContextTokens, activeContextSpec.softFreshTokens, freshHintKey]);

  const mascotFreshHint: MascotFreshHint | null = useMemo(
    () =>
      !oneShotFresh &&
      sessionStrategy === 'resume' &&
      ((overHighFreshThreshold && dismissedStage !== 'high') ||
        (overSoftFreshThreshold && !overHighFreshThreshold && !dismissedStage))
        ? {
            provider,
            tokens: activeProviderContextTokens,
            pct: contextPct,
            high: overHighFreshThreshold,
          }
        : null,
    [
      oneShotFresh,
      sessionStrategy,
      overHighFreshThreshold,
      overSoftFreshThreshold,
      dismissedStage,
      provider,
      activeProviderContextTokens,
      contextPct,
    ],
  );

  const handleArtifactContextMenu = useCallback((e: React.MouseEvent, art: ArtifactItem) => {
    setArtifactMenu({ x: e.clientX, y: e.clientY, artifact: art });
  }, []);

  const handleOpenRoundtableWithDraft = useCallback(() => {
    onOpenRoundtable(latestInputRef.current);
  }, [onOpenRoundtable]);

  const handleAcceptFreshHint = useCallback(() => {
    onArmOneShotFresh?.();
  }, [onArmOneShotFresh]);

  const handleComposerCursorChange = useCallback((pos: number) => {
    setCursorPos((prev) => (prev === pos ? prev : pos));
  }, []);

  const handleDismissFreshHint = useCallback(() => {
    const stage: FreshDismissStage = overHighFreshThreshold ? 'high' : 'soft';
    setFreshDismissMap((prev) => {
      const next = { ...prev, [freshHintKey]: stage };
      writeFreshDismissMap(next);
      return next;
    });
  }, [freshHintKey, overHighFreshThreshold]);

  const activeMember = GROUP_MEMBERS[provider];
  const activeConfig = memberConfigs[provider];
  const remainingEarlierCount = Math.max(0, totalRunsCount - runs.length);

  // Merge consecutive multi-@ broadcast runs (same user message, distinct providers, within 8s)
  // so the timeline renders ONE single right-side user bubble with all @mentions above the replies.
  const runBubbleMeta = useMemo(() => {
    const meta = visibleRuns.map((r) => ({
      hideUserBubble: false,
      mentionProvidersKey: r.record.provider as string,
    }));
    let i = 0;
    while (i < visibleRuns.length) {
      const head = visibleRuns[i].record;
      if (parseTimelineMessage(head.userMessage).isSystemTurn) {
        i += 1;
        continue;
      }
      const headMs = Date.parse(head.startedAt);
      const groupProviders: ProviderId[] = [head.provider];
      const seenProviders = new Set<ProviderId>([head.provider]);
      let j = i + 1;
      while (j < visibleRuns.length) {
        const next = visibleRuns[j].record;
        const nextMs = Date.parse(next.startedAt);
        const sameTimeWindow =
          Number.isFinite(headMs) && Number.isFinite(nextMs) && Math.abs(nextMs - headMs) <= 15_000;
        if (
          next.userMessage === head.userMessage &&
          sameTimeWindow &&
          !seenProviders.has(next.provider)
        ) {
          seenProviders.add(next.provider);
          groupProviders.push(next.provider);
          meta[j].hideUserBubble = true;
          j += 1;
        } else {
          break;
        }
      }
      meta[i].mentionProvidersKey = groupProviders.join(',');
      i = j;
    }
    return meta;
  }, [visibleRuns]);

  const toComposerAttachments = useCallback(
    (atts?: AttachmentItem[]) =>
      (atts ?? []).map((att) => ({
        ...att,
        thumbUrl: att.isImage
          ? att.previewUrl
            ? att.previewUrl.startsWith('http')
              ? att.previewUrl
              : `${daemonBase}${att.previewUrl}`
            : undefined
          : undefined,
      })),
    [daemonBase],
  );

  const handleRetractToComposer = useCallback(
    async (runId: string, originalText: string, originalAttachments?: AttachmentItem[]) => {
      await onRetractFromRun(runId);
      setInput(originalText);
      setCursorPos(originalText.length);
      if (originalAttachments && originalAttachments.length > 0) {
        setAttachments(toComposerAttachments(originalAttachments));
      }
    },
    [onRetractFromRun, toComposerAttachments],
  );

  const handleBranchAction = useCallback(
    async (
      runId: string,
      includeTargetRun: boolean,
      prefillText?: string,
      prefillAttachments?: AttachmentItem[],
    ) => {
      await onBranchFromRun(runId, includeTargetRun);
      if (prefillText) {
        setInput(prefillText);
        setCursorPos(prefillText.length);
      }
      if (prefillAttachments && prefillAttachments.length > 0) {
        setAttachments(toComposerAttachments(prefillAttachments));
      }
    },
    [onBranchFromRun, toComposerAttachments],
  );

  // Eternally-stable ref-backed callbacks for memoized RunBubbleRow so NEITHER typing NOR live streaming
  // on another bubble can ever trigger re-renders or KaTeX re-parses on historical chat messages.
  const rowCallbacksRef = useRef({
    onChangeProvider,
    onAbort,
    onResolveApproval,
    onSend,
    onStartGoal,
    onOpenArtifact,
    onEditAndRewind,
    onRetractToComposer: handleRetractToComposer,
    onDeleteSingleRun,
    onBranchFromRun: handleBranchAction,
    onRetryRun,
    goalMaxIterations,
    goalVerifyPeer,
  });
  rowCallbacksRef.current = {
    onChangeProvider,
    onAbort,
    onResolveApproval,
    onSend,
    onStartGoal,
    onOpenArtifact,
    onEditAndRewind,
    onRetractToComposer: handleRetractToComposer,
    onDeleteSingleRun,
    onBranchFromRun: handleBranchAction,
    onRetryRun,
    goalMaxIterations,
    goalVerifyPeer,
  };

  const stableOnChangeProvider = useCallback((p: ProviderId) => {
    rowCallbacksRef.current.onChangeProvider(p);
  }, []);
  const stableOnAbort = useCallback((runId: string) => rowCallbacksRef.current.onAbort(runId), []);
  const stableOnResolveApproval = useCallback(
    (approvalId: string, decision: ApprovalDecision) =>
      rowCallbacksRef.current.onResolveApproval(approvalId, decision),
    [],
  );
  const stableOnOpenArtifact = useCallback((art: ArtifactItem) => {
    rowCallbacksRef.current.onOpenArtifact(art);
  }, []);
  const stableOnEditAndRewind = useCallback(
    (runId: string, nextMessage: string, targetProviders: ProviderId[], atts?: AttachmentItem[]) =>
      rowCallbacksRef.current.onEditAndRewind(runId, nextMessage, targetProviders, atts),
    [],
  );
  const stableOnRetractToComposer = useCallback(
    (runId: string, originalText: string, originalAttachments?: AttachmentItem[]) =>
      rowCallbacksRef.current.onRetractToComposer(runId, originalText, originalAttachments),
    [],
  );
  const stableOnDeleteSingleRun = useCallback(
    (runId: string) => rowCallbacksRef.current.onDeleteSingleRun(runId),
    [],
  );
  const stableOnBranchFromRun = useCallback(
    (runId: string, includeTargetRun: boolean, prefillText?: string, prefillAttachments?: AttachmentItem[]) =>
      rowCallbacksRef.current.onBranchFromRun(runId, includeTargetRun, prefillText, prefillAttachments),
    [],
  );
  const stableOnRetryRun = useCallback(
    (runId: string, originalMessage: string, targetProvider: ProviderId, atts?: AttachmentItem[]) =>
      rowCallbacksRef.current.onRetryRun(runId, originalMessage, targetProvider, atts),
    [],
  );

  const handleSubmitAskUserBlock = useCallback(
    async (targetProvider: ProviderId, res: InteractiveQuestionResolution) => {
      await rowCallbacksRef.current.onSend(formatSilentAskUserReplyText(res), [targetProvider]);
    },
    [],
  );

  const handleConnectorContinue = useCallback(
    async (targetProvider: ProviderId, _connectorId: ConnectorId, connectorName: string) => {
      await rowCallbacksRef.current.onSend(
        `我已完成 ${connectorName} 官方连接器授权并启用，请继续刚才的任务。`,
        [targetProvider],
      );
    },
    [],
  );

  const hasStartGoal = Boolean(onStartGoal);
  const handleLaunchGoalFromGrillMe = useMemo(
    () =>
      hasStartGoal
        ? async (targetProvider: ProviderId, conclusionText: string) => {
            const cur = rowCallbacksRef.current;
            if (!cur.onStartGoal) return;
            await cur.onStartGoal({
              goalText: conclusionText,
              provider: targetProvider,
              maxIterations: cur.goalMaxIterations,
              verifyPeerProvider:
                cur.goalVerifyPeer && cur.goalVerifyPeer !== targetProvider ? cur.goalVerifyPeer : undefined,
            });
          }
        : undefined,
    [hasStartGoal],
  );

  const triggerLoadEarlier = useCallback(async () => {
    if (!hasMoreRuns || loadingMoreRuns) return;
    if (scrollContainerRef.current) {
      prevScrollHeightRef.current = scrollContainerRef.current.scrollHeight;
    }
    await onLoadEarlierRuns();
  }, [hasMoreRuns, loadingMoreRuns, onLoadEarlierRuns]);

  // Preserve exact scroll position when prepending earlier history turns (zero jump!)
  useLayoutEffect(() => {
    if (prevScrollHeightRef.current !== null && scrollContainerRef.current) {
      const el = scrollContainerRef.current;
      const delta = el.scrollHeight - prevScrollHeightRef.current;
      if (delta > 0) {
        el.scrollTop += delta;
      }
      prevScrollHeightRef.current = null;
    }
  }, [runs.length]);

  // Auto-load older messages when user scrolls near the top sentinel
  useEffect(() => {
    const sentinel = topSentinelRef.current;
    const root = scrollContainerRef.current;
    if (!sentinel || !root || !hasMoreRuns) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          void triggerLoadEarlier();
        }
      },
      { root, rootMargin: '120px 0px 0px 0px', threshold: 0.05 },
    );
    io.observe(sentinel);
    return () => io.disconnect();
  }, [hasMoreRuns, triggerLoadEarlier]);

  const readFileAsBase64 = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error(`读取文件失败: ${file.name}`));
      reader.readAsDataURL(file);
    });

  const attachBrowserFiles = useCallback(
    async (fileList: File[] | FileList) => {
      const files = Array.from(fileList);
      if (files.length === 0 || !workspaceId) return;
      setUploadingFiles(true);
      setUploadError(null);
      try {
        const daemonBase = await getDaemonUrl();
        const uploaded: Array<AttachmentItem & { thumbUrl?: string }> = [];
        for (const f of files) {
          const dataBase64 = await readFileAsBase64(f);
          const { attachment } = await daemonApi.uploadAttachment(workspaceId, {
            name: f.name || (f.type.startsWith('image/') ? `screenshot-${Date.now()}.png` : 'file'),
            mimeType: f.type || undefined,
            dataBase64,
          });
          uploaded.push({
            ...attachment,
            thumbUrl: attachment.previewUrl ? `${daemonBase}${attachment.previewUrl}` : undefined,
          });
        }
        setAttachments((prev) => [...prev, ...uploaded]);
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : String(err));
      } finally {
        setUploadingFiles(false);
      }
    },
    [workspaceId],
  );

  const attachLocalPaths = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0 || !workspaceId) return;
      setUploadingFiles(true);
      setUploadError(null);
      try {
        const daemonBase = await getDaemonUrl();
        const uploaded: Array<AttachmentItem & { thumbUrl?: string }> = [];
        const droppedFolders: string[] = [];
        const failedNames: string[] = [];
        for (const p of paths) {
          try {
            const { attachment } = await daemonApi.uploadAttachment(workspaceId, { sourcePath: p });
            uploaded.push({
              ...attachment,
              thumbUrl: attachment.previewUrl ? `${daemonBase}${attachment.previewUrl}` : undefined,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes('IS_DIRECTORY')) {
              droppedFolders.push(p);
            } else {
              failedNames.push(`${p.split(/[\\/]/).pop() || p}: ${msg}`);
            }
          }
        }
        if (uploaded.length > 0) {
          setAttachments((prev) => [...prev, ...uploaded]);
        }
        if (droppedFolders.length > 0) {
          const joined = droppedFolders.join(' ');
          setInput((prev) => (prev.trim() ? `${prev.trimEnd()} ${joined}` : joined));
        }
        if (failedNames.length > 0) {
          setUploadError(failedNames.join('；'));
        }
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : String(err));
      } finally {
        setUploadingFiles(false);
      }
    },
    [workspaceId],
  );

  // Tauri native OS file drag-and-drop listener (Windows Explorer -> WebView2)
  // Uses global `@tauri-apps/api/event` listen (target: Any) so it works across all Tauri 2.x builds,
  // and routes drops landing on the right-side Artifacts pane directly into Artifacts preview.
  useEffect(() => {
    const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
    if (!win.__TAURI_INTERNALS__) return;
    const unlisteners: Array<() => void> = [];
    let cancelled = false;

    const isInsideArtifactsDropZone = (pos?: { x?: number; y?: number }): boolean => {
      if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return false;
      const zone = document.querySelector('[data-drop-zone="artifacts"]');
      if (!zone) return false;
      const rect = zone.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      // Tauri 2 reports physical pixels on Windows; check both logical & physical coords safely
      const hitCss = (cx: number, cy: number) =>
        cx >= rect.left && cx <= rect.right && cy >= rect.top && cy <= rect.bottom;
      return hitCss(pos.x / dpr, pos.y / dpr) || hitCss(pos.x, pos.y);
    };

    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      if (cancelled) return;
      try {
        const reg = async <T,>(eventName: string, handler: (payload: T) => void) => {
          const fn = await listen<T>(eventName, (ev) => handler(ev.payload));
          if (cancelled) {
            fn();
          } else {
            unlisteners.push(fn);
          }
        };

        await reg<{ paths?: string[]; position?: { x: number; y: number } }>(
          'tauri://drag-enter',
          () => setDragActive(true),
        );
        await reg<{ position?: { x: number; y: number } }>('tauri://drag-over', () =>
          setDragActive(true),
        );
        await reg('tauri://drag-leave', () => setDragActive(false));
        await reg<{ paths?: string[]; position?: { x: number; y: number } }>(
          'tauri://drag-drop',
          (payload) => {
            setDragActive(false);
            const paths = Array.isArray(payload?.paths) ? payload.paths : [];
            if (paths.length === 0) return;
            if (onDropToArtifacts && isInsideArtifactsDropZone(payload?.position)) {
              void onDropToArtifacts(paths);
            } else {
              void attachLocalPaths(paths);
            }
          },
        );
      } catch (err) {
        console.warn('Tauri drag-drop listener init failed:', err);
      }
    });

    return () => {
      cancelled = true;
      for (const fn of unlisteners.splice(0)) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    };
  }, [attachLocalPaths, onDropToArtifacts]);

  const tailRun = runs[runs.length - 1];
  const tailRunId = tailRun?.record.id ?? null;
  const tailContentLen = (tailRun?.text.length ?? 0) + (tailRun?.thinking.length ?? 0) + (tailRun?.tools.length ?? 0);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const isNewTail = tailRunId !== lastTailRunIdRef.current;
    lastTailRunIdRef.current = tailRunId;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (isNewTail || distFromBottom < 200) {
      bottomRef.current?.scrollIntoView({ behavior: isNewTail ? 'auto' : 'smooth', block: 'end' });
    }
  }, [tailRunId, tailContentLen]);

  const activeTrigger = useMemo(() => {
    const t = detectComposerTrigger(input, cursorPos);
    if (!t) return null;
    if (dismissedTriggerPos === t.start) return null;
    return t;
  }, [input, cursorPos, dismissedTriggerPos]);

  const mentionCandidates = useMemo(() => {
    if (activeTrigger?.kind !== 'mention') return [];
    const q = activeTrigger.query.toLowerCase();
    return MENTION_MENU_ITEMS.filter(
      (item) =>
        !q ||
        item.key.includes(q) ||
        item.label.toLowerCase().includes(q) ||
        item.desc.toLowerCase().includes(q),
    );
  }, [activeTrigger]);

  const skillCandidates = useMemo(() => {
    if (activeTrigger?.kind !== 'skill') return [];
    const q = activeTrigger.query.toLowerCase();
    const builtins: SkillItem[] = [
      {
        id: 'builtin:grill-me',
        name: 'grill-me',
        description: '交互式深度拷问方案：逐分支出选择题帮你把需求和架构边界拍板定稿',
        source: 'myharness',
        filePath: '',
        enabled: true,
        editable: false,
      },
      {
        id: 'builtin:goal',
        name: 'goal',
        description: '启动 Goal 长程自主模式：自动多轮推进、0 Token 等算力、真实验证直到全部达成',
        source: 'myharness',
        filePath: '',
        enabled: true,
        editable: false,
      },
    ];
    const combined = [
      ...builtins.filter(
        (b) => !q || b.name.includes(q) || b.description.toLowerCase().includes(q),
      ),
      ...skills
        .filter((s) => s.enabled && s.name.toLowerCase() !== 'grill-me' && s.name.toLowerCase() !== 'goal')
        .filter(
          (s) =>
            !q ||
            s.name.toLowerCase().includes(q) ||
            s.description.toLowerCase().includes(q),
        ),
    ];
    return combined.slice(0, 12);
  }, [activeTrigger, skills]);

  const activeMenuCount =
    activeTrigger?.kind === 'mention'
      ? mentionCandidates.length
      : activeTrigger?.kind === 'skill'
        ? skillCandidates.length
        : 0;

  useEffect(() => {
    setTriggerIndex(0);
  }, [activeTrigger?.kind, activeTrigger?.query, activeTrigger?.start]);

  const applyTriggerInsertion = useCallback(
    (insertText: string) => {
      if (!activeTrigger) return;
      const before = input.slice(0, activeTrigger.start);
      const after = input.slice(activeTrigger.end);
      const next = `${before}${insertText}${after}`;
      const nextPos = before.length + insertText.length;
      setInput(next);
      setCursorPos(nextPos);
      setDismissedTriggerPos(null);
    },
    [activeTrigger, input],
  );

  const inlineMentionTargets = useMemo(() => parseAllMentions(input).targets, [input]);

  const handleSubmit = async () => {
    const raw = input.trim();
    if ((!raw && attachments.length === 0) || sending) return;
    const effectiveRaw = raw || '请分析我附上的文件/截图';
    const { targets, cleaned } = parseAllMentions(effectiveRaw);
    const chosenProviders = targets.length > 0 ? targets : [provider];
    const skillNames = parseSkillTokens(effectiveRaw);
    if (chosenProviders.length === 1 && chosenProviders[0] !== provider) {
      onChangeProvider(chosenProviders[0]);
    }
    const pendingAtts = attachments.map(({ thumbUrl: _omit, ...rest }) => rest);
    const submittedKey = activeDraftKeyRef.current;
    if (draftTextMapRef.current) {
      delete draftTextMapRef.current[submittedKey];
      writeComposerDraftsMap(draftTextMapRef.current);
    }
    draftAttachmentsMapRef.current.delete(submittedKey);
    latestInputRef.current = '';
    latestAttachmentsRef.current = [];
    setSending(true);
    setInput('');
    setCursorPos(0);
    setAttachments([]);
    setUploadError(null);
    try {
      const isSlashGoal = /^\s*\/goal(?:\s+|$)/i.test(cleaned);
      const goalPromptText = isSlashGoal ? cleaned.replace(/^\s*\/goal\s*/i, '').trim() : cleaned;
      if ((goalArmed || isSlashGoal) && onStartGoal && goalPromptText) {
        const chosenProvider = chosenProviders[0] ?? provider;
        setGoalArmed(false);
        setGoalConfigOpen(false);
        await onStartGoal({
          goalText: goalPromptText,
          provider: chosenProvider,
          maxIterations: goalMaxIterations,
          verifyPeerProvider:
            goalVerifyPeer && goalVerifyPeer !== chosenProvider ? goalVerifyPeer : undefined,
          attachments: pendingAtts.length > 0 ? pendingAtts : undefined,
        });
      } else {
        const isBlindSend =
          targets.length === 0 && (collabMode === 'duo-blind' || collabMode === 'roundtable-blind');
        if (isBlindSend) {
          await onStartBlindProposal(cleaned, pendingAtts.length > 0 ? pendingAtts : undefined);
        } else {
          await onSend(
            cleaned,
            chosenProviders,
            pendingAtts.length > 0 ? pendingAtts : undefined,
            skillNames.length > 0 ? skillNames : undefined,
          );
        }
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="prism-ambient-stage relative flex h-full flex-col overflow-hidden"
      onDragEnter={(e) => {
        e.preventDefault();
        dragDepthRef.current += 1;
        setDragActive(true);
      }}
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragActive(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setDragActive(false);
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          void attachBrowserFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Drag & Drop Optical Overlay */}
      {dragActive && (
        <div className="pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-[var(--accent)] bg-[var(--bg-popover)]/85 backdrop-blur-md animate-prism-pop">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)] shadow-[0_0_24px_rgba(92,198,252,0.35)]">
            <Upload className="h-6 w-6" />
          </div>
          <div className="text-sm font-semibold text-[var(--text-primary)]">
            松开鼠标，立即附加文件或截图到本轮对话
          </div>
          <div className="mt-1 text-xs text-[var(--text-secondary)]">
            支持拖入任意本地文件或截图（拖入文件夹将自动填入路径；拖至右侧 Artifacts 面板可直接预览）
          </div>
        </div>
      )}

      {/* Hidden File Picker for Bottom-Left + Button */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            void attachBrowserFiles(e.target.files);
          }
          e.target.value = '';
        }}
      />

      {/* Live Low-Res Upscaled Fluid Aurora Canvas (pauses at 0fps when hidden) */}
      <AmbientAuraCanvas theme={theme} isBusy={isStreaming} enabled={showAura} />

      {/* WeChat-Style Multi-Model Group Chat Stream (Dynamically Paginated for Low Memory) */}
      <div className="relative z-10 min-h-0 flex-1 overflow-hidden">
        {!isCompactViewport && visibleRuns.length > 0 && (
          <ConversationTurnRail
            taskKey={draftKey}
            visibleRuns={visibleRuns}
            runBubbleMeta={runBubbleMeta}
            scrollContainerRef={scrollContainerRef}
            pinnedNotes={pinnedNotes}
            onOpenPinnedNote={handleOpenPinnedNote}
            hasMoreRuns={hasMoreRuns}
            loadingMoreRuns={loadingMoreRuns}
            remainingEarlierCount={remainingEarlierCount}
            onLoadEarlierRuns={triggerLoadEarlier}
          />
        )}
        <div
          ref={scrollContainerRef}
          className="h-full overflow-y-auto overflow-x-hidden px-2.5 py-4 sm:py-6 sm:pl-9 sm:pr-5 lg:pl-11 lg:pr-8 xl:px-12"
        >
          <div className="mx-auto w-full max-w-[78rem] space-y-5">
          {runs.length === 0 ? (
            researchNodePreview ? (
              <div className="prism-card mx-auto mt-6 max-w-4xl rounded-2xl p-5">
                <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <GitBranch className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                      <h2 className="truncate text-base font-semibold text-[var(--text-primary)]">
                        {researchNodePreview.title}
                      </h2>
                    </div>
                    <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                      节点卡片预览 · 浏览不会产生空对话，直接在下方发消息即可自动为此节点建立对话
                    </p>
                  </div>
                  {onEditResearchNode && (
                    <button
                      type="button"
                      onClick={onEditResearchNode}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)]/70 px-2.5 py-1 text-xs text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                    >
                      <Pencil className="h-3 w-3" />
                      <span>编辑卡片</span>
                    </button>
                  )}
                </div>

                {researchNodePreview.status === 'rejected' && researchNodePreview.rejectReason && (
                  <div className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200/90">
                    <div className="font-semibold text-amber-300">已淘汰墓碑</div>
                    <div className="mt-1 leading-relaxed">{researchNodePreview.rejectReason}</div>
                    {researchNodePreview.reconsiderWhen && (
                      <div className="mt-1 text-[11px] text-amber-200/75">
                        重审条件：{researchNodePreview.reconsiderWhen}
                      </div>
                    )}
                  </div>
                )}

                <div className="mt-4">
                  {researchNodePreview.cardMd?.trim() || researchNodePreview.publishedCardMd?.trim() ? (
                    <RichMarkdown
                      content={researchNodePreview.cardMd?.trim() || researchNodePreview.publishedCardMd}
                    />
                  ) : (
                    <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-4 py-5 text-center text-xs text-[var(--text-muted)]">
                      该节点暂未填写卡片内容，可点击右上角「编辑卡片」补充结论，或直接在下方开始对话。
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <StudioHomeCard
                workspaceId={workspaceId}
                taskTitle={taskTitle}
                workspaceName={workspaceName}
                activeProvider={provider}
                totalRunsCount={totalRunsCount}
                contextTokens={contextTokens}
                providerHealth={providerHealth}
                providerQuotas={providerQuotas}
                onOpenRoundtable={handleOpenRoundtableWithDraft}
                onParallelReview={() => void onParallelReview()}
                onOpenContext={onOpenContext}
              />
            )
          ) : (
            <>
              {/* Lazy-Load Older Messages Top Sentinel */}
              {hasMoreRuns && (
                <div ref={topSentinelRef} className="flex justify-center pb-2">
                  <button
                    type="button"
                    disabled={loadingMoreRuns}
                    onClick={() => void triggerLoadEarlier()}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-card)]/90 px-3.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] shadow-sm transition hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-60"
                  >
                    {loadingMoreRuns ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                        <span>正在加载更早的对话...</span>
                      </>
                    ) : (
                      <>
                        <History className="h-3.5 w-3.5 text-[var(--accent)]" />
                        <span>
                          加载更早的对话{remainingEarlierCount > 0 ? `（还有 ${remainingEarlierCount} 轮未加载）` : ''}
                        </span>
                      </>
                    )}
                  </button>
                </div>
              )}

              {visibleRuns.map((run, idx) => (
                <RunBubbleRow
                  key={run.record.id}
                  run={run}
                  daemonBase={daemonBase}
                  userProfile={userProfile}
                  hideUserBubble={runBubbleMeta[idx]?.hideUserBubble ?? false}
                  mentionProvidersKey={runBubbleMeta[idx]?.mentionProvidersKey ?? run.record.provider}
                  onChangeProvider={stableOnChangeProvider}
                  onAbort={stableOnAbort}
                  onResolveApproval={stableOnResolveApproval}
                  onSubmitAskUserBlock={handleSubmitAskUserBlock}
                  onConnectorContinue={handleConnectorContinue}
                  onLaunchGoalFromGrillMe={handleLaunchGoalFromGrillMe}
                  onOpenArtifact={stableOnOpenArtifact}
                  onArtifactContextMenu={handleArtifactContextMenu}
                  onPreviewImage={handlePreviewImage}
                  onEditAndRewind={stableOnEditAndRewind}
                  onRetractToComposer={stableOnRetractToComposer}
                  onDeleteSingleRun={stableOnDeleteSingleRun}
                  onBranchFromRun={stableOnBranchFromRun}
                  onRetryRun={stableOnRetryRun}
                  pinnedNotes={pinnedNotesByRunId.get(run.record.id)}
                  floatingRightGutter={floatingRightGutter}
                  onOpenPinnedNote={handleOpenPinnedNote}
                  onDeletePinnedNote={handleDeletePinnedNote}
                />
              ))}
            </>
          )}
          <div ref={bottomRef} />
          </div>
        </div>
      </div>

      {/* Floating Group-Chat Prism Composer */}
      <div
        className={`relative z-20 px-2.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-5 lg:px-8 xl:px-10 ${
          isShortLandscape ? 'pt-1' : 'pt-2 sm:pb-4'
        }`}
      >
        <div className="relative mx-auto w-full max-w-[78rem]">
          {/* Dual Sitting Pixel Mascots (hidden on compact portrait & landscape phones to avoid covering chat) */}
          {!isCompactViewport && (
            <div>
              <PixelMascots
                visible={showMascots}
                isBusy={isStreaming}
                onStartRoundtable={handleOpenRoundtableWithDraft}
                freshHint={mascotFreshHint}
                onAcceptFreshHint={handleAcceptFreshHint}
                onDismissFreshHint={handleDismissFreshHint}
                eveningNudge={eveningNudge}
              />
            </div>
          )}

          {/* Popovers */}
          <ModelPickerPopover
            open={pickerOpen}
            onClose={() => setPickerOpen(false)}
            provider={provider}
            modelOverride={activeConfig.model}
            effort={activeConfig.effort}
            permission={permission}
            providerHealth={providerHealth}
            onSelectProvider={onChangeProvider}
            onChangeModelOverride={(m) => onUpdateMemberConfig(provider, { model: m })}
            onChangeEffort={(eff) => onUpdateMemberConfig(provider, { effort: eff })}
            onChangePermission={onChangePermission}
          />
          <ContextVialPopover
            open={vialOpen}
            onClose={() => setVialOpen(false)}
            contextPack={contextPack}
            livePromptTokens={activeProviderContextTokens}
            perProviderContextTokens={perProviderContextTokens}
            activeProvider={provider}
            providerHealth={providerHealth}
            isBusy={isStreaming}
            onOpenInspector={onOpenContext}
          />

          {/* Unified 2-Level Collaboration Mode Selector (双核协作 / 圆桌会议 / 自由协作) */}
          {roleMenuOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setRoleMenuOpen(false)} />
              <div className="prism-popover animate-prism-pop absolute bottom-full left-36 z-40 mb-2 w-[340px] space-y-2.5 rounded-2xl p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                    <Users className="h-3.5 w-3.5 text-[#5CC6FC]" />
                    协作模式（切换后正常发送生效）
                  </span>
                </div>

                {/* Group 1: 双核协作 (Claude x Gemini, no Codex) */}
                <div className="space-y-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/6 p-2">
                  <div className="flex items-center justify-between px-1 text-[11px] font-semibold text-emerald-300">
                    <span>双核协作 · Claude × Gemini</span>
                    <span className="font-mono text-[9px] text-emerald-400/80">不含 Codex</span>
                  </div>
                  <div className="grid grid-cols-3 gap-1">
                    {(
                      [
                        { id: 'duo-blind' as CollabModeId, label: '盲出融合', tip: '双方背靠背独立出方案 → Claude 自动汇总融合' },
                        { id: 'duo-claude' as CollabModeId, label: 'Claude 主导', tip: 'Claude 总管直接干活，拿不准时盲问 Gemini' },
                        { id: 'duo-gemini' as CollabModeId, label: 'Gemini 主导', tip: 'Gemini 军师先出思路与文案，需要落地再交 Claude' },
                      ] as const
                    ).map((sub) => {
                      const active = collabMode === sub.id;
                      return (
                        <button
                          key={sub.id}
                          type="button"
                          title={sub.tip}
                          onClick={() => {
                            onChangeCollabMode(sub.id);
                            setRoleMenuOpen(false);
                          }}
                          className={`rounded-lg border px-2 py-1.5 text-center text-[11px] font-medium transition ${
                            active
                              ? 'border-emerald-400 bg-emerald-500/20 text-[var(--text-primary)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {sub.label}
                        </button>
                      );
                    })}
                  </div>
                  <div className="px-1 text-[10px] leading-relaxed text-[var(--text-muted)]">
                    {collabMode === 'duo-blind'
                      ? '发送后 Claude & Gemini 彼此隔离独立作答，完成后自动由 Claude 对比融合成最终方案。'
                      : collabMode === 'duo-gemini'
                        ? '发给 Gemini 先出独立视角、交互与文案；需要修改代码与验证时切回 Claude。'
                        : '发给 Claude 总管直接统筹并实证完工，大方案时按需盲问 Gemini 军师。'}
                  </div>
                </div>

                {/* Group 2: 圆桌会议 (铁三角 · 含 Codex) */}
                <div className="space-y-1.5 rounded-xl border border-[#9B72CB]/30 bg-[#9B72CB]/8 p-2">
                  <div className="flex items-center justify-between px-1 text-[11px] font-semibold text-[#C4A6EC]">
                    <span>圆桌会议 · 铁三角</span>
                    <span className="font-mono text-[9px] text-[#C4A6EC]/80">含 Codex</span>
                  </div>
                  <div className="grid grid-cols-3 gap-1">
                    {(
                      [
                        { id: 'roundtable-trio' as CollabModeId, label: '铁三角分工', tip: 'Claude 总管 + Gemini 军师 + Codex 大将与两级终审' },
                        { id: 'roundtable-blind' as CollabModeId, label: '三方盲出', tip: '三家背靠背盲出方案 → Claude 自动汇总融合' },
                      ] as const
                    ).map((sub) => {
                      const active = collabMode === sub.id;
                      return (
                        <button
                          key={sub.id}
                          type="button"
                          title={sub.tip}
                          onClick={() => {
                            onChangeCollabMode(sub.id);
                            setRoleMenuOpen(false);
                          }}
                          className={`rounded-lg border px-2 py-1.5 text-center text-[11px] font-medium transition ${
                            active
                              ? 'border-[#9B72CB] bg-[#9B72CB]/25 text-[var(--text-primary)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {sub.label}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      title="打开多轮交叉辩论圆桌弹窗（2~3 轮互怼 + 主持终局收敛）"
                      onClick={() => {
                        setRoleMenuOpen(false);
                        onOpenRoundtable(input);
                      }}
                      className="inline-flex items-center justify-center gap-1 rounded-lg border border-dashed border-[#9B72CB]/50 bg-[var(--bg-canvas)]/45 px-2 py-1.5 text-[11px] font-medium text-[#C4A6EC] transition hover:bg-[#9B72CB]/20"
                    >
                      <MessagesSquare className="h-3 w-3" />
                      多轮辩论…
                    </button>
                  </div>
                </div>

                {/* Group 3: 自由协作 */}
                <button
                  type="button"
                  onClick={() => {
                    onChangeCollabMode('free');
                    setRoleMenuOpen(false);
                  }}
                  className={`flex w-full items-center justify-between rounded-xl border px-3 py-2 text-left transition ${
                    collabMode === 'free'
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  <div>
                    <div className="font-medium text-[var(--text-primary)]">自由协作（关闭预设分工）</div>
                    <div className="text-[10px] text-[var(--text-muted)]">不注入角色协议，完全按你 @ 指定模型对话</div>
                  </div>
                  {collabMode === 'free' && <Check className="h-3.5 w-3.5 text-[var(--accent)]" />}
                </button>
              </div>
            </>
          )}

          {/* Quick On-Demand MCP & Official Connectors Toggle Popover */}
          {mcpOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setMcpOpen(false)} />
              <div className="prism-popover animate-prism-pop absolute bottom-full left-40 z-40 mb-2 w-80 rounded-2xl p-3 text-xs">
                <div className="mb-2 flex items-center justify-between">
                  <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                    <Plug className="h-3.5 w-3.5 text-[#5CC6FC]" />
                    <span>连接器与 MCP 按需开关</span>
                  </div>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                    已启用 {totalEnabledExtensions}/{connectors.length + mcpServers.length}
                  </span>
                </div>

                {/* Official Connectors Section */}
                {connectors.length > 0 && (
                  <div className="mb-2.5 space-y-1.5 border-b border-[var(--border-subtle)] pb-2.5">
                    <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      <span>官方连接器（三模型共享）</span>
                      <span className="font-mono">{enabledConnectorCount}/{connectors.length}</span>
                    </div>
                    {connectors.map((conn) =>
                      conn.connected ? (
                        <label
                          key={conn.id}
                          className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 transition ${
                            conn.enabled
                              ? 'border-emerald-500/40 bg-emerald-500/10'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-hover)] hover:border-[var(--border-strong)]'
                          }`}
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <ConnectorBrandIcon id={conn.id} className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]" />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-semibold text-[var(--text-primary)]">
                                  {conn.name}
                                </span>
                                {typeof conn.toolsCount === 'number' && conn.toolsCount > 0 && (
                                  <span className="rounded bg-[var(--bg-card)] px-1 py-0.2 font-mono text-[9px] text-emerald-400">
                                    {conn.toolsCount} 工具
                                  </span>
                                )}
                              </div>
                              {conn.accountLabel && (
                                <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                  {conn.accountLabel}
                                </div>
                              )}
                            </div>
                          </div>
                          <input
                            type="checkbox"
                            checked={conn.enabled}
                            onChange={() => void handleToggleConnector(conn)}
                            className="h-3.5 w-3.5 shrink-0 accent-emerald-400"
                          />
                        </label>
                      ) : (
                        <button
                          key={conn.id}
                          type="button"
                          onClick={() => {
                            setMcpOpen(false);
                            onOpenMcpSettings();
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-card)]/60 px-2.5 py-1.5 text-left transition hover:border-[var(--accent)]"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <ConnectorBrandIcon id={conn.id} className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                            <span className="font-medium text-[var(--text-secondary)]">{conn.name}</span>
                          </div>
                          <span className="text-[10px] font-medium text-[var(--accent)]">去一键授权 →</span>
                        </button>
                      ),
                    )}
                  </div>
                )}

                <p className="mb-2 text-[10px] leading-relaxed text-[var(--text-muted)]">
                  本地重型 MCP（如 MATLAB / SolidWorks）默认不启动；需要用到时勾选即可，不改写原始 config.toml。
                </p>
                {mcpServers.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">
                    暂未发现外部 MCP，可前往设置导入或添加
                  </div>
                ) : (
                  <div className="max-h-52 space-y-1.5 overflow-y-auto">
                    {mcpServers.map((srv) => (
                      <label
                        key={srv.id}
                        className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl border px-2.5 py-2 transition ${
                          srv.enabled
                            ? 'border-emerald-500/40 bg-emerald-500/10'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-hover)] hover:border-[var(--border-strong)]'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-mono font-semibold text-[var(--text-primary)]">
                              {srv.name}
                            </span>
                            <span className="rounded bg-[var(--bg-card)] px-1 py-0.2 font-mono text-[9px] uppercase text-[var(--text-muted)]">
                              {srv.transport}
                            </span>
                          </div>
                          {srv.description && (
                            <div className="truncate text-[10px] text-[var(--text-muted)]">
                              {srv.description}
                            </div>
                          )}
                        </div>
                        <input
                          type="checkbox"
                          checked={srv.enabled}
                          onChange={() => void onToggleMcpServer(srv)}
                          className="h-3.5 w-3.5 shrink-0 accent-emerald-400"
                        />
                      </label>
                    ))}
                  </div>
                )}
                <div className="mt-2.5 flex justify-end border-t border-[var(--border-subtle)] pt-2">
                  <button
                    type="button"
                    onClick={() => {
                      setMcpOpen(false);
                      onOpenMcpSettings();
                    }}
                    className="text-[11px] font-medium text-[var(--accent)] hover:underline"
                  >
                    打开 MCP 管理与工具探测 →
                  </button>
                </div>
              </div>
            </>
          )}

          {/* @ Mention & / Skill Upward Autocomplete Popover */}
          {activeTrigger && activeMenuCount > 0 && (
            <div className="prism-popover animate-prism-pop absolute bottom-full left-0 z-40 mb-2 max-h-64 w-[380px] overflow-y-auto rounded-2xl p-2 text-xs">
              <div className="mb-1 flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                <span>
                  {activeTrigger.kind === 'mention'
                    ? '点名群成员（可连续 @ 多人）'
                    : `调用 Skill 技能（共 ${skillCandidates.length} 个匹配）`}
                </span>
                <span className="font-mono">↑↓ / Enter</span>
              </div>

              {activeTrigger.kind === 'mention'
                ? mentionCandidates.map((item, idx) => {
                    const active = idx === triggerIndex;
                    return (
                      <button
                        key={item.key}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyTriggerInsertion(item.insert);
                        }}
                        onMouseEnter={() => setTriggerIndex(idx)}
                        className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition ${
                          active
                            ? 'bg-[var(--accent-soft)] text-[var(--text-primary)] ring-1 ring-[var(--accent)]/40'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        {item.who === 'all' ? (
                          <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#E07A57] via-[#9B72CB] to-[#38BDF8] text-[10px] font-bold text-white">
                            All
                          </div>
                        ) : (
                          <AgentAvatar who={item.who} size={24} />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="font-semibold text-[var(--text-primary)]">{item.label}</div>
                          <div className="truncate text-[10px] text-[var(--text-muted)]">{item.desc}</div>
                        </div>
                      </button>
                    );
                  })
                : skillCandidates.map((sk, idx) => {
                    const active = idx === triggerIndex;
                    return (
                      <button
                        key={sk.id}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyTriggerInsertion(`/${sk.name} `);
                        }}
                        onMouseEnter={() => setTriggerIndex(idx)}
                        className={`flex w-full items-start justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition ${
                          active
                            ? 'bg-[var(--accent-soft)] text-[var(--text-primary)] ring-1 ring-[var(--accent)]/40'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-[11px] font-semibold text-[var(--accent)]">
                              /{sk.name}
                            </span>
                            <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.2 font-mono text-[9px] uppercase text-[var(--text-muted)]">
                              {sk.source}
                            </span>
                          </div>
                          <div className="mt-0.5 line-clamp-1 text-[10px] text-[var(--text-muted)]">
                            {sk.description}
                          </div>
                        </div>
                      </button>
                    );
                  })}
            </div>
          )}

          {/* Antigravity-Style Docked Live Mid-Turn Question Sheet (disappears in 0ms on submit, zero chat clutter) */}
          {pendingLiveQuestions.length > 0 ? (() => {
            const activeQ = pendingLiveQuestions[0];
            const askingMember = GROUP_MEMBERS[activeQ.run.record.provider];
            return (
              <AskUserCard
                key={activeQ.request.questionId}
                variant="docked"
                title={activeQ.request.title}
                questions={activeQ.request.questions}
                allowCancel
                queueLabel={
                  pendingLiveQuestions.length > 1
                    ? `1 / ${pendingLiveQuestions.length}`
                    : undefined
                }
                headerMeta={
                  <span className="inline-flex items-center gap-1.5">
                    <AgentAvatar who={activeQ.run.record.provider} size={18} />
                    <span style={{ color: askingMember.color }}>{askingMember.shortName}</span>
                    <span className="font-normal text-[var(--text-secondary)]">思考中向你确认</span>
                  </span>
                }
                onSubmit={async (res) => {
                  setSubmittedLiveQuestionIds((prev) => {
                    const next = new Set(prev);
                    next.add(activeQ.request.questionId);
                    return next;
                  });
                  await onAnswerQuestion(activeQ.request.questionId, res);
                }}
              />
            );
          })() : pendingFallbackQuestion ? (() => {
            const { run: srcRun, payload } = pendingFallbackQuestion;
            const askingMember = GROUP_MEMBERS[srcRun.record.provider];
            return (
              <AskUserCard
                key={`fallback-${srcRun.record.id}`}
                variant="docked"
                title={payload.title}
                questions={payload.questions}
                allowCancel
                headerMeta={
                  <span className="inline-flex items-center gap-1.5">
                    <AgentAvatar who={srcRun.record.provider} size={18} />
                    <span style={{ color: askingMember.color }}>{askingMember.shortName}</span>
                    <span className="font-normal text-[var(--text-secondary)]">等你确认选择</span>
                  </span>
                }
                onSubmit={async (res) => {
                  markFallbackRunDismissed(srcRun.record.id);
                  if (!res.cancelled) {
                    await onSend(formatSilentAskUserReplyText(res), [srcRun.record.provider]);
                  }
                }}
              />
            );
          })() : null}

          <div
            ref={composerBoxRef}
            data-streaming={isStreaming ? 'true' : 'false'}
            className="prism-composer rounded-2xl p-3"
          >
            {/* Top-Edge Drag Handle for Resizing Composer Height */}
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label="拖拽调整输入框高度"
              title="上下拖拽调整输入框高度 · 双击恢复自动高度"
              onMouseDown={handleComposerResizeStart}
              onDoubleClick={handleResetComposerHeight}
              className="group absolute -top-2 left-8 right-36 z-20 flex h-4 cursor-ns-resize items-center justify-center"
            >
              <span
                className={`h-1 rounded-full transition-all duration-150 ${
                  resizingComposer
                    ? 'w-20 bg-[var(--accent)] opacity-100 shadow-[0_0_10px_var(--accent)]'
                    : 'w-11 bg-[var(--border-strong)]/80 opacity-0 group-hover:w-20 group-hover:bg-[var(--accent)]/90 group-hover:opacity-100'
                }`}
              />
            </div>

            {/* Goal Mode Live Progress Banner */}
            {activeGoal && activeGoal.id !== dismissedGoalId && (
              <div className="mb-2 rounded-xl border border-emerald-500/35 bg-emerald-500/[0.07] px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setGoalStepsExpanded((v) => !v)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <Target
                      className={`h-3.5 w-3.5 shrink-0 ${
                        activeGoal.status === 'running'
                          ? 'animate-pulse text-emerald-400'
                          : activeGoal.status === 'waiting-compute'
                            ? 'text-sky-400'
                            : activeGoal.status === 'waiting-user'
                              ? 'text-amber-400'
                              : activeGoal.status === 'failed'
                                ? 'text-rose-400'
                                : 'text-emerald-400'
                      }`}
                    />
                    <span className="shrink-0 font-semibold text-emerald-300">
                      Goal · 第 {activeGoal.currentIteration}/{activeGoal.maxIterations} 轮
                    </span>
                    <span
                      className={`shrink-0 rounded-full px-1.5 py-0.2 text-[10px] font-medium ${
                        activeGoal.status === 'running'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : activeGoal.status === 'waiting-compute'
                            ? 'bg-sky-500/20 text-sky-300'
                            : activeGoal.status === 'waiting-user'
                              ? 'bg-amber-500/20 text-amber-300'
                              : activeGoal.status === 'completed'
                                ? 'bg-emerald-500/25 text-emerald-200'
                                : activeGoal.status === 'failed'
                                  ? 'bg-rose-500/20 text-rose-300'
                                  : 'bg-[var(--bg-hover)] text-[var(--text-secondary)]'
                      }`}
                    >
                      {activeGoal.status === 'running'
                        ? '自动推进中'
                        : activeGoal.status === 'waiting-compute'
                          ? '0 Token 等算力'
                          : activeGoal.status === 'waiting-user'
                            ? '等你拍板'
                            : activeGoal.status === 'paused'
                              ? '已暂停'
                              : activeGoal.status === 'completed'
                                ? '已验收完成'
                                : activeGoal.status === 'failed'
                                  ? '异常熔断'
                                  : '已终止'}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--text-secondary)]">
                      {activeGoal.lastSummary || activeGoal.goalText}
                    </span>
                    {activeGoal.steps.length > 0 && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        <span>
                          {activeGoal.steps.filter((s) => s.status === 'done').length}/{activeGoal.steps.length}
                        </span>
                        {goalStepsExpanded ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                      </span>
                    )}
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    {(activeGoal.status === 'running' || activeGoal.status === 'waiting-compute') &&
                      onPauseGoal && (
                        <button
                          type="button"
                          onClick={() => void onPauseGoal(activeGoal.id)}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                        >
                          <Pause className="h-2.5 w-2.5" />
                          <span>暂停</span>
                        </button>
                      )}
                    {(activeGoal.status === 'paused' ||
                      activeGoal.status === 'waiting-user' ||
                      activeGoal.status === 'failed') &&
                      onResumeGoal && (
                        <button
                          type="button"
                          onClick={() =>
                            void onResumeGoal(activeGoal.id, {
                              addIterations:
                                activeGoal.currentIteration >= activeGoal.maxIterations ? 5 : 0,
                            })
                          }
                          className="inline-flex items-center gap-1 rounded-md bg-emerald-500/20 px-2 py-0.5 text-[10px] font-medium text-emerald-300 hover:bg-emerald-500/30"
                        >
                          <Play className="h-2.5 w-2.5" />
                          <span>
                            {activeGoal.currentIteration >= activeGoal.maxIterations
                              ? '继续 +5 轮'
                              : '继续'}
                          </span>
                        </button>
                      )}
                    {!['completed', 'stopped', 'failed'].includes(activeGoal.status) && onStopGoal ? (
                      <button
                        type="button"
                        onClick={() => void onStopGoal(activeGoal.id)}
                        className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[10px] text-rose-300 hover:bg-rose-500/20"
                      >
                        <Square className="h-2.5 w-2.5" />
                        <span>终止</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setDismissedGoalId(activeGoal.id)}
                        title="收起提示"
                        className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
                {goalStepsExpanded && activeGoal.steps.length > 0 && (
                  <div className="mt-2 space-y-1 border-t border-emerald-500/20 pt-2">
                    {activeGoal.steps.map((st, idx) => (
                      <div key={idx} className="flex items-center gap-2 text-[11px]">
                        <span className="font-mono text-[10px]">
                          {st.status === 'done'
                            ? '✓'
                            : st.status === 'in_progress'
                              ? '▸'
                              : st.status === 'blocked'
                                ? '!'
                                : '○'}
                        </span>
                        <span
                          className={
                            st.status === 'done'
                              ? 'text-[var(--text-muted)] line-through'
                              : st.status === 'in_progress'
                                ? 'font-medium text-emerald-300'
                                : st.status === 'blocked'
                                  ? 'text-amber-300'
                                  : 'text-[var(--text-secondary)]'
                          }
                        >
                          {st.title}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Quick @Member Group Bar */}
            <div className="mb-2 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] text-[var(--text-muted)]">发给:</span>
                {ALL_ORDERED_PROVIDERS.map((pid) => {
                  const m = GROUP_MEMBERS[pid];
                  const selected =
                    inlineMentionTargets.length > 0
                      ? inlineMentionTargets.includes(pid)
                      : pid === provider;
                  return (
                    <button
                      key={pid}
                      type="button"
                      onClick={(e) => {
                        if (e.ctrlKey || e.metaKey || inlineMentionTargets.length > 0) {
                          const tag = `@${m.shortName.toLowerCase()} `;
                          if (!input.toLowerCase().includes(tag.trim())) {
                            setInput((prev) => `${tag}${prev}`);
                          }
                        } else {
                          onChangeProvider(pid);
                        }
                      }}
                      title={`点击切换 @${m.shortName}；输入 @ 可一次点名多位成员`}
                      className={`inline-flex items-center gap-1.5 rounded-full border py-0.5 pl-1 pr-2.5 text-[11px] font-medium transition ${
                        selected
                          ? 'border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]'
                          : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <AgentAvatar who={pid} size={18} />
                      <span>@{m.shortName}</span>
                    </button>
                  );
                })}
                {inlineMentionTargets.length > 1 && (
                  <span className="rounded-full bg-[#9B72CB]/18 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#C4A6EC]">
                    多人同时回复 ({inlineMentionTargets.length})
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="hidden font-mono text-[10px] text-[var(--text-muted)] lg:inline">
                  输入 @ 多人点名 · 输入 / 调用 Skill
                </span>
                {composerHeight !== null && !composerExpanded && (
                  <button
                    type="button"
                    onClick={handleResetComposerHeight}
                    title="恢复输入框自动伸缩高度（也可双击顶部拖拽条恢复）"
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    自动高度
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setComposerExpanded((v) => !v)}
                  title={
                    composerExpanded
                      ? '收起输入框'
                      : '展开大输入框（也可拖拽顶部边缘自由调整高度）'
                  }
                  className={`flex h-6 w-6 items-center justify-center rounded-lg border transition ${
                    composerExpanded
                      ? 'border-[var(--accent)]/50 bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-transparent text-[var(--text-muted)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {composerExpanded ? (
                    <Minimize2 className="h-3.5 w-3.5" />
                  ) : (
                    <Maximize2 className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            {/* Explicit Queued Messages Tray (Antigravity-style Queue + One-Click Jump / Steer) */}
            {queuedRuns.length > 0 && (
              <div className="mb-2 rounded-xl border border-amber-500/30 bg-amber-500/6 px-2.5 py-2">
                <div className="mb-1.5 flex items-center justify-between gap-2 text-[10px]">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-amber-400">
                    <Clock className="h-3 w-3" />
                    <span>排队等待中（{queuedRuns.length}）</span>
                  </span>
                  <span className="hidden text-[var(--text-muted)] sm:inline">
                    当前执行完毕后自动依次开始 · 可随时点「立即插队」直接引入
                  </span>
                </div>
                <div className="space-y-1.5">
                  {queuedRuns.map((qr, qIdx) => {
                    const m = GROUP_MEMBERS[qr.record.provider];
                    const pos = qr.queuePosition ?? qIdx + 1;
                    const singleLine = qr.record.userMessage.replace(/\s+/g, ' ').trim();
                    return (
                      <div
                        key={qr.record.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)]/90 px-2 py-1.5 text-[11px]"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span className="shrink-0 rounded bg-amber-500/18 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-400">
                            #{pos}
                          </span>
                          <AgentAvatar who={qr.record.provider} size={15} />
                          <span className="shrink-0 font-medium text-[var(--text-secondary)]">
                            @{m.shortName}
                          </span>
                          <span
                            title={qr.record.userMessage}
                            className="min-w-0 flex-1 truncate text-[var(--text-primary)]"
                          >
                            {singleLine || '（附件消息）'}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => void onPromoteQueuedRun?.(qr.record.id, true)}
                            title="中止当前运行并立即执行此条消息（插队引入）"
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)]/45 bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--accent)] transition hover:brightness-110"
                          >
                            <Zap className="h-2.5 w-2.5" />
                            <span>立即插队</span>
                          </button>
                          {pos > 1 && (
                            <button
                              type="button"
                              onClick={() => void onPromoteQueuedRun?.(qr.record.id, false)}
                              title="移至队首，等当前轮结束后优先执行（不中断当前运行）"
                              className="inline-flex items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                            >
                              <ArrowUpToLine className="h-2.5 w-2.5" />
                              <span>置顶</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={async () => {
                              const res = await onCancelQueuedRun?.(qr.record.id);
                              const restored = res?.userMessage ?? qr.record.userMessage;
                              if (restored) {
                                setInput((prev) => (prev.trim() ? `${restored}\n${prev}` : restored));
                              }
                            }}
                            title="取消排队并放回输入框修改"
                            className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void onCancelQueuedRun?.(qr.record.id)}
                            title="取消此条排队消息"
                            className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-rose-500/15 hover:text-rose-400"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Uploaded Attachment Preview Chips (Thumbnails & Files) */}
            {(attachments.length > 0 || uploadingFiles || uploadError) && (
              <div className="mb-2 flex flex-wrap items-center gap-2">
                {attachments.map((att) => (
                  <div
                    key={att.id}
                    className="group relative flex items-center gap-2 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] p-1.5 pr-7 text-[11px]"
                  >
                    {att.isImage && att.thumbUrl ? (
                      <img
                        src={att.thumbUrl}
                        alt={att.name}
                        className="h-9 w-9 rounded-lg object-cover ring-1 ring-white/10"
                      />
                    ) : (
                      <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
                        <FileText className="h-4 w-4" />
                      </div>
                    )}
                    <div className="max-w-[140px]">
                      <div className="truncate font-medium text-[var(--text-primary)]">{att.name}</div>
                      <div className="font-mono text-[9px] text-[var(--text-muted)]">
                        {att.size >= 1024 ? `${Math.round(att.size / 1024)} KB` : `${att.size} B`}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                      title="移除附件"
                      className="absolute right-1 top-1 rounded-full p-0.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
                {uploadingFiles && (
                  <div className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                    <span>正在保存附件到本地...</span>
                  </div>
                )}
                {uploadError && (
                  <span className="text-[11px] text-rose-400">{uploadError}</span>
                )}
              </div>
            )}

            <SmoothCaretTextarea
              rows={isShortLandscape ? 1 : 2}
              value={input}
              onChange={(val, pos) => {
                setInput(val);
                const nextPos = pos ?? val.length;
                setCursorPos((prev) => (prev === nextPos ? prev : nextPos));
                setDismissedTriggerPos((prev) => (prev === null ? prev : null));
              }}
              onCursorChange={handleComposerCursorChange}
              smoothCaret={smoothCaret}
              accentColor={activeMember.color}
              onKeyDown={(e) => {
                if (activeTrigger && activeMenuCount > 0) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setTriggerIndex((i) => (i + 1) % activeMenuCount);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setTriggerIndex((i) => (i - 1 + activeMenuCount) % activeMenuCount);
                    return;
                  }
                  if (e.key === 'Enter' || e.key === 'Tab') {
                    e.preventDefault();
                    if (activeTrigger.kind === 'mention' && mentionCandidates[triggerIndex]) {
                      applyTriggerInsertion(mentionCandidates[triggerIndex].insert);
                    } else if (activeTrigger.kind === 'skill' && skillCandidates[triggerIndex]) {
                      applyTriggerInsertion(`/${skillCandidates[triggerIndex].name} `);
                    }
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setDismissedTriggerPos(activeTrigger.start);
                    return;
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              onPaste={(e) => {
                const items = Array.from(e.clipboardData?.items ?? []);
                const files: File[] = [];
                for (const item of items) {
                  if (item.kind === 'file') {
                    const f = item.getAsFile();
                    if (f) files.push(f);
                  }
                }
                if (files.length > 0) {
                  e.preventDefault();
                  void attachBrowserFiles(files);
                }
              }}
              placeholder={
                goalArmed
                  ? `Goal 模式已开启（最多 ${goalMaxIterations} 轮 · 自动持续推进与实测验证）：输入终极目标按 Enter 启动...`
                  : collabMode === 'duo-blind'
                    ? '双核盲出融合：输入需求按 Enter 发送，Claude & Gemini 背靠背独立出方案并自动汇总融合（输入 @ 可临时单聊）...'
                    : collabMode === 'roundtable-blind'
                      ? '圆桌会议 · 三方盲出融合：输入需求按 Enter 发送，三家背靠背独立出方案并自动汇总融合（输入 @ 可临时单聊）...'
                      : `在群里给 @${activeMember.shortName} 发消息（输入 @ 可点名多人，输入 / 调用 /grill-me、/goal 或 Skill，支持拖拽与 Ctrl+V 截图）...`
              }
              autoGrow={{ minHeight: COMPOSER_MIN_HEIGHT, maxHeight: COMPOSER_AUTO_MAX_HEIGHT }}
              style={
                effectiveComposerHeight !== null
                  ? { height: effectiveComposerHeight }
                  : undefined
              }
              className="harness-chat-text w-full resize-none overflow-y-auto break-all bg-transparent px-1 text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] [overflow-wrap:anywhere]"
            />

            {/* Bottom Controls */}
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  title="上传本地文件或截图（也支持直接拖拽到对话区或 Ctrl+V 粘贴截图）"
                  className="flex h-7 w-7 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                >
                  {attachments.length > 0 ? (
                    <ImagePlus className="h-3.5 w-3.5 text-[var(--accent)]" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" />
                  )}
                </button>

                {/* Permission & Periodic Picker Pill */}
                <button
                  type="button"
                  onClick={() => {
                    setVialOpen(false);
                    setPickerOpen((v) => !v);
                  }}
                  className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-hover)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-active)]"
                >
                  <span className="font-mono text-[10px] font-semibold text-[var(--accent)]">
                    {PERMISSION_LABEL[permission]}
                  </span>
                  <span className="text-[var(--text-muted)]">·</span>
                  <span className="font-mono text-[10px] uppercase text-[#C084FC]">
                    {activeConfig.effort ?? 'FIXED'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (oneShotFresh && sessionStrategy === 'fresh') {
                      onCancelOneShotFresh?.();
                    } else {
                      onChangeSessionStrategy(sessionStrategy === 'resume' ? 'fresh' : 'resume');
                    }
                  }}
                  title={
                    oneShotFresh && sessionStrategy === 'fresh'
                      ? '已预约下轮轻装 Fresh 续接：发完这条消息后自动切回智能续聊（点击取消）'
                      : sessionStrategy === 'resume'
                        ? '智能续聊（推荐）：同模型连续对话零冗余注入，最大化 Prompt 缓存命中率；跨模型切回自动同步增量'
                        : 'Fresh 模式：每次开启新会话并注入冻结的静态缓存前缀'
                  }
                  className={`h-7 rounded-full border px-2.5 text-[11px] font-medium transition ${
                    sessionStrategy === 'resume'
                      ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-400'
                      : 'border-[#5CC6FC]/40 bg-[#5CC6FC]/12 text-[#5CC6FC]'
                  }`}
                >
                  {sessionStrategy === 'resume' ? '智能续聊' : oneShotFresh ? 'Fresh · 单次' : 'Fresh'}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setPickerOpen(false);
                    setVialOpen(false);
                    setMcpOpen(false);
                    setRoleMenuOpen((v) => !v);
                  }}
                  title="切换协作模式：双核协作（盲出融合 / Claude 主导 / Gemini 主导）、圆桌会议（铁三角 / 三方盲出 / 多轮辩论）或自由协作"
                  className={`inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-[11px] font-medium transition ${
                    collabMode.startsWith('roundtable')
                      ? 'border-[#9B72CB]/45 bg-[#9B72CB]/14 text-[#C4A6EC]'
                      : collabMode === 'duo-blind'
                        ? 'border-sky-500/45 bg-sky-500/14 text-sky-300'
                        : collabMode.startsWith('duo')
                          ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-300'
                          : 'border-[var(--border-subtle)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {collabMode === 'duo-blind' || collabMode === 'roundtable-blind' ? (
                    <EyeOff className="h-3 w-3" />
                  ) : collabMode.startsWith('roundtable') ? (
                    <MessagesSquare className="h-3 w-3" />
                  ) : (
                    <Users className="h-3 w-3" />
                  )}
                  <span>
                    {collabMode === 'duo-blind'
                      ? '双核 · 盲出融合'
                      : collabMode === 'duo-claude'
                        ? '双核 · Claude主导'
                        : collabMode === 'duo-gemini'
                          ? '双核 · Gemini主导'
                          : collabMode === 'roundtable-trio'
                            ? '圆桌会议 · 铁三角'
                            : collabMode === 'roundtable-blind'
                              ? '圆桌会议 · 三方盲出'
                              : '自由协作'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setPickerOpen(false);
                    setVialOpen(false);
                    setRoleMenuOpen(false);
                    setMcpOpen(false);
                    setGoalConfigOpen((v) => !v);
                  }}
                  title="Goal 长程自主模式：模型持续多轮推进、自动等算力、实测验证直到目标达成"
                  className={`inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-[11px] font-medium transition ${
                    goalArmed
                      ? 'border-emerald-400/60 bg-emerald-500/18 text-emerald-300 shadow-[0_0_12px_rgba(16,185,129,0.2)]'
                      : 'border-[var(--border-subtle)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Target className="h-3 w-3" />
                  <span>{goalArmed ? `Goal · ${goalMaxIterations}轮` : 'Goal'}</span>
                </button>

                {goalConfigOpen && (
                  <>
                    <div className="fixed inset-0 z-30" onClick={() => setGoalConfigOpen(false)} />
                    <div className="prism-popover animate-prism-pop absolute bottom-full left-16 z-40 mb-2 w-[300px] space-y-2.5 rounded-2xl p-3 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                          <Target className="h-3.5 w-3.5 text-emerald-400" />
                          Goal 长程自主模式
                        </span>
                        <button
                          type="button"
                          onClick={() => setGoalArmed((v) => !v)}
                          className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold transition ${
                            goalArmed
                              ? 'bg-emerald-500 text-slate-950'
                              : 'border border-[var(--border-strong)] bg-[var(--bg-hover)] text-[var(--text-secondary)]'
                          }`}
                        >
                          {goalArmed ? '已开启' : '点击开启'}
                        </button>
                      </div>
                      <p className="text-[10px] leading-relaxed text-[var(--text-muted)]">
                        开启后发送即启动自主推进循环：未实测完工前自动续推；遇选择题暂停等你；派出长算力时 0 Token 挂起并在算完后自动续推。
                      </p>
                      <div className="space-y-1">
                        <div className="text-[10px] font-medium text-[var(--text-secondary)]">最大自主轮数</div>
                        <div className="grid grid-cols-3 gap-1">
                          {[4, 8, 15].map((n) => (
                            <button
                              key={n}
                              type="button"
                              onClick={() => {
                                setGoalMaxIterations(n);
                                setGoalArmed(true);
                              }}
                              className={`rounded-lg border py-1 text-center font-mono text-[11px] transition ${
                                goalMaxIterations === n
                                  ? 'border-emerald-400 bg-emerald-500/20 text-emerald-200'
                                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                              }`}
                            >
                              {n} 轮
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="space-y-1">
                        <div className="text-[10px] font-medium text-[var(--text-secondary)]">
                          最终交叉验收队友（可选 · 只读）
                        </div>
                        <div className="grid grid-cols-4 gap-1">
                          {(
                            [
                              { id: '' as const, label: '关闭' },
                              { id: 'claude-vps' as const, label: 'Claude' },
                              { id: 'gemini-local' as const, label: 'Gemini' },
                              { id: 'codex-local' as const, label: 'Codex' },
                            ] as const
                          ).map((opt) => (
                            <button
                              key={opt.id || 'none'}
                              type="button"
                              disabled={opt.id === provider}
                              onClick={() => {
                                setGoalVerifyPeer(opt.id);
                                setGoalArmed(true);
                              }}
                              className={`rounded-lg border py-1 text-center text-[10px] transition disabled:opacity-35 ${
                                goalVerifyPeer === opt.id
                                  ? 'border-emerald-400 bg-emerald-500/20 text-emerald-200'
                                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                              }`}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setPickerOpen(false);
                    setVialOpen(false);
                    setRoleMenuOpen(false);
                    setGoalConfigOpen(false);
                    setMcpOpen((v) => !v);
                  }}
                  title="按需启停官方连接器（GitHub / Cloudflare）与外部 MCP 服务"
                  className={`inline-flex h-7 items-center gap-1 rounded-full border px-2.5 font-mono text-[10px] font-medium transition ${
                    totalEnabledExtensions > 0
                      ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-400'
                      : 'border-[var(--border-subtle)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Plug className="h-3 w-3" />
                  <span>{totalEnabledExtensions > 0 ? `MCP · ${totalEnabledExtensions}` : 'MCP'}</span>
                </button>
              </div>

              {/* Right: Context Vial Ring + Send */}
              <div className="flex items-center gap-2.5">
                {isSelectedProviderBusy && (
                  <span
                    title={`@${activeMember.shortName} 当前正在执行，发送后将进入排队列表，可随时点击「立即插队」引入`}
                    className="hidden items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] text-amber-400 sm:inline-flex"
                  >
                    <Clock className="h-2.5 w-2.5" />
                    <span>发送将排队</span>
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setPickerOpen(false);
                    setVialOpen((v) => !v);
                  }}
                  title={`点击展开 ${activeContextSpec.windowLabel} 浅水上下文试管（当前 ${(contextTokens / 1000).toFixed(1)}k）`}
                  className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 font-mono text-[11px] hover:bg-[var(--bg-hover)] ${
                    overHighFreshThreshold
                      ? 'text-amber-400 hover:text-amber-300'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <svg className="h-4 w-4 -rotate-90" viewBox="0 0 20 20">
                    <circle
                      cx="10"
                      cy="10"
                      r="7.5"
                      fill="none"
                      stroke="var(--border-strong)"
                      strokeWidth="2"
                    />
                    <circle
                      cx="10"
                      cy="10"
                      r="7.5"
                      fill="none"
                      stroke={overHighFreshThreshold ? '#F59E0B' : 'var(--accent)'}
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeDasharray={47.1}
                      strokeDashoffset={47.1 - (47.1 * Math.max(4, contextPct)) / 100}
                    />
                  </svg>
                  <span>{contextPct}%</span>
                </button>

                <button
                  type="button"
                  disabled={(!input.trim() && attachments.length === 0) || sending}
                  onClick={() => void handleSubmit()}
                  title="发送 (Enter)"
                  className="flex h-8 w-8 items-center justify-center rounded-full transition-transform active:scale-95 disabled:opacity-35"
                  style={{
                    background: 'var(--send-bg)',
                    color: 'var(--send-fg)',
                    boxShadow: input.trim() || attachments.length > 0 ? 'var(--send-glow)' : 'none',
                  }}
                >
                  {sending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ArrowUp className="h-4 w-4 stroke-[2.5]" />
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
      {/* Full-Screen Image Attachment Lightbox (with zoom & pan) */}
      {lightboxImg && (
        <ImageLightbox
          src={lightboxImg.url}
          alt={lightboxImg.name}
          onClose={() => setLightboxImg(null)}
        />
      )}

      {/* Isolated Floating Selection Toolbar (Copy + Side-Ask) */}
      <SelectionSideAskTrigger containerRef={scrollContainerRef} onAsk={setSideAskTarget} />

      {/* Ephemeral / Pinned Side-Ask Floating Micro-Thread */}
      <SideAskFloat
        workspaceId={workspaceId}
        taskId={taskId}
        target={sideAskTarget}
        defaultProvider="gemini-local"
        memberConfigs={memberConfigs}
        includeCodex
        onNoteSaved={handleNoteSaved}
        onNoteDeleted={(noteId) => {
          setPinnedNotes((prev) => prev.filter((n) => n.id !== noteId));
        }}
        onClose={() => setSideAskTarget(null)}
      />

      <ArtifactContextMenu
        menu={artifactMenu}
        onClose={() => setArtifactMenu(null)}
        onPreview={(art) => onOpenArtifact(art)}
        onCopied={(msg) => {
          setArtifactToast(msg);
          window.setTimeout(() => setArtifactToast((cur) => (cur === msg ? null : cur)), 1800);
        }}
      />

      {artifactToast && (
        <div className="animate-prism-pop pointer-events-none fixed bottom-6 right-6 z-50 inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-[var(--bg-popover)] px-3 py-1.5 text-xs font-medium text-emerald-400 shadow-lg backdrop-blur-md">
          <Check className="h-3.5 w-3.5" />
          <span>{artifactToast}</span>
        </div>
      )}
    </div>
  );
};
