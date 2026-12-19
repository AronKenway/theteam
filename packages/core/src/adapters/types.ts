import type {
  ApprovalDecision,
  ApprovalRequest,
  ColabAccelerator,
  ComputeJobKind,
  ComputePolicy,
  ConnectorId,
  InteractiveQuestionRequest,
  InteractiveQuestionResolution,
  NormalizedEvent,
  ProviderHealth,
  ProviderId,
  RunRequest,
  VpsProfile,
  WorkspaceConfig,
} from '@theteam/shared';

export interface PeerConsultRequest {
  peer: ProviderId;
  question: string;
  files?: string[];
  includeGitDiff?: boolean;
  /** When true, runs strictly as an anti-anchoring blind second opinion (only raw user goal + objective context). */
  blind?: boolean;
}

export interface PeerConsultResult {
  peer: ProviderId;
  runId: string;
  ok: boolean;
  response: string;
}

export type PeerConsultHandler = (req: PeerConsultRequest) => Promise<PeerConsultResult>;

export interface PeerDispatchRequest {
  peer: ProviderId;
  instruction: string;
  sessionStrategy?: 'fresh' | 'resume';
}

export interface PeerDispatchResult {
  peer: ProviderId;
  runId: string;
}

/** Starts a real (writable) run for another model and returns immediately; poll with PeerRunStatusHandler. */
export type PeerDispatchHandler = (req: PeerDispatchRequest) => Promise<PeerDispatchResult>;

export interface PeerRunStatus {
  runId: string;
  provider: ProviderId;
  status: string;
  needsConfirmation: boolean;
  finalText: string;
  errorMessage?: string;
}

export type PeerRunStatusHandler = (runId: string) => PeerRunStatus | null;

export interface PeerDispatchCancelResult {
  runId: string;
  peer: ProviderId;
  cancelled: boolean;
  previousStatus: string;
  message: string;
}

/** Cancels a still-running sub-run that was dispatched by the calling run itself. */
export type PeerDispatchCancelHandler = (
  runId: string,
  reason?: string,
) => Promise<PeerDispatchCancelResult>;

export interface LiteratureToolBridge {
  search: (req: {
    query: string;
    limit?: number;
    yearFrom?: number;
    yearTo?: number;
    providers?: string[];
    openAccessOnly?: boolean;
    preferNonOa?: boolean;
  }) => Promise<string>;
  resolveDoi: (req: { doi: string }) => Promise<string>;
  fetchFullText: (req: {
    doi?: string;
    arxivId?: string;
    subdir?: string;
    filename?: string;
  }) => Promise<string>;
}

export interface ConnectorToolBridge {
  listTools: (req: {
    connectorId: ConnectorId;
    query?: string;
    forceRefresh?: boolean;
  }) => Promise<string>;
  callTool: (req: {
    connectorId: ConnectorId;
    toolName: string;
    arguments?: Record<string, unknown>;
  }) => Promise<string>;
}

export interface ContextMemoryBridge {
  virtualizeOutput: (req: {
    sourceTool: string;
    label?: string;
    content: string;
    thresholdChars?: number;
  }) => {
    virtualized: boolean;
    outputId?: string;
    totalChars: number;
    totalLines: number;
    chunkCount: number;
    summaryText: string;
  };
  searchContext: (req: {
    outputId?: string;
    query?: string;
    chunkIndex?: number;
    chunkCount?: number;
    limit?: number;
  }) => Promise<string>;
  searchProjectMemory: (req: {
    query: string;
    sources?: Array<'research' | 'notebook' | 'history'>;
    statusFilter?: 'all' | 'verified' | 'rejected';
    sinceDays?: number;
    limit?: number;
  }) => Promise<string>;
}

export interface ComputeToolBridge {
  policy: ComputePolicy;
  preferredNodeId?: string;
  getStatus: (nodeId?: string) => Promise<string>;
  runJob: (req: {
    kind: ComputeJobKind;
    command: string;
    nodeId?: string;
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
  }) => Promise<string>;
  getJobLogs: (req: { nodeId?: string; jobId: string; offset?: number }) => Promise<string>;
  killJob: (req: { nodeId?: string; jobId: string }) => Promise<string>;
  syncPull: (req: { nodeId?: string; paths: string[]; destDir?: string }) => Promise<string>;
  nasList?: (req: { path?: string; storage?: 'auto' | 'nas' | 'gdrive' }) => Promise<string>;
  nasPush?: (req: {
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
  }) => Promise<string>;
  nasPull?: (req: {
    remotePath: string;
    nodeId?: string;
    storage?: 'auto' | 'nas' | 'gdrive';
    destDir?: string;
    waitSeconds?: number;
    onCompletePrompt?: string;
  }) => Promise<string>;
}

export interface RunExecutionContext {
  workspace: WorkspaceConfig;
  attachmentsDir?: string;
  extraHttpMcps?: Array<{ name: string; url: string }>;
  enabledMcpNames?: string[];
  vpsProfile?: VpsProfile;
  vpsPassword?: string | null;
  previousSessionId?: string;
  renderedPrompt: string;
  abortSignal: AbortSignal;
  emit: (event: NormalizedEvent) => void;
  requestApproval: (
    req: Omit<ApprovalRequest, 'approvalId' | 'createdAt'>,
  ) => Promise<ApprovalDecision>;
  askUserQuestion?: (
    req: Omit<InteractiveQuestionRequest, 'questionId' | 'createdAt'>,
  ) => Promise<InteractiveQuestionResolution>;
  /** Local loopback bridge URL/token passed via env to native CLI hooks (e.g. agy PostToolUse). */
  askBridgeEnv?: { url: string; token: string };
  consultPeer?: PeerConsultHandler;
  dispatchPeer?: PeerDispatchHandler;
  getPeerRunStatus?: PeerRunStatusHandler;
  cancelPeerDispatch?: PeerDispatchCancelHandler;
  computeBridge?: ComputeToolBridge;
  literatureBridge?: LiteratureToolBridge;
  connectorBridge?: ConnectorToolBridge;
  contextMemoryBridge?: ContextMemoryBridge;
}

export interface WorkerRunResult {
  sessionId?: string;
  finalText: string;
  exitCode: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  contextTokens?: number;
}

export interface WorkerAdapter {
  readonly id: ProviderId;
  checkHealth(
    vpsProfile?: VpsProfile,
    vpsPassword?: string | null,
    opts?: { force?: boolean },
  ): Promise<ProviderHealth>;
  run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult>;
}
