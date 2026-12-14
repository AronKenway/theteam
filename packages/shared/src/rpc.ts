import type {
  ApprovalDecision,
  AttachmentItem,
  ComputePolicy,
  ContextItem,
  PermissionTier,
  ProviderId,
  ReasoningEffort,
  SessionStrategy,
  StorageMode,
  TeamRoleMode,
  VpsProfile,
} from './types.js';

export interface CreateWorkspaceInput {
  name: string;
  rootPath: string;
  extraRootPaths?: string[];
  storageMode?: StorageMode;
  vpsProfileId?: string;
}

export interface UpdateWorkspaceInput {
  name?: string;
  rootPath?: string;
  extraRootPaths?: string[];
  storageMode?: StorageMode;
  vpsProfileId?: string | null;
}

export interface CreateTaskInput {
  title: string;
  initialSpec?: string;
}

export interface StartRunInput {
  workspaceId: string;
  taskId: string;
  provider: ProviderId;
  model?: string;
  effort?: ReasoningEffort;
  permission: PermissionTier;
  sessionStrategy: SessionStrategy;
  userMessage: string;
  attachments?: AttachmentItem[];
  skillNames?: string[];
  contextOverrides?: Array<Partial<ContextItem> & { id: string }>;
  extraFilePaths?: string[];
  requireStructuredHandoff?: boolean;
  teamRoleMode?: TeamRoleMode;
  computePolicy?: ComputePolicy;
  preferredComputeNodeId?: string;
  /** Optional invisible context injected into model prompt without cluttering the visible user chat bubble. */
  hiddenContext?: string;
}

export interface BlindProposalInput {
  workspaceId: string;
  taskId: string;
  prompt: string;
  /** Providers to run strictly in parallel & blind to each other (default: ['claude-vps', 'gemini-local']). */
  providers?: ProviderId[];
  models?: Partial<Record<ProviderId, string>>;
  efforts?: Partial<Record<ProviderId, ReasoningEffort>>;
  includeGitDiff?: boolean;
  attachments?: AttachmentItem[];
  /** When true (default), automatically triggers a synthesizer run (Claude) to compare & fuse the blind proposals. */
  autoSynthesize?: boolean;
  synthesizer?: ProviderId;
}

export interface SideAskInput {
  workspaceId: string;
  taskId?: string;
  provider: ProviderId;
  model?: string;
  effort?: ReasoningEffort;
  selectedText: string;
  sourceProvider?: ProviderId;
  /** Exact main-timeline run ID that the highlighted excerpt came from, so Side-Ask can include surrounding paragraphs. */
  sourceRunId?: string;
  /** Whether to inject lightweight read-only context from the main conversation (spec/memory/handoff + source reply + recent turns). Defaults to true. */
  includeMainContext?: boolean;
  question: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export interface ParallelReviewInput {
  workspaceId: string;
  taskId: string;
  providers: ProviderId[];
  userMessage?: string;
  includeGitDiff?: boolean;
  /** Optional invisible context injected into model prompt without cluttering the visible user chat bubble. */
  hiddenContext?: string;
}

export interface RoundtableInput {
  workspaceId: string;
  taskId: string;
  topic: string;
  participants: ProviderId[];
  moderator?: ProviderId;
  debateRounds?: number;
  includeGitDiff?: boolean;
  models?: Partial<Record<ProviderId, string>>;
  efforts?: Partial<Record<ProviderId, ReasoningEffort>>;
}

export interface ResolveApprovalInput {
  decision: ApprovalDecision;
}

export interface UpdateTaskDocsInput {
  spec?: string;
  memory?: string;
  handoff?: string;
}

export interface SaveVpsProfileInput extends Omit<VpsProfile, 'id' | 'hasPassword' | 'authMethod'> {
  id?: string;
  authMethod?: 'password' | 'key' | 'agent';
  password?: string;
}

export interface ImportVpsSessionInput {
  workspaceId: string;
  taskId?: string;
  newTaskTitle?: string;
  vpsProfileId?: string;
  remotePath: string;
  recentTurns?: number;
  includeVpsMemory?: boolean;
  autoDistill?: boolean;
}

export interface CreateResearchNodeInput {
  title: string;
  summary?: string;
  stageId?: string | null;
  parentIds?: string[];
  status?: import('./types.js').ResearchNodeStatus;
  cardMd?: string;
}

export interface UpdateResearchNodeInput {
  title?: string;
  summary?: string;
  stageId?: string | null;
  status?: import('./types.js').ResearchNodeStatus;
  cardMd?: string;
  metrics?: Record<string, string | number | boolean>;
  rejectReason?: string;
  rejectEvidence?: string;
  reconsiderWhen?: string;
  tombstoneConfirmed?: boolean;
}

export const HANDOFF_START_MARKER = '<!-- MYHARNESS_HANDOFF_START -->';
export const HANDOFF_END_MARKER = '<!-- MYHARNESS_HANDOFF_END -->';

export const BLIND_PROPOSAL_PREFIX = '[背靠背盲出方案';

// ---- Cross-model dispatch (peer_dispatch) ----
// A dispatched run is a normal run whose userMessage starts with a dispatch header, so it shows up
// in the timeline like any @mention and needs no extra DB columns.

/** First line of a dispatched run's reply when the executing model judged the order off-intent or unnecessary. */
export const DISPATCH_NEEDS_CONFIRMATION_MARKER = '[[NEEDS_USER_CONFIRMATION]]';

const DISPATCH_HEADER_RE = /^\[派发 · 来自 ([^\]·]+?)( · 用户已确认)?\]\n/;

export function formatDispatchMessage(fromDisplay: string, instruction: string, confirmed: boolean): string {
  return `[派发 · 来自 ${fromDisplay}${confirmed ? ' · 用户已确认' : ''}]\n${instruction.trim()}`;
}

export function parseDispatchMessage(
  userMessage: string,
): { fromDisplay: string; confirmed: boolean; instruction: string } | null {
  const m = DISPATCH_HEADER_RE.exec(userMessage);
  if (!m) return null;
  return { fromDisplay: m[1].trim(), confirmed: Boolean(m[2]), instruction: userMessage.slice(m[0].length).trim() };
}

/** True when a finished, not-yet-confirmed dispatched run asked the user to confirm instead of executing. */
export function dispatchNeedsConfirmation(record: { userMessage: string; finalText: string; status: string }): boolean {
  const parsed = parseDispatchMessage(record.userMessage);
  if (!parsed || parsed.confirmed || record.status !== 'completed') return false;
  // Accept the marker anywhere in the opening lines (models sometimes prepend a blank line or a heading).
  return record.finalText.trimStart().slice(0, 300).includes(DISPATCH_NEEDS_CONFIRMATION_MARKER);
}
