export type ProviderId = 'claude-vps' | 'codex-local' | 'gemini-local';

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';

export type PermissionTier = 'read-only' | 'guided' | 'full-auto';

export type TeamRoleMode = 'off' | 'duo' | 'trio';

export interface QuotaResetCredit {
  id: string;
  resetType: string;
  status: 'available' | 'redeemed' | 'expired' | string;
  grantedAt?: number;
  expiresAt?: number;
  redeemedAt?: number;
  title?: string;
  description?: string;
}

export type ConsumeResetCreditOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed' | string;

export interface ProviderQuota {
  provider: ProviderId;
  remainingPct: number | null;
  fiveHourRemainingPct?: number;
  fiveHourResetsAt?: number;
  sevenDayRemainingPct?: number;
  sevenDayResetsAt?: number;
  resetCreditsAvailable?: number;
  resetCredits?: QuotaResetCredit[];
  source: 'live' | 'estimated' | 'unavailable';
  updatedAt: string;
}

export type SessionStrategy = 'resume' | 'fresh';

export type StorageMode = 'external' | 'project-local';

export interface WorkspaceConfig {
  id: string;
  name: string;
  rootPath: string;
  /** Optional additional folders associated with this project (multi-workspace). */
  extraRootPaths?: string[];
  storageMode: StorageMode;
  vpsProfileId?: string;
  /** Research DAG mode (opt-in). Linear projects keep this false and behave exactly as before. */
  researchEnabled?: boolean;
  /** Optional manual display order in sidebar (lower appears first). */
  sortOrder?: number;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveRunSummary {
  runId: string;
  taskId: string;
  workspaceId: string;
  provider: ProviderId;
  status: 'queued' | 'running';
}

// ---- Research DAG (科研进度树) ----

export type ResearchNodeStatus = 'exploring' | 'active' | 'verified' | 'rejected';

export interface ResearchStage {
  id: string;
  workspaceId: string;
  title: string;
  orderIndex: number;
  color?: string;
}

export interface ResearchNode {
  id: string;
  workspaceId: string;
  stageId?: string;
  title: string;
  /** Optional one-line plain-language takeaway (≤ 40 chars) displayed directly on the flowchart card. */
  summary?: string;
  status: ResearchNodeStatus;
  /** Live working card (结论摘要), edited freely. */
  cardMd: string;
  /** Frozen card that descendants see. Only changes on explicit publish / verify / reject. */
  publishedCardMd: string;
  cardVersion: number;
  metrics: Record<string, string | number | boolean>;
  rejectReason: string;
  rejectEvidence: string;
  reconsiderWhen: string;
  /** AI-drafted tombstones stay unconfirmed (only a one-liner is injected) until the user confirms. */
  tombstoneConfirmed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchEdge {
  workspaceId: string;
  fromId: string;
  toId: string;
}

export interface ResearchGraph {
  workspaceId: string;
  enabled: boolean;
  stages: ResearchStage[];
  nodes: ResearchNode[];
  edges: ResearchEdge[];
  /** nodeId -> bound task ids (oldest first) */
  nodeTasks: Record<string, string[]>;
}

export type ResearchOrganizeMode = 'auto' | 'simplify' | 'incremental';

export interface ResearchStageProposal {
  id?: string;
  title: string;
  orderIndex: number;
  color?: string;
  action: 'keep' | 'rename' | 'create' | 'remove';
  previousTitle?: string;
}

export interface ResearchNodeProposal {
  id?: string;
  refKey: string;
  title: string;
  summary: string;
  stageTitle: string;
  status: ResearchNodeStatus;
  cardMd?: string;
  metrics?: Record<string, string | number | boolean>;
  rejectReason?: string;
  reconsiderWhen?: string;
  parentRefs?: string[];
  action: 'create' | 'update';
  previousTitle?: string;
  previousSummary?: string;
  previousStageTitle?: string;
  previousStatus?: ResearchNodeStatus;
}

export interface ResearchOrganizeProposal {
  workspaceId: string;
  mode: ResearchOrganizeMode;
  rationale: string;
  stages: ResearchStageProposal[];
  nodes: ResearchNodeProposal[];
  edges: Array<{ fromRef: string; toRef: string }>;
  provider: ProviderId;
  model?: string;
  generatedAt: string;
}

export interface VpsProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'key' | 'agent';
  hasPassword?: boolean;
  privateKeyPath?: string;
  runAsUser?: string;
  claudeBinPath?: string;
}

export interface TaskState {
  id: string;
  workspaceId: string;
  title: string;
  status: 'active' | 'archived' | 'trashed';
  specPath: string;
  memoryPath: string;
  handoffPath: string;
  providerSessions: Partial<Record<ProviderId, string>>;
  /** Research DAG node this conversation belongs to (null/undefined for linear tasks). */
  nodeId?: string;
  /** Pinned conversations stay anchored at the top of their project regardless of message recency. */
  pinned?: boolean;
  /** Optional manual display order within pinned / unpinned sections (lower appears first). */
  sortOrder?: number;
  deletedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TrashedTaskItem extends TaskState {
  workspaceName: string;
  runCount: number;
}

export type ContextItemKind =
  | 'spec'
  | 'memory'
  | 'imported-recent'
  | 'imported-full'
  | 'handoff'
  | 'recent-turns'
  | 'file'
  | 'file-slice'
  | 'git-diff'
  | 'note'
  | 'research-stages'
  | 'research-path'
  | 'research-pitfalls'
  | 'research-node';

export interface ContextItem {
  id: string;
  kind: ContextItemKind;
  label: string;
  enabled: boolean;
  path?: string;
  lineRange?: [number, number];
  estimatedTokens: number;
  contentPreview?: string;
  content?: string;
}

export interface ContextPack {
  taskId: string;
  items: ContextItem[];
  totalEstimatedTokens: number;
  renderedPromptPrefix: string;
  /** Present only for research-node tasks: hash of the enabled research layers (for resume sync). */
  researchHash?: string;
  /** Rendered enabled research layers, re-sent as <context_update> when a resumed session is stale. */
  researchRendered?: string;
  /** Breadcrumb summary, e.g. 「正问题模型 › 方案 B」+ counts. */
  researchSummary?: { nodeTitle: string; stageTitle?: string; ancestorCount: number; pitfallCount: number };
}

export interface AttachmentItem {
  id: string;
  name: string;
  localPath: string;
  mimeType: string;
  size: number;
  isImage: boolean;
  previewUrl?: string;
}

export interface RunRequest {
  runId: string;
  workspaceId: string;
  taskId: string;
  provider: ProviderId;
  model?: string;
  effort?: ReasoningEffort;
  permission: PermissionTier;
  sessionStrategy: SessionStrategy;
  userMessage: string;
  attachments?: AttachmentItem[];
  skillInstructions?: Array<{ name: string; content: string }>;
  contextPack: ContextPack;
  requireStructuredHandoff: boolean;
  /** Optional multi-model role division preset ('off' | 'duo' Claude×Gemini | 'trio' Claude×Gemini×Codex). */
  teamRoleMode?: TeamRoleMode;
  /** Compute routing policy for this run ('local-only' | 'ask' | 'prefer-remote'). */
  computePolicy?: ComputePolicy;
  /** Preferred remote compute node ID when computePolicy !== 'local-only'. */
  preferredComputeNodeId?: string;
  /** Strictly sanitized compute hardware summary rendered into AI context (never contains IPs/paths/secrets). */
  computeContextSummary?: string;
  /** Local peer collaboration bridge instructions for Gemini/Codex runs (never injected into VPS Claude). */
  peerBridgePrompt?: string;
  /** Sanitized academic literature API guidance (active engines & endpoints, never raw API keys). */
  literaturePrompt?: string;
  /** Sanitized official connector capabilities & inline suggestion guidance (never contains raw tokens). */
  connectorPrompt?: string;
  /** Compact zero-bloat hint describing on-demand FTS5 context_search & project_memory_search tools. */
  contextMemoryPrompt?: string;
  /** Optional invisible runtime instructions injected into the model prompt without appearing in chat bubbles. */
  hiddenContext?: string;
  /**
   * When true, tells adapters that support ephemeral mode (e.g. Claude CLI `--no-session-persistence`)
   * not to persist a session transcript on disk (for one-off background syncs, peer consults, roundtables, etc.).
   */
  noSessionPersistence?: boolean;
  /**
   * Set when another model dispatched this run via peer_dispatch. Unless `confirmed`, the executor
   * must first check the order against `userIntent` and ask the user instead of acting if it deviates.
   */
  dispatch?: {
    fromDisplay: string;
    userIntent: string;
    confirmed: boolean;
    priorConcern?: string;
    depth?: number;
    maxDepth?: number;
  };
}

export interface ApprovalRequest {
  approvalId: string;
  runId: string;
  provider: ProviderId;
  toolName: string;
  riskLevel: 'medium' | 'high';
  summary: string;
  payload: Record<string, unknown>;
  /** Optional backend-enforced auto-resolve timeout (ms), e.g. 40_000 for compute cards. */
  autoResolveAfterMs?: number;
  /** Default decision applied automatically when autoResolveDeadlineTs expires. */
  autoResolveDecision?: ApprovalDecision;
  /** Epoch ms deadline when auto-resolve will trigger (cleared if paused). */
  autoResolveDeadlineTs?: number;
  /** True after user explicitly pauses the countdown on this card. */
  autoResolvePaused?: boolean;
  createdAt: string;
}

export type ApprovalDecision =
  | 'allow-once'
  | 'allow-run'
  | 'deny'
  | 'compute-remote'
  | 'compute-remote-run'
  | 'compute-remote-wake'
  | 'compute-remote-wake-run'
  | 'compute-local'
  | 'compute-local-run'
  | 'compute-local-wake'
  | 'compute-local-wake-run';

export type ArtifactKind =
  | 'html'
  | 'pdf'
  | 'pptx'
  | 'docx'
  | 'xlsx'
  | 'video'
  | 'image'
  | 'markdown'
  | 'mermaid';

export interface ArtifactItem {
  id: string;
  runId: string;
  workspaceId: string;
  kind: ArtifactKind;
  title: string;
  localPath: string;
  mimeType: string;
  createdAt: string;
}

export interface ProviderHealth {
  provider: ProviderId;
  available: boolean;
  version?: string;
  detail?: string;
}

export interface RunRecord {
  id: string;
  workspaceId: string;
  taskId: string;
  provider: ProviderId;
  model?: string;
  effort?: ReasoningEffort;
  permission: PermissionTier;
  sessionStrategy: SessionStrategy;
  sessionId?: string;
  userMessage: string;
  attachments?: AttachmentItem[];
  finalText: string;
  status: 'queued' | 'running' | 'completed' | 'error' | 'aborted';
  errorMessage?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  /** True single-call context window occupancy (distinct from multi-step cumulative inputTokens). */
  contextTokens?: number;
  startedAt: string;
  finishedAt?: string;
}

export interface VpsClaudeSessionSummary {
  sessionId: string;
  remotePath: string;
  projectSlug: string;
  title: string;
  firstUserPreview: string;
  turnCount: number;
  sizeBytes: number;
  updatedAt: string;
}

export interface ImportVpsSessionResult {
  task: TaskState;
  importedTurns: number;
  recentTurnsSaved: number;
  transcriptPath: string;
  recentPath: string;
  memoryMerged: boolean;
  distillRunId?: string;
}

export type SkillSource = 'myharness' | 'workspace' | 'antigravity' | 'codex';

export interface SkillItem {
  id: string;
  name: string;
  description: string;
  source: SkillSource;
  filePath: string;
  enabled: boolean;
  editable: boolean;
  content?: string;
}

export type McpTransport = 'stdio' | 'http';

export interface McpServerConfig {
  id: string;
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  enabled: boolean;
  description?: string;
  source?: 'myharness' | 'codex' | 'antigravity';
}

export interface McpProbeResult {
  ok: boolean;
  serverName?: string;
  tools: Array<{ name: string; description?: string }>;
  error?: string;
}

export type NormalizedEvent =
  | { type: 'run.created'; runId: string; record: RunRecord; ts: number }
  | { type: 'run.queued'; runId: string; provider: ProviderId; position: number; ts: number }
  | { type: 'run.started'; runId: string; provider: ProviderId; sessionId?: string; ts: number }
  | { type: 'run.cancelled'; runId: string; ts: number }
  | { type: 'text.delta'; runId: string; delta: string; ts: number }
  | { type: 'thinking.delta'; runId: string; delta: string; ts: number }
  | { type: 'status.updated'; runId: string; status: string; ts: number }
  | { type: 'tool.started'; runId: string; callId: string; toolName: string; inputSummary: string; ts: number }
  | { type: 'tool.finished'; runId: string; callId: string; ok: boolean; outputSummary: string; durationMs: number; ts: number }
  | { type: 'approval.required'; runId: string; request: ApprovalRequest; ts: number }
  | { type: 'approval.updated'; runId: string; request: ApprovalRequest; ts: number }
  | { type: 'approval.resolved'; runId: string; approvalId: string; decision: ApprovalDecision; ts: number }
  | { type: 'question.required'; runId: string; request: InteractiveQuestionRequest; ts: number }
  | { type: 'question.answered'; runId: string; questionId: string; resolution: InteractiveQuestionResolution; ts: number }
  | { type: 'artifact.detected'; runId: string; artifact: ArtifactItem; ts: number }
  | { type: 'handoff.extracted'; runId: string; markdown: string; ts: number }
  | { type: 'usage.updated'; runId: string; inputTokens?: number; outputTokens?: number; cachedTokens?: number; contextTokens?: number; ts: number }
  | { type: 'quota.updated'; runId: string; quota: ProviderQuota; ts: number }
  | { type: 'run.completed'; runId: string; sessionId?: string; exitCode: number; finalText?: string; ts: number }
  | { type: 'run.error'; runId: string; code: string; message: string; recoverable: boolean; ts: number };

/**
 * Research graph changed. Broadcast on the same WebSocket as run events but deliberately
 * NOT part of NormalizedEvent: it has no runId and must never reach run-state reducers.
 * `workspaceId` may be absent (e.g. stage deletion) — clients should then refresh the active workspace.
 */
export interface ResearchUpdatedEvent {
  type: 'research.updated';
  workspaceId?: string;
  nodeId?: string;
}

export interface UserProfile {
  /** Display name shown on user bubbles and sidebar (e.g. "Aron"). */
  displayName: string;
  /** Optional explicit salutation all 3 AI models should use when addressing the user. */
  preferredTitle?: string;
  /** Personal background / collaboration preferences injected into all 3 AI models. */
  bio?: string;
  /** Built-in gradient preset key when no custom avatar image is uploaded. */
  avatarPreset?: string;
  /** Optional emoji or short monogram shown inside preset avatar. */
  avatarEmoji?: string;
  /** Optional locally uploaded avatar encoded as a compact data URL (never sent to models). */
  avatarDataUrl?: string;
  updatedAt?: string;
}

export interface VpsExistingClaudeUser {
  username: string;
  claudeBin: string;
  claudeVersion?: string;
  loggedIn: boolean;
}

export interface VpsInspectionResult {
  ok: boolean;
  osName: string;
  osId: string;
  osVersion: string;
  arch: string;
  supported: boolean;
  sshUser: string;
  isRoot: boolean;
  memTotalMb: number;
  swapTotalMb: number;
  recommendedRunAsUser: string;
  existingClaudeUsers: VpsExistingClaudeUser[];
  checks: {
    runAsUserExists: boolean;
    python3: { ok: boolean; path?: string };
    allowTcpForwarding: { ok: boolean; detail: string };
    swap: { ok: boolean; totalMb: number; needed: boolean };
    claudeCli: { ok: boolean; path?: string; version?: string; loggedIn: boolean; runAsUser: string };
    browser: {
      ok: boolean;
      vncPath?: string;
      openboxPath?: string;
      browserPath?: string;
      xclipPath?: string;
      hasCjkFont: boolean;
      missingItems: string[];
    };
  };
  error?: string;
}

export interface VpsProvisionStep {
  id: string;
  label: string;
  status: 'pending' | 'running' | 'done' | 'skipped' | 'error';
  detail?: string;
}

export interface VpsProvisionOptions {
  installBase?: boolean;
  installBrowser?: boolean;
  runAsUser?: string;
}

export interface VpsProvisionProgress {
  jobId: string;
  vpsProfileId: string;
  status: 'running' | 'completed' | 'error';
  currentStep: string;
  steps: VpsProvisionStep[];
  logs: string[];
  recommendedRunAsUser?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface VpsBrowserSessionInfo {
  sessionId: string;
  vpsProfileId: string;
  runAsUser: string;
  status: 'starting' | 'ready' | 'closed' | 'error';
  wsPath: string;
  vncPassword: string;
  width: number;
  height: number;
  initialUrl?: string;
  error?: string;
  startedAt: string;
}

export interface VpsClaudeLoginState {
  loginId: string;
  vpsProfileId: string;
  runAsUser: string;
  status: 'starting' | 'awaiting_browser' | 'completed' | 'error' | 'cancelled';
  authUrl?: string;
  needsCodeInput?: boolean;
  message: string;
  logs: string[];
  startedAt: string;
  finishedAt?: string;
}

// ---- Remote Compute Nodes (Lab GPU / Workstation / Cloud Compute) ----

export type ComputeConnectionMode = 'vps-relay' | 'direct';
export type ComputeOsHint = 'windows' | 'linux' | 'macos';
export type ComputeJobKind = 'matlab' | 'python' | 'shell';
export type ComputePolicy = 'local-only' | 'ask' | 'prefer-remote';
export type ComputeWatchNotifyMode = 'notify' | 'wake-ai';
export type ComputeWatchStatus = 'watching' | 'completed' | 'failed' | 'killed' | 'dismissed';

export const LOCAL_COMPUTE_NODE_ID = 'local';
export const COLAB_COMPUTE_NODE_ID = 'colab';

export type ColabAccelerator = 'CPU' | 'T4' | 'L4' | 'G4' | 'A100' | 'H100' | 'V5E1' | 'V6E1';

export interface ColabComputePreferences {
  /** Whether Colab cloud node is enabled and visible to AI models (single personal Google account). */
  enabled: boolean;
  /** Default accelerator tier when launching a Colab job. */
  defaultAccelerator: ColabAccelerator;
  /** Request --high-mem machine shape when supported (CPU / T4 / A100). */
  highMem: boolean;
  /** Automatically stop/release Colab VM immediately after job finishes or fails to protect Compute Units. */
  autoStopAfterJob: boolean;
  /** Optional custom path to `colab` CLI binary; omitted = auto-discovered. */
  colabBinPath?: string;
}

export interface ColabUsageInfo {
  balanceUnits?: number;
  usageRateHourly?: number;
  activeAssignments?: number;
  rawText?: string;
}

export interface ColabSessionInfo {
  name: string;
  endpoint: string;
  hardware: string;
  shape?: string;
  variant?: string;
  status?: string;
}

export interface ColabStatusSnapshot {
  cliInstalled: boolean;
  /** True when the colab binary exists on disk but its Python runtime/venv is broken (e.g. ModuleNotFoundError). */
  cliBroken?: boolean;
  cliVersion?: string | null;
  cliPath?: string | null;
  authenticated: boolean;
  usage?: ColabUsageInfo;
  sessions: ColabSessionInfo[];
  prefs: ColabComputePreferences;
  loginPending?: {
    loginId: string;
    authUrl: string;
    startedAt: string;
  } | null;
  error?: string;
  checkedAt: string;
}

export interface ColabCliInstallResult {
  ok: boolean;
  beforeVersion?: string | null;
  afterVersion?: string | null;
  binaryPath?: string | null;
  message: string;
  logs: string;
}

export interface ColabCliInstallProgress {
  state: 'idle' | 'running' | 'done' | 'error';
  stage: string;
  logs: string;
  result?: ColabCliInstallResult;
  startedAt?: string;
  finishedAt?: string;
}

export interface ColabLoginStartResult {
  ok: boolean;
  alreadyAuthenticated: boolean;
  loginId?: string;
  authUrl?: string;
  usage?: ColabUsageInfo;
  message?: string;
}

export interface ColabLoginSubmitResult {
  ok: boolean;
  authenticated: boolean;
  usage?: ColabUsageInfo;
  message: string;
}

export interface LocalComputePreferences {
  defaultNotifyMode: ComputeWatchNotifyMode;
  syncWaitSeconds: number;
}

export interface ComputeWatchRecord {
  id: string;
  nodeId: string;
  nodeName: string;
  jobId: string;
  workspaceId: string;
  taskId: string;
  provider: ProviderId;
  label: string;
  kind: ComputeJobKind;
  remoteSubdir: string;
  pullPaths: string[];
  notifyMode: ComputeWatchNotifyMode;
  onCompletePrompt?: string;
  permission?: PermissionTier;
  computePolicy?: ComputePolicy;
  status: ComputeWatchStatus;
  exitCode?: number | null;
  logTail?: string;
  pulledFiles: string[];
  lastCheckedAt?: string;
  lastError?: string;
  startedAt: string;
  finishedAt?: string;
  dismissed?: boolean;
  /** True for quiet local <30m jobs that run silently without floating outside toasts. */
  silent?: boolean;
}

export interface ComputeWatchUpdatedEvent {
  type: 'compute.watch.updated';
  watch: ComputeWatchRecord;
  ts: number;
}

export type LocalCliInstallTarget = 'agy' | 'codex';

export interface LocalCliInstallResult {
  ok: boolean;
  target: LocalCliInstallTarget;
  beforeVersion?: string | null;
  afterVersion?: string | null;
  binaryPath?: string;
  message: string;
  logs: string;
}

export interface ComputeSyncPushResult {
  nodeId: string;
  remoteSubdir: string;
  uploadedFiles: string[];
  skippedUnchangedCount: number;
  skippedLargeCount: number;
  totalBytesUploaded: number;
}

export interface ComputeSyncPullResult {
  nodeId: string;
  remoteSubdir: string;
  pulledFiles: Array<{ remotePath: string; localVirtualPath: string; size: number }>;
  failedFiles: Array<{ remotePath: string; error: string }>;
}

export interface ComputeNode {
  id: string;
  name: string;
  connectionMode: ComputeConnectionMode;
  /** VPS profile used as encrypted loopback relay (when connectionMode === 'vps-relay'). */
  vpsProfileId?: string | null;
  /** Remote loopback port bound on VPS (127.0.0.1:<relayPort>). */
  relayPort: number;
  /** Dedicated isolated nologin SSH user on VPS (never shares account with Claude CLI). */
  tunnelUser: string;
  /** Optional standalone relay host (populated when imported via invite code without a VpsProfile). */
  relayHost?: string;
  /** Optional standalone relay SSH port (default 22). */
  relaySshPort?: number;
  /** Optional direct LAN / Tailscale / public IP (auto-preferred when reachable). */
  directHost?: string;
  /** Port listened by compute-agent.py on the compute machine (default 47921). */
  agentPort: number;
  /** Sandboxed root directory on the compute machine (contains workspaces/ and datasets/). */
  workRoot: string;
  osHint: ComputeOsHint;
  /** 'admin' for nodes deployed by this user, 'member' for nodes imported via an invite code. */
  role?: 'admin' | 'member';
  /** Scoped member userId granted by the compute server (for role === 'member'). */
  memberUserId?: string;
  hasAuthToken: boolean;
  hasTunnelKey: boolean;
  hasInlineRelayKey?: boolean;
  relayProvisionedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SaveComputeNodeInput {
  id?: string;
  name: string;
  connectionMode: ComputeConnectionMode;
  vpsProfileId?: string | null;
  relayPort?: number;
  tunnelUser?: string;
  relayHost?: string;
  relaySshPort?: number;
  directHost?: string;
  agentPort?: number;
  workRoot?: string;
  osHint?: ComputeOsHint;
  role?: 'admin' | 'member';
  memberUserId?: string;
  /** Optional custom bearer token; omitted = auto-generate 32-byte random hex (or keep existing on update). */
  authToken?: string;
  /** Optional restricted permitopen-only SSH client key for standalone relay connections. */
  inlineRelayPrivateKey?: string;
}

export interface ComputeMemberRecord {
  userId: string;
  label: string;
  createdAt: string;
  tokenPreview: string;
  activeJobsCount: number;
  totalJobsCount: number;
  status?: 'pending-claim' | 'active' | 'expired';
  deviceName?: string;
  deviceId?: string;
  claimedAt?: string;
  lastSeenAt?: string;
  lastSeenIp?: string;
  claimExpiresAt?: string | null;
  /** Authoritative remaining seconds until one-time claim expires, computed by the agent's own clock. */
  claimRemainingSeconds?: number | null;
  /** True when an already-active member also has a newly issued replacement invite awaiting claim. */
  pendingClaim?: boolean;
  accessExpiresAt?: string | null;
  accessTtlDays?: number | null;
  includesNas?: boolean;
}

export interface ComputeInvitePayload {
  v: 1 | 2;
  nodeName: string;
  osHint: ComputeOsHint;
  connectionMode: ComputeConnectionMode;
  directHost?: string;
  agentPort: number;
  userId: string;
  label: string;
  /** Legacy v1 static bearer token (absent in v2 one-time invites). */
  token?: string;
  /** v2 one-time claim token: single-use, short TTL, destroyed on redeem. */
  claimToken?: string;
  claimExpiresAt?: string;
  accessTtlDays?: number | null;
  relay?: {
    host: string;
    sshPort: number;
    tunnelUser: string;
    relayPort: number;
    clientPrivateKey: string;
  };
  /** Legacy v1 inline NAS credentials (absent in v2 — delivered only upon valid one-time claim). */
  nas?: {
    name: string;
    host: string;
    fallbackHost?: string;
    port: number;
    username: string;
    authMethod: NasAuthMethod;
    privateKeyPem?: string;
    password?: string;
    smbBrowsePath?: string;
    largeFileThresholdMb?: number;
  };
}

export interface ComputeInviteResult {
  ok: boolean;
  nodeId: string;
  nodeName: string;
  userId: string;
  label: string;
  rotated: boolean;
  inviteCode: string;
  connectionSummary: string;
  includesRelay: boolean;
  relayWarning?: string;
  inviteVersion?: 1 | 2;
  claimExpiresAt?: string;
  claimTtlMinutes?: number;
  accessTtlDays?: number | null;
  includesNas?: boolean;
}

export interface ComputeGpuMetric {
  index: number;
  name: string;
  memoryUsedMiB: number;
  memoryTotalMiB: number;
  utilizationPct: number;
  temperatureC?: number;
  driverVersion?: string;
}

export interface ComputeNodeMetrics {
  nodeId: string;
  name: string;
  online: boolean;
  agentVersion?: string;
  bundledAgentVersion?: string;
  role?: 'admin' | 'member';
  userId?: string;
  route: 'local' | 'direct' | 'vps-relay' | 'colab' | 'offline';
  latencyMs?: number;
  hostname?: string;
  platform?: string;
  cpuCores?: number;
  cpuPercent?: number;
  cpuModel?: string;
  cpuSpeedGHz?: number;
  cpuPerCorePercent?: number[];
  uptimeSeconds?: number;
  memoryUsedMB?: number;
  memoryTotalMB?: number;
  diskFreeGB?: number;
  diskTotalGB?: number;
  workRoot?: string;
  gpus: ComputeGpuMetric[];
  runtimes: {
    python?: string;
    matlab?: string;
    node?: string;
  };
  activeJobsCount: number;
  myActiveJobsCount?: number;
  /** Populated when nodeId === 'colab'. */
  colab?: {
    cliInstalled: boolean;
    authenticated: boolean;
    balanceUnits?: number;
    usageRateHourly?: number;
    activeAssignments?: number;
    defaultAccelerator: ColabAccelerator;
    highMem: boolean;
    autoStopAfterJob: boolean;
    sessions: ColabSessionInfo[];
  };
  error?: string;
  checkedAt: string;
}

export interface ComputeAgentUpgradeResult {
  ok: boolean;
  previousVersion?: string;
  currentVersion?: string;
  bundledVersion: string;
  method: 'native' | 'legacy-bootstrap' | 'already-latest';
  message: string;
}

export interface ComputeJobRecord {
  id: string;
  nodeId: string;
  label: string;
  kind: ComputeJobKind;
  command: string;
  cwd: string;
  owner?: string;
  ownerLabel?: string;
  status: 'running' | 'completed' | 'failed' | 'killed';
  pid?: number;
  /** ISO-8601 UTC start timestamp of `pid`, used on restart to avoid Windows PID-reuse false positives. */
  pidCreatedAt?: string;
  /** Optional inner worker PID (e.g. matlab.exe / python.exe) tracked separately from the shell wrapper. */
  workerPid?: number;
  workerPidCreatedAt?: string;
  /** Launch strategy used for local background jobs ('wmi' = detached from parent Job Object). */
  detachedMode?: 'wmi' | 'spawn';
  /** Populated for Google Colab cloud jobs. */
  colabSessionName?: string;
  colabAccelerator?: ColabAccelerator;
  colabHighMem?: boolean;
  exitCode?: number | null;
  startedAt: string;
  finishedAt?: string;
}

export interface RunComputeJobInput {
  kind: ComputeJobKind;
  command: string;
  label?: string;
  /** Relative path under workRoot (defaults to workspaces/default). */
  subdir?: string;
  env?: Record<string, string>;
  /** Optional local workspace root to sync before running (used by Colab & local runs). */
  workspaceRoot?: string;
  /** Whether to sync workspace files into Colab before executing (default true when workspaceRoot is given). */
  syncWorkspace?: boolean;
  /** Relative paths under workspace to download after Colab job finishes. */
  pullPaths?: string[];
  /** Google Colab accelerator override (defaults to ColabComputePreferences.defaultAccelerator). */
  colabAccelerator?: ColabAccelerator;
  /** Google Colab high-RAM machine shape override. */
  colabHighMem?: boolean;
  /** Keep Colab session alive after job ends instead of auto-stopping (default false to protect CCU). */
  colabKeepSession?: boolean;
}

export interface ComputeJobLogsResult {
  job: ComputeJobRecord;
  offset: number;
  nextOffset: number;
  content: string;
  truncated?: boolean;
}

export interface ComputeRelayProvisionResult {
  ok: boolean;
  vpsProfileId: string;
  tunnelUser: string;
  relayPort: number;
  publicKeyFingerprint?: string;
  message: string;
}

export interface ComputeDeployBundle {
  nodeId: string;
  nodeName: string;
  connectionMode: ComputeConnectionMode;
  osHint: ComputeOsHint;
  vpsHost?: string;
  vpsPort?: number;
  tunnelUser: string;
  relayPort: number;
  agentPort: number;
  workRoot: string;
  vpsRelayReady: boolean;
  /** Copy-pasteable PowerShell script for Windows compute hosts. */
  windowsInstallScript: string;
  /** Copy-pasteable Bash script for Linux/macOS compute hosts. */
  posixInstallScript: string;
  notes: string[];
}

// ---- NAS Shared Transfer & Archive Storage (SFTP datatransfer) ----

export type NasAuthMethod = 'key' | 'password';
export type NasAutoSyncMode = 'off' | 'large-only' | 'all';
export type SharedStorageBackend = 'nas' | 'gdrive';
export type SharedStorageSelector = 'auto' | SharedStorageBackend;

export interface NasStorageConfig {
  enabled: boolean;
  name: string;
  host: string;
  /** Optional external / Tailscale fallback host when primary LAN host is unreachable (e.g. 100.94.54.115). */
  fallbackHost?: string;
  port: number;
  username: string;
  authMethod: NasAuthMethod;
  /** Optional local private key path (e.g. ~/.ssh/theteam_datatransfer_ed25519). */
  privateKeyPath?: string;
  hasPrivateKey?: boolean;
  hasPassword?: boolean;
  /** Optional Windows SMB share path for quick Explorer viewing (e.g. \\10.101.8.6\datatransfer). */
  smbBrowsePath?: string;
  /** Folder slug under /projects/<project>/<member>/ (e.g. 'aron'). */
  defaultMemberSlug?: string;
  /** Minimum file size in MB when a node's sync mode is 'large-only' (default 5). */
  largeFileThresholdMb: number;
  /** Default auto-sync mode for nodes without an explicit per-node override. */
  autoSyncMode: NasAutoSyncMode;
  /** Per-node sync policy override (key: 'local' or compute node id). */
  nodeSyncModes: Record<string, NasAutoSyncMode>;
  updatedAt?: string;
}

export interface SaveNasStorageInput {
  enabled?: boolean;
  name?: string;
  host?: string;
  fallbackHost?: string;
  port?: number;
  username?: string;
  authMethod?: NasAuthMethod;
  privateKeyPath?: string;
  privateKeyPem?: string;
  password?: string;
  smbBrowsePath?: string;
  defaultMemberSlug?: string;
  largeFileThresholdMb?: number;
  autoSyncMode?: NasAutoSyncMode;
  nodeSyncModes?: Record<string, NasAutoSyncMode>;
}

export interface NasTestResult {
  ok: boolean;
  nodeId: string;
  nodeName: string;
  /** Actual host connected (primary LAN host or fallback Tailscale host). */
  resolvedHost?: string;
  /** True when the node automatically fell back to `fallbackHost`. */
  usedFallback?: boolean;
  latencyMs?: number;
  uploadMBps?: number;
  directories?: string[];
  detail: string;
  vpnRouteHint?: string;
  checkedAt: string;
}

export interface NasEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtime?: string;
}

export interface NasTransferFileRecord {
  relPath: string;
  size: number;
  sha256?: string;
}

export interface NasTransferProgress {
  completedFiles: number;
  skippedFiles: number;
  totalFiles: number;
  transferredBytes: number;
  totalBytes: number;
  currentFile?: string;
}

export interface NasTransferResult {
  ok: boolean;
  direction: 'push' | 'pull';
  nodeId: string;
  nodeName: string;
  remoteNasDir: string;
  localTargetDir?: string;
  transferredFiles: NasTransferFileRecord[];
  /** Files skipped because identical filename & byte size already existed on NAS. */
  skippedFiles?: NasTransferFileRecord[];
  failedFiles: Array<{ relPath: string; error: string }>;
  totalBytes: number;
  durationMs: number;
  speedMBps: number;
  manifestPath?: string;
  /** True when a large transfer exceeded waitSeconds and continues running in background (zero time cap). */
  background?: boolean;
  /** First-class background job ID (`nas-...`) tracked in ComputeWatchdog & Compute Nodes panel. */
  transferJobId?: string;
  /** Live progress snapshot when background is true (or final progress summary). */
  progress?: NasTransferProgress;
  /** Automatically attached ComputeWatchdog watch ID when handed off to background. */
  watchId?: string;
  /** Which shared storage backend executed this transfer ('nas' or 'gdrive'). */
  storageBackend?: SharedStorageBackend;
  message?: string;
  error?: string;
}

export interface NasPushInput {
  /** 'local' or a compute node id */
  nodeId: string;
  /** Optional shared storage backend override ('auto' | 'nas' | 'gdrive'). */
  storage?: SharedStorageSelector;
  /** Optional job id (reads job cwd + log on the node) */
  jobId?: string;
  /** Workspace / project name used to construct /projects/<project>/<member>/<run>/ */
  projectName?: string;
  /** Optional label for the archive folder */
  label?: string;
  /** Explicit files or relative paths under workspace/workRoot to push */
  paths?: string[];
  /** Explicit local directory (for 'local' node or workspace) */
  localDir?: string;
  /** Optional explicit destination directory under /_inbox, /projects, or /_staging */
  remoteDir?: string;
  /** Optional minimum file size threshold in MB (0 = all files) */
  minFileSizeMb?: number;
  /** Optional member slug override */
  memberSlug?: string;
  /** Max seconds to wait synchronously before handing off seamlessly to background transfer (default 55). */
  waitSeconds?: number;
  /** Skip files already present at the destination with identical byte size (default true). */
  skipExisting?: boolean;
  /** Optional prompt to wake AI after a background transfer completes. */
  onCompletePrompt?: string;
}

export interface NasPullInput {
  /** Source file or directory path on NAS/Drive (must start with /_inbox, /projects, or /_staging) */
  remotePath: string;
  /** Destination node ('local' or a compute node id) */
  nodeId: string;
  /** Optional shared storage backend override ('auto' | 'nas' | 'gdrive'). */
  storage?: SharedStorageSelector;
  /** Destination local directory (when nodeId === 'local') or relative subdir under workRoot (for remote node) */
  destDir?: string;
  /** Max seconds to wait synchronously before handing off seamlessly to background transfer (default 55). */
  waitSeconds?: number;
  /** Optional prompt to wake AI after a background transfer completes. */
  onCompletePrompt?: string;
}

// ---- Google Drive Shared Transfer & Archive Storage ----

export interface GDriveStorageConfig {
  enabled: boolean;
  name: string;
  authenticated: boolean;
  accountEmail?: string;
  accountName?: string;
  /** Isolated folder created under Google Drive My Drive (default 'TheTeamTransfer'). */
  rootFolderName: string;
  rootFolderId?: string;
  /** Direct web link to the sandbox folder in Google Drive. */
  webUrl?: string;
  storageTotalBytes?: number;
  storageUsedBytes?: number;
  defaultMemberSlug?: string;
  largeFileThresholdMb: number;
  autoSyncMode: NasAutoSyncMode;
  nodeSyncModes: Record<string, NasAutoSyncMode>;
  /** Per-node preferred shared storage relay ('auto' | 'nas' | 'gdrive'), keyed by 'local' or nodeId. */
  nodePreferredStorage: Record<string, SharedStorageSelector>;
  /** Optional HTTP proxy override for local Google Drive requests (e.g. http://127.0.0.1:7897). */
  proxyUrl?: string;
  /** Optional per-node HTTP proxy override for remote compute machines (keyed by nodeId). */
  nodeProxyUrls: Record<string, string>;
  /** Optional custom Google Cloud OAuth Client ID (blank = managed rclone OAuth). */
  customClientId?: string;
  hasCustomClientSecret?: boolean;
  rcloneInstalled?: boolean;
  rclonePath?: string;
  tokenUpdatedAt?: string;
  updatedAt?: string;
}

export interface SaveGDriveStorageInput {
  enabled?: boolean;
  name?: string;
  rootFolderName?: string;
  defaultMemberSlug?: string;
  largeFileThresholdMb?: number;
  autoSyncMode?: NasAutoSyncMode;
  nodeSyncModes?: Record<string, NasAutoSyncMode>;
  nodePreferredStorage?: Record<string, SharedStorageSelector>;
  proxyUrl?: string;
  nodeProxyUrls?: Record<string, string>;
  customClientId?: string;
  customClientSecret?: string;
}

export interface GDriveAuthStartResult {
  ok: boolean;
  status: 'installing_rclone' | 'waiting_browser' | 'completed' | 'error';
  authUrl?: string;
  rclonePath?: string;
  message: string;
  error?: string;
}

export interface GDriveAuthState {
  status: 'idle' | 'installing_rclone' | 'waiting_browser' | 'completed' | 'error';
  authUrl?: string;
  message?: string;
  error?: string;
  config?: GDriveStorageConfig;
}

// ---- Daily Work Digest & Research Lab Notebook (今日工作 & 科研实验记录本) ----

export interface DailyDigestStats {
  workspaceCount: number;
  taskCount: number;
  runCount: number;
  computeJobCount: number;
  artifactCount: number;
}

export interface DailyDigestRecord {
  /** Local date key YYYY-MM-DD (or 'week:YYYY-MM-DD' for 7-day weekly rollups). */
  dateKey: string;
  kind: 'daily' | 'weekly';
  title: string;
  markdown: string;
  provider: ProviderId;
  model?: string;
  stats: DailyDigestStats;
  createdAt: string;
  updatedAt: string;
}

export interface DailyActivityWorkspaceStat {
  workspaceId: string;
  name: string;
  runCount: number;
  taskCount: number;
}

export interface DailyActivityOverview {
  dateKey: string;
  hasDigest: boolean;
  runsCount: number;
  workspacesActive: DailyActivityWorkspaceStat[];
  computeCount: number;
  artifactCount: number;
}

export type LabEntryStatus = 'verified' | 'exploring' | 'inconclusive' | 'rejected';

export interface LabNotebookEntry {
  id: string;
  title: string;
  /** Local calendar date YYYY-MM-DD */
  date: string;
  /** Custom topic/chapter name so related analyses can be grouped together. */
  section: string;
  status: LabEntryStatus;
  tags: string[];
  /** Rich Markdown body supporting KaTeX formulas, tables, code, and inline /workspace/... images. */
  bodyMd: string;
  /** Optional attached virtual image paths (/workspace/... or /extra/...) embedded in HTML export. */
  figures: string[];
  sourceTaskId?: string;
  sourceTaskTitle?: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface LabNotebookDocument {
  workspaceId: string;
  workspaceName: string;
  sectionOrder: string[];
  entries: LabNotebookEntry[];
  /** Human-readable Markdown mirror filename inside the project root (e.g. "lab-notebook.md"). */
  markdownFilePath: string;
  updatedAt: string;
}

export interface SaveLabEntryInput {
  id?: string;
  title: string;
  date?: string;
  section?: string;
  status?: LabEntryStatus;
  tags?: string[];
  bodyMd: string;
  figures?: string[];
  sourceTaskId?: string;
  sourceTaskTitle?: string;
}

export interface LabNotebookExportResult {
  filename: string;
  mimeType: string;
  content: string;
  entryCount: number;
}

// ---- Remote / Mobile Multi-Device Gateway (手机 / 局域网多端访问) ----

export interface RemoteAccessConfig {
  enabled: boolean;
  /** Dedicated authenticated HTTP+WS gateway port (default 47822, isolated from loopback 47821). */
  port: number;
  /** Optional custom public / tunnel URL (for future domain / Cloudflare Tunnel / VPS relay). */
  customPublicUrl?: string;
  /** Optional saved SSH/VPS/NAS profile ID to maintain an encrypted reverse tunnel to a fixed relay IP. */
  relayProfileId?: string | null;
  /** Remote port exposed on the relay host (default 47822). */
  relayRemotePort?: number;
}

export interface RemoteRelayStatus {
  configured: boolean;
  profileId?: string;
  profileName?: string;
  host?: string;
  remotePort: number;
  state: 'disabled' | 'connecting' | 'connected' | 'reconnecting' | 'error';
  publicUrl: string | null;
  connectedAt?: string;
  lastError?: string;
}

export interface RemoteNetworkAddress {
  name: string;
  address: string;
  url: string;
  recommended: boolean;
}

export interface RemoteDeviceSession {
  id: string;
  label: string;
  ip: string;
  createdAt: string;
  lastSeenAt: string;
}

export interface RemotePairingCodeInfo {
  code: string;
  expiresAt: string;
}

export interface RemoteAccessStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  bindHost: string;
  webDistAvailable: boolean;
  customPublicUrl?: string;
  relay: RemoteRelayStatus;
  addresses: RemoteNetworkAddress[];
  primaryUrl: string | null;
  /** QR-scannable one-click pair URL (loopback-only; null when queried from remote). */
  pairingUrl: string | null;
  /** Short-lived 6-digit pairing code (loopback-only; null when queried from remote). */
  pairingCode: RemotePairingCodeInfo | null;
  sessions: RemoteDeviceSession[];
  activeSessionCount: number;
  lastError?: string;
  windowsFirewallCommand: string;
}

export interface RemoteAuthState {
  authenticated: boolean;
  mode: 'local' | 'remote';
  deviceLabel?: string;
}

export interface ActivityHeatmapDay {
  /** Local calendar date YYYY-MM-DD */
  dateKey: string;
  /** Completed or running multi-model runs on this local day (excluding trashed tasks) */
  total: number;
  claude: number;
  gemini: number;
  codex: number;
}

export interface ActivityHeatmapResponse {
  rangeDays: number;
  days: ActivityHeatmapDay[];
  totalRuns: number;
  todayRuns: number;
  activeDays: number;
  streakDays: number;
  maxDayRuns: number;
  providerTotals: {
    claude: number;
    gemini: number;
    codex: number;
  };
  workspaceId?: string;
}

// ---- Miracle Time (奇迹时间 · RayNeo iO AR Glasses Copilot) ----

export type MiracleStepStatus = 'pending' | 'active' | 'done' | 'skipped';

export interface MiracleSopStep {
  id: string;
  title: string;
  detail?: string;
  status: MiracleStepStatus;
  updatedAt: string;
}

export interface MiracleTelemetryMetric {
  k: string;
  v: string;
}

export type MiracleTelemetryLevel = 'ok' | 'warn' | 'alert';

export interface MiracleTelemetryPayload {
  source: string;
  label: string;
  metrics: MiracleTelemetryMetric[];
  cue: string;
  level: MiracleTelemetryLevel;
  updatedAt: string;
}

export interface MiracleReplyCard {
  id: string;
  runId?: string;
  provider: ProviderId | 'system';
  speaker: string;
  hudText: string;
  fullText: string;
  createdAt: string;
}

export interface MiracleDiaryNote {
  id: string;
  text: string;
  stepTitle?: string;
  telemetrySummary?: string;
  createdAt: string;
  savedToNotebook?: boolean;
}

export interface MiracleComputeBrief {
  summaryLine: string;
  gpuPct?: number;
  gpuTempC?: number;
  vramUsedGb?: number;
  vramTotalGb?: number;
  cpuPct?: number;
  activeJobs: number;
  runningJobLabel?: string;
  runningJobNode?: string;
  runningJobElapsedMin?: number;
  runningJobPct?: number;
  onlineNodes: number;
  updatedAt: string;
}

export interface MiracleQuotaBrief {
  claudePct: number | null;
  geminiPct: number | null;
  codexPct: number | null;
  summaryLine: string;
  updatedAt: string;
}

export interface MiracleDesktopWindow {
  handle: string;
  title: string;
  processName: string;
}

export interface MiracleScreenWatchConfig {
  enabled: boolean;
  windowHandle: string;
  windowTitle: string;
  goal: string;
  intervalSec: number;
  running: boolean;
  lastRunAt?: string;
  lastError?: string;
}

export interface MiracleSessionSnapshot {
  active: boolean;
  sessionId?: string;
  title: string;
  workspaceId?: string;
  taskId?: string;
  defaultProvider: ProviderId;
  startedAt?: string;
  jarvisAutoListen: boolean;
  steps: MiracleSopStep[];
  currentStepIndex: number;
  telemetry: MiracleTelemetryPayload | null;
  screenWatch: MiracleScreenWatchConfig;
  latestReply: MiracleReplyCard | null;
  recentReplies: MiracleReplyCard[];
  diaryNotes: MiracleDiaryNote[];
  compute: MiracleComputeBrief;
  quotas: MiracleQuotaBrief;
  pendingApprovals: ApprovalRequest[];
  telemetryEndpointUrl: string;
  updatedAt: string;
}

export interface MiracleUpdatedEvent {
  type: 'miracle.updated';
  snapshot: MiracleSessionSnapshot;
  ts: number;
}

export interface StartMiracleSessionInput {
  title?: string;
  workspaceId?: string;
  taskId?: string;
  defaultProvider?: ProviderId;
  jarvisAutoListen?: boolean;
  steps?: Array<{ title: string; detail?: string }>;
  screenWatch?: {
    enabled?: boolean;
    windowHandle?: string;
    windowTitle?: string;
    goal?: string;
    intervalSec?: number;
  };
}

export interface MiracleSopUpdateInput {
  action: 'next' | 'prev' | 'complete' | 'select' | 'replace' | 'add' | 'remove';
  stepIndex?: number;
  stepId?: string;
  title?: string;
  detail?: string;
  steps?: Array<{ title: string; detail?: string; status?: MiracleStepStatus }>;
}

export interface MiracleTelemetryInput {
  source?: string;
  label?: string;
  metrics?: Array<{ k: string; v: string | number }>;
  cue?: string;
  level?: MiracleTelemetryLevel;
}

export interface MiracleAskInput {
  question: string;
  provider?: ProviderId | 'trio';
  photoBase64?: string;
  photoMime?: string;
  photoName?: string;
  source?: 'glasses-voice' | 'phone-text' | 'phone-photo' | 'desktop';
}

export interface MiracleDiaryAddInput {
  text: string;
}

export interface MiracleScreenWatchStartInput {
  windowHandle?: string;
  windowTitle?: string;
  goal: string;
  intervalSec?: number;
}

// ---- Turn File Checkpoints & Rewind File Revert ----

export interface RewindFileChangeSummary {
  relPath: string;
  kind: 'modified' | 'created' | 'deleted';
}

export interface RewindPreviewResult {
  runCount: number;
  hasFileChanges: boolean;
  files: RewindFileChangeSummary[];
}

export interface RewindTaskResult {
  deletedRunIds: string[];
  remainingCount: number;
  revertedFiles?: string[];
  failedRevertFiles?: Array<{ relPath: string; error: string }>;
}

// ---- Interactive Multiple-Choice Question Cards (Antigravity ask_question / /grill-me) ----

export interface InteractiveQuestionItem {
  question: string;
  options: string[];
  isMultiSelect?: boolean;
}

export interface InteractiveQuestionRequest {
  questionId: string;
  runId: string;
  provider: ProviderId;
  title?: string;
  questions: InteractiveQuestionItem[];
  createdAt: string;
}

export interface InteractiveQuestionAnswer {
  questionIndex: number;
  question: string;
  selectedOptions: string[];
  otherText?: string;
}

export interface InteractiveQuestionResolution {
  cancelled?: boolean;
  answers: InteractiveQuestionAnswer[];
}

// ---- Goal Mode (Long-Running Autonomous Verification Loop) ----

export type GoalStatus =
  | 'running'
  | 'waiting-compute'
  | 'waiting-user'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface GoalStepItem {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'blocked';
}

export interface GoalSession {
  id: string;
  workspaceId: string;
  taskId: string;
  provider: ProviderId;
  model?: string;
  effort?: ReasoningEffort;
  permission: PermissionTier;
  goalText: string;
  maxIterations: number;
  currentIteration: number;
  status: GoalStatus;
  steps: GoalStepItem[];
  /** Optional peer model for read-only final verification before declaring goal complete. */
  verifyPeerProvider?: ProviderId;
  verifyDone?: boolean;
  computePolicy?: ComputePolicy;
  preferredComputeNodeId?: string;
  activeRunId?: string;
  waitingWatchId?: string;
  consecutiveErrors: number;
  lastSummary?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface StartGoalInput {
  workspaceId: string;
  taskId: string;
  provider: ProviderId;
  model?: string;
  effort?: ReasoningEffort;
  permission?: PermissionTier;
  goalText: string;
  maxIterations?: number;
  verifyPeerProvider?: ProviderId;
  computePolicy?: ComputePolicy;
  preferredComputeNodeId?: string;
  attachments?: AttachmentItem[];
}

export interface GoalUpdatedEvent {
  type: 'goal.updated';
  goal: GoalSession;
  ts: number;
}

// ---- Academic Literature Search Enhancement (文献检索增强) ----

export type LiteratureProviderId =
  | 'openalex'
  | 'crossref'
  | 'semantic-scholar'
  | 'arxiv'
  | 'unpaywall'
  | 'elsevier'
  | 'springer'
  | 'ieee';

export interface LiteratureCustomPortal {
  id: string;
  name: string;
  url: string;
  note?: string;
}

export interface LiteratureConfig {
  enabled: boolean;
  /** When true, search ranking & AI guidance prioritize traditional non-OA subscription journals over OA-only journals/preprints. */
  preferNonOa: boolean;
  /** Polite-pool contact email used by Crossref / OpenAlex / Unpaywall (free, no registration required). */
  contactEmail?: string;
  /** Default relative download directory inside each workspace (default: 'literature'). */
  downloadSubdir: string;
  hasElsevierApiKey: boolean;
  hasElsevierInstToken: boolean;
  hasSemanticScholarApiKey: boolean;
  hasOpenAlexApiKey: boolean;
  hasSpringerApiKey: boolean;
  hasSpringerOpenAccessApiKey: boolean;
  hasIeeeApiKey: boolean;
  customPortals: LiteratureCustomPortal[];
  updatedAt?: string;
}

export interface SaveLiteratureConfigInput {
  enabled?: boolean;
  preferNonOa?: boolean;
  contactEmail?: string;
  downloadSubdir?: string;
  elsevierApiKey?: string;
  clearElsevierApiKey?: boolean;
  elsevierInstToken?: string;
  clearElsevierInstToken?: boolean;
  semanticScholarApiKey?: string;
  clearSemanticScholarApiKey?: boolean;
  openAlexApiKey?: string;
  clearOpenAlexApiKey?: boolean;
  springerApiKey?: string;
  clearSpringerApiKey?: boolean;
  springerOpenAccessApiKey?: string;
  clearSpringerOpenAccessApiKey?: boolean;
  ieeeApiKey?: string;
  clearIeeeApiKey?: boolean;
  customPortals?: Array<{ id?: string; name: string; url: string; note?: string }>;
}

export interface LiteraturePaperItem {
  title: string;
  authors: string[];
  year?: number;
  venue?: string;
  doi?: string;
  arxivId?: string;
  abstract?: string;
  citationCount?: number;
  isOpenAccess?: boolean;
  openAccessPdfUrl?: string;
  landingUrl?: string;
  sources: LiteratureProviderId[];
}

export interface LiteratureSearchResult {
  query: string;
  totalFound: number;
  providersQueried: LiteratureProviderId[];
  warnings?: string[];
  papers: LiteraturePaperItem[];
}

export interface LiteratureResolveDoiResult {
  doi: string;
  found: boolean;
  paper?: LiteraturePaperItem;
  bibtex?: string;
  fullTextEligibleVia?: 'oa-pdf' | 'arxiv-pdf' | 'elsevier-api' | 'springer-oa-api' | 'none';
  customPortals?: LiteratureCustomPortal[];
  warnings?: string[];
}

export interface LiteratureFetchResult {
  ok: boolean;
  doi?: string;
  arxivId?: string;
  source?: 'arxiv-pdf' | 'oa-pdf' | 'elsevier-api' | 'springer-oa-api';
  format?: 'pdf' | 'markdown';
  virtualPath?: string;
  localPath?: string;
  bytes?: number;
  title?: string;
  landingUrl?: string;
  customPortals?: LiteratureCustomPortal[];
  message: string;
}

export interface LiteratureTestProviderStatus {
  provider: LiteratureProviderId;
  name: string;
  configured: boolean;
  ok: boolean;
  latencyMs: number;
  detail: string;
}

// ---- Official Connectors / Plugin Hub (GitHub, Cloudflare, etc.) ----

export type ConnectorId = 'github' | 'cloudflare';
export type ConnectorAuthMode = 'oauth2' | 'local-cli' | 'token';

export interface ConnectorToolSummary {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface ConnectorStatusItem {
  id: ConnectorId;
  name: string;
  tagline: string;
  description: string;
  category: 'code' | 'cloud' | 'docs' | 'productivity';
  mcpUrl: string;
  docsUrl: string;
  tokenCreateUrl: string;
  tokenPlaceholder: string;
  accentColor: string;
  supportedAuthModes: ConnectorAuthMode[];
  connected: boolean;
  enabled: boolean;
  authMode?: ConnectorAuthMode;
  accountLabel?: string;
  localCliAvailable?: boolean;
  localCliAccount?: string;
  oauthPending?: {
    state: string;
    authUrl: string;
    startedAt: string;
  } | null;
  toolsCount?: number;
  lastVerifiedAt?: string;
  lastError?: string;
  expiresAt?: string;
}

export interface ConnectorTestResult {
  ok: boolean;
  accountLabel?: string;
  tools: ConnectorToolSummary[];
  latencyMs: number;
  error?: string;
}

export interface ConnectorOAuthStartResult {
  ok: boolean;
  state?: string;
  authUrl?: string;
  error?: string;
}

export interface ConnectorCallResult {
  ok: boolean;
  connectorId: ConnectorId;
  toolName: string;
  content: unknown;
  isError?: boolean;
  error?: string;
}

// ---- Pinned Side-Ask Margin Notes (侧边提问原文常驻批注) ----

export interface SideAskNoteTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  provider?: ProviderId;
  createdAt?: string;
}

export interface SideAskNoteRecord {
  id: string;
  workspaceId: string;
  taskId: string;
  runId: string;
  selectedText: string;
  sourceProvider?: ProviderId;
  provider: ProviderId;
  turns: SideAskNoteTurn[];
  createdAt: string;
  updatedAt: string;
}

export interface SaveSideAskNoteInput {
  id?: string;
  workspaceId: string;
  taskId: string;
  runId: string;
  selectedText: string;
  sourceProvider?: ProviderId;
  provider: ProviderId;
  turns: SideAskNoteTurn[];
}
