import type {
  ApprovalDecision,
  ApprovalRequest,
  NormalizedEvent,
  ProviderHealth,
  ProviderId,
  RunRequest,
  VpsProfile,
  WorkspaceConfig,
} from '@theteam/shared';

export interface PeerConsultRequest {
  peer: 'codex-local' | 'gemini-local';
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
  peer: 'codex-local' | 'gemini-local';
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
  consultPeer?: PeerConsultHandler;
  dispatchPeer?: PeerDispatchHandler;
  getPeerRunStatus?: PeerRunStatusHandler;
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
  checkHealth(vpsProfile?: VpsProfile, vpsPassword?: string | null): Promise<ProviderHealth>;
  run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult>;
}
