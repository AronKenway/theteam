import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  BookOpenCheck,
  ChevronDown,
  ChevronRight,
  CloudDownload,
  FlaskConical,
  Folder,
  FolderCog,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  GitBranch,
  Globe,
  Laptop,
  Layers,
  Loader2,
  Menu,
  MessageSquare,
  MoreHorizontal,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Server,
  Settings,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ActiveRunSummary,
  ApprovalDecision,
  ArtifactItem,
  AttachmentItem,
  ComputePolicy,
  ComputeWatchNotifyMode,
  ComputeWatchRecord,
  ComputeWatchUpdatedEvent,
  ContextPack,
  DailyActivityOverview,
  GoalSession,
  GoalUpdatedEvent,
  InteractiveQuestionResolution,
  LocalCliInstallTarget,
  McpServerConfig,
  MiracleSessionSnapshot,
  MiracleUpdatedEvent,
  NormalizedEvent,
  PermissionTier,
  ProviderHealth,
  ProviderId,
  ProviderQuota,
  RunRecord,
  SessionStrategy,
  SkillItem,
  TaskState,
  TeamRoleMode,
  TrashedTaskItem,
  UserProfile,
  VpsBrowserSessionInfo,
  VpsClaudeLoginState,
  VpsProfile,
  WorkspaceConfig,
  ResearchGraph,
  ResearchNode,
  ResearchNodeStatus,
  ResearchOrganizeMode,
  ResearchUpdatedEvent,
} from '@theteam/shared';
import {
  daemonApi,
  isTauriDesktopEnv,
  pickLocalFolder,
  setWebviewZoom,
  subscribeEvents,
  subscribeRemoteUnauthorized,
} from './lib/api';
import {
  clampEffortForModel,
  normalizeModelId,
  resolveTaskMemberConfigs,
} from './lib/modelCatalog';
import { useCompactViewport } from './lib/useCompactViewport';
import { ArtifactPreviewPane } from './components/ArtifactPreviewPane';
import { AmbientAuraCanvas } from './components/AmbientAuraCanvas';
import { ClaudeWebImportModal } from './components/ClaudeWebImportModal';
import { ComputeNodesModal } from './components/ComputeNodesModal';
import { MiracleTimeModal } from './components/MiracleTimeModal';
import { ContextInspector } from './components/ContextInspector';
import { AgentAvatar, HeaderQuotaAvatarBar, type MemberConfig } from './components/MemberAvatars';
import { RemoteAuthGate } from './components/RemoteAuthGate';
import { RoundtableModal } from './components/RoundtableModal';
import {
  PRISM_THEMES,
  SettingsModal,
  resolveChatFontFamilyCss,
  type PrismThemeId,
  type SettingsTabId,
} from './components/SettingsModal';
import { TimelinePanel, type CollabModeId, type LiveRunView } from './components/TimelinePanel';
import { TrashModal } from './components/TrashModal';
import { VpsBrowserFloat } from './components/VpsBrowserFloat';
import { WorkJournalModal } from './components/WorkJournalModal';
import {
  ResearchBreadcrumb,
  ResearchCanvas,
  ResearchNodeMenu,
  ResearchSidebarTree,
} from './components/ResearchTree';
import { ResearchNodeEditor, type ResearchNodeEditorMode } from './components/ResearchNodeEditor';
import { ResearchOrganizeModal } from './components/ResearchOrganizeModal';

type RightTab = 'context' | 'artifacts';

function isSameArtifact(a: ArtifactItem, b: ArtifactItem): boolean {
  return a.id === b.id || a.localPath.toLowerCase() === b.localPath.toLowerCase();
}

function formatSidebarTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const isToday =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (isToday) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  }
  return `${String(d.getFullYear()).slice(-2)}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

function formatFullDateTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Replays persisted `run_events` back into a `LiveRunView` so switching conversations or refreshing
 * never loses in-flight thinking streams, intermediate text, tool call timelines, or pending approvals.
 */
function hydrateRunFromEvents(record: RunRecord, events: NormalizedEvent[]): LiveRunView {
  const view: LiveRunView = {
    record: { ...record },
    thinking: '',
    text: '',
    tools: [],
    approvals: [],
    questions: [],
    artifacts: [],
    handoffUpdated: false,
  };
  const toolsById = new Map<string, LiveRunView['tools'][number]>();
  const approvalsById = new Map<string, LiveRunView['approvals'][number]>();
  const questionsById = new Map<string, LiveRunView['questions'][number]>();

  for (const ev of events) {
    switch (ev.type) {
      case 'run.queued':
        view.queuePosition = ev.position;
        break;
      case 'run.started':
        view.queuePosition = undefined;
        if (ev.sessionId) view.record.sessionId = ev.sessionId;
        break;
      case 'thinking.delta':
        view.thinking += ev.delta;
        break;
      case 'status.updated':
        view.liveStatus = ev.status;
        break;
      case 'text.delta':
        view.text += ev.delta;
        break;
      case 'tool.started': {
        const entry: LiveRunView['tools'][number] = {
          callId: ev.callId,
          toolName: ev.toolName,
          inputSummary: ev.inputSummary,
          finished: false,
        };
        view.tools.push(entry);
        toolsById.set(ev.callId, entry);
        break;
      }
      case 'tool.finished': {
        const existing = toolsById.get(ev.callId);
        if (existing) {
          existing.finished = true;
          existing.ok = ev.ok;
          existing.outputSummary = ev.outputSummary;
          existing.durationMs = ev.durationMs;
        }
        break;
      }
      case 'approval.required': {
        const entry: LiveRunView['approvals'][number] = { request: ev.request };
        view.approvals.push(entry);
        approvalsById.set(ev.request.approvalId, entry);
        break;
      }
      case 'approval.updated': {
        const existing = approvalsById.get(ev.request.approvalId);
        if (existing) existing.request = ev.request;
        break;
      }
      case 'approval.resolved': {
        const existing = approvalsById.get(ev.approvalId);
        if (existing) existing.decision = ev.decision;
        break;
      }
      case 'question.required': {
        const entry: LiveRunView['questions'][number] = { request: ev.request };
        view.questions.push(entry);
        questionsById.set(ev.request.questionId, entry);
        break;
      }
      case 'question.answered': {
        const existing = questionsById.get(ev.questionId);
        if (existing) existing.resolution = ev.resolution;
        break;
      }
      case 'artifact.detected':
        if (!view.artifacts.some((a) => isSameArtifact(a, ev.artifact))) {
          view.artifacts.push(ev.artifact);
        }
        break;
      case 'handoff.extracted':
        view.handoffUpdated = true;
        break;
      case 'usage.updated':
        view.record.inputTokens = ev.inputTokens ?? view.record.inputTokens;
        view.record.outputTokens = ev.outputTokens ?? view.record.outputTokens;
        view.record.cachedTokens = ev.cachedTokens ?? view.record.cachedTokens;
        view.record.contextTokens = ev.contextTokens ?? view.record.contextTokens;
        break;
      case 'run.error':
        view.error = view.error ? `${view.error}\n${ev.message}` : ev.message;
        break;
    }
  }

  // Prefer final persisted text for completed/imported runs that have no streamed text events
  if (!view.text && record.finalText) {
    view.text = record.finalText;
  }
  return view;
}

function loadSavedTheme(): PrismThemeId {
  try {
    const val = localStorage.getItem('myharness.prismTheme');
    if (val === 'obsidian' || val === 'warm-dark' || val === 'daylight' || val === 'alabaster') {
      return val;
    }
  } catch {
    // ignore
  }
  return 'obsidian';
}

function loadBoolPref(key: string, fallback = true): boolean {
  try {
    const val = localStorage.getItem(key);
    if (val === 'false') return false;
    if (val === 'true') return true;
  } catch {
    // ignore
  }
  return fallback;
}

const DEFAULT_MEMBER_CONFIGS: Record<ProviderId, MemberConfig> = {
  'claude-vps': { model: '', effort: 'high' },
  'gemini-local': { model: '', effort: 'high' },
  'codex-local': { model: '', effort: 'high' },
};

function sanitizeMemberConfig(pid: ProviderId, cfg?: Partial<MemberConfig>): MemberConfig {
  const model = normalizeModelId(pid, cfg?.model ?? DEFAULT_MEMBER_CONFIGS[pid].model);
  const effort = clampEffortForModel(pid, model, cfg?.effort ?? DEFAULT_MEMBER_CONFIGS[pid].effort);
  return { model, effort };
}

function loadMemberConfigs(): Record<ProviderId, MemberConfig> {
  try {
    const raw = localStorage.getItem('myharness.memberConfigs');
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Record<ProviderId, MemberConfig>>;
      return {
        'claude-vps': sanitizeMemberConfig('claude-vps', parsed['claude-vps']),
        'gemini-local': sanitizeMemberConfig('gemini-local', parsed['gemini-local']),
        'codex-local': sanitizeMemberConfig('codex-local', parsed['codex-local']),
      };
    }
  } catch {
    // ignore
  }
  return DEFAULT_MEMBER_CONFIGS;
}

function loadTaskMemberConfigs(): Record<string, Record<ProviderId, MemberConfig>> {
  try {
    const raw = localStorage.getItem('theteam.taskMemberConfigs');
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, Partial<Record<ProviderId, MemberConfig>>>;
      if (parsed && typeof parsed === 'object') {
        const result: Record<string, Record<ProviderId, MemberConfig>> = {};
        for (const [tid, entry] of Object.entries(parsed)) {
          if (!entry || typeof entry !== 'object') continue;
          result[tid] = {
            'claude-vps': sanitizeMemberConfig('claude-vps', entry['claude-vps']),
            'gemini-local': sanitizeMemberConfig('gemini-local', entry['gemini-local']),
            'codex-local': sanitizeMemberConfig('codex-local', entry['codex-local']),
          };
        }
        return result;
      }
    }
  } catch {
    // ignore
  }
  return {};
}

function makeDefaultQuotas(): Record<ProviderId, ProviderQuota> {
  const now = new Date().toISOString();
  return {
    'claude-vps': { provider: 'claude-vps', remainingPct: null, source: 'unavailable', updatedAt: now },
    'gemini-local': { provider: 'gemini-local', remainingPct: null, source: 'unavailable', updatedAt: now },
    'codex-local': { provider: 'codex-local', remainingPct: null, source: 'unavailable', updatedAt: now },
  };
}

function loadNumPref(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return Math.round(raw);
  } catch {
    // ignore
  }
  return fallback;
}

export function App() {
  const [theme, setTheme] = useState<PrismThemeId>(loadSavedTheme);
  const [chatFontSize, setChatFontSize] = useState<number>(() =>
    loadNumPref('myharness.chatFontSize', 15, 12, 20),
  );
  const [chatLineHeight, setChatLineHeight] = useState<number>(() => {
    try {
      const raw = localStorage.getItem('myharness.chatLineHeight');
      const n = raw ? Number(raw) : NaN;
      if (Number.isFinite(n) && n >= 1.3 && n <= 2.4) return Math.round(n * 100) / 100;
    } catch {
      // ignore
    }
    return 1.72;
  });
  const [chatFontFamily, setChatFontFamily] = useState<string>(() => {
    try {
      return localStorage.getItem('myharness.chatFontFamily') || 'system';
    } catch {
      return 'system';
    }
  });
  const [userProfile, setUserProfile] = useState<UserProfile>({
    displayName: '',
    avatarPreset: 'prism-blue',
  });
  const [showMascots, setShowMascots] = useState<boolean>(() => loadBoolPref('myharness.showMascots', true));
  const [showAura, setShowAura] = useState<boolean>(() => loadBoolPref('myharness.showAura', true));
  const [smoothCaret, setSmoothCaret] = useState<boolean>(() => loadBoolPref('myharness.smoothCaret', true));
  const [leftSidebarWidth, setLeftSidebarWidth] = useState<number>(() =>
    loadNumPref('myharness.leftSidebarWidth', 268, 200, 560),
  );
  const [rightDrawerWidth, setRightDrawerWidth] = useState<number>(() =>
    loadNumPref('myharness.rightDrawerWidth', 440, 300, 780),
  );
  const [resizingPane, setResizingPane] = useState<'left' | 'right' | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const [headerWidth, setHeaderWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1200,
  );

  const [daemonConnected, setDaemonConnected] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceConfig[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [tasksByWorkspace, setTasksByWorkspace] = useState<Record<string, TaskState[]>>({});
  const [researchGraphs, setResearchGraphs] = useState<Record<string, ResearchGraph>>({});
  const [researchViews, setResearchViews] = useState<Record<string, 'chat' | 'research'>>({});
  const [researchCanvasOpen, setResearchCanvasOpen] = useState(false);
  const [researchNodeMenu, setResearchNodeMenu] = useState<{ x: number; y: number; node: ResearchNode } | null>(null);
  const [researchNodeEditor, setResearchNodeEditor] = useState<{ workspaceId: string; mode: ResearchNodeEditorMode } | null>(null);
  const [researchOrganizeModal, setResearchOrganizeModal] = useState<{
    workspaceId: string;
    mode?: ResearchOrganizeMode;
    taskId?: string | null;
    autoRun?: boolean;
  } | null>(null);
  const [workspaceContextMenu, setWorkspaceContextMenu] = useState<{
    x: number;
    y: number;
    workspace: WorkspaceConfig;
  } | null>(null);
  const [expandedWsIds, setExpandedWsIds] = useState<Record<string, boolean>>({});
  const [expandedArchiveIds, setExpandedArchiveIds] = useState<Record<string, boolean>>({});
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);
  const [activeRunsByTask, setActiveRunsByTask] = useState<Record<string, string[]>>({});
  const [unreadByTask, setUnreadByTask] = useState<
    Record<string, 'completed' | 'error' | 'waiting'>
  >({});
  const runTaskMapRef = useRef<Map<string, { taskId: string; workspaceId: string }>>(new Map());
  const [pendingResearchNodeId, setPendingResearchNodeId] = useState<string | null>(null);
  const [renamingWsId, setRenamingWsId] = useState<string | null>(null);
  const [wsRenameDraft, setWsRenameDraft] = useState('');
  const wsRenameCancelledRef = useRef(false);
  const [renamingTaskId, setRenamingTaskId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [taskContextMenu, setTaskContextMenu] = useState<{
    x: number;
    y: number;
    wsId: string;
    task: TaskState;
    showMoveList?: boolean;
    showNodeList?: boolean;
  } | null>(null);
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [vpsProfiles, setVpsProfiles] = useState<VpsProfile[]>([]);
  const [providerHealth, setProviderHealth] = useState<ProviderHealth[]>([]);
  const [providerQuotas, setProviderQuotas] = useState<Record<ProviderId, ProviderQuota>>(makeDefaultQuotas);

  // Composer & per-conversation model/effort controls (global default + per-task override)
  const [provider, setProvider] = useState<ProviderId>('claude-vps');
  const [globalMemberConfigs, setGlobalMemberConfigs] =
    useState<Record<ProviderId, MemberConfig>>(loadMemberConfigs);
  const [taskMemberConfigs, setTaskMemberConfigs] =
    useState<Record<string, Record<ProviderId, MemberConfig>>>(loadTaskMemberConfigs);
  const [permission, setPermission] = useState<PermissionTier>('guided');
  const [sessionStrategy, setSessionStrategy] = useState<SessionStrategy>('resume');
  const [oneShotFresh, setOneShotFresh] = useState(false);
  const [requireHandoff, setRequireHandoff] = useState(true);
  const [collabMode, setCollabMode] = useState<CollabModeId>(() => {
    try {
      const saved = localStorage.getItem('myharness.collabMode');
      if (
        saved === 'duo-blind' ||
        saved === 'duo-claude' ||
        saved === 'duo-gemini' ||
        saved === 'roundtable-trio' ||
        saved === 'roundtable-blind' ||
        saved === 'free'
      ) {
        return saved;
      }
    } catch {
      // ignore
    }
    return 'free';
  });

  const teamRoleMode: TeamRoleMode = collabMode.startsWith('roundtable')
    ? 'trio'
    : collabMode.startsWith('duo')
      ? 'duo'
      : 'off';

  const handleChangeCollabMode = useCallback((mode: CollabModeId) => {
    setCollabMode(mode);
    if (mode === 'duo-claude' || mode === 'roundtable-trio') {
      setProvider('claude-vps');
    } else if (mode === 'duo-gemini') {
      setProvider('gemini-local');
    }
    try {
      localStorage.setItem('myharness.collabMode', mode);
    } catch {
      // ignore
    }
  }, []);
  const [disabledContextIds, setDisabledContextIds] = useState<Set<string>>(new Set());
  const [extraFiles, setExtraFiles] = useState<string[]>([]);
  const [includeGitDiff, setIncludeGitDiff] = useState(false);
  const [contextPack, setContextPack] = useState<ContextPack | null>(null);

  // Timeline & Artifacts (dynamically paginated to keep memory low on long chats)
  const [runs, setRuns] = useState<LiveRunView[]>([]);
  const [runsTotalCount, setRunsTotalCount] = useState(0);
  const [runsHasMore, setRunsHasMore] = useState(false);
  const [runsOldestSeq, setRunsOldestSeq] = useState<number | undefined>(undefined);
  const [loadingMoreRuns, setLoadingMoreRuns] = useState(false);
  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);
  const [selectedArtifact, setSelectedArtifact] = useState<ArtifactItem | null>(null);
  const [rightTab, setRightTab] = useState<RightTab>('context');
  const [rightOpen, setRightOpen] = useState(false);

  // Modals & MCP
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTabId>('appearance');

  // Floating Resizable Built-in VPS Browser & One-Click Claude OAuth Login
  const [vpsBrowserOpen, setVpsBrowserOpen] = useState(false);
  const [vpsBrowserMinimized, setVpsBrowserMinimized] = useState(false);
  const [vpsBrowserProfile, setVpsBrowserProfile] = useState<VpsProfile | null>(null);
  const [vpsBrowserSession, setVpsBrowserSession] = useState<VpsBrowserSessionInfo | null>(null);
  const [vpsBrowserLaunching, setVpsBrowserLaunching] = useState(false);
  const [vpsBrowserError, setVpsBrowserError] = useState<string | null>(null);
  const [vpsClaudeLogin, setVpsClaudeLogin] = useState<VpsClaudeLoginState | null>(null);
  const vpsLoginPollRef = useRef<number | null>(null);
  const vpsLoginOpenedUrlRef = useRef<string | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [importOpen, setImportOpen] = useState(false);
  const [computeModalOpen, setComputeModalOpen] = useState(false);
  const [miracleModalOpen, setMiracleModalOpen] = useState(false);
  const [miracleSnapshot, setMiracleSnapshot] = useState<MiracleSessionSnapshot | null>(null);
  const [trashModalOpen, setTrashModalOpen] = useState(false);
  const [trashedTasks, setTrashedTasks] = useState<TrashedTaskItem[]>([]);
  const [journalModalOpen, setJournalModalOpen] = useState(false);
  const [journalInitialTab, setJournalInitialTab] = useState<'daily' | 'lab'>('daily');
  const [journalInitialWsId, setJournalInitialWsId] = useState<string | null>(null);
  const [todayActivity, setTodayActivity] = useState<DailyActivityOverview | null>(null);
  const [currentHour, setCurrentHour] = useState<number>(() => new Date().getHours());
  const [eveningDismissedDate, setEveningDismissedDate] = useState<string>(() => {
    try {
      return localStorage.getItem('theteam.eveningNudgeDismissedDate') || '';
    } catch {
      return '';
    }
  });

  // Remote browser pairing auth state + mobile responsive layout state
  const [remoteAuth, setRemoteAuth] = useState<{
    status: 'checking' | 'locked' | 'ready';
    mode: 'local' | 'remote';
    deviceLabel?: string;
  }>(() =>
    isTauriDesktopEnv()
      ? { status: 'ready', mode: 'local' }
      : { status: 'checking', mode: 'local' },
  );
  const { isCompact: isMobileViewport } = useCompactViewport();
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  useEffect(() => {
    if (!isMobileViewport) setMobileSidebarOpen(false);
  }, [isMobileViewport]);

  useEffect(() => {
    if (isTauriDesktopEnv()) return;
    let cancelled = false;
    daemonApi
      .checkRemoteAuth()
      .then((res) => {
        if (cancelled) return;
        if (res.mode === 'remote' && !res.authenticated) {
          setRemoteAuth({ status: 'locked', mode: 'remote' });
        } else {
          setRemoteAuth({ status: 'ready', mode: res.mode, deviceLabel: res.deviceLabel });
        }
      })
      .catch(() => {
        if (!cancelled) {
          // Dev loopback fallback if daemon is still booting
          setRemoteAuth({ status: 'ready', mode: 'local' });
        }
      });
    const unsub = subscribeRemoteUnauthorized(() => {
      setRemoteAuth({ status: 'locked', mode: 'remote' });
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  const handleLogoutRemote = useCallback(async () => {
    try {
      await daemonApi.logoutRemoteDevice();
    } catch {
      // ignore
    }
    setSettingsOpen(false);
    setRemoteAuth({ status: 'locked', mode: 'remote' });
  }, []);
  const [computePolicy, setComputePolicy] = useState<ComputePolicy>(() => {
    try {
      const saved = localStorage.getItem('myharness.computePolicy');
      if (saved === 'local-only' || saved === 'ask' || saved === 'prefer-remote') return saved;
    } catch {
      // ignore
    }
    return 'ask';
  });
  const [preferredComputeNodeId, setPreferredComputeNodeId] = useState<string>(() => {
    try {
      return localStorage.getItem('myharness.preferredComputeNodeId') || '';
    } catch {
      return '';
    }
  });
  const handleChangeComputePolicy = useCallback((next: ComputePolicy) => {
    setComputePolicy(next);
    try {
      localStorage.setItem('myharness.computePolicy', next);
    } catch {
      // ignore
    }
  }, []);
  const handleChangePreferredComputeNodeId = useCallback((nextId: string) => {
    setPreferredComputeNodeId(nextId);
    try {
      localStorage.setItem('myharness.preferredComputeNodeId', nextId);
    } catch {
      // ignore
    }
  }, []);
  const [activeGoal, setActiveGoal] = useState<GoalSession | null>(null);
  const [computeSummary, setComputeSummary] = useState<{
    total: number;
    onlineCount: number;
    runningJobs: number;
  }>({ total: 0, onlineCount: 0, runningJobs: 0 });
  const [computeWatches, setComputeWatches] = useState<ComputeWatchRecord[]>([]);
  const [analyzingWatchId, setAnalyzingWatchId] = useState<string | null>(null);
  const [computeModalTarget, setComputeModalTarget] = useState<{
    nodeId?: 'local' | string;
    tab?: 'status' | 'deploy' | 'jobs';
    jobId?: string | null;
  } | null>(null);

  const openComputeJobLogs = useCallback((nodeId: string, jobId?: string | null) => {
    setComputeModalTarget({
      nodeId: nodeId === 'local' ? 'local' : nodeId,
      tab: 'jobs',
      jobId: jobId ?? null,
    });
    setComputeModalOpen(true);
  }, []);
  const [roundtableOpen, setRoundtableOpen] = useState(false);
  const [roundtableDraft, setRoundtableDraft] = useState('');
  const [newWsModal, setNewWsModal] = useState(false);
  const [newWsName, setNewWsName] = useState('');
  const [newWsPath, setNewWsPath] = useState('');
  const [newWsExtraPaths, setNewWsExtraPaths] = useState<string[]>([]);
  const [newWsExtraInput, setNewWsExtraInput] = useState('');
  const [newWsError, setNewWsError] = useState<string | null>(null);
  const [editWsModal, setEditWsModal] = useState<WorkspaceConfig | null>(null);
  const [editWsName, setEditWsName] = useState('');
  const [editWsRootPath, setEditWsRootPath] = useState('');
  const [editWsExtraPaths, setEditWsExtraPaths] = useState<string[]>([]);
  const [editWsExtraInput, setEditWsExtraInput] = useState('');
  const [editWsError, setEditWsError] = useState<string | null>(null);
  const [savingEditWs, setSavingEditWs] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);

  useEffect(() => {
    activeTaskIdRef.current = activeTaskId;
    if (activeTaskId) {
      setUnreadByTask((prev) => {
        if (!prev[activeTaskId]) return prev;
        const next = { ...prev };
        delete next[activeTaskId];
        return next;
      });
    }
  }, [activeTaskId]);

  useEffect(() => {
    document.documentElement.setAttribute('data-prism-theme', theme);
    try {
      localStorage.setItem('myharness.prismTheme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem('myharness.showMascots', String(showMascots));
      localStorage.setItem('myharness.showAura', String(showAura));
      localStorage.setItem('myharness.smoothCaret', String(smoothCaret));
    } catch {
      // ignore
    }
  }, [showMascots, showAura, smoothCaret]);

  useEffect(() => {
    const scale = Math.round((chatFontSize / 15) * 100) / 100;
    const isTauri = Boolean((window as unknown as { __TAURI__?: unknown }).__TAURI__);
    // Inside Tauri, native WebView zoom scales sidebar + controls + chat text proportionally without double-scaling
    document.documentElement.style.setProperty('--chat-font-size', isTauri ? '15px' : `${chatFontSize}px`);
    document.documentElement.style.setProperty('--chat-line-height', String(chatLineHeight));
    document.documentElement.style.setProperty('--chat-font-family', resolveChatFontFamilyCss(chatFontFamily));
    void setWebviewZoom(scale);
    try {
      localStorage.setItem('myharness.chatFontSize', String(chatFontSize));
      localStorage.setItem('myharness.chatLineHeight', String(chatLineHeight));
      localStorage.setItem('myharness.chatFontFamily', chatFontFamily);
    } catch {
      // ignore
    }
  }, [chatFontSize, chatLineHeight, chatFontFamily]);

  // Global Chrome/VSCode-style zoom shortcuts: Ctrl + / Ctrl - / Ctrl 0
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        setChatFontSize((s) => Math.min(20, s + 1));
      } else if (e.key === '-') {
        e.preventDefault();
        setChatFontSize((s) => Math.max(12, s - 1));
      } else if (e.key === '0') {
        e.preventDefault();
        setChatFontSize(15);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem('myharness.leftSidebarWidth', String(leftSidebarWidth));
      localStorage.setItem('myharness.rightDrawerWidth', String(rightDrawerWidth));
    } catch {
      // ignore
    }
  }, [leftSidebarWidth, rightDrawerWidth]);

  useEffect(() => {
    if (remoteAuth.status !== 'ready') return;
    const el = headerRef.current;
    if (!el) return;
    const update = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setHeaderWidth(w);
    };
    update();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener('orientationchange', update);
    return () => {
      ro.disconnect();
      window.removeEventListener('orientationchange', update);
    };
  }, [remoteAuth.status, isMobileViewport]);

  useEffect(() => {
    const onResize = () => {
      const vw = window.innerWidth;
      const minCenter = 420;
      setLeftSidebarWidth((curLeft) => {
        const rightUsed = rightOpen ? rightDrawerWidth : 0;
        const maxLeft = Math.max(200, Math.min(560, vw - rightUsed - minCenter));
        return curLeft > maxLeft ? maxLeft : curLeft;
      });
      if (rightOpen) {
        setRightDrawerWidth((curRight) => {
          const maxRight = Math.max(300, Math.min(780, vw - leftSidebarWidth - minCenter));
          return curRight > maxRight ? maxRight : curRight;
        });
      }
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [leftSidebarWidth, rightDrawerWidth, rightOpen]);

  useEffect(() => {
    if (!resizingPane) return;
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (e: MouseEvent) => {
      const vw = window.innerWidth;
      const minCenter = 420;
      if (resizingPane === 'left') {
        const rightUsed = rightOpen ? rightDrawerWidth : 0;
        const maxLeft = Math.max(220, Math.min(560, vw - rightUsed - minCenter));
        setLeftSidebarWidth(Math.max(200, Math.min(maxLeft, Math.round(e.clientX))));
      } else {
        const maxRight = Math.max(300, Math.min(780, vw - leftSidebarWidth - minCenter));
        setRightDrawerWidth(Math.max(300, Math.min(maxRight, Math.round(vw - e.clientX))));
      }
    };
    const onMouseUp = () => setResizingPane(null);

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [resizingPane, leftSidebarWidth, rightDrawerWidth, rightOpen]);

  useEffect(() => {
    try {
      localStorage.setItem('myharness.memberConfigs', JSON.stringify(globalMemberConfigs));
    } catch {
      // ignore
    }
  }, [globalMemberConfigs]);

  useEffect(() => {
    try {
      const entries = Object.entries(taskMemberConfigs);
      const bounded = entries.length > 300 ? Object.fromEntries(entries.slice(-300)) : taskMemberConfigs;
      localStorage.setItem('theteam.taskMemberConfigs', JSON.stringify(bounded));
    } catch {
      // ignore
    }
  }, [taskMemberConfigs]);

  const activeConfigTaskKey = activeTaskId ?? (pendingResearchNodeId ? `pending:${pendingResearchNodeId}` : null);
  const memberConfigs = useMemo(
    () =>
      resolveTaskMemberConfigs({
        taskId: activeConfigTaskKey,
        globalConfigs: globalMemberConfigs,
        taskConfigsById: taskMemberConfigs,
        taskRuns: runs.map((r) => r.record),
      }),
    [activeConfigTaskKey, globalMemberConfigs, taskMemberConfigs, runs],
  );

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId) ?? null;
  const activeTasks = activeWorkspaceId ? (tasksByWorkspace[activeWorkspaceId] ?? []) : [];
  const activeTask = activeTasks.find((t) => t.id === activeTaskId) ?? null;
  const activeResearchGraph = activeWorkspaceId ? researchGraphs[activeWorkspaceId] ?? null : null;
  const pendingResearchNode =
    !activeTask && activeResearchGraph?.enabled && pendingResearchNodeId
      ? activeResearchGraph.nodes.find((n) => n.id === pendingResearchNodeId) ?? null
      : null;
  const activeResearchNode =
    activeResearchGraph?.enabled && activeTask?.nodeId
      ? activeResearchGraph.nodes.find((n) => n.id === activeTask.nodeId) ?? null
      : pendingResearchNode;

  const activeWorkspaceIdRef = useRef<string | null>(null);
  const activeTaskNodeIdRef = useRef<string | null>(null);
  const pendingResearchNodeRef = useRef<{ wsId: string; nodeId: string } | null>(null);
  activeWorkspaceIdRef.current = activeWorkspaceId;
  activeTaskNodeIdRef.current = activeTask?.nodeId ?? pendingResearchNode?.id ?? null;

  const refreshResearchGraph = useCallback(async (wsId: string) => {
    try {
      const { graph } = await daemonApi.getResearchGraph(wsId);
      setResearchGraphs((prev) => ({ ...prev, [wsId]: graph }));
      return graph;
    } catch {
      return null;
    }
  }, []);


  const refreshMcpServers = useCallback(async () => {
    try {
      const res = await daemonApi.listMcpServers();
      setMcpServers(res.servers);
    } catch {
      // ignore while daemon boots
    }
  }, []);

  const handleSaveUserProfile = useCallback(async (patch: Partial<UserProfile>) => {
    const { profile } = await daemonApi.saveUserProfile(patch);
    setUserProfile(profile);
    return profile;
  }, []);

  const handleRefreshQuotas = useCallback(async (force = false) => {
    try {
      const [quotaRes, healthRes] = await Promise.all([
        daemonApi.providersQuotas(force),
        force
          ? daemonApi.providersHealth(activeWorkspaceIdRef.current ?? undefined, true).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (healthRes) {
        setProviderHealth(healthRes.providers);
      }
      setProviderQuotas((prev) => {
        const next = { ...prev };
        for (const q of quotaRes.quotas) {
          next[q.provider] = q;
        }
        return next;
      });
    } catch {
      // ignore transient network errors
    }
  }, []);

  const handleConsumeResetCredit = useCallback(async (pid: ProviderId, creditId?: string) => {
    if (pid !== 'codex-local') {
      throw new Error('当前仅 Codex 账户提供额度重置卡接口');
    }
    const res = await daemonApi.consumeCodexResetCredit(creditId);
    if (res.quota) {
      setProviderQuotas((prev) => ({ ...prev, [res.quota!.provider]: res.quota! }));
    } else {
      await handleRefreshQuotas(true);
    }
    return res;
  }, [handleRefreshQuotas]);

  const handleInstallOrUpdateCli = useCallback(async (target: LocalCliInstallTarget) => {
    const res = await daemonApi.installOrUpdateLocalCli(target);
    await handleRefreshQuotas(true);
    return res.result;
  }, [handleRefreshQuotas]);

  const handleToggleMcpServer = useCallback(async (srv: McpServerConfig) => {
    await daemonApi.saveMcpServer({ ...srv, enabled: !srv.enabled });
    await refreshMcpServers();
  }, [refreshMcpServers]);

  const refreshGlobal = useCallback(async (opts?: { forceHealth?: boolean }) => {
    try {
      const currentWsId = activeWorkspaceIdRef.current ?? undefined;
      const [wsRes, vpsRes, healthRes, quotaRes, mcpRes, profileRes, watchesRes, activeRunsRes] = await Promise.all([
        daemonApi.listWorkspaces(),
        daemonApi.listVpsProfiles(),
        daemonApi.providersHealth(currentWsId, opts?.forceHealth),
        daemonApi.providersQuotas(),
        daemonApi.listMcpServers().catch(() => ({ servers: [] as McpServerConfig[] })),
        daemonApi.getUserProfile().catch(() => ({ profile: { displayName: '', avatarPreset: 'prism-blue' } as UserProfile })),
        daemonApi.listComputeWatches().catch(() => ({ watches: [] as ComputeWatchRecord[] })),
        daemonApi.listActiveRuns().catch(() => ({ runs: [] as ActiveRunSummary[] })),
      ]);
      setWorkspaces(wsRes.workspaces);
      setVpsProfiles(vpsRes.profiles);
      setProviderHealth(healthRes.providers);
      setMcpServers(mcpRes.servers);
      setUserProfile(profileRes.profile);
      setComputeWatches(watchesRes.watches);
      const nextActiveByTask: Record<string, string[]> = {};
      for (const r of activeRunsRes.runs) {
        runTaskMapRef.current.set(r.runId, { taskId: r.taskId, workspaceId: r.workspaceId });
        if (!nextActiveByTask[r.taskId]) nextActiveByTask[r.taskId] = [];
        if (!nextActiveByTask[r.taskId].includes(r.runId)) nextActiveByTask[r.taskId].push(r.runId);
      }
      setActiveRunsByTask(nextActiveByTask);
      setProviderQuotas((prev) => {
        const next = { ...prev };
        for (const q of quotaRes.quotas) {
          next[q.provider] = q;
        }
        return next;
      });

      // Load task lists for all projects so the Antigravity/Claude Code project folder tree renders immediately
      const taskPairs = await Promise.all(
        wsRes.workspaces.map(async (w) => {
          const r = await daemonApi.listTasks(w.id).catch(() => ({ tasks: [] as TaskState[] }));
          return [w.id, r.tasks] as const;
        }),
      );
      const map: Record<string, TaskState[]> = {};
      for (const [wid, list] of taskPairs) {
        map[wid] = list;
      }
      setTasksByWorkspace(map);
      daemonApi
        .listTrashedTasks()
        .then((r) => setTrashedTasks(r.tasks))
        .catch(() => {});
      {
        const now = new Date();
        const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        daemonApi
          .getDailyActivityOverview(todayKey)
          .then((r) => setTodayActivity(r.overview))
          .catch(() => {});
      }

      // Preload research graphs for workspaces that have research mode enabled
      const researchWorkspaces = wsRes.workspaces.filter((w) => w.researchEnabled);
      if (researchWorkspaces.length > 0) {
        const graphPairs = await Promise.all(
          researchWorkspaces.map(async (w) => {
            const g = await daemonApi.getResearchGraph(w.id).catch(() => null);
            return [w.id, g?.graph ?? null] as const;
          }),
        );
        setResearchGraphs((prev) => {
          const next = { ...prev };
          for (const [wid, graph] of graphPairs) {
            if (graph) next[wid] = graph;
          }
          return next;
        });
      }

      setExpandedWsIds((prev) => {
        const next = { ...prev };
        for (const w of wsRes.workspaces) {
          if (next[w.id] === undefined) next[w.id] = true;
        }
        return next;
      });

      if (!activeWorkspaceIdRef.current && wsRes.workspaces.length > 0) {
        const firstId = wsRes.workspaces[0].id;
        setActiveWorkspaceId(firstId);
        if (map[firstId]?.[0]) {
          setActiveTaskId(map[firstId][0].id);
        }
      }
    } catch {
      // Daemon might still be booting
    }
  }, []);

  useEffect(() => {
    if (remoteAuth.status !== 'ready') return;
    void refreshGlobal();
  }, [refreshGlobal, remoteAuth.status]);

  const refreshTodayActivity = useCallback(async () => {
    if (remoteAuth.status !== 'ready') return;
    const now = new Date();
    setCurrentHour(now.getHours());
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    try {
      const res = await daemonApi.getDailyActivityOverview(todayKey);
      setTodayActivity(res.overview);
    } catch {
      // ignore if daemon booting
    }
  }, [remoteAuth.status]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void refreshTodayActivity();
    }, 5 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [refreshTodayActivity]);

  const refreshSkills = useCallback(async () => {
    if (remoteAuth.status !== 'ready') return;
    try {
      const res = await daemonApi.listSkills(activeWorkspaceId ?? undefined);
      setSkills(res.skills);
    } catch {
      // ignore if daemon booting
    }
  }, [activeWorkspaceId, remoteAuth.status]);

  useEffect(() => {
    void refreshSkills();
  }, [refreshSkills]);

  const refreshWorkspaceData = useCallback(async (wsId: string) => {
    const [taskRes, artRes] = await Promise.all([
      daemonApi.listTasks(wsId),
      daemonApi.listArtifacts(wsId),
    ]);
    setTasksByWorkspace((prev) => ({ ...prev, [wsId]: taskRes.tasks }));
    setArtifacts(artRes.artifacts);
    setActiveTaskId((prev) => {
      if (pendingResearchNodeRef.current?.wsId === wsId) {
        return prev && taskRes.tasks.some((t) => t.id === prev) ? prev : null;
      }
      return prev && taskRes.tasks.some((t) => t.id === prev) ? prev : taskRes.tasks[0]?.id ?? null;
    });
  }, []);

  const handleOpenResearchNode = useCallback(
    async (node: ResearchNode) => {
      setResearchCanvasOpen(false);
      setResearchViews((prev) => ({ ...prev, [node.workspaceId]: 'research' }));
      const existingTasks = tasksByWorkspace[node.workspaceId] ?? [];
      const boundTask = existingTasks.find((t) => t.nodeId === node.id);
      if (boundTask) {
        pendingResearchNodeRef.current = null;
        setPendingResearchNodeId(null);
        setActiveWorkspaceId(node.workspaceId);
        setActiveTaskId(boundTask.id);
        return;
      }
      // Lazy materialization: preview unbound research nodes without spawning empty DB tasks!
      // A real task is created automatically only when the user actually sends a message.
      pendingResearchNodeRef.current = { wsId: node.workspaceId, nodeId: node.id };
      setPendingResearchNodeId(node.id);
      setActiveWorkspaceId(node.workspaceId);
      setActiveTaskId(null);
      setRuns([]);
      setRunsTotalCount(0);
      setRunsHasMore(false);
      setContextPack(null);
    },
    [tasksByWorkspace],
  );

  useEffect(() => {
    setResearchCanvasOpen(false);
    if (pendingResearchNodeRef.current && pendingResearchNodeRef.current.wsId !== activeWorkspaceId) {
      pendingResearchNodeRef.current = null;
      setPendingResearchNodeId(null);
    }
    if (activeWorkspaceId) {
      void refreshWorkspaceData(activeWorkspaceId);
      void refreshResearchGraph(activeWorkspaceId);
    } else {
      setActiveTaskId(null);
      setArtifacts([]);
    }
  }, [activeWorkspaceId, refreshResearchGraph, refreshWorkspaceData]);

  const refreshContextPack = useCallback(async () => {
    if (!activeTaskId) {
      setContextPack(null);
      return;
    }
    const overrides = Array.from(disabledContextIds).map((id) => ({ id, enabled: false }));
    try {
      const { pack } = await daemonApi.buildContextPack(activeTaskId, {
        overrides,
        extraFilePaths: extraFiles,
        includeGitDiff,
      });
      setContextPack(pack);
    } catch {
      setContextPack(null);
    }
  }, [activeTaskId, disabledContextIds, extraFiles, includeGitDiff]);

  useEffect(() => {
    void refreshContextPack();
  }, [refreshContextPack]);

  useEffect(() => {
    setOneShotFresh((armed) => {
      if (armed) setSessionStrategy('resume');
      return false;
    });
  }, [activeTaskId]);

  const taskLoadSeqRef = useRef(0);
  const taskRunsCacheRef = useRef<
    Map<string, { runs: LiveRunView[]; totalCount: number; hasMore: boolean; oldestSeq?: number }>
  >(new Map());

  const saveTaskCacheSnapshot = useCallback(
    (taskId: string, snap: { runs: LiveRunView[]; totalCount: number; hasMore: boolean; oldestSeq?: number }) => {
      const cache = taskRunsCacheRef.current;
      cache.delete(taskId);
      cache.set(taskId, snap);
      if (cache.size > 10) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey) cache.delete(oldestKey);
      }
    },
    [],
  );

  // Keep the active task's LRU cache warm as live WS events stream in
  useEffect(() => {
    if (!activeTaskId) return;
    if (runs.length > 0 && runs[0].record.taskId !== activeTaskId) return;
    if (runs.length === 0 && runsTotalCount > 0) return;
    saveTaskCacheSnapshot(activeTaskId, {
      runs,
      totalCount: runsTotalCount,
      hasMore: runsHasMore,
      oldestSeq: runsOldestSeq,
    });
  }, [activeTaskId, runs, runsTotalCount, runsHasMore, runsOldestSeq, saveTaskCacheSnapshot]);

  const loadTaskRuns = useCallback(async (taskId: string) => {
    const seq = ++taskLoadSeqRef.current;
    let page: Awaited<ReturnType<typeof daemonApi.listRuns>>;
    try {
      page = await daemonApi.listRuns(taskId, { limit: 12 });
    } catch {
      return;
    }
    if (seq !== taskLoadSeqRef.current) return;

    // Immediately render the latest page text so cold task switches paint without waiting for event replay,
    // while preserving already-hydrated tool/thinking views for matching run IDs (zero flicker on cached switch).
    setRunsTotalCount(page.totalCount);
    setRunsHasMore(page.hasMore);
    setRunsOldestSeq(page.oldestSeq);
    setRuns((prev) => {
      const prevById = new Map(prev.map((r) => [r.record.id, r]));
      return page.runs.map((rec) => {
        const existing = prevById.get(rec.id);
        if (existing) {
          return {
            ...existing,
            record: rec,
            text:
              rec.status === 'running' && existing.text.length > rec.finalText.length
                ? existing.text
                : rec.finalText || existing.text,
          };
        }
        return {
          record: rec,
          thinking: '',
          text: rec.finalText,
          tools: [],
          approvals: [],
          questions: [],
          artifacts: [],
          handoffUpdated: false,
        };
      });
    });

    // Replay persisted events for ALL running runs + the latest 6 runs in ONE batch request.
    const hydrateIds = new Set<string>();
    for (const rec of page.runs) {
      if (rec.status === 'running') hydrateIds.add(rec.id);
    }
    for (const rec of page.runs.slice(-6)) {
      hydrateIds.add(rec.id);
    }
    if (hydrateIds.size === 0) return;

    const idList = Array.from(hydrateIds);
    const eventsById = new Map<string, NormalizedEvent[]>();
    try {
      const { eventsByRunId } = await daemonApi.listRunEventsBatch(idList);
      for (const rid of idList) {
        eventsById.set(rid, eventsByRunId[rid] ?? []);
      }
    } catch {
      const fallbackEntries = await Promise.all(
        idList.map(async (rid) => {
          try {
            const { events } = await daemonApi.listRunEvents(rid);
            return [rid, events] as const;
          } catch {
            return [rid, [] as NormalizedEvent[]] as const;
          }
        }),
      );
      for (const [rid, evs] of fallbackEntries) eventsById.set(rid, evs);
    }
    if (seq !== taskLoadSeqRef.current) return;

    setRuns((prev) => {
      const prevById = new Map(prev.map((r) => [r.record.id, r]));
      return page.runs.map((rec) => {
        const evs = eventsById.get(rec.id);
        const existing = prevById.get(rec.id);
        const hydrated: LiveRunView =
          evs && evs.length > 0
            ? hydrateRunFromEvents(rec, evs)
            : existing
              ? { ...existing, record: rec, text: rec.finalText || existing.text }
              : {
                  record: rec,
                  thinking: '',
                  text: rec.finalText,
                  tools: [],
                  approvals: [],
                  questions: [],
                  artifacts: [],
                  handoffUpdated: false,
                };
        if (rec.status === 'running' && existing) {
          if (existing.text.length > hydrated.text.length && existing.text.startsWith(hydrated.text)) {
            hydrated.text = existing.text;
          }
          if (existing.thinking.length > hydrated.thinking.length && existing.thinking.startsWith(hydrated.thinking)) {
            hydrated.thinking = existing.thinking;
          }
        }
        return hydrated;
      });
    });
  }, []);

  const handleLoadEarlierRuns = useCallback(async () => {
    if (!activeTaskId || !runsHasMore || loadingMoreRuns || runsOldestSeq === undefined) return;
    setLoadingMoreRuns(true);
    try {
      const page = await daemonApi.listRuns(activeTaskId, { limit: 12, beforeSeq: runsOldestSeq });
      setRunsTotalCount(page.totalCount);
      setRunsHasMore(page.hasMore);
      setRunsOldestSeq(page.oldestSeq);
      setRuns((prev) => {
        const existing = new Set(prev.map((r) => r.record.id));
        const older: LiveRunView[] = page.runs
          .filter((rec) => !existing.has(rec.id))
          .map((rec) => ({
            record: rec,
            thinking: '',
            text: rec.finalText,
            tools: [],
            approvals: [],
            questions: [],
            artifacts: [],
            handoffUpdated: false,
          }));
        return [...older, ...prev];
      });
    } finally {
      setLoadingMoreRuns(false);
    }
  }, [activeTaskId, runsHasMore, loadingMoreRuns, runsOldestSeq]);

  useEffect(() => {
    const cached = activeTaskId ? taskRunsCacheRef.current.get(activeTaskId) : undefined;
    if (cached) {
      // Instant 0ms restore from LRU memory cache, then silently reconcile with daemon below
      setRuns(cached.runs);
      setRunsTotalCount(cached.totalCount);
      setRunsHasMore(cached.hasMore);
      setRunsOldestSeq(cached.oldestSeq);
    } else {
      // Clear previous task's runs immediately so switching chats while reconnecting
      // never leaves stale messages from another conversation under the new title.
      setRuns([]);
      setRunsTotalCount(0);
      setRunsHasMore(false);
      setRunsOldestSeq(undefined);
    }
    setActiveGoal(null);
    if (activeTaskId) {
      void loadTaskRuns(activeTaskId);
      void daemonApi
        .listGoals(activeTaskId)
        .then(({ active, goals }) => {
          if (activeTaskIdRef.current !== activeTaskId) return;
          setActiveGoal(active ?? goals[0] ?? null);
        })
        .catch(() => {});
    }
  }, [activeTaskId, loadTaskRuns]);

  // Keep latest callbacks in refs so switching chats/projects or toggling Context Pack items
  // never tears down and reconnects the live WebSocket (which previously caused SSH health storms).
  const refreshGlobalRef = useRef(refreshGlobal);
  const refreshContextPackRef = useRef(refreshContextPack);
  const refreshWorkspaceDataRef = useRef(refreshWorkspaceData);
  const refreshResearchGraphRef = useRef(refreshResearchGraph);
  const refreshTodayActivityRef = useRef(refreshTodayActivity);
  const loadTaskRunsRef = useRef(loadTaskRuns);
  refreshGlobalRef.current = refreshGlobal;
  refreshContextPackRef.current = refreshContextPack;
  refreshWorkspaceDataRef.current = refreshWorkspaceData;
  refreshResearchGraphRef.current = refreshResearchGraph;
  refreshTodayActivityRef.current = refreshTodayActivity;
  loadTaskRunsRef.current = loadTaskRuns;

  // Live WebSocket subscription
  useEffect(() => {
    if (remoteAuth.status !== 'ready') return;
    return subscribeEvents(
      (ev: NormalizedEvent) => {
        if (ev.type === 'quota.updated') {
          setProviderQuotas((prev) => {
            const cur = prev[ev.quota.provider];
            const merged =
              ev.quota.resetCreditsAvailable === undefined &&
              ev.quota.resetCredits === undefined &&
              (cur?.resetCreditsAvailable !== undefined || cur?.resetCredits !== undefined)
                ? {
                    ...ev.quota,
                    resetCreditsAvailable: cur.resetCreditsAvailable,
                    resetCredits: cur.resetCredits,
                  }
                : ev.quota;
            return { ...prev, [ev.quota.provider]: merged };
          });
          return;
        }
        if (ev.type === 'run.created') {
          runTaskMapRef.current.set(ev.record.id, {
            taskId: ev.record.taskId,
            workspaceId: ev.record.workspaceId,
          });
          if (ev.record.status === 'running' || ev.record.status === 'queued') {
            setActiveRunsByTask((prev) => {
              const cur = prev[ev.record.taskId] ?? [];
              if (cur.includes(ev.record.id)) return prev;
              return { ...prev, [ev.record.taskId]: [...cur, ev.record.id] };
            });
          }
          if (ev.record.taskId !== activeTaskIdRef.current) return;
          setRuns((prev) => {
            if (prev.some((r) => r.record.id === ev.record.id)) return prev;
            setRunsTotalCount((c) => c + 1);
            return [
              ...prev,
              {
                record: ev.record,
                thinking: '',
                text: ev.record.finalText || '',
                tools: [],
                approvals: [],
                questions: [],
                artifacts: [],
                handoffUpdated: false,
              },
            ];
          });
          return;
        }
        if (ev.type === 'run.cancelled') {
          const meta = runTaskMapRef.current.get(ev.runId);
          if (meta) {
            runTaskMapRef.current.delete(ev.runId);
            setActiveRunsByTask((prev) => {
              const cur = prev[meta.taskId];
              if (!cur) return prev;
              const filtered = cur.filter((id) => id !== ev.runId);
              if (filtered.length === 0) {
                const next = { ...prev };
                delete next[meta.taskId];
                return next;
              }
              return { ...prev, [meta.taskId]: filtered };
            });
          }
          setRuns((prev) => {
            if (!prev.some((r) => r.record.id === ev.runId)) return prev;
            setRunsTotalCount((c) => Math.max(0, c - 1));
            return prev.filter((r) => r.record.id !== ev.runId);
          });
          return;
        }
        if (ev.type === 'run.queued' || ev.type === 'run.started') {
          const meta = runTaskMapRef.current.get(ev.runId);
          if (meta) {
            setActiveRunsByTask((prev) => {
              const cur = prev[meta.taskId] ?? [];
              if (cur.includes(ev.runId)) return prev;
              return { ...prev, [meta.taskId]: [...cur, ev.runId] };
            });
          }
        } else if (ev.type === 'approval.required' || ev.type === 'question.required') {
          const meta = runTaskMapRef.current.get(ev.runId);
          if (meta && meta.taskId !== activeTaskIdRef.current) {
            setUnreadByTask((prev) => ({ ...prev, [meta.taskId]: 'waiting' }));
          }
        } else if (ev.type === 'run.completed') {
          const meta = runTaskMapRef.current.get(ev.runId);
          if (meta) {
            runTaskMapRef.current.delete(ev.runId);
            setActiveRunsByTask((prev) => {
              const cur = prev[meta.taskId];
              if (!cur) return prev;
              const filtered = cur.filter((id) => id !== ev.runId);
              if (filtered.length === 0) {
                const next = { ...prev };
                delete next[meta.taskId];
                return next;
              }
              return { ...prev, [meta.taskId]: filtered };
            });
            const doneIso = new Date(ev.ts).toISOString();
            setTasksByWorkspace((prev) => {
              const list = prev[meta.workspaceId];
              if (!list) return prev;
              return {
                ...prev,
                [meta.workspaceId]: list.map((item) =>
                  item.id === meta.taskId ? { ...item, updatedAt: doneIso } : item,
                ),
              };
            });
            if (meta.taskId !== activeTaskIdRef.current && ev.exitCode !== 130) {
              setUnreadByTask((prev) => ({
                ...prev,
                [meta.taskId]: ev.exitCode === 0 ? 'completed' : 'error',
              }));
            }
          }
          if (ev.exitCode === 0) {
            void refreshTodayActivityRef.current();
          }
        }
        setRuns((prev) =>
          prev.map((item) => {
            if (item.record.id !== ev.runId) return item;
            switch (ev.type) {
              case 'run.queued':
                return {
                  ...item,
                  queuePosition: ev.position,
                  record: { ...item.record, status: 'queued' },
                };
              case 'run.started':
                return {
                  ...item,
                  queuePosition: undefined,
                  record: {
                    ...item.record,
                    status: 'running',
                    startedAt:
                      item.record.status === 'queued'
                        ? new Date(ev.ts).toISOString()
                        : item.record.startedAt,
                    sessionId: ev.sessionId ?? item.record.sessionId,
                  },
                };
              case 'text.delta':
                return { ...item, text: item.text + ev.delta };
              case 'thinking.delta':
                return { ...item, thinking: item.thinking + ev.delta };
              case 'status.updated':
                return { ...item, liveStatus: ev.status };
              case 'tool.started':
                return {
                  ...item,
                  tools: [
                    ...item.tools,
                    {
                      callId: ev.callId,
                      toolName: ev.toolName,
                      inputSummary: ev.inputSummary,
                      finished: false,
                    },
                  ],
                };
              case 'tool.finished':
                return {
                  ...item,
                  tools: item.tools.map((t) =>
                    t.callId === ev.callId
                      ? {
                          ...t,
                          finished: true,
                          ok: ev.ok,
                          outputSummary: ev.outputSummary,
                          durationMs: ev.durationMs,
                        }
                      : t,
                  ),
                };
              case 'approval.required':
                return {
                  ...item,
                  approvals: [...item.approvals, { request: ev.request }],
                };
              case 'approval.updated':
                return {
                  ...item,
                  approvals: item.approvals.map((a) =>
                    a.request.approvalId === ev.request.approvalId ? { ...a, request: ev.request } : a,
                  ),
                };
              case 'approval.resolved':
                return {
                  ...item,
                  approvals: item.approvals.map((a) =>
                    a.request.approvalId === ev.approvalId ? { ...a, decision: ev.decision } : a,
                  ),
                };
              case 'question.required':
                return {
                  ...item,
                  questions: item.questions.some((q) => q.request.questionId === ev.request.questionId)
                    ? item.questions
                    : [...item.questions, { request: ev.request }],
                };
              case 'question.answered':
                return {
                  ...item,
                  questions: item.questions.map((q) =>
                    q.request.questionId === ev.questionId ? { ...q, resolution: ev.resolution } : q,
                  ),
                };
              case 'artifact.detected':
                setArtifacts((arts) => [ev.artifact, ...arts.filter((a) => !isSameArtifact(a, ev.artifact))]);
                return {
                  ...item,
                  artifacts: [
                    ...item.artifacts.filter((a) => !isSameArtifact(a, ev.artifact)),
                    ev.artifact,
                  ],
                };
              case 'handoff.extracted':
                void refreshContextPackRef.current();
                return { ...item, handoffUpdated: true };
              case 'usage.updated':
                return {
                  ...item,
                  record: {
                    ...item.record,
                    inputTokens: ev.inputTokens ?? item.record.inputTokens,
                    outputTokens: ev.outputTokens ?? item.record.outputTokens,
                    cachedTokens: ev.cachedTokens ?? item.record.cachedTokens,
                    contextTokens: ev.contextTokens ?? item.record.contextTokens,
                  },
                };
              case 'run.error':
                return { ...item, error: item.error ? `${item.error}\n${ev.message}` : ev.message };
              case 'run.completed':
                return {
                  ...item,
                  text: typeof ev.finalText === 'string' && ev.finalText.length > 0 ? ev.finalText : item.text,
                  record: {
                    ...item.record,
                    status: ev.exitCode === 0 ? 'completed' : ev.exitCode === 130 ? 'aborted' : 'error',
                    sessionId: ev.sessionId ?? item.record.sessionId,
                    finalText:
                      typeof ev.finalText === 'string' && ev.finalText.length > 0
                        ? ev.finalText
                        : item.record.finalText,
                    finishedAt: new Date(ev.ts).toISOString(),
                  },
                };
              default:
                return item;
            }
          }),
        );
      },
      (connected) => {
        setDaemonConnected(connected);
        if (connected) {
          void refreshGlobalRef.current();
          if (activeTaskIdRef.current) {
            void loadTaskRunsRef.current(activeTaskIdRef.current);
          }
        }
      },
      (ev: ResearchUpdatedEvent) => {
        const ws = ev.workspaceId ?? activeWorkspaceIdRef.current;
        if (ws) {
          void refreshResearchGraphRef.current(ws);
          void daemonApi
            .listTasks(ws)
            .then(({ tasks }) => {
              setTasksByWorkspace((prev) => ({ ...prev, [ws]: tasks }));
            })
            .catch(() => {});
        }
        if (activeTaskNodeIdRef.current) {
          void refreshContextPackRef.current();
        }
      },
      (ev: ComputeWatchUpdatedEvent) => {
        setComputeWatches((prev) => {
          if (ev.watch.dismissed) {
            return prev.filter((w) => w.id !== ev.watch.id);
          }
          const exists = prev.some((w) => w.id === ev.watch.id);
          return exists
            ? prev.map((w) => (w.id === ev.watch.id ? ev.watch : w))
            : [ev.watch, ...prev];
        });
        if (ev.watch.status === 'completed' || ev.watch.status === 'failed' || ev.watch.status === 'killed') {
          if (
            !ev.watch.silent &&
            !ev.watch.dismissed &&
            typeof document !== 'undefined' &&
            document.hidden &&
            typeof Notification !== 'undefined' &&
            Notification.permission === 'granted'
          ) {
            const title = `${ev.watch.nodeName} · ${
              ev.watch.status === 'completed'
                ? '后台计算已完成'
                : ev.watch.status === 'killed'
                  ? '后台任务已终止'
                  : '后台计算失败'
            }`;
            try {
              new Notification(title, {
                body: `${ev.watch.label}（${ev.watch.kind.toUpperCase()}）`,
              });
            } catch {
              // ignore notification permission errors
            }
          }
        }
        if (ev.watch.status === 'completed' && ev.watch.pulledFiles.length > 0 && ev.watch.workspaceId === activeWorkspaceIdRef.current) {
          void refreshWorkspaceDataRef.current(ev.watch.workspaceId);
        }
      },
      (ev: MiracleUpdatedEvent) => {
        setMiracleSnapshot(ev.snapshot);
      },
      (ev: GoalUpdatedEvent) => {
        if (ev.goal.taskId === activeTaskIdRef.current) {
          setActiveGoal(ev.goal);
        }
      },
    );
  }, [remoteAuth.status]);

  const handlePickFolder = async () => {
    setPickingFolder(true);
    try {
      const selected = await pickLocalFolder();
      if (selected) {
        setNewWsPath(selected);
        if (!newWsName.trim()) {
          const base = selected.split(/[\\/]/).filter(Boolean).pop();
          if (base) setNewWsName(base);
        }
      }
    } finally {
      setPickingFolder(false);
    }
  };

  const isAbsoluteLocalPath = (raw: string): boolean => {
    const clean = raw.trim().replace(/^["']+|["']+$/g, '').trim();
    return /^[A-Za-z]:[\\/]/.test(clean) || /^\\\\[^\\]+[\\/][^\\]+/.test(clean) || clean.startsWith('/');
  };

  const handleCreateWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedPath = newWsPath.trim().replace(/^["']+|["']+$/g, '').trim();
    if (!cleanedPath) return;
    if (!isAbsoluteLocalPath(cleanedPath)) {
      setNewWsError(
        `请填写带盘符的完整目录路径（例如 D:\\Works\\${cleanedPath}），或点击右侧「浏览...」选择文件夹。`,
      );
      return;
    }
    setNewWsError(null);
    try {
      const { workspace } = await daemonApi.createWorkspace({
        name: newWsName.trim() || cleanedPath.split(/[\\/]/).filter(Boolean).pop() || 'Project',
        rootPath: cleanedPath,
        extraRootPaths: newWsExtraPaths.length > 0 ? newWsExtraPaths : undefined,
        vpsProfileId: vpsProfiles[0]?.id,
      });
      const { task } = await daemonApi.createTask(workspace.id, { title: '新对话' });
      setNewWsModal(false);
      setNewWsName('');
      setNewWsPath('');
      setNewWsExtraPaths([]);
      setNewWsError(null);
      setExpandedWsIds((prev) => ({ ...prev, [workspace.id]: true }));
      await refreshGlobal();
      setActiveWorkspaceId(workspace.id);
      setActiveTaskId(task.id);
    } catch (err) {
      setNewWsError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenEditWorkspace = (ws: WorkspaceConfig) => {
    setEditWsModal(ws);
    setEditWsName(ws.name);
    setEditWsRootPath(ws.rootPath);
    setEditWsExtraPaths(ws.extraRootPaths ? [...ws.extraRootPaths] : []);
    setEditWsExtraInput('');
    setEditWsError(null);
  };

  const appendUniqueFolder = (list: string[], candidate: string, primaryRoot: string) => {
    const clean = candidate.trim();
    if (!clean) return list;
    const norm = (p: string) => p.trim().replace(/[\\/]+$/, '').toLowerCase();
    if (norm(clean) === norm(primaryRoot)) return list;
    if (list.some((p) => norm(p) === norm(clean))) return list;
    return [...list, clean];
  };

  const handlePickExtraFolder = async (target: 'new' | 'edit') => {
    setPickingFolder(true);
    try {
      const selected = await pickLocalFolder();
      if (!selected) return;
      if (target === 'new') {
        setNewWsExtraPaths((prev) => appendUniqueFolder(prev, selected, newWsPath));
      } else {
        setEditWsExtraPaths((prev) => appendUniqueFolder(prev, selected, editWsRootPath));
      }
    } finally {
      setPickingFolder(false);
    }
  };

  const handlePickEditRootFolder = async () => {
    setPickingFolder(true);
    try {
      const selected = await pickLocalFolder();
      if (selected) {
        setEditWsRootPath(selected);
        const norm = (p: string) => p.trim().replace(/[\\/]+$/, '').toLowerCase();
        setEditWsExtraPaths((prev) => prev.filter((p) => norm(p) !== norm(selected)));
      }
    } finally {
      setPickingFolder(false);
    }
  };

  const handleSaveEditWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedRoot = editWsRootPath.trim().replace(/^["']+|["']+$/g, '').trim();
    if (!editWsModal || !cleanedRoot || savingEditWs) return;
    if (!isAbsoluteLocalPath(cleanedRoot)) {
      setEditWsError(
        `主工作目录必须是带盘符的完整路径（例如 D:\\Works\\${cleanedRoot}），请点击「浏览...」或补全路径。`,
      );
      return;
    }
    setEditWsError(null);
    setSavingEditWs(true);
    try {
      const mergedExtras = editWsExtraInput.trim()
        ? appendUniqueFolder(editWsExtraPaths, editWsExtraInput, cleanedRoot)
        : editWsExtraPaths;
      const { workspace } = await daemonApi.updateWorkspace(editWsModal.id, {
        name: editWsName.trim() || editWsModal.name,
        rootPath: cleanedRoot,
        extraRootPaths: mergedExtras,
      });
      setWorkspaces((prev) => prev.map((w) => (w.id === workspace.id ? workspace : w)));
      setEditWsModal(null);
      setEditWsError(null);
      if (workspace.id === activeWorkspaceId) {
        await refreshWorkspaceData(workspace.id);
        await refreshContextPack();
      }
    } catch (err) {
      setEditWsError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEditWs(false);
    }
  };

  const handleCreateQuickTask = async (wsId?: string) => {
    const targetWsId = wsId ?? activeWorkspaceId;
    if (!targetWsId) {
      setNewWsModal(true);
      return;
    }
    const { task } = await daemonApi.createTask(targetWsId, { title: '新对话' });
    pendingResearchNodeRef.current = null;
    setPendingResearchNodeId(null);
    setExpandedWsIds((prev) => ({ ...prev, [targetWsId]: true }));
    setActiveWorkspaceId(targetWsId);
    await refreshWorkspaceData(targetWsId);
    setActiveTaskId(task.id);
  };

  const handleStartRenameWorkspace = (ws: WorkspaceConfig) => {
    wsRenameCancelledRef.current = false;
    setRenamingTaskId(null);
    setRenamingWsId(ws.id);
    setWsRenameDraft(ws.name);
  };

  const handleRenameWorkspaceSubmit = async (wsId: string) => {
    if (wsRenameCancelledRef.current) {
      wsRenameCancelledRef.current = false;
      setRenamingWsId(null);
      return;
    }
    const clean = wsRenameDraft.trim();
    const current = workspaces.find((w) => w.id === wsId);
    setRenamingWsId(null);
    if (!clean || (current && clean === current.name)) return;
    const { workspace } = await daemonApi.updateWorkspace(wsId, { name: clean });
    setWorkspaces((prev) => prev.map((w) => (w.id === wsId ? workspace : w)));
  };

  const handleRenameTaskSubmit = async (wsId: string, taskId: string) => {
    const clean = renameDraft.trim();
    setRenamingTaskId(null);
    if (!clean) return;
    await daemonApi.renameTask(taskId, clean);
    await refreshWorkspaceData(wsId);
  };

  const refreshTrashedTasks = useCallback(async () => {
    try {
      const res = await daemonApi.listTrashedTasks();
      setTrashedTasks(res.tasks);
    } catch {
      // ignore transient error
    }
  }, []);

  const handleDeleteTask = async (wsId: string, taskId: string) => {
    await daemonApi.deleteTask(taskId);
    const { tasks: nextTasks } = await daemonApi.listTasks(wsId);
    setTasksByWorkspace((prev) => ({ ...prev, [wsId]: nextTasks }));
    if (activeTaskId === taskId) {
      setActiveTaskId(nextTasks.find((t) => t.status === 'active')?.id ?? nextTasks[0]?.id ?? null);
    }
    await refreshTrashedTasks();
  };

  const handleRestoreTrashedTask = async (trashed: TrashedTaskItem) => {
    const { task } = await daemonApi.restoreTask(trashed.id);
    const { tasks: nextTasks } = await daemonApi.listTasks(task.workspaceId);
    setTasksByWorkspace((prev) => ({ ...prev, [task.workspaceId]: nextTasks }));
    await refreshTrashedTasks();
    setExpandedWsIds((prev) => ({ ...prev, [task.workspaceId]: true }));
    setActiveWorkspaceId(task.workspaceId);
    setActiveTaskId(task.id);
    setTrashModalOpen(false);
  };

  const handlePermanentDeleteTrashedTask = async (taskId: string) => {
    await daemonApi.deleteTask(taskId, { permanent: true });
    await refreshTrashedTasks();
  };

  const handleEmptyTrash = async () => {
    await daemonApi.emptyTrash();
    await refreshTrashedTasks();
  };

  const handleMoveWorkspace = async (wsId: string, dir: 'up' | 'down' | 'top') => {
    const idx = workspaces.findIndex((w) => w.id === wsId);
    if (idx === -1) return;
    const next = [...workspaces];
    if (dir === 'top') {
      if (idx === 0) return;
      const [item] = next.splice(idx, 1);
      next.unshift(item);
    } else if (dir === 'up') {
      if (idx === 0) return;
      [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
    } else {
      if (idx >= next.length - 1) return;
      [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
    }
    setWorkspaces(next);
    const res = await daemonApi.reorderWorkspaces({ orderedIds: next.map((w) => w.id) });
    setWorkspaces(res.workspaces);
  };

  const handleResetWorkspaceOrder = async () => {
    const res = await daemonApi.reorderWorkspaces({ reset: true });
    setWorkspaces(res.workspaces);
  };

  const handleTogglePinTask = async (wsId: string, task: TaskState) => {
    await daemonApi.updateTask(task.id, { pinned: !task.pinned });
    const { tasks: nextTasks } = await daemonApi.listTasks(wsId);
    setTasksByWorkspace((prev) => ({ ...prev, [wsId]: nextTasks }));
  };

  const handleMoveTask = async (wsId: string, task: TaskState, dir: 'up' | 'down') => {
    const allTasks = tasksByWorkspace[wsId] ?? [];
    const sameGroup = allTasks.filter(
      (t) => t.status === task.status && Boolean(t.pinned) === Boolean(task.pinned),
    );
    const groupIdx = sameGroup.findIndex((t) => t.id === task.id);
    if (groupIdx === -1) return;
    const targetIdx = dir === 'up' ? groupIdx - 1 : groupIdx + 1;
    if (targetIdx < 0 || targetIdx >= sameGroup.length) return;

    const reorderedGroup = [...sameGroup];
    [reorderedGroup[groupIdx], reorderedGroup[targetIdx]] = [
      reorderedGroup[targetIdx],
      reorderedGroup[groupIdx],
    ];

    const res = await daemonApi.reorderTasks(wsId, { orderedIds: reorderedGroup.map((t) => t.id) });
    setTasksByWorkspace((prev) => ({ ...prev, [wsId]: res.tasks }));
  };

  const handleResetTaskOrder = async (wsId: string) => {
    const res = await daemonApi.reorderTasks(wsId, { reset: true });
    setTasksByWorkspace((prev) => ({ ...prev, [wsId]: res.tasks }));
  };

  const handleToggleArchiveTask = async (wsId: string, task: TaskState) => {
    const nextStatus = task.status === 'archived' ? 'active' : 'archived';
    await daemonApi.updateTask(task.id, { status: nextStatus });
    const { tasks: nextTasks } = await daemonApi.listTasks(wsId);
    setTasksByWorkspace((prev) => ({ ...prev, [wsId]: nextTasks }));
    if (nextStatus === 'archived' && activeTaskId === task.id) {
      setActiveTaskId(nextTasks.find((t) => t.status === 'active')?.id ?? null);
    }
  };

  const handleMoveTaskToWorkspace = async (sourceWsId: string, taskId: string, targetWsId: string) => {
    if (sourceWsId === targetWsId) return;
    await daemonApi.updateTask(taskId, { workspaceId: targetWsId });
    const [srcRes, dstRes] = await Promise.all([
      daemonApi.listTasks(sourceWsId),
      daemonApi.listTasks(targetWsId),
    ]);
    setTasksByWorkspace((prev) => ({
      ...prev,
      [sourceWsId]: srcRes.tasks,
      [targetWsId]: dstRes.tasks,
    }));
    setExpandedWsIds((prev) => ({ ...prev, [targetWsId]: true }));
    if (activeTaskId === taskId) {
      setActiveWorkspaceId(targetWsId);
    }
    await Promise.all([refreshResearchGraph(sourceWsId), refreshResearchGraph(targetWsId)]);
    if (activeTaskId === taskId) {
      void refreshContextPack();
    }
  };

  const handleToggleResearchMode = useCallback(
    async (ws: WorkspaceConfig, forceEnabled?: boolean) => {
      const currentEnabled = researchGraphs[ws.id]?.enabled ?? Boolean(ws.researchEnabled);
      const nextEnabled = forceEnabled ?? !currentEnabled;
      await daemonApi.setResearchEnabled(ws.id, nextEnabled);
      await refreshResearchGraph(ws.id);
      if (nextEnabled) {
        setExpandedWsIds((prev) => ({ ...prev, [ws.id]: true }));
        setResearchViews((prev) => ({ ...prev, [ws.id]: 'research' }));
        setActiveWorkspaceId(ws.id);
      } else {
        setResearchViews((prev) => ({ ...prev, [ws.id]: 'chat' }));
        if (activeWorkspaceIdRef.current === ws.id) {
          setResearchCanvasOpen(false);
        }
      }
      void refreshGlobal();
      if (activeWorkspaceIdRef.current === ws.id) {
        void refreshContextPack();
      }
    },
    [refreshContextPack, refreshGlobal, refreshResearchGraph, researchGraphs],
  );

  const handleSetResearchNodeStatus = useCallback(
    async (node: ResearchNode, status: ResearchNodeStatus) => {
      await daemonApi.updateResearchNode(node.id, { status });
      await Promise.all([refreshResearchGraph(node.workspaceId), refreshContextPack()]);
    },
    [refreshContextPack, refreshResearchGraph],
  );

  const handleRejectResearchNode = useCallback(
    async (node: ResearchNode) => {
      await daemonApi.updateResearchNode(node.id, { status: 'rejected' });
      const graph = await refreshResearchGraph(node.workspaceId);
      if ((graph?.nodeTasks[node.id]?.length ?? 0) > 0) {
        void daemonApi.draftResearchNode(node.id, 'tombstone', provider).catch(() => {
          // Node without conversation returns 400; ignore silently.
        });
      }
      await refreshContextPack();
      setResearchNodeEditor({
        workspaceId: node.workspaceId,
        mode: { type: 'edit', nodeId: node.id },
      });
    },
    [provider, refreshContextPack, refreshResearchGraph],
  );

  const handleMergeResearchNodes = useCallback(
    async (fromNode: ResearchNode, targetId: string) => {
      try {
        await daemonApi.addResearchEdge(fromNode.id, targetId);
        await Promise.all([refreshResearchGraph(fromNode.workspaceId), refreshContextPack()]);
      } catch (err) {
        window.alert(err instanceof Error ? err.message : '汇合连边失败');
      }
    },
    [refreshContextPack, refreshResearchGraph],
  );

  const handlePublishResearchCard = useCallback(
    async (node: ResearchNode) => {
      await daemonApi.publishResearchCard(node.id);
      await Promise.all([refreshResearchGraph(node.workspaceId), refreshContextPack()]);
    },
    [refreshContextPack, refreshResearchGraph],
  );

  const handleDeleteResearchNode = useCallback(
    async (node: ResearchNode) => {
      try {
        await daemonApi.deleteResearchNode(node.id);
        await Promise.all([
          refreshResearchGraph(node.workspaceId),
          refreshWorkspaceData(node.workspaceId),
          refreshContextPack(),
        ]);
      } catch (err) {
        window.alert(err instanceof Error ? err.message : '删除节点失败');
      }
    },
    [refreshContextPack, refreshResearchGraph, refreshWorkspaceData],
  );

  const handleSetTaskResearchNode = useCallback(
    async (wsId: string, taskId: string, nodeId: string | null) => {
      await daemonApi.setTaskNode(taskId, nodeId);
      await Promise.all([
        refreshWorkspaceData(wsId),
        refreshResearchGraph(wsId),
        refreshContextPack(),
      ]);
    },
    [refreshContextPack, refreshResearchGraph, refreshWorkspaceData],
  );

  const handleDeleteWorkspace = async (wsId: string) => {
    await daemonApi.deleteWorkspace(wsId);
    await refreshGlobal();
    if (activeWorkspaceId === wsId) {
      const remaining = workspaces.filter((w) => w.id !== wsId);
      setActiveWorkspaceId(remaining[0]?.id ?? null);
    }
  };

  const applyMemberPatch = (
    base: Record<ProviderId, MemberConfig>,
    pid: ProviderId,
    patch: Partial<MemberConfig>,
  ): Record<ProviderId, MemberConfig> => {
    const current = base[pid];
    const nextModel = patch.model !== undefined ? normalizeModelId(pid, patch.model) : current.model;
    const requestedEffort = 'effort' in patch ? patch.effort : current.effort;
    const nextEffort = clampEffortForModel(pid, nextModel, requestedEffort);
    return {
      ...base,
      [pid]: { model: nextModel, effort: nextEffort },
    };
  };

  const handleUpdateGlobalMemberConfig = (pid: ProviderId, patch: Partial<MemberConfig>) => {
    setGlobalMemberConfigs((prev) => applyMemberPatch(prev, pid, patch));
  };

  const handleUpdateMemberConfig = (pid: ProviderId, patch: Partial<MemberConfig>) => {
    if (!activeConfigTaskKey) {
      handleUpdateGlobalMemberConfig(pid, patch);
      return;
    }
    const baseSnapshot = memberConfigs;
    setTaskMemberConfigs((prev) => {
      const existing = prev[activeConfigTaskKey] ?? baseSnapshot;
      return {
        ...prev,
        [activeConfigTaskKey]: applyMemberPatch(existing, pid, patch),
      };
    });
  };

  const persistTaskMemberConfigSnapshot = (
    taskId: string,
    snapshot: Record<ProviderId, MemberConfig>,
  ) => {
    setTaskMemberConfigs((prev) => (prev[taskId] ? prev : { ...prev, [taskId]: snapshot }));
  };

  const ensureActiveTaskId = async (): Promise<string | null> => {
    if (activeTaskId) return activeTaskId;
    if (pendingResearchNodeId) {
      const pendingKey = `pending:${pendingResearchNodeId}`;
      const { task } = await daemonApi.openResearchNodeTask(pendingResearchNodeId);
      setTaskMemberConfigs((prev) => {
        const pendingCfg = prev[pendingKey];
        if (!pendingCfg) return prev;
        const next = { ...prev, [task.id]: pendingCfg };
        delete next[pendingKey];
        return next;
      });
      pendingResearchNodeRef.current = null;
      setPendingResearchNodeId(null);
      setActiveTaskId(task.id);
      await refreshWorkspaceData(task.workspaceId);
      return task.id;
    }
    return null;
  };

  const handleSend = async (
    userMessage: string,
    targetProviders: ProviderId[],
    attachments?: AttachmentItem[],
    skillNames?: string[],
  ) => {
    const targetTaskId = await ensureActiveTaskId();
    if (!activeWorkspaceId || !targetTaskId) return;
    persistTaskMemberConfigSnapshot(targetTaskId, memberConfigs);
    const shouldRevertAfterOneShotFresh = oneShotFresh && sessionStrategy === 'fresh';
    const targets = targetProviders.length > 0 ? targetProviders : [provider];
    const overrides = [
      ...Array.from(disabledContextIds).map((id) => ({ id, enabled: false })),
      { id: 'git-diff', enabled: includeGitDiff },
    ];

    const startedRuns: Array<LiveRunView> = await Promise.all(
      targets.map(async (chosen) => {
        const cfg = memberConfigs[chosen];
        const { run } = await daemonApi.startRun({
          workspaceId: activeWorkspaceId,
          taskId: targetTaskId,
          provider: chosen,
          model: cfg.model.trim() || undefined,
          effort: cfg.effort,
          permission,
          sessionStrategy,
          userMessage,
          attachments,
          skillNames,
          contextOverrides: overrides,
          extraFilePaths: extraFiles,
          requireStructuredHandoff: requireHandoff,
          teamRoleMode,
          computePolicy,
          preferredComputeNodeId: preferredComputeNodeId || undefined,
        });
        return {
          record: run,
          thinking: '',
          text: '',
          tools: [],
          approvals: [],
          questions: [],
          artifacts: [],
          handoffUpdated: false,
        };
      }),
    );

    if (shouldRevertAfterOneShotFresh) {
      setOneShotFresh(false);
      setSessionStrategy('resume');
    }

    // Refresh task title if backend auto-titled "新对话" / "默认任务" from the first message
    if (activeTask && (activeTask.title === '新对话' || activeTask.title === '默认任务')) {
      void daemonApi.listTasks(activeWorkspaceId).then(({ tasks: updated }) => {
        setTasksByWorkspace((prev) => ({ ...prev, [activeWorkspaceId]: updated }));
      });
    }

    setRuns((prev) => {
      const existing = new Set(prev.map((r) => r.record.id));
      const added = startedRuns.filter((r) => !existing.has(r.record.id));
      if (added.length > 0) setRunsTotalCount((c) => c + added.length);
      return [...prev, ...added];
    });
  };

  const [rewindModal, setRewindModal] = useState<{
    runId: string;
    preview: { runCount: number; hasFileChanges: boolean; files: Array<{ relPath: string; kind: 'modified' | 'created' | 'deleted' }> };
    rememberChoice: boolean;
    busy: boolean;
    onProceed: (revertFiles: boolean) => Promise<void>;
  } | null>(null);

  const executeRewindWithOptionalFilePrompt = async (
    runId: string,
    afterRewind?: () => Promise<void>,
  ) => {
    if (!activeTaskId) return;
    const taskId = activeTaskId;
    const runRewind = async (revertFiles: boolean) => {
      await daemonApi.rewindTask(taskId, runId, revertFiles);
      await loadTaskRuns(taskId);
      await refreshContextPack();
      if (afterRewind) await afterRewind();
    };

    let preview: { runCount: number; hasFileChanges: boolean; files: Array<{ relPath: string; kind: 'modified' | 'created' | 'deleted' }> } | null = null;
    try {
      preview = await daemonApi.previewRewind(taskId, runId);
    } catch {
      preview = null;
    }

    if (!preview || !preview.hasFileChanges) {
      await runRewind(false);
      return;
    }

    const savedPref = window.localStorage.getItem('myharness.rewindFilePref') || 'ask';
    if (savedPref === 'revert') {
      await runRewind(true);
      return;
    }
    if (savedPref === 'keep') {
      await runRewind(false);
      return;
    }

    setRewindModal({
      runId,
      preview,
      rememberChoice: false,
      busy: false,
      onProceed: runRewind,
    });
  };

  const handleRetractFromRun = async (runId: string) => {
    await executeRewindWithOptionalFilePrompt(runId);
  };

  const handleEditAndRewind = async (
    runId: string,
    nextMessage: string,
    targetProviders: ProviderId[],
    attachments?: AttachmentItem[],
  ) => {
    await executeRewindWithOptionalFilePrompt(runId, async () => {
      await handleSend(nextMessage, targetProviders, attachments);
    });
  };

  const handleDeleteSingleRun = async (runId: string) => {
    if (!activeTaskId) return;
    await daemonApi.deleteRun(activeTaskId, runId);
    setRuns((prev) => prev.filter((r) => r.record.id !== runId));
    setRunsTotalCount((c) => Math.max(0, c - 1));
  };

  const handleBranchFromRun = async (runId: string, includeTargetRun: boolean) => {
    if (!activeWorkspaceId || !activeTaskId) return;
    const res = await daemonApi.branchTask(activeTaskId, {
      upToRunId: runId,
      includeTargetRun,
    });
    const { tasks: updated } = await daemonApi.listTasks(activeWorkspaceId);
    setTasksByWorkspace((prev) => ({ ...prev, [activeWorkspaceId]: updated }));
    setExpandedWsIds((prev) => ({ ...prev, [activeWorkspaceId]: true }));
    setTaskMemberConfigs((prev) => ({ ...prev, [res.task.id]: memberConfigs }));
    setActiveTaskId(res.task.id);
    await loadTaskRuns(res.task.id);
    await refreshContextPack();
  };

  const handleRetryRun = async (
    runId: string,
    originalMessage: string,
    targetProvider: ProviderId,
    attachments?: AttachmentItem[],
  ) => {
    await executeRewindWithOptionalFilePrompt(runId, async () => {
      await handleSend(originalMessage, [targetProvider], attachments);
    });
  };

  const handleStartRoundtable = async (params: {
    topic: string;
    participants: ProviderId[];
    moderator: ProviderId;
    debateRounds: number;
    includeGitDiff: boolean;
  }) => {
    const targetTaskId = await ensureActiveTaskId();
    if (!activeWorkspaceId || !targetTaskId) return;
    persistTaskMemberConfigSnapshot(targetTaskId, memberConfigs);
    await daemonApi.startRoundtable({
      workspaceId: activeWorkspaceId,
      taskId: targetTaskId,
      topic: params.topic,
      participants: params.participants,
      moderator: params.moderator,
      debateRounds: params.debateRounds,
      includeGitDiff: params.includeGitDiff,
      models: {
        'claude-vps': memberConfigs['claude-vps'].model.trim() || undefined,
        'codex-local': memberConfigs['codex-local'].model.trim() || undefined,
        'gemini-local': memberConfigs['gemini-local'].model.trim() || undefined,
      },
      efforts: {
        'claude-vps': memberConfigs['claude-vps'].effort,
        'codex-local': memberConfigs['codex-local'].effort,
        'gemini-local': memberConfigs['gemini-local'].effort,
      },
    });
    if (activeTask && (activeTask.title === '新对话' || activeTask.title === '默认任务')) {
      void daemonApi.listTasks(activeWorkspaceId).then(({ tasks: updated }) => {
        setTasksByWorkspace((prev) => ({ ...prev, [activeWorkspaceId]: updated }));
      });
    }
  };

  const handleParallelReview = async () => {
    const targetTaskId = await ensureActiveTaskId();
    if (!activeWorkspaceId || !targetTaskId) return;
    const { runs: started } = await daemonApi.startParallelReview({
      workspaceId: activeWorkspaceId,
      taskId: targetTaskId,
      providers: ['codex-local', 'gemini-local'],
      includeGitDiff: true,
    });
    setRuns((prev) => [
      ...prev,
      ...started
        .filter((r) => !prev.some((p) => p.record.id === r.id))
        .map((r) => ({
          record: r,
          thinking: '',
          text: '',
          tools: [],
          approvals: [],
          questions: [],
          artifacts: [],
          handoffUpdated: false,
        })),
    ]);
  };

  const handleRedistillHandoff = async () => {
    if (!activeTaskId) return;
    await daemonApi.redistillHandoff(activeTaskId);
  };

  const handleResolveApproval = async (approvalId: string, decision: ApprovalDecision) => {
    await daemonApi.resolveApproval(approvalId, decision);
  };

  const handleAnswerQuestion = async (
    questionId: string,
    resolution: InteractiveQuestionResolution,
  ) => {
    await daemonApi.answerQuestion(questionId, resolution);
  };

  const handleStartGoal = async (params: {
    goalText: string;
    provider?: ProviderId;
    maxIterations?: number;
    verifyPeerProvider?: ProviderId;
    attachments?: AttachmentItem[];
  }) => {
    const targetTaskId = await ensureActiveTaskId();
    if (!activeWorkspaceId || !targetTaskId) return;
    persistTaskMemberConfigSnapshot(targetTaskId, memberConfigs);
    const chosen = params.provider ?? provider;
    const cfg = memberConfigs[chosen];
    const { goal, firstRun } = await daemonApi.startGoal({
      workspaceId: activeWorkspaceId,
      taskId: targetTaskId,
      provider: chosen,
      model: cfg.model.trim() || undefined,
      effort: cfg.effort,
      permission,
      goalText: params.goalText,
      maxIterations: params.maxIterations,
      verifyPeerProvider: params.verifyPeerProvider,
      computePolicy,
      preferredComputeNodeId: preferredComputeNodeId || undefined,
      attachments: params.attachments,
    });
    setActiveGoal(goal);
    setRuns((prev) => {
      if (prev.some((r) => r.record.id === firstRun.id)) return prev;
      setRunsTotalCount((c) => c + 1);
      return [
        ...prev,
        {
          record: firstRun,
          thinking: '',
          text: '',
          tools: [],
          approvals: [],
          questions: [],
          artifacts: [],
          handoffUpdated: false,
        },
      ];
    });
  };

  const handlePauseGoal = async (goalId: string) => {
    const res = await daemonApi.pauseGoal(goalId);
    if (res.goal) setActiveGoal(res.goal);
  };

  const handleResumeGoal = async (
    goalId: string,
    opts?: { addIterations?: number; note?: string },
  ) => {
    const res = await daemonApi.resumeGoal(goalId, opts);
    if (res.goal) setActiveGoal(res.goal);
  };

  const handleStopGoal = async (goalId: string) => {
    const res = await daemonApi.stopGoal(goalId);
    if (res.goal) setActiveGoal(res.goal);
  };

  const handleToggleStorageMode = async () => {
    if (!activeWorkspace) return;
    const next = activeWorkspace.storageMode === 'external' ? 'project-local' : 'external';
    await daemonApi.updateWorkspace(activeWorkspace.id, { storageMode: next });
    await refreshGlobal();
    await refreshWorkspaceData(activeWorkspace.id);
  };

  const handleStartBlindProposal = async (prompt: string, attachments?: AttachmentItem[]) => {
    if (!activeWorkspaceId) return;
    const targetTaskId = await ensureActiveTaskId();
    if (!targetTaskId) return;
    persistTaskMemberConfigSnapshot(targetTaskId, memberConfigs);
    const providers: ProviderId[] =
      collabMode === 'roundtable-blind'
        ? ['claude-vps', 'gemini-local', 'codex-local']
        : ['claude-vps', 'gemini-local'];
    const models: Partial<Record<ProviderId, string>> = {};
    const efforts: Partial<Record<ProviderId, MemberConfig['effort']>> = {};
    for (const pid of providers) {
      const cfg = memberConfigs[pid];
      if (cfg?.model?.trim()) models[pid] = cfg.model.trim();
      if (cfg?.effort) efforts[pid] = cfg.effort;
    }
    const { runs: createdRuns } = await daemonApi.startBlindProposal({
      workspaceId: activeWorkspaceId,
      taskId: targetTaskId,
      prompt,
      providers,
      models,
      efforts,
      attachments,
    });
    if (activeTask && (activeTask.title === '新对话' || activeTask.title === '默认任务')) {
      void daemonApi.listTasks(activeWorkspaceId).then(({ tasks: updated }) => {
        setTasksByWorkspace((prev) => ({ ...prev, [activeWorkspaceId]: updated }));
      });
    }
    setRuns((prev) => {
      const existing = new Set(prev.map((r) => r.record.id));
      const added: LiveRunView[] = createdRuns
        .filter((r) => !existing.has(r.id))
        .map((record) => ({
          record,
          thinking: '',
          text: '',
          tools: [],
          approvals: [],
          questions: [],
          artifacts: [],
          handoffUpdated: false,
        }));
      if (added.length > 0) setRunsTotalCount((c) => c + added.length);
      return [...prev, ...added];
    });
  };

  const handleBindVps = async (vpsProfileId: string) => {
    if (!activeWorkspace) return;
    await daemonApi.updateWorkspace(activeWorkspace.id, { vpsProfileId: vpsProfileId || null });
    await refreshGlobal();
  };

  useEffect(() => {
    return () => {
      if (vpsLoginPollRef.current !== null) {
        window.clearInterval(vpsLoginPollRef.current);
      }
    };
  }, []);

  const handleOpenVpsBrowser = useCallback(
    async (profile: VpsProfile, opts?: { url?: string; restart?: boolean }) => {
      setVpsBrowserProfile(profile);
      setVpsBrowserOpen(true);
      setVpsBrowserMinimized(false);
      setVpsBrowserLaunching(true);
      setVpsBrowserError(null);
      try {
        const res = await daemonApi.startVpsBrowser({
          vpsProfileId: profile.id,
          url: opts?.url,
          restart: opts?.restart,
          width: Math.min(1440, Math.max(960, Math.round(window.innerWidth * 0.72))),
          height: Math.min(900, Math.max(600, Math.round(window.innerHeight * 0.74))),
        });
        setVpsBrowserSession(res.session);
      } catch (err) {
        setVpsBrowserError(err instanceof Error ? err.message : String(err));
      } finally {
        setVpsBrowserLaunching(false);
      }
    },
    [],
  );

  const handleCloseVpsBrowser = useCallback(async () => {
    const sid = vpsBrowserSession?.sessionId;
    setVpsBrowserOpen(false);
    setVpsBrowserMinimized(false);
    setVpsBrowserSession(null);
    setVpsBrowserError(null);
    if (sid) {
      await daemonApi.closeVpsBrowser(sid).catch(() => {});
    }
  }, [vpsBrowserSession]);

  const handleRestartVpsBrowser = useCallback(async () => {
    if (!vpsBrowserProfile) return;
    await handleOpenVpsBrowser(vpsBrowserProfile, { restart: true });
  }, [vpsBrowserProfile, handleOpenVpsBrowser]);

  const handleStartVpsClaudeLogin = useCallback(
    async (profile: VpsProfile) => {
      if (vpsLoginPollRef.current !== null) {
        window.clearInterval(vpsLoginPollRef.current);
        vpsLoginPollRef.current = null;
      }
      vpsLoginOpenedUrlRef.current = null;
      setVpsBrowserProfile(profile);
      setVpsBrowserOpen(true);
      setVpsBrowserMinimized(false);
      setVpsBrowserError(null);

      try {
        const { login } = await daemonApi.startVpsClaudeLogin(profile.id);
        setVpsClaudeLogin(login);

        // Immediately start polling for the OAuth URL & final login completion
        vpsLoginPollRef.current = window.setInterval(() => {
          void daemonApi
            .getVpsClaudeLoginState(login.loginId)
            .then(async ({ login: latest }) => {
              setVpsClaudeLogin(latest);
              if (latest.authUrl && vpsLoginOpenedUrlRef.current !== latest.authUrl) {
                vpsLoginOpenedUrlRef.current = latest.authUrl;
                await handleOpenVpsBrowser(profile, { url: latest.authUrl });
              }
              if (latest.status === 'completed' || latest.status === 'error' || latest.status === 'cancelled') {
                if (vpsLoginPollRef.current !== null) {
                  window.clearInterval(vpsLoginPollRef.current);
                  vpsLoginPollRef.current = null;
                }
                if (latest.status === 'completed') {
                  await refreshGlobal();
                }
              }
            })
            .catch(() => {});
        }, 1000);
      } catch (err) {
        setVpsClaudeLogin({
          loginId: 'err',
          vpsProfileId: profile.id,
          runAsUser: profile.runAsUser || profile.username,
          status: 'error',
          message: err instanceof Error ? err.message : String(err),
          logs: [],
          startedAt: new Date().toISOString(),
        });
      }
    },
    [handleOpenVpsBrowser, refreshGlobal],
  );

  if (remoteAuth.status === 'checking') {
    return (
      <div className="flex h-[100dvh] w-screen items-center justify-center bg-[var(--bg-canvas)] text-[var(--text-secondary)]">
        <div className="flex items-center gap-2 text-xs">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
          <span>正在连接奇迹小组安全网关...</span>
        </div>
      </div>
    );
  }

  if (remoteAuth.status === 'locked') {
    return (
      <RemoteAuthGate
        onAuthenticated={(deviceLabel) => {
          setRemoteAuth({ status: 'ready', mode: 'remote', deviceLabel });
        }}
      />
    );
  }

  return (
    <div className="flex h-[100dvh] w-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Mobile Sidebar Backdrop */}
      {isMobileViewport && mobileSidebarOpen && (
        <div
          onClick={() => setMobileSidebarOpen(false)}
          className="fixed inset-0 z-40 bg-black/60 backdrop-blur-xs"
        />
      )}

      {/* Left Optical Sidebar (horizontally resizable on desktop, slide-over drawer on mobile) */}
      <aside
        style={isMobileViewport ? undefined : { width: leftSidebarWidth }}
        className={
          isMobileViewport
            ? `fixed inset-y-0 left-0 z-50 flex w-[84vw] max-w-[304px] flex-col border-r border-[var(--border-strong)] bg-[var(--bg-sidebar)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-2xl transition-transform duration-200 ${
                mobileSidebarOpen ? 'translate-x-0' : '-translate-x-full pointer-events-none'
              }`
            : 'relative flex shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)]'
        }
      >
        {!isMobileViewport && (
          <div
            role="separator"
            aria-orientation="vertical"
            title="左右拖动调整侧边栏宽度（双击恢复默认）"
            onMouseDown={(e) => {
              e.preventDefault();
              setResizingPane('left');
            }}
            onDoubleClick={() => setLeftSidebarWidth(268)}
            className={`group/resize absolute -right-1 top-0 z-30 h-full w-2.5 cursor-col-resize select-none ${
              resizingPane === 'left' ? 'bg-[var(--accent)]/25' : 'hover:bg-[var(--accent)]/15'
            }`}
          >
            <div
              className={`mx-auto h-full w-[2px] transition-colors ${
                resizingPane === 'left'
                  ? 'bg-[var(--accent)] shadow-[0_0_8px_var(--accent)]'
                  : 'bg-transparent group-hover/resize:bg-[var(--accent)]/75'
              }`}
            />
          </div>
        )}
        {/* Prism Logo & Daemon Status */}
        <div className="flex items-center justify-between px-4 py-3.5">
          <div className="flex items-center gap-2.5">
            <img
              src="/brand-icon.png"
              alt="奇迹小组"
              className="h-8 w-8 shrink-0 rounded-lg shadow-[0_0_16px_rgba(92,198,252,0.32)] ring-1 ring-white/15"
            />
            <div>
              <div className="text-sm font-semibold tracking-tight">奇迹小组</div>
              <div className="flex items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    daemonConnected ? 'bg-emerald-400 shadow-[0_0_6px_#34d399]' : 'bg-rose-400'
                  }`}
                />
                {daemonConnected ? 'THE TEAM · ONLINE' : 'CONNECTING'}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setNewWsModal(true)}
            title="添加本地项目"
            className="rounded-lg p-1.5 text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <FolderPlus className="h-4 w-4" />
          </button>
        </div>

        {/* Primary Action Bar (Antigravity / Claude Code style: One-Click New Chat + Import) */}
        <div className="flex items-center gap-1.5 border-y border-[var(--border-subtle)] px-3 py-2.5">
          <button
            type="button"
            onClick={() => void handleCreateQuickTask()}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] shadow-[var(--specular-top)] transition hover:border-[var(--accent)] hover:bg-[var(--bg-active)]"
          >
            <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>新建对话</span>
          </button>
          {activeWorkspace && (
            <button
              type="button"
              onClick={() => setImportOpen(true)}
              title="从 VPS 只读导入 ClaudeWeb 历史会话到本地"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] text-[#E07A57] transition hover:border-[#E07A57]/60 hover:bg-[var(--bg-hover)]"
            >
              <CloudDownload className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Antigravity / Claude Code Style Project Folder & Conversation Tree */}
        <div className="flex flex-1 flex-col overflow-hidden px-2.5 py-2.5">
          <div className="mb-1.5 flex items-center justify-between px-1.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              项目与会话
            </span>
            <button
              type="button"
              onClick={() => setNewWsModal(true)}
              title="添加本地 Windows 项目文件夹"
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <FolderPlus className="h-3 w-3 text-[var(--accent)]" />
              添加项目
            </button>
          </div>

          <div className="flex-1 space-y-1.5 overflow-y-auto pr-0.5">
            {workspaces.length === 0 ? (
              <button
                type="button"
                onClick={() => setNewWsModal(true)}
                className="flex w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--border-strong)] px-3 py-5 text-center text-xs text-[var(--text-muted)] transition hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
              >
                <FolderPlus className="h-4 w-4 text-[var(--accent)]" />
                <span>点击选择本地项目文件夹</span>
              </button>
            ) : (
              workspaces.map((ws) => {
                const wsTasks = tasksByWorkspace[ws.id] ?? [];
                const wsGraph = researchGraphs[ws.id] ?? null;
                const isResearchEnabled = wsGraph ? wsGraph.enabled : Boolean(ws.researchEnabled);
                const wsView = isResearchEnabled ? (researchViews[ws.id] ?? 'chat') : 'chat';
                const isExpanded = expandedWsIds[ws.id] ?? true;
                const isCurrentWs = ws.id === activeWorkspaceId;
                const isRenamingWs = renamingWsId === ws.id;

                return (
                  <div key={ws.id} className="space-y-0.5">
                    {/* Project Folder Row */}
                    <div
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const menuW = 212;
                        const menuH = 305;
                        const x = Math.min(e.clientX, window.innerWidth - menuW - 12);
                        const y = Math.min(e.clientY, window.innerHeight - menuH - 12);
                        setWorkspaceContextMenu({
                          x: Math.max(8, x),
                          y: Math.max(8, y),
                          workspace: ws,
                        });
                      }}
                      className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-[13.5px] transition ${
                        isCurrentWs
                          ? 'bg-[var(--bg-hover)] font-medium text-[var(--text-primary)]'
                          : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {isRenamingWs ? (
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          {isExpanded ? (
                            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                          ) : (
                            <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                          )}
                          <input
                            autoFocus
                            value={wsRenameDraft}
                            onFocus={(e) => e.currentTarget.select()}
                            onChange={(e) => setWsRenameDraft(e.target.value)}
                            onBlur={() => void handleRenameWorkspaceSubmit(ws.id)}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing) return;
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void handleRenameWorkspaceSubmit(ws.id);
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                wsRenameCancelledRef.current = true;
                                setRenamingWsId(null);
                              }
                            }}
                            maxLength={80}
                            placeholder="输入项目名称..."
                            className="min-w-0 flex-1 rounded bg-[var(--bg-input)] px-1.5 py-0.5 text-xs font-semibold text-[var(--text-primary)] outline-none ring-1 ring-[var(--accent)]"
                          />
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setExpandedWsIds((prev) => ({ ...prev, [ws.id]: !isExpanded }));
                              setActiveWorkspaceId(ws.id);
                            }}
                            title={[
                              `主目录：${ws.rootPath}`,
                              ...(ws.extraRootPaths && ws.extraRootPaths.length > 0
                                ? [`关联目录 (${ws.extraRootPaths.length})：${ws.extraRootPaths.join('；')}`]
                                : []),
                              '右键可编辑项目、添加多目录或调整排序',
                            ].join('\n')}
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          >
                            {isExpanded ? (
                              <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                            ) : (
                              <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                            )}
                            {isExpanded ? (
                              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                            ) : (
                              <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                            )}
                            <span className="truncate font-semibold">{ws.name}</span>
                            {ws.extraRootPaths && ws.extraRootPaths.length > 0 && (
                              <span
                                className="shrink-0 rounded bg-[var(--bg-active)] px-1 py-0.2 font-mono text-[9.5px] font-medium text-[var(--text-muted)] group-hover:hidden"
                                title={`已关联 ${ws.extraRootPaths.length + 1} 个文件夹`}
                              >
                                +{ws.extraRootPaths.length}
                              </span>
                            )}
                          </button>

                          {!isExpanded && (() => {
                            const runningCount = wsTasks.filter(
                              (item) => (activeRunsByTask[item.id]?.length ?? 0) > 0,
                            ).length;
                            if (runningCount > 0) {
                              return (
                                <span
                                  title={`${runningCount} 个对话正在思考/运行中`}
                                  className="inline-flex shrink-0 items-center text-[var(--accent)] group-hover:hidden"
                                >
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                </span>
                              );
                            }
                            const hasWaiting = wsTasks.some((item) => unreadByTask[item.id] === 'waiting');
                            const hasError = wsTasks.some((item) => unreadByTask[item.id] === 'error');
                            const hasDone = wsTasks.some((item) => unreadByTask[item.id] === 'completed');
                            if (hasWaiting || hasError || hasDone) {
                              return (
                                <span
                                  title={
                                    hasWaiting
                                      ? '有对话等待你的确认'
                                      : hasError
                                        ? '有对话运行出错'
                                        : '有后台对话已完成思考'
                                  }
                                  className={`h-2 w-2 shrink-0 rounded-full group-hover:hidden ${
                                    hasWaiting
                                      ? 'animate-pulse bg-amber-400'
                                      : hasError
                                        ? 'bg-rose-400'
                                        : 'bg-emerald-400'
                                  }`}
                                />
                              );
                            }
                            return null;
                          })()}

                          {isResearchEnabled && (
                            <button
                              type="button"
                              onClick={() => {
                                setActiveWorkspaceId(ws.id);
                                setExpandedWsIds((prev) => ({ ...prev, [ws.id]: true }));
                                setResearchViews((prev) => ({ ...prev, [ws.id]: 'research' }));
                                if (!wsGraph) void refreshResearchGraph(ws.id);
                              }}
                              title="研究模式已开启"
                              className="shrink-0 rounded p-1 text-[var(--accent)] transition hover:bg-[var(--bg-active)]"
                            >
                              <GitBranch className="h-3 w-3" />
                            </button>
                          )}

                          {/* Hover Quick Actions for this Project */}
                          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                            <button
                              type="button"
                              onClick={() => handleStartRenameWorkspace(ws)}
                              title="重命名项目（仅修改显示名称，不改动磁盘文件夹）"
                              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            {!isResearchEnabled && (
                              <button
                                type="button"
                                onClick={() => void handleToggleResearchMode(ws, true)}
                                title="开启研究模式"
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--accent)]"
                              >
                                <GitBranch className="h-3 w-3" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleCreateQuickTask(ws.id)}
                              title={`在 ${ws.name} 中新建对话`}
                              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
                            >
                              <Plus className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setActiveWorkspaceId(ws.id);
                                setImportOpen(true);
                              }}
                              title={`导入 ClaudeWeb 会话到 ${ws.name}`}
                              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[#E07A57]"
                            >
                              <CloudDownload className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                if (window.confirm(`从列表移除项目「${ws.name}」？（不会删除电脑里的源码文件）`)) {
                                  void handleDeleteWorkspace(ws.id);
                                }
                              }}
                              title="从列表移除项目（不删除磁盘文件）"
                              className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </>
                      )}
                    </div>

                    {/* Nested Conversations under this Project (Active + Collapsible Archived) */}
                    {isExpanded && (() => {
                      const activeList = wsTasks.filter((t) => t.status !== 'archived');
                      const archivedList = wsTasks.filter((t) => t.status === 'archived');
                      const showArchived = Boolean(expandedArchiveIds[ws.id]);

                      const renderTaskRow = (t: TaskState) => {
                        const active = isCurrentWs && t.id === activeTaskId;
                        const isRenaming = renamingTaskId === t.id;
                        const isTaskRunning = (activeRunsByTask[t.id]?.length ?? 0) > 0;
                        const unreadState = unreadByTask[t.id];
                        const statusPrefix = isTaskRunning
                          ? '正在思考/运行中 · '
                          : unreadState === 'waiting'
                            ? '等待你的确认 · '
                            : unreadState === 'completed'
                              ? '思考已完成（点击查看） · '
                              : unreadState === 'error'
                                ? '运行出错 · '
                                : '';
                        return (
                          <div
                            key={t.id}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              const menuW = 216;
                              const menuH = 340;
                              const x = Math.min(e.clientX, window.innerWidth - menuW - 12);
                              const y = Math.min(e.clientY, window.innerHeight - menuH - 12);
                              setTaskContextMenu({ x: Math.max(8, x), y: Math.max(8, y), wsId: ws.id, task: t });
                            }}
                            title={`${statusPrefix}${t.pinned ? '已置顶 · ' : ''}最后更新：${formatFullDateTime(t.updatedAt) || '未知'}\n右键可置顶、调整顺序、归档、移动或删除`}
                            className={`group/task flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] transition ${
                              active
                                ? 'prism-nav-active font-semibold text-[var(--text-primary)]'
                                : t.status === 'archived'
                                  ? 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]'
                                  : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                            }`}
                          >
                            {isRenaming ? (
                              <input
                                autoFocus
                                value={renameDraft}
                                onChange={(e) => setRenameDraft(e.target.value)}
                                onBlur={() => void handleRenameTaskSubmit(ws.id, t.id)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') void handleRenameTaskSubmit(ws.id, t.id);
                                  if (e.key === 'Escape') setRenamingTaskId(null);
                                }}
                                className="min-w-0 flex-1 rounded bg-[var(--bg-input)] px-1.5 py-0.5 text-xs text-[var(--text-primary)] outline-none ring-1 ring-[var(--accent)]"
                              />
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    pendingResearchNodeRef.current = null;
                                    setPendingResearchNodeId(null);
                                    setActiveWorkspaceId(ws.id);
                                    setActiveTaskId(t.id);
                                    if (isMobileViewport) setMobileSidebarOpen(false);
                                  }}
                                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                                >
                                  {t.status === 'archived' ? (
                                    <Archive className="h-3 w-3 shrink-0 opacity-60" />
                                  ) : t.pinned ? (
                                    <Pin className="h-3 w-3 shrink-0 text-amber-400" />
                                  ) : isResearchEnabled && t.nodeId ? (
                                    <GitBranch className="h-3 w-3 shrink-0 text-[var(--accent)] opacity-85" />
                                  ) : (
                                    <MessageSquare className="h-3 w-3 shrink-0 opacity-60" />
                                  )}
                                  <span className="truncate">{t.title}</span>
                                </button>
                                {isTaskRunning ? (
                                  <span
                                    title="正在思考/运行中..."
                                    className="inline-flex shrink-0 items-center gap-1 text-[var(--accent)] group-hover/task:hidden"
                                  >
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  </span>
                                ) : (
                                  <span className="inline-flex shrink-0 items-center gap-1.5 group-hover/task:hidden">
                                    {unreadState && (
                                      <span
                                        title={
                                          unreadState === 'waiting'
                                            ? '等待你的确认'
                                            : unreadState === 'completed'
                                              ? '思考已完成'
                                              : '运行出错'
                                        }
                                        className={`h-2 w-2 rounded-full ${
                                          unreadState === 'waiting'
                                            ? 'animate-pulse bg-amber-400'
                                            : unreadState === 'completed'
                                              ? 'bg-emerald-400'
                                              : 'bg-rose-400'
                                        }`}
                                      />
                                    )}
                                    <span className="font-mono text-[10px] text-[var(--text-muted)]/75">
                                      {formatSidebarTime(t.updatedAt)}
                                    </span>
                                  </span>
                                )}
                                {isMobileViewport && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      const rect = e.currentTarget.getBoundingClientRect();
                                      const x = Math.min(rect.left, window.innerWidth - 228);
                                      const y = Math.min(rect.bottom + 4, window.innerHeight - 350);
                                      setTaskContextMenu({
                                        x: Math.max(8, x),
                                        y: Math.max(8, y),
                                        wsId: ws.id,
                                        task: t,
                                      });
                                    }}
                                    title="对话操作菜单"
                                    className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
                                  >
                                    <MoreHorizontal className="h-3.5 w-3.5" />
                                  </button>
                                )}
                                <div className="hidden shrink-0 items-center gap-0.5 group-hover/task:flex">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setRenamingTaskId(t.id);
                                      setRenameDraft(t.title);
                                    }}
                                    title="重命名对话"
                                    className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                  >
                                    <Pencil className="h-2.5 w-2.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleToggleArchiveTask(ws.id, t)}
                                    title={t.status === 'archived' ? '取消归档' : '归档对话'}
                                    className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--accent)]"
                                  >
                                    {t.status === 'archived' ? (
                                      <ArchiveRestore className="h-2.5 w-2.5" />
                                    ) : (
                                      <Archive className="h-2.5 w-2.5" />
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteTask(ws.id, t.id)}
                                    title="移至回收站（可随时还原）"
                                    className="rounded p-0.5 text-[var(--text-muted)] hover:text-rose-400"
                                  >
                                    <Trash2 className="h-2.5 w-2.5" />
                                  </button>
                                </div>
                              </>
                            )}
                          </div>
                        );
                      };

                      return (
                        <div className="ml-3 space-y-0.5 border-l border-[var(--border-subtle)] pl-2">
                          {isResearchEnabled && (
                            <div className="mb-1 flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 p-0.5 text-[10px]">
                              <button
                                type="button"
                                onClick={() => setResearchViews((prev) => ({ ...prev, [ws.id]: 'chat' }))}
                                className={`flex-1 rounded-md px-2 py-0.5 font-medium transition ${
                                  wsView === 'chat'
                                    ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                }`}
                              >
                                对话
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setResearchViews((prev) => ({ ...prev, [ws.id]: 'research' }));
                                  if (!wsGraph) void refreshResearchGraph(ws.id);
                                }}
                                className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-0.5 font-medium transition ${
                                  wsView === 'research'
                                    ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                }`}
                              >
                                <GitBranch className="h-2.5 w-2.5 text-[var(--accent)]" />
                                研究树
                              </button>
                            </div>
                          )}
                          {isResearchEnabled && wsView === 'research' && wsGraph ? (
                            <ResearchSidebarTree
                              graph={wsGraph}
                              tasks={wsTasks}
                              activeNodeId={isCurrentWs ? activeResearchNode?.id ?? null : null}
                              onOpenNode={(node) => void handleOpenResearchNode(node)}
                              onOpenCanvas={() => {
                                setActiveWorkspaceId(ws.id);
                                setResearchCanvasOpen(true);
                              }}
                              onCreateNode={(stageId) =>
                                setResearchNodeEditor({
                                  workspaceId: ws.id,
                                  mode: { type: 'create', parentIds: [], stageId: stageId ?? null },
                                })
                              }
                              onNodeMenu={(node, event) =>
                                setResearchNodeMenu({ x: event.clientX, y: event.clientY, node })
                              }
                              onDisableResearch={() => void handleToggleResearchMode(ws, false)}
                              onOpenOrganize={(mode) =>
                                setResearchOrganizeModal({
                                  workspaceId: ws.id,
                                  mode,
                                  taskId: isCurrentWs ? activeTask?.id ?? null : null,
                                })
                              }
                            />
                          ) : activeList.length === 0 && archivedList.length === 0 ? (
                            <button
                              type="button"
                              onClick={() => void handleCreateQuickTask(ws.id)}
                              className="w-full rounded-md px-2 py-1 text-left text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              + 开启首个对话
                            </button>
                          ) : (
                            <>
                              {activeList.map(renderTaskRow)}
                              {archivedList.length > 0 && (
                                <div className="pt-1">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedArchiveIds((prev) => ({ ...prev, [ws.id]: !showArchived }))
                                    }
                                    className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-[10px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]"
                                  >
                                    {showArchived ? (
                                      <ChevronDown className="h-2.5 w-2.5" />
                                    ) : (
                                      <ChevronRight className="h-2.5 w-2.5" />
                                    )}
                                    <Archive className="h-2.5 w-2.5" />
                                    <span>已归档 ({archivedList.length})</span>
                                  </button>
                                  {showArchived && (
                                    <div className="mt-0.5 space-y-0.5 pl-1">{archivedList.map(renderTaskRow)}</div>
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Bottom Optical Theme Swatches + Settings Bar */}
        <div className="space-y-2 border-t border-[var(--border-subtle)] px-3 py-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] text-[var(--text-muted)]">光学主题</span>
            <div className="flex items-center gap-1.5">
              {PRISM_THEMES.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  title={t.name}
                  onClick={() => setTheme(t.id)}
                  className={`h-3.5 w-3.5 rounded-full border transition-transform hover:scale-115 ${
                    theme === t.id
                      ? 'scale-115 border-[var(--accent)] ring-2 ring-[var(--accent)]/40'
                      : 'border-white/20 opacity-75'
                  }`}
                  style={{ background: `linear-gradient(135deg, ${t.swatch[0]} 50%, ${t.swatch[2]} 50%)` }}
                />
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              setSettingsInitialTab('profile');
              setSettingsOpen(true);
              if (isMobileViewport) setMobileSidebarOpen(false);
            }}
            title="编辑个人信息、头像与三家模型称呼"
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
          >
            <AgentAvatar who="user" size={22} userProfile={userProfile} />
            <span className="min-w-0 flex-1 truncate text-left font-medium text-[var(--text-primary)]">
              {userProfile.displayName?.trim() || '个人信息'}
            </span>
            {userProfile.preferredTitle?.trim() && (
              <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.2 text-[10px] text-[var(--accent)]">
                {userProfile.preferredTitle.trim()}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setJournalInitialTab('daily');
              setJournalInitialWsId(activeWorkspaceId);
              setJournalModalOpen(true);
              if (isMobileViewport) setMobileSidebarOpen(false);
            }}
            title="每日工作总结 & 随项目存储的科研实验记录本（支持自定义分组排版与一键导出）"
            className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
          >
            <span className="inline-flex items-center gap-2">
              <BookOpenCheck className="h-3.5 w-3.5 text-amber-400" />
              今日工作 · 实验本
            </span>
            {todayActivity && todayActivity.runsCount > 0 && !todayActivity.hasDigest && currentHour >= 21 ? (
              <span
                title="今晚 21:00 后有未整理的今日工作"
                className="h-2 w-2 rounded-full bg-amber-400 shadow-[0_0_8px_#fbbf24]"
              />
            ) : todayActivity && todayActivity.runsCount > 0 ? (
              <span className="rounded-full bg-[var(--bg-active)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                {todayActivity.runsCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            onClick={() => {
              void refreshTrashedTasks();
              setTrashModalOpen(true);
              if (isMobileViewport) setMobileSidebarOpen(false);
            }}
            title="查看已删除的对话，支持一键还原或二次确认彻底删除"
            className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
          >
            <span className="inline-flex items-center gap-2">
              <Trash2 className="h-3.5 w-3.5" />
              回收站
            </span>
            {trashedTasks.length > 0 && (
              <span className="rounded-full bg-rose-500/18 px-1.5 py-0.2 font-mono text-[10px] font-semibold text-rose-300">
                {trashedTasks.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setSettingsInitialTab('appearance');
              setSettingsOpen(true);
              if (isMobileViewport) setMobileSidebarOpen(false);
            }}
            className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
          >
            <span className="inline-flex items-center gap-2">
              <Settings className="h-3.5 w-3.5" />
              设置
            </span>
            <span className="flex items-center gap-1">
              {(['claude-vps', 'gemini-local', 'codex-local'] as ProviderId[]).map((pid) => {
                const ok = providerHealth.find((h) => h.provider === pid)?.available;
                return (
                  <span
                    key={pid}
                    className={`h-1.5 w-1.5 rounded-full ${ok ? 'bg-emerald-400' : 'bg-amber-400'}`}
                  />
                );
              })}
            </span>
          </button>
        </div>
      </aside>

      {/* Main Content + Right Optical Drawer */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Group Chat Header: Room Title + Member Quota Avatar Rings + Drawer Controls */}
        {(() => {
          const showToolbarLabels = !isMobileViewport && headerWidth >= 1060;
          const showGroupCount = !isMobileViewport && headerWidth >= 1120;
          const quotaDensity: 'full' | 'tight' | 'icons' = isMobileViewport
            ? 'icons'
            : headerWidth >= 1060
              ? 'full'
              : headerWidth >= 680
                ? 'tight'
                : 'icons';
          const toolbarBtnPad = showToolbarLabels ? 'gap-1.5 px-2.5 py-1' : 'gap-1 px-1.5 py-1.5 sm:px-2';
          return (
            <header
              ref={headerRef}
              className="relative z-30 flex h-[calc(3.25rem+env(safe-area-inset-top))] shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/90 px-2.5 pt-[env(safe-area-inset-top)] backdrop-blur-md sm:gap-2 sm:px-3 xl:gap-3 xl:px-4"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
                {isMobileViewport && (
                  <button
                    type="button"
                    onClick={() => setMobileSidebarOpen((v) => !v)}
                    title="打开项目与对话列表"
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <Menu className="h-4 w-4" />
                  </button>
                )}
                <span
                  title={activeTask?.title || pendingResearchNode?.title || '奇迹小组 · The Team'}
                  className="truncate text-sm font-semibold text-[var(--text-primary)]"
                >
                  {activeTask?.title || pendingResearchNode?.title || '奇迹小组 · The Team'}
                </span>
                {showGroupCount && (
                  <span className="shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    4 人群
                  </span>
                )}
              </div>

              {/* Group Member Avatars with Circular Remaining Quota Rings (click to edit model & effort) */}
              <HeaderQuotaAvatarBar
                activeProvider={provider}
                providerHealth={providerHealth}
                providerQuotas={providerQuotas}
                memberConfigs={memberConfigs}
                density={quotaDensity}
                onSelectActiveProvider={setProvider}
                onUpdateMemberConfig={handleUpdateMemberConfig}
                onRefreshQuotas={handleRefreshQuotas}
                onConsumeResetCredit={handleConsumeResetCredit}
                onInstallOrUpdateCli={handleInstallOrUpdateCli}
              />

              <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
                {!isMobileViewport && vpsProfiles.length > 0 && (() => {
                  const targetVps =
                    vpsBrowserProfile ??
                    vpsProfiles.find((p) => p.id === activeWorkspace?.vpsProfileId) ??
                    vpsProfiles[0];
                  const hasLiveSession = Boolean(vpsBrowserOpen && vpsBrowserSession?.status === 'ready');
                  return (
                    <button
                      type="button"
                      onClick={() => {
                        if (vpsBrowserOpen) {
                          setVpsBrowserMinimized((prev) => !prev);
                        } else if (targetVps) {
                          void handleOpenVpsBrowser(targetVps);
                        }
                      }}
                      title={
                        vpsBrowserOpen
                          ? vpsBrowserMinimized
                            ? '恢复后台运行中的 VPS 浏览器浮窗'
                            : '最小化 VPS 浏览器浮窗（保持后台运行）'
                          : `打开 ${targetVps?.name || 'VPS'} 内置浏览器（仅人类使用，关闭即释放内存）`
                      }
                      className={`relative inline-flex items-center rounded-lg text-xs font-medium transition ${toolbarBtnPad} ${
                        vpsBrowserOpen && !vpsBrowserMinimized
                          ? 'bg-[var(--bg-active)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]'
                          : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <Globe className={`h-3.5 w-3.5 shrink-0 ${hasLiveSession ? 'text-emerald-400' : ''}`} />
                      {showToolbarLabels && <span>VPS 浏览器</span>}
                      {hasLiveSession && vpsBrowserMinimized && (
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400 shadow-[0_0_6px_#34d399]" />
                      )}
                    </button>
                  );
                })()}
                {(() => {
                  const activeWatchCount = computeWatches.filter((w) => w.status === 'watching').length;
                  const badgeCount = Math.max(computeSummary.runningJobs, activeWatchCount);
                  return (
                    <button
                      type="button"
                      onClick={() => setComputeModalOpen(true)}
                      title="算力设备：管理本机与远程算力服务器（实验室 GPU / MATLAB / Python），查看实时显存占用与远程任务"
                      className={`relative inline-flex items-center rounded-lg text-xs font-medium transition ${toolbarBtnPad} ${
                        computeModalOpen
                          ? 'bg-[var(--bg-active)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]'
                          : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <Server
                        className={`h-3.5 w-3.5 shrink-0 ${computeSummary.onlineCount > 0 || activeWatchCount > 0 ? 'text-emerald-400' : ''}`}
                      />
                      {showToolbarLabels && <span>算力设备</span>}
                      {badgeCount > 0 ? (
                        <span className="rounded-full bg-amber-500/20 px-1.5 py-0.2 font-mono text-[10px] font-semibold text-amber-300">
                          {badgeCount}
                        </span>
                      ) : computeSummary.onlineCount > 0 ? (
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_#34d399]" />
                      ) : null}
                    </button>
                  );
                })()}
                <button
                  type="button"
                  onClick={() => setMiracleModalOpen(true)}
                  title="奇迹时间：把实验 SOP、双轨实时监测与三剑客指导推送到 RayNeo iO 眼镜"
                  className={`relative inline-flex items-center rounded-lg text-xs font-medium transition ${toolbarBtnPad} ${
                    miracleModalOpen || miracleSnapshot?.active
                      ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/40'
                      : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <Sparkles className={`h-3.5 w-3.5 shrink-0 ${miracleSnapshot?.active ? 'text-emerald-400' : ''}`} />
                  {showToolbarLabels && <span>奇迹时间</span>}
                  {miracleSnapshot?.active && (
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400 shadow-[0_0_6px_#34d399]" />
                  )}
                </button>
                {!isMobileViewport && activeWorkspace && (() => {
                  const researchEnabled = activeResearchGraph?.enabled ?? Boolean(activeWorkspace.researchEnabled);
                  return (
                    <button
                      type="button"
                      onClick={() => {
                        if (researchEnabled) {
                          setResearchCanvasOpen((prev) => !prev);
                        } else {
                          void handleToggleResearchMode(activeWorkspace, true);
                        }
                      }}
                      title={
                        researchEnabled
                          ? researchCanvasOpen
                            ? '收起研究流程图'
                            : '打开研究流程图'
                          : '开启研究模式：按阶段管理分叉、淘汰和汇合'
                      }
                      className={`inline-flex items-center rounded-lg text-xs font-medium transition ${toolbarBtnPad} ${
                        researchEnabled && researchCanvasOpen
                          ? 'bg-[var(--bg-active)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]'
                          : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <GitBranch className={`h-3.5 w-3.5 shrink-0 ${researchEnabled ? 'text-[var(--accent)]' : ''}`} />
                      {showToolbarLabels && <span>{researchEnabled ? '流程图' : '研究模式'}</span>}
                    </button>
                  );
                })()}
                <button
                  type="button"
                  onClick={() => {
                    setRightTab('context');
                    setRightOpen((prev) => (rightTab === 'context' ? !prev : true));
                  }}
                  title="上下文检查器（Spec / Memory / Handoff / Diff）"
                  className={`inline-flex items-center rounded-lg text-xs font-medium transition ${toolbarBtnPad} ${
                    rightOpen && rightTab === 'context'
                      ? 'bg-[var(--bg-active)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]'
                      : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <Layers className="h-3.5 w-3.5 shrink-0" />
                  {showToolbarLabels && <span>Context</span>}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setRightTab('artifacts');
                    setRightOpen((prev) => (rightTab === 'artifacts' ? !prev : true));
                  }}
                  title={`产物预览（Artifacts${artifacts.length > 0 ? ` · ${artifacts.length}` : ''}）`}
                  className={`inline-flex items-center rounded-lg text-xs font-medium transition ${toolbarBtnPad} ${
                    rightOpen && rightTab === 'artifacts'
                      ? 'bg-[var(--bg-active)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]'
                      : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                  {showToolbarLabels ? (
                    <span>Artifacts {artifacts.length > 0 ? `(${artifacts.length})` : ''}</span>
                  ) : artifacts.length > 0 ? (
                    <span className="rounded-full bg-[var(--bg-hover)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-secondary)]">
                      {artifacts.length}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  onClick={() => setRightOpen((o) => !o)}
                  className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  title="展开/折叠右侧栏"
                >
                  <PanelRight className="h-4 w-4" />
                </button>
              </div>
            </header>
          );
        })()}

        {/* Body */}
        <div className="flex min-h-0 flex-1">
          <main className="relative flex min-w-0 flex-1 flex-col">
            {activeWorkspace && (activeTask || pendingResearchNode) ? (
              <>
                {activeResearchGraph?.enabled && activeResearchNode && (
                  <ResearchBreadcrumb
                    graph={activeResearchGraph}
                    contextPack={contextPack}
                    node={activeResearchNode}
                    onOpenCanvas={() => setResearchCanvasOpen(true)}
                    onFork={
                      activeResearchNode
                        ? () =>
                            setResearchNodeEditor({
                              workspaceId: activeResearchNode.workspaceId,
                              mode: {
                                type: 'create',
                                parentIds: [activeResearchNode.id],
                                stageId: activeResearchNode.stageId ?? null,
                              },
                            })
                        : undefined
                    }
                    onVerify={
                      activeResearchNode
                        ? () => void handleSetResearchNodeStatus(activeResearchNode, 'verified')
                        : undefined
                    }
                    onReject={
                      activeResearchNode
                        ? () => void handleRejectResearchNode(activeResearchNode)
                        : undefined
                    }
                    onRevive={
                      activeResearchNode
                        ? () => void handleSetResearchNodeStatus(activeResearchNode, 'exploring')
                        : undefined
                    }
                    onEdit={
                      activeResearchNode
                        ? () =>
                            setResearchNodeEditor({
                              workspaceId: activeResearchNode.workspaceId,
                              mode: { type: 'edit', nodeId: activeResearchNode.id },
                            })
                        : undefined
                    }
                  />
                )}
                <div className="min-h-0 flex-1">
                  <TimelinePanel
                    workspaceId={activeWorkspace.id}
                    taskId={activeTask?.id ?? ''}
                    taskTitle={activeTask?.title || pendingResearchNode?.title || ''}
                    workspaceName={activeWorkspace.name}
                    userProfile={userProfile}
                    researchNodePreview={pendingResearchNode}
                    onEditResearchNode={
                      pendingResearchNode
                        ? () =>
                            setResearchNodeEditor({
                              workspaceId: pendingResearchNode.workspaceId,
                              mode: { type: 'edit', nodeId: pendingResearchNode.id },
                            })
                        : undefined
                    }
                    runs={runs}
                    totalRunsCount={runsTotalCount}
                    hasMoreRuns={runsHasMore}
                    loadingMoreRuns={loadingMoreRuns}
                    provider={provider}
                    memberConfigs={memberConfigs}
                    permission={permission}
                    sessionStrategy={sessionStrategy}
                    oneShotFresh={oneShotFresh}
                    requireHandoff={requireHandoff}
                    contextPack={contextPack}
                    providerHealth={providerHealth}
                    providerQuotas={providerQuotas}
                    skills={skills}
                    mcpServers={mcpServers}
                    theme={theme}
                    showMascots={showMascots}
                    showAura={showAura}
                    smoothCaret={smoothCaret}
                    onChangeProvider={setProvider}
                    onUpdateMemberConfig={handleUpdateMemberConfig}
                    onChangePermission={setPermission}
                    onChangeSessionStrategy={(next) => {
                      setOneShotFresh(false);
                      setSessionStrategy(next);
                    }}
                    onArmOneShotFresh={() => {
                      setOneShotFresh(true);
                      setSessionStrategy('fresh');
                    }}
                    onCancelOneShotFresh={() => {
                      setOneShotFresh(false);
                      setSessionStrategy('resume');
                    }}
                    onToggleRequireHandoff={() => setRequireHandoff((v) => !v)}
                    onToggleMcpServer={handleToggleMcpServer}
                    onOpenMcpSettings={() => {
                      setSettingsInitialTab('mcp');
                      setSettingsOpen(true);
                    }}
                    onSend={handleSend}
                    onAbort={async (runId) => {
                      const res = await daemonApi.abortRun(runId);
                      if (!res.aborted && activeTaskId) {
                        await loadTaskRuns(activeTaskId);
                      }
                    }}
                    onPromoteQueuedRun={async (runId, interruptActive) => {
                      await daemonApi.promoteQueuedRun(runId, interruptActive);
                    }}
                    onCancelQueuedRun={async (runId) => {
                      const res = await daemonApi.cancelQueuedRun(runId);
                      if (res.ok) {
                        setRuns((prev) => {
                          if (!prev.some((r) => r.record.id === runId)) return prev;
                          setRunsTotalCount((c) => Math.max(0, c - 1));
                          return prev.filter((r) => r.record.id !== runId);
                        });
                      } else if (activeTaskId) {
                        await loadTaskRuns(activeTaskId);
                      }
                      return res;
                    }}
                    onEditAndRewind={handleEditAndRewind}
                    onRetractFromRun={handleRetractFromRun}
                    onDeleteSingleRun={handleDeleteSingleRun}
                    onBranchFromRun={handleBranchFromRun}
                    onRetryRun={handleRetryRun}
                    onLoadEarlierRuns={handleLoadEarlierRuns}
                    onParallelReview={handleParallelReview}
                    onOpenRoundtable={(draft) => {
                      setRoundtableDraft(draft);
                      setRoundtableOpen(true);
                    }}
                    collabMode={collabMode}
                    onChangeCollabMode={handleChangeCollabMode}
                    onStartBlindProposal={handleStartBlindProposal}
                    onResolveApproval={handleResolveApproval}
                    onAnswerQuestion={handleAnswerQuestion}
                    activeGoal={activeGoal}
                    onStartGoal={handleStartGoal}
                    onPauseGoal={handlePauseGoal}
                    onResumeGoal={handleResumeGoal}
                    onStopGoal={handleStopGoal}
                    onOpenArtifact={(art) => {
                      setSelectedArtifact(art);
                      setRightTab('artifacts');
                      setRightOpen(true);
                    }}
                    onDropToArtifacts={async (paths) => {
                      if (!activeWorkspace) return;
                      let lastAdded: ArtifactItem | null = null;
                      for (const p of paths) {
                        try {
                          const { artifact } = await daemonApi.registerArtifact(activeWorkspace.id, p);
                          lastAdded = artifact;
                        } catch {
                          // ignore unsupported or directory paths
                        }
                      }
                      if (lastAdded) {
                        await refreshWorkspaceData(activeWorkspace.id);
                        setSelectedArtifact(lastAdded);
                        setRightTab('artifacts');
                        setRightOpen(true);
                      }
                    }}
                    onOpenContext={() => {
                      setRightTab('context');
                      setRightOpen(true);
                    }}
                    eveningNudge={(() => {
                      const now = new Date();
                      const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
                      if (
                        currentHour < 21 ||
                        !todayActivity ||
                        todayActivity.dateKey !== todayKey ||
                        todayActivity.runsCount <= 0 ||
                        todayActivity.hasDigest ||
                        eveningDismissedDate === todayKey
                      ) {
                        return null;
                      }
                      return {
                        runsCount: todayActivity.runsCount,
                        workspaceCount: todayActivity.workspacesActive.length,
                        onOpenDaily: () => {
                          setJournalInitialTab('daily');
                          setJournalModalOpen(true);
                        },
                        onOpenLab: () => {
                          setJournalInitialTab('lab');
                          setJournalModalOpen(true);
                        },
                        onDismiss: () => {
                          setEveningDismissedDate(todayKey);
                          try {
                            localStorage.setItem('theteam.eveningNudgeDismissedDate', todayKey);
                          } catch {
                            // ignore
                          }
                        },
                      };
                    })()}
                  />
                </div>
              </>
            ) : (
              <div className="prism-ambient-stage relative flex h-full flex-col items-center justify-center overflow-hidden p-10 text-center">
                <AmbientAuraCanvas theme={theme} isBusy={false} enabled={showAura} />
                <div className="relative z-10 mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-card)] shadow-[0_0_28px_rgba(92,198,252,0.22)]">
                  <Sparkles className="h-7 w-7 text-[var(--accent)]" />
                </div>
                <h1 className="relative z-10 text-xl font-semibold tracking-tight">奇迹小组 · The Team</h1>
                <p className="relative z-10 mt-2 max-w-md text-sm leading-relaxed text-[var(--text-secondary)]">
                  添加一个本地 Windows 项目目录，连接 VPS Claude、本地 Antigravity 与 Codex，开始光学级多模型上下文协作。
                </p>
                <div className="relative z-10 mt-6 flex gap-3">
                  <button
                    type="button"
                    onClick={() => setNewWsModal(true)}
                    className="rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-semibold text-white hover:opacity-90"
                  >
                    + 添加本地项目目录
                  </button>
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(true)}
                    className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-4 py-2 text-xs font-semibold hover:bg-[var(--bg-elevated)]"
                  >
                    配置 VPS SSH 连接
                  </button>
                </div>
              </div>
            )}
            {activeResearchGraph?.enabled && researchCanvasOpen && (
              <ResearchCanvas
                graph={activeResearchGraph}
                onClose={() => setResearchCanvasOpen(false)}
                onOpenNode={(node) => {
                  setResearchCanvasOpen(false);
                  void handleOpenResearchNode(node);
                }}
                onNodeMenu={(node, event) =>
                  setResearchNodeMenu({ x: event.clientX, y: event.clientY, node })
                }
                onCreateNode={
                  activeWorkspace
                    ? (stageId) =>
                        setResearchNodeEditor({
                          workspaceId: activeWorkspace.id,
                          mode: { type: 'create', parentIds: [], stageId: stageId ?? null },
                        })
                    : undefined
                }
                onEditNode={(node) =>
                  setResearchNodeEditor({
                    workspaceId: node.workspaceId,
                    mode: { type: 'edit', nodeId: node.id },
                  })
                }
                onForkNode={(node) =>
                  setResearchNodeEditor({
                    workspaceId: node.workspaceId,
                    mode: {
                      type: 'create',
                      parentIds: [node.id],
                      stageId: node.stageId ?? null,
                    },
                  })
                }
                onSetNodeStatus={(node, status) => void handleSetResearchNodeStatus(node, status)}
                onRejectNode={(node) => void handleRejectResearchNode(node)}
                onPublishNode={(node) => void handlePublishResearchCard(node)}
                onOpenOrganize={
                  activeWorkspace
                    ? (mode) =>
                        setResearchOrganizeModal({
                          workspaceId: activeWorkspace.id,
                          mode,
                          taskId: activeTask?.id ?? null,
                        })
                    : undefined
                }
                onGraphChanged={async () => {
                  if (activeWorkspace) {
                    await Promise.all([refreshResearchGraph(activeWorkspace.id), refreshContextPack()]);
                  }
                }}
                onDisableResearch={
                  activeWorkspace
                    ? () => void handleToggleResearchMode(activeWorkspace, false)
                    : undefined
                }
              />
            )}
          </main>

          {/* Right Collapsible Optical Drawer (horizontally resizable on desktop, full overlay on mobile) */}
          {rightOpen && activeWorkspace && activeTask && (
            <section
              style={isMobileViewport ? undefined : { width: rightDrawerWidth }}
              className={
                isMobileViewport
                  ? 'fixed inset-y-0 right-0 z-50 w-[94vw] max-w-[440px] border-l border-[var(--border-strong)] bg-[var(--bg-sidebar)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-2xl animate-prism-pop'
                  : 'relative shrink-0 border-l border-[var(--border-subtle)] animate-prism-pop'
              }
            >
              {isMobileViewport && (
                <button
                  type="button"
                  onClick={() => setRightOpen(false)}
                  title="关闭抽屉"
                  className="absolute right-2.5 top-[calc(0.625rem+env(safe-area-inset-top))] z-40 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-popover)] p-1.5 text-[var(--text-secondary)] shadow"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
              {!isMobileViewport && (
                <div
                  role="separator"
                  aria-orientation="vertical"
                  title="左右拖动调整右侧栏宽度（双击恢复默认）"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setResizingPane('right');
                  }}
                  onDoubleClick={() => setRightDrawerWidth(440)}
                  className={`group/resize-r absolute -left-1 top-0 z-30 h-full w-2.5 cursor-col-resize select-none ${
                    resizingPane === 'right' ? 'bg-[var(--accent)]/25' : 'hover:bg-[var(--accent)]/15'
                  }`}
                >
                  <div
                    className={`mx-auto h-full w-[2px] transition-colors ${
                      resizingPane === 'right'
                        ? 'bg-[var(--accent)] shadow-[0_0_8px_var(--accent)]'
                        : 'bg-transparent group-hover/resize-r:bg-[var(--accent)]/75'
                    }`}
                  />
                </div>
              )}
              {rightTab === 'context' ? (
                <ContextInspector
                  workspace={activeWorkspace}
                  task={activeTask}
                  contextPack={contextPack}
                  disabledIds={disabledContextIds}
                  extraFiles={extraFiles}
                  includeGitDiff={includeGitDiff}
                  requireHandoff={requireHandoff}
                  onToggleRequireHandoff={() => setRequireHandoff((v) => !v)}
                  onToggleItem={(id) =>
                    setDisabledContextIds((prev) => {
                      const next = new Set(prev);
                      if (next.has(id)) next.delete(id);
                      else next.add(id);
                      return next;
                    })
                  }
                  onAddFile={(f) => setExtraFiles((prev) => (prev.includes(f) ? prev : [...prev, f]))}
                  onRemoveFile={(f) => setExtraFiles((prev) => prev.filter((x) => x !== f))}
                  onToggleGitDiff={() => setIncludeGitDiff((v) => !v)}
                  onRefreshPack={refreshContextPack}
                  onRedistillHandoff={handleRedistillHandoff}
                  researchEnabled={Boolean(activeResearchGraph?.enabled)}
                  onPromptSyncResearch={
                    activeWorkspace && activeResearchGraph?.enabled
                      ? () =>
                          setResearchOrganizeModal({
                            workspaceId: activeWorkspace.id,
                            mode: 'incremental',
                            taskId: activeTask.id,
                            autoRun: true,
                          })
                      : undefined
                  }
                />
              ) : (
                <ArtifactPreviewPane
                  workspace={activeWorkspace}
                  artifacts={artifacts}
                  selectedArtifact={selectedArtifact ?? artifacts[0] ?? null}
                  onSelectArtifact={setSelectedArtifact}
                  onArtifactAdded={() => refreshWorkspaceData(activeWorkspace.id)}
                />
              )}
            </section>
          )}
        </div>
      </div>

      {/* Add Workspace Modal with Native Windows Folder Picker */}
      {newWsModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs">
          <form
            onSubmit={handleCreateWorkspace}
            className="prism-popover animate-prism-pop w-full max-w-md space-y-4 rounded-2xl p-6"
          >
            <h2 className="text-base font-semibold">添加本地 Windows 项目目录</h2>
            <div className="block text-xs">
              <span className="mb-1.5 block text-[var(--text-secondary)]">本地项目文件夹路径</span>
              <div className="flex gap-2">
                <input
                  required
                  value={newWsPath}
                  onChange={(e) => {
                    setNewWsPath(e.target.value);
                    if (newWsError) setNewWsError(null);
                  }}
                  placeholder="例如 D:\Works\my-project，或点击右侧「浏览...」"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 font-mono text-xs outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  disabled={pickingFolder}
                  onClick={() => void handlePickFolder()}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-hover)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] hover:bg-[var(--bg-active)] disabled:opacity-50"
                >
                  <FolderSearch className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>{pickingFolder ? '打开中...' : '浏览...'}</span>
                </button>
              </div>
            </div>
            <label className="block text-xs">
              <span className="mb-1 block text-[var(--text-secondary)]">项目显示名称（选填，默认使用文件夹名）</span>
              <input
                value={newWsName}
                onChange={(e) => setNewWsName(e.target.value)}
                placeholder="例如：非视域火焰重建"
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 outline-none focus:border-[var(--accent)]"
              />
            </label>
            <div className="space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-[var(--text-secondary)]">额外关联目录（选填，多工作区）</span>
                <button
                  type="button"
                  disabled={pickingFolder}
                  onClick={() => void handlePickExtraFolder('new')}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-50"
                >
                  <FolderPlus className="h-3 w-3 text-[var(--accent)]" />
                  <span>添加文件夹</span>
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  value={newWsExtraInput}
                  onChange={(e) => setNewWsExtraInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newWsExtraInput.trim()) {
                      e.preventDefault();
                      setNewWsExtraPaths((prev) => appendUniqueFolder(prev, newWsExtraInput, newWsPath));
                      setNewWsExtraInput('');
                    }
                  }}
                  placeholder="或粘贴本地 / NAS 路径（如 \\10.101.8.6\...）后回车添加"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  disabled={!newWsExtraInput.trim()}
                  onClick={() => {
                    setNewWsExtraPaths((prev) => appendUniqueFolder(prev, newWsExtraInput, newWsPath));
                    setNewWsExtraInput('');
                  }}
                  className="shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-3 py-1.5 text-[11px] text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-40"
                >
                  添加
                </button>
              </div>
              {newWsExtraPaths.length > 0 && (
                <div className="max-h-28 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 p-1.5">
                  {newWsExtraPaths.map((p) => (
                    <div key={p} className="flex items-center justify-between gap-2 rounded px-2 py-1 text-[11px]">
                      <span className="truncate font-mono text-[var(--text-secondary)]" title={p}>
                        {p}
                      </span>
                      <button
                        type="button"
                        onClick={() => setNewWsExtraPaths((prev) => prev.filter((item) => item !== p))}
                        className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            {newWsError && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] leading-relaxed text-rose-300">
                {newWsError}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setNewWsModal(false);
                  setNewWsExtraPaths([]);
                  setNewWsExtraInput('');
                  setNewWsError(null);
                }}
                className="rounded-lg border border-[var(--border-subtle)] px-3.5 py-1.5 text-xs text-[var(--text-secondary)]"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded-xl bg-[var(--accent-solid)] px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90"
              >
                打开项目
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Edit Workspace Modal (Name + Primary Root + Multi-Workspace Extra Folders) */}
      {editWsModal && (() => {
        const previewAliases: Array<{ path: string; virtualRoot: string }> = [];
        const used = new Set<string>();
        for (const p of editWsExtraPaths) {
          const base =
            p
              .split(/[\\/]/)
              .filter(Boolean)
              .pop()
              ?.replace(/[\\/:"*?<>|]/g, '_')
              .replace(/^\.+$/, '')
              .trim() || 'folder';
          let alias = base;
          let idx = 2;
          while (used.has(alias.toLowerCase())) {
            alias = `${base}-${idx}`;
            idx += 1;
          }
          used.add(alias.toLowerCase());
          previewAliases.push({ path: p, virtualRoot: `/extra/${alias}` });
        }
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs">
            <form
              onSubmit={handleSaveEditWorkspace}
              className="prism-popover animate-prism-pop w-full max-w-lg space-y-4 rounded-2xl p-6"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <FolderCog className="h-4 w-4 text-[var(--accent)]" />
                  <h2 className="text-base font-semibold">编辑项目与关联工作区</h2>
                </div>
                <button
                  type="button"
                  onClick={() => setEditWsModal(null)}
                  className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <label className="block text-xs">
                <span className="mb-1.5 block text-[var(--text-secondary)]">项目显示名称</span>
                <input
                  required
                  value={editWsName}
                  onChange={(e) => setEditWsName(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 text-xs outline-none focus:border-[var(--accent)]"
                />
              </label>

              <div className="block text-xs">
                <span className="mb-1.5 flex items-center justify-between text-[var(--text-secondary)]">
                  <span>主工作目录</span>
                  <span className="rounded bg-[var(--bg-active)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                    /workspace
                  </span>
                </span>
                <div className="flex gap-2">
                  <input
                    required
                    value={editWsRootPath}
                    onChange={(e) => {
                      setEditWsRootPath(e.target.value);
                      if (editWsError) setEditWsError(null);
                    }}
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 font-mono text-xs outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    disabled={pickingFolder}
                    onClick={() => void handlePickEditRootFolder()}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-hover)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-50"
                  >
                    <FolderSearch className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>浏览...</span>
                  </button>
                </div>
              </div>

              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[var(--text-secondary)]">
                    额外关联文件夹（Multi-Workspace · {editWsExtraPaths.length}）
                  </span>
                  <button
                    type="button"
                    disabled={pickingFolder}
                    onClick={() => void handlePickExtraFolder('edit')}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-hover)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] hover:bg-[var(--bg-active)] disabled:opacity-50"
                  >
                    <FolderPlus className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>{pickingFolder ? '打开中...' : '添加文件夹...'}</span>
                  </button>
                </div>

                <div className="flex gap-2">
                  <input
                    value={editWsExtraInput}
                    onChange={(e) => setEditWsExtraInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && editWsExtraInput.trim()) {
                        e.preventDefault();
                        setEditWsExtraPaths((prev) =>
                          appendUniqueFolder(prev, editWsExtraInput, editWsRootPath),
                        );
                        setEditWsExtraInput('');
                      }
                    }}
                    placeholder="或粘贴本地文件夹路径后回车 / 点添加"
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    disabled={!editWsExtraInput.trim()}
                    onClick={() => {
                      setEditWsExtraPaths((prev) =>
                        appendUniqueFolder(prev, editWsExtraInput, editWsRootPath),
                      );
                      setEditWsExtraInput('');
                    }}
                    className="shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-3 py-1.5 text-[11px] text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-40"
                  >
                    添加
                  </button>
                </div>

                {previewAliases.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-3 py-3 text-center text-[11px] text-[var(--text-muted)]">
                    暂未关联额外目录，点击上方「添加文件夹...」可一次关联多个本地目录
                  </div>
                ) : (
                  <div className="max-h-44 space-y-1.5 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 p-2">
                    {previewAliases.map(({ path: extraPath, virtualRoot }) => (
                      <div
                        key={extraPath}
                        className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)]/70 bg-[var(--bg-card)]/70 px-2.5 py-1.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent)]">
                              {virtualRoot}
                            </span>
                            <span
                              className="truncate font-mono text-[11px] text-[var(--text-secondary)]"
                              title={extraPath}
                            >
                              {extraPath}
                            </span>
                          </div>
                        </div>
                        <button
                          type="button"
                          title="移除此关联目录（不删除磁盘文件）"
                          onClick={() =>
                            setEditWsExtraPaths((prev) => prev.filter((item) => item !== extraPath))
                          }
                          className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                  关联后，Claude 会通过安全虚拟路径 <code className="font-mono text-[var(--text-secondary)]">/extra/&lt;目录名&gt;</code> 访问（不泄露本机真实路径），Gemini 与 Codex 会自动通过 <code className="font-mono text-[var(--text-secondary)]">--add-dir</code> 授权读取与编辑。
                </p>
              </div>

              {editWsError && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] leading-relaxed text-rose-300">
                  {editWsError}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setEditWsModal(null)}
                  className="rounded-lg border border-[var(--border-subtle)] px-3.5 py-1.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={savingEditWs || !editWsRootPath.trim()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                >
                  {savingEditWs && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>保存修改</span>
                </button>
              </div>
            </form>
          </div>
        );
      })()}

      {/* Settings Center (Left-Tabbed: Appearance / Models / MCP / Skills) */}
      <SettingsModal
        open={settingsOpen}
        initialTab={settingsInitialTab}
        onClose={() => setSettingsOpen(false)}
        profiles={vpsProfiles}
        health={providerHealth}
        activeWorkspace={activeWorkspace}
        memberConfigs={globalMemberConfigs}
        onUpdateMemberConfig={handleUpdateGlobalMemberConfig}
        skills={skills}
        onRefreshSkills={refreshSkills}
        onMcpServersChanged={refreshMcpServers}
        theme={theme}
        chatFontSize={chatFontSize}
        chatLineHeight={chatLineHeight}
        chatFontFamily={chatFontFamily}
        showMascots={showMascots}
        showAura={showAura}
        smoothCaret={smoothCaret}
        userProfile={userProfile}
        onChangeTheme={setTheme}
        onChangeChatFontSize={setChatFontSize}
        onChangeChatLineHeight={setChatLineHeight}
        onChangeChatFontFamily={setChatFontFamily}
        onToggleMascots={() => setShowMascots((v) => !v)}
        onToggleAura={() => setShowAura((v) => !v)}
        onToggleSmoothCaret={() => setSmoothCaret((v) => !v)}
        onSaveUserProfile={handleSaveUserProfile}
        onToggleStorageMode={handleToggleStorageMode}
        onBindVps={handleBindVps}
        onOpenVpsBrowser={handleOpenVpsBrowser}
        onStartClaudeLogin={handleStartVpsClaudeLogin}
        onRefresh={() => refreshGlobal({ forceHealth: true })}
        remoteMode={remoteAuth.mode}
        remoteDeviceLabel={remoteAuth.deviceLabel}
        onLogoutRemote={handleLogoutRemote}
      />

      {/* Embedded Resizable Floating VPS Browser (human-only, SSH-tunneled) */}
      <VpsBrowserFloat
        open={vpsBrowserOpen}
        minimized={vpsBrowserMinimized}
        profile={vpsBrowserProfile}
        session={vpsBrowserSession}
        launching={vpsBrowserLaunching}
        launchError={vpsBrowserError}
        loginState={vpsClaudeLogin}
        onMinimize={() => setVpsBrowserMinimized(true)}
        onCloseAndTerminate={handleCloseVpsBrowser}
        onRestartSession={handleRestartVpsBrowser}
        onSubmitLoginCode={async (code) => {
          if (!vpsClaudeLogin) return;
          await daemonApi.submitVpsClaudeLoginCode(vpsClaudeLogin.loginId, code);
        }}
        onCancelLogin={async () => {
          if (!vpsClaudeLogin) return;
          await daemonApi.cancelVpsClaudeLogin(vpsClaudeLogin.loginId);
          if (vpsLoginPollRef.current !== null) {
            window.clearInterval(vpsLoginPollRef.current);
            vpsLoginPollRef.current = null;
          }
          setVpsClaudeLogin(null);
        }}
        onClearLoginBanner={() => setVpsClaudeLogin(null)}
      />

      {/* Right-Click Context Menu for Conversations (Pin / Reorder / Rename / Archive / Move / Delete) */}
      {taskContextMenu && (() => {
        const wsTaskList = tasksByWorkspace[taskContextMenu.wsId] ?? [];
        const peerGroup = wsTaskList.filter(
          (item) =>
            item.status === taskContextMenu.task.status &&
            Boolean(item.pinned) === Boolean(taskContextMenu.task.pinned),
        );
        const peerIdx = peerGroup.findIndex((item) => item.id === taskContextMenu.task.id);
        const canMoveUp = peerIdx > 0;
        const canMoveDown = peerIdx >= 0 && peerIdx < peerGroup.length - 1;
        const hasManualTaskOrder = wsTaskList.some((item) => item.sortOrder !== undefined);
        return (
        <>
          <div
            className="fixed inset-0 z-50"
            onClick={() => setTaskContextMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setTaskContextMenu(null);
            }}
          />
          <div
            style={{ left: taskContextMenu.x, top: taskContextMenu.y }}
            className="prism-popover animate-prism-pop fixed z-50 w-52 rounded-xl p-1.5 text-xs text-[var(--text-primary)]"
          >
            {taskContextMenu.task.status !== 'archived' && (
              <button
                type="button"
                onClick={() => {
                  const { wsId, task } = taskContextMenu;
                  setTaskContextMenu(null);
                  void handleTogglePinTask(wsId, task);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
              >
                {taskContextMenu.task.pinned ? (
                  <>
                    <PinOff className="h-3.5 w-3.5 text-amber-400" />
                    <span>取消置顶</span>
                  </>
                ) : (
                  <>
                    <Pin className="h-3.5 w-3.5 text-amber-400" />
                    <span>置顶对话</span>
                  </>
                )}
              </button>
            )}

            <div className="flex items-center gap-1 px-1 py-0.5">
              <button
                type="button"
                disabled={!canMoveUp}
                onClick={() => {
                  const { wsId, task } = taskContextMenu;
                  setTaskContextMenu(null);
                  void handleMoveTask(wsId, task, 'up');
                }}
                className="flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs transition hover:bg-[var(--bg-hover)] disabled:opacity-35 disabled:hover:bg-transparent"
              >
                <ArrowUp className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>上移</span>
              </button>
              <button
                type="button"
                disabled={!canMoveDown}
                onClick={() => {
                  const { wsId, task } = taskContextMenu;
                  setTaskContextMenu(null);
                  void handleMoveTask(wsId, task, 'down');
                }}
                className="flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs transition hover:bg-[var(--bg-hover)] disabled:opacity-35 disabled:hover:bg-transparent"
              >
                <ArrowDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>下移</span>
              </button>
            </div>

            {hasManualTaskOrder && (
              <button
                type="button"
                onClick={() => {
                  const { wsId } = taskContextMenu;
                  setTaskContextMenu(null);
                  void handleResetTaskOrder(wsId);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw className="h-3 w-3" />
                <span>恢复按时间排序</span>
              </button>
            )}

            <div className="my-1 border-t border-[var(--border-subtle)] pt-1">
              <button
                type="button"
                onClick={() => {
                  setRenamingTaskId(taskContextMenu.task.id);
                  setRenameDraft(taskContextMenu.task.title);
                  setTaskContextMenu(null);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
              >
                <Pencil className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>重命名对话</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  const { wsId, task } = taskContextMenu;
                  setTaskContextMenu(null);
                  void handleToggleArchiveTask(wsId, task);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
              >
                {taskContextMenu.task.status === 'archived' ? (
                  <>
                    <ArchiveRestore className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>取消归档</span>
                  </>
                ) : (
                  <>
                    <Archive className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>归档对话</span>
                  </>
                )}
              </button>
            </div>

            {/* Move to another project */}
            <div className="my-1 border-t border-[var(--border-subtle)] pt-1">
              <button
                type="button"
                onClick={() =>
                  setTaskContextMenu((prev) =>
                    prev ? { ...prev, showMoveList: !prev.showMoveList } : null,
                  )
                }
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
              >
                <span className="inline-flex items-center gap-2">
                  <FolderInput className="h-3.5 w-3.5 text-[#C084FC]" />
                  <span>移动到项目</span>
                </span>
                <ChevronRight
                  className={`h-3 w-3 text-[var(--text-muted)] transition-transform ${
                    taskContextMenu.showMoveList ? 'rotate-90' : ''
                  }`}
                />
              </button>

              {taskContextMenu.showMoveList && (
                <div className="mt-1 max-h-36 space-y-0.5 overflow-y-auto rounded-lg bg-[var(--bg-canvas)]/60 p-1">
                  {workspaces.filter((w) => w.id !== taskContextMenu.wsId).length === 0 ? (
                    <div className="px-2 py-1.5 text-[10px] text-[var(--text-muted)]">
                      暂无其他本地项目（请先添加项目）
                    </div>
                  ) : (
                    workspaces
                      .filter((w) => w.id !== taskContextMenu.wsId)
                      .map((targetWs) => (
                        <button
                          key={targetWs.id}
                          type="button"
                          onClick={() => {
                            const { wsId, task } = taskContextMenu;
                            setTaskContextMenu(null);
                            void handleMoveTaskToWorkspace(wsId, task.id, targetWs.id);
                          }}
                          className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <Folder className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                          <span className="truncate">{targetWs.name}</span>
                        </button>
                      ))
                  )}
                </div>
              )}
            </div>

            {researchGraphs[taskContextMenu.wsId]?.enabled && (
              <div className="my-1 border-t border-[var(--border-subtle)] pt-1">
                <button
                  type="button"
                  onClick={() =>
                    setTaskContextMenu((prev) =>
                      prev ? { ...prev, showNodeList: !prev.showNodeList } : null,
                    )
                  }
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                >
                  <span className="inline-flex items-center gap-2">
                    <GitBranch className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <span>挂到研究节点</span>
                  </span>
                  <ChevronRight
                    className={`h-3 w-3 text-[var(--text-muted)] transition-transform ${
                      taskContextMenu.showNodeList ? 'rotate-90' : ''
                    }`}
                  />
                </button>
                {taskContextMenu.showNodeList && (
                  <div className="mt-1 max-h-40 space-y-0.5 overflow-y-auto rounded-lg bg-[var(--bg-canvas)]/60 p-1">
                    {taskContextMenu.task.nodeId && (
                      <button
                        type="button"
                        onClick={() => {
                          const { wsId, task } = taskContextMenu;
                          setTaskContextMenu(null);
                          void handleSetTaskResearchNode(wsId, task.id, null);
                        }}
                        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] text-rose-400 hover:bg-[var(--bg-hover)]"
                      >
                        <span>取消挂载</span>
                      </button>
                    )}
                    {(researchGraphs[taskContextMenu.wsId]?.nodes ?? []).length === 0 ? (
                      <div className="px-2 py-1.5 text-[10px] text-[var(--text-muted)]">
                        暂无研究节点
                      </div>
                    ) : (
                      (researchGraphs[taskContextMenu.wsId]?.nodes ?? []).map((node) => (
                        <button
                          key={node.id}
                          type="button"
                          onClick={() => {
                            const { wsId, task } = taskContextMenu;
                            setTaskContextMenu(null);
                            void handleSetTaskResearchNode(wsId, task.id, node.id);
                          }}
                          className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px] hover:bg-[var(--bg-hover)] ${
                            taskContextMenu.task.nodeId === node.id
                              ? 'bg-[var(--bg-active)] font-medium text-[var(--text-primary)]'
                              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <GitBranch className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                          <span className="truncate">{node.title}</span>
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="my-1 border-t border-[var(--border-subtle)] pt-1">
              <button
                type="button"
                onClick={() => {
                  const { wsId, task } = taskContextMenu;
                  setTaskContextMenu(null);
                  void handleDeleteTask(wsId, task.id);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-rose-400 transition hover:bg-rose-500/12"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>移至回收站</span>
              </button>
            </div>
          </div>
        </>
        );
      })()}

      {/* Workspace Right-Click Context Menu (Reorder / Rename / Research Mode) */}
      {workspaceContextMenu && (() => {
        const ws = workspaceContextMenu.workspace;
        const enabled = researchGraphs[ws.id]?.enabled ?? Boolean(ws.researchEnabled);
        const wsIdx = workspaces.findIndex((item) => item.id === ws.id);
        const canMoveWsUp = wsIdx > 0;
        const canMoveWsDown = wsIdx >= 0 && wsIdx < workspaces.length - 1;
        const hasManualWsOrder = workspaces.some((item) => item.sortOrder !== undefined);
        return (
          <>
            <div
              className="fixed inset-0 z-50"
              onClick={() => setWorkspaceContextMenu(null)}
              onContextMenu={(e) => {
                e.preventDefault();
                setWorkspaceContextMenu(null);
              }}
            />
            <div
              style={{ left: workspaceContextMenu.x, top: workspaceContextMenu.y }}
              className="prism-popover animate-prism-pop fixed z-50 w-52 rounded-xl p-1.5 text-xs text-[var(--text-primary)]"
            >
              <div className="flex items-center gap-1 px-1 py-0.5">
                <button
                  type="button"
                  disabled={!canMoveWsUp}
                  onClick={() => {
                    setWorkspaceContextMenu(null);
                    void handleMoveWorkspace(ws.id, 'up');
                  }}
                  className="flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs transition hover:bg-[var(--bg-hover)] disabled:opacity-35 disabled:hover:bg-transparent"
                >
                  <ArrowUp className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>上移</span>
                </button>
                <button
                  type="button"
                  disabled={!canMoveWsDown}
                  onClick={() => {
                    setWorkspaceContextMenu(null);
                    void handleMoveWorkspace(ws.id, 'down');
                  }}
                  className="flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs transition hover:bg-[var(--bg-hover)] disabled:opacity-35 disabled:hover:bg-transparent"
                >
                  <ArrowDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>下移</span>
                </button>
              </div>
              {canMoveWsUp && (
                <button
                  type="button"
                  onClick={() => {
                    setWorkspaceContextMenu(null);
                    void handleMoveWorkspace(ws.id, 'top');
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                >
                  <ArrowUpToLine className="h-3.5 w-3.5 text-amber-400" />
                  <span>移至最前</span>
                </button>
              )}
              {hasManualWsOrder && (
                <button
                  type="button"
                  onClick={() => {
                    setWorkspaceContextMenu(null);
                    void handleResetWorkspaceOrder();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>恢复默认排序</span>
                </button>
              )}
              <div className="my-1 border-t border-[var(--border-subtle)] pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setWorkspaceContextMenu(null);
                    setJournalInitialTab('lab');
                    setJournalInitialWsId(ws.id);
                    setJournalModalOpen(true);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                >
                  <FlaskConical className="h-3.5 w-3.5 text-emerald-400" />
                  <span>打开科研实验记录本</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setWorkspaceContextMenu(null);
                    handleOpenEditWorkspace(ws);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                >
                  <FolderCog className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>编辑项目与多目录...</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setWorkspaceContextMenu(null);
                    handleStartRenameWorkspace(ws);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                >
                  <Pencil className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>快速重命名</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setWorkspaceContextMenu(null);
                    void handleToggleResearchMode(ws);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                >
                  <GitBranch className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>{enabled ? '关闭研究模式' : '开启研究模式'}</span>
                </button>
                {enabled && (
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspaceContextMenu(null);
                      setActiveWorkspaceId(ws.id);
                      setResearchViews((prev) => ({ ...prev, [ws.id]: 'research' }));
                      setResearchCanvasOpen(true);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
                  >
                    <Sparkles className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span>打开研究流程图</span>
                  </button>
                )}
              </div>
            </div>
          </>
        );
      })()}

      {/* Research Node Context Menu */}
      {researchNodeMenu && (() => {
        const menuGraph = researchGraphs[researchNodeMenu.node.workspaceId];
        if (!menuGraph?.enabled) return null;
        const freshNode =
          menuGraph.nodes.find((n) => n.id === researchNodeMenu.node.id) ?? researchNodeMenu.node;
        return (
          <ResearchNodeMenu
            graph={menuGraph}
            node={freshNode}
            x={researchNodeMenu.x}
            y={researchNodeMenu.y}
            onClose={() => setResearchNodeMenu(null)}
            onOpen={() => {
              setResearchCanvasOpen(false);
              void handleOpenResearchNode(freshNode);
            }}
            onEdit={() =>
              setResearchNodeEditor({
                workspaceId: freshNode.workspaceId,
                mode: { type: 'edit', nodeId: freshNode.id },
              })
            }
            onFork={() =>
              setResearchNodeEditor({
                workspaceId: freshNode.workspaceId,
                mode: {
                  type: 'create',
                  parentIds: [freshNode.id],
                  stageId: freshNode.stageId ?? null,
                },
              })
            }
            onMerge={(targetId) => void handleMergeResearchNodes(freshNode, targetId)}
            onSetStatus={(status) => void handleSetResearchNodeStatus(freshNode, status)}
            onReject={() => void handleRejectResearchNode(freshNode)}
            onPublish={() => void handlePublishResearchCard(freshNode)}
            onDelete={() => void handleDeleteResearchNode(freshNode)}
          />
        );
      })()}

      {/* Research Node Editor Modal */}
      {researchNodeEditor && (() => {
        const editorGraph = researchGraphs[researchNodeEditor.workspaceId];
        if (!editorGraph?.enabled) return null;
        const editorWsId = researchNodeEditor.workspaceId;
        const isCreate = researchNodeEditor.mode.type === 'create';
        return (
          <ResearchNodeEditor
            workspaceId={editorWsId}
            graph={editorGraph}
            mode={researchNodeEditor.mode}
            provider={provider}
            onClose={() => setResearchNodeEditor(null)}
            onSaved={() => {
              void Promise.all([refreshResearchGraph(editorWsId), refreshContextPack()]);
              if (isCreate) {
                setResearchNodeEditor(null);
              }
            }}
            onGraphChanged={async () => {
              await Promise.all([refreshResearchGraph(editorWsId), refreshContextPack()]);
            }}
          />
        );
      })()}

      {/* AI Research Organizer Preview & Apply Modal */}
      {researchOrganizeModal && (() => {
        const orgGraph = researchGraphs[researchOrganizeModal.workspaceId];
        const orgWs = workspaces.find((w) => w.id === researchOrganizeModal.workspaceId);
        if (!orgGraph || !orgWs) return null;
        return (
          <ResearchOrganizeModal
            open
            workspaceId={orgWs.id}
            workspaceName={orgWs.name}
            graph={orgGraph}
            initialMode={researchOrganizeModal.mode}
            activeTaskId={researchOrganizeModal.taskId}
            autoRunOnOpen={Boolean(researchOrganizeModal.autoRun)}
            onClose={() => setResearchOrganizeModal(null)}
            onApplied={async () => {
              await Promise.all([refreshResearchGraph(orgWs.id), refreshContextPack()]);
            }}
          />
        );
      })()}

      {/* Floating Toast Stack for Finished Long / Remote Compute Jobs (quiet <30m local jobs stay silent) */}
      {(() => {
        const finishedWatches = computeWatches.filter(
          (w) =>
            !w.silent &&
            !w.dismissed &&
            (w.status === 'completed' || w.status === 'failed' || w.status === 'killed'),
        );
        if (finishedWatches.length === 0) return null;

        return (
          <div className="fixed right-5 top-[calc(3.5rem+env(safe-area-inset-top))] z-50 flex w-[25rem] max-w-[92vw] flex-col gap-2.5">
            {/* Finished / Failed / Killed Notification Cards */}
            {finishedWatches.slice(0, 3).map((w) => {
              const ok = w.status === 'completed';
              const isLocal = w.nodeId === 'local';
              const busy = analyzingWatchId === w.id;
              return (
                <div
                  key={w.id}
                  className={`rounded-2xl border p-3.5 shadow-2xl backdrop-blur-md animate-prism-pop ${
                    ok
                      ? 'border-emerald-500/40 bg-[var(--bg-popover)]/95'
                      : 'border-rose-500/40 bg-[var(--bg-popover)]/95'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                        {isLocal ? (
                          <Laptop className={`h-3.5 w-3.5 shrink-0 ${ok ? 'text-emerald-400' : 'text-rose-400'}`} />
                        ) : (
                          <Server className={`h-3.5 w-3.5 shrink-0 ${ok ? 'text-emerald-400' : 'text-rose-400'}`} />
                        )}
                        <span className="truncate">
                          {w.nodeName} · {ok ? '计算已完成' : w.status === 'killed' ? '任务已终止' : '计算失败'}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                        {w.label}（{w.kind.toUpperCase()} · #{w.jobId}）
                      </div>
                      {w.pulledFiles.length > 0 && (
                        <div className="mt-1 text-[10.5px] text-emerald-400">
                          {isLocal
                            ? `已自动注册 ${w.pulledFiles.length} 个结果文件至 Artifacts`
                            : `已自动拉回 ${w.pulledFiles.length} 个结果文件至 Artifacts`}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setAnalyzingWatchId(w.id);
                        try {
                          if (activeWorkspaceId !== w.workspaceId) setActiveWorkspaceId(w.workspaceId);
                          if (activeTaskId !== w.taskId) setActiveTaskId(w.taskId);
                          await daemonApi.analyzeComputeWatch(w.id);
                          setComputeWatches((prev) => prev.filter((item) => item.id !== w.id));
                        } finally {
                          setAnalyzingWatchId(null);
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 font-medium text-white hover:opacity-90 disabled:opacity-50"
                    >
                      <Sparkles className="h-3 w-3" />
                      <span>{busy ? '正在续接原对话...' : '回原对话让 AI 继续'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => openComputeJobLogs(w.nodeId, w.jobId)}
                      className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      查看日志
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await daemonApi.dismissComputeWatch(w.id).catch(() => {});
                        setComputeWatches((prev) => prev.filter((item) => item.id !== w.id));
                      }}
                      className="ml-auto rounded-lg px-2 py-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      知道了
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        );
      })()}

      {/* Conversation Recycle Bin Modal */}
      <TrashModal
        open={trashModalOpen}
        tasks={trashedTasks}
        onClose={() => setTrashModalOpen(false)}
        onRestore={handleRestoreTrashedTask}
        onPermanentDelete={handlePermanentDeleteTrashedTask}
        onEmptyTrash={handleEmptyTrash}
      />

      {/* Daily Work Digest & Project-Local Research Lab Notebook Modal */}
      <WorkJournalModal
        open={journalModalOpen}
        initialTab={journalInitialTab}
        initialWorkspaceId={journalInitialWsId}
        workspaces={workspaces}
        activeWorkspaceId={activeWorkspaceId}
        activeTaskId={activeTaskId}
        onClose={() => setJournalModalOpen(false)}
        onDigestChanged={() => void refreshTodayActivity()}
        onJumpToTask={(wsId, taskId) => {
          setActiveWorkspaceId(wsId);
          setActiveTaskId(taskId);
          setPendingResearchNodeId(null);
          setResearchCanvasOpen(false);
        }}
      />

      {/* Compute Devices & Remote GPU Nodes Modal */}
      <ComputeNodesModal
        open={computeModalOpen}
        onClose={() => {
          setComputeModalOpen(false);
          setComputeModalTarget(null);
        }}
        vpsProfiles={vpsProfiles}
        computePolicy={computePolicy}
        onChangeComputePolicy={handleChangeComputePolicy}
        preferredNodeId={preferredComputeNodeId || undefined}
        onChangePreferredNodeId={handleChangePreferredComputeNodeId}
        onNodesSummaryChange={setComputeSummary}
        initialNodeId={computeModalTarget?.nodeId}
        initialTab={computeModalTarget?.tab}
        initialJobId={computeModalTarget?.jobId}
        activeWorkspaceRoot={activeWorkspace?.rootPath}
      />

      {/* Miracle Time RayNeo iO AR Glasses Copilot Modal */}
      <MiracleTimeModal
        open={miracleModalOpen}
        onClose={() => setMiracleModalOpen(false)}
        activeWorkspaceId={activeWorkspaceId}
        activeTaskId={activeTaskId}
        activeTaskTitle={activeTask?.title}
        snapshot={miracleSnapshot}
        onSnapshotChange={setMiracleSnapshot}
        onArchivedToNotebook={() => void refreshTodayActivity()}
      />

      {/* Multi-Model Roundtable Modal */}
      <RoundtableModal
        open={roundtableOpen}
        initialTopic={roundtableDraft}
        health={providerHealth}
        onClose={() => setRoundtableOpen(false)}
        onStart={handleStartRoundtable}
      />

      {/* Rewind File Revert Confirmation Modal (Antigravity-style, zero extra bubble buttons) */}
      {rewindModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          onClick={() => !rewindModal.busy && setRewindModal(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-sidebar)] p-5 shadow-2xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                是否同时撤销改动的代码和文件？
              </h3>
              <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                检测到该轮及之后共改动了 <span className="font-mono font-semibold text-[var(--text-primary)]">{rewindModal.preview.files.length}</span> 个工作区文件。你可以把文件一并恢复到撤回前的状态，或仅撤回对话记录。
              </p>
            </div>

            <div className="max-h-40 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-2.5 text-[11px]">
              {rewindModal.preview.files.slice(0, 12).map((f) => (
                <div key={f.relPath} className="flex items-center justify-between gap-2 font-mono">
                  <span className="truncate text-[var(--text-primary)]">{f.relPath}</span>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-sans font-medium ${
                      f.kind === 'created'
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : f.kind === 'deleted'
                          ? 'bg-rose-500/15 text-rose-300'
                          : 'bg-amber-500/15 text-amber-300'
                    }`}
                  >
                    {f.kind === 'created' ? '新建(将删除)' : f.kind === 'deleted' ? '删除(将还原)' : '修改(将还原)'}
                  </span>
                </div>
              ))}
              {rewindModal.preview.files.length > 12 && (
                <div className="pt-1 text-center text-[10.5px] text-[var(--text-muted)]">
                  还有 {rewindModal.preview.files.length - 12} 个文件未展开
                </div>
              )}
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={rewindModal.rememberChoice}
                onChange={(e) =>
                  setRewindModal((prev) => (prev ? { ...prev, rememberChoice: e.target.checked } : null))
                }
                className="h-3.5 w-3.5 accent-[#5CC6FC]"
              />
              <span>记住我的选择，以后不再提示（可在设置中修改）</span>
            </label>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={rewindModal.busy}
                onClick={() => setRewindModal(null)}
                className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
              >
                取消
              </button>
              <button
                type="button"
                disabled={rewindModal.busy}
                onClick={() => {
                  const cur = rewindModal;
                  if (cur.rememberChoice) {
                    window.localStorage.setItem('myharness.rewindFilePref', 'keep');
                  }
                  setRewindModal((p) => (p ? { ...p, busy: true } : null));
                  void cur
                    .onProceed(false)
                    .finally(() => setRewindModal(null));
                }}
                className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
              >
                仅撤回对话
              </button>
              <button
                type="button"
                disabled={rewindModal.busy}
                onClick={() => {
                  const cur = rewindModal;
                  if (cur.rememberChoice) {
                    window.localStorage.setItem('myharness.rewindFilePref', 'revert');
                  }
                  setRewindModal((p) => (p ? { ...p, busy: true } : null));
                  void cur
                    .onProceed(true)
                    .finally(() => setRewindModal(null));
                }}
                className="rounded-xl bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
              >
                同时撤销文件改动
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Read-Only VPS ClaudeWeb Importer Modal */}
      <ClaudeWebImportModal
        open={importOpen}
        workspaceId={activeWorkspaceId}
        activeTaskId={activeTaskId}
        activeTaskTitle={activeTask?.title}
        onClose={() => setImportOpen(false)}
        onImported={async (result) => {
          if (activeWorkspaceId) {
            await refreshWorkspaceData(activeWorkspaceId);
          }
          setActiveTaskId(result.task.id);
          await loadTaskRuns(result.task.id);
          await refreshContextPack();
        }}
      />
    </div>
  );
}
export default App;
