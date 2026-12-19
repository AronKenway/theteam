import type {
  ActivityHeatmapResponse,
  ActiveRunSummary,
  ApprovalDecision,
  ApprovalRequest,
  ArtifactItem,
  AttachmentItem,
  BlindProposalInput,
  ColabCliInstallProgress,
  ColabComputePreferences,
  ColabLoginStartResult,
  ColabLoginSubmitResult,
  ColabStatusSnapshot,
  ComputeAgentUpgradeResult,
  ComputeDeployBundle,
  ComputeInviteResult,
  ComputeJobLogsResult,
  ComputeJobRecord,
  ComputeMemberRecord,
  ComputeNode,
  ComputeNodeMetrics,
  ComputeRelayProvisionResult,
  ComputeWatchNotifyMode,
  ComputeWatchRecord,
  ComputeWatchUpdatedEvent,
  ConnectorCallResult,
  ConnectorId,
  ConnectorOAuthStartResult,
  ConnectorStatusItem,
  ConnectorTestResult,
  ConnectorToolSummary,
  ConsumeResetCreditOutcome,
  ContextItem,
  ContextPack,
  LocalComputePreferences,
  CreateResearchNodeInput,
  CreateTaskInput,
  CreateWorkspaceInput,
  DailyActivityOverview,
  DailyDigestRecord,
  GDriveAuthStartResult,
  GDriveAuthState,
  GDriveStorageConfig,
  GoalSession,
  GoalUpdatedEvent,
  LabNotebookDocument,
  LabNotebookEntry,
  LabNotebookExportResult,
  LiteratureConfig,
  LiteratureFetchResult,
  LiteratureProviderId,
  LiteratureResolveDoiResult,
  LiteratureSearchResult,
  LiteratureTestProviderStatus,
  ProviderId,
  RemoteAccessConfig,
  RemoteAccessStatus,
  RemoteAuthState,
  RemoteDeviceSession,
  RemotePairingCodeInfo,
  ResearchGraph,
  ResearchNode,
  ResearchOrganizeMode,
  ResearchOrganizeProposal,
  ResearchStage,
  RewindPreviewResult,
  RewindTaskResult,
  SaveLabEntryInput,
  SaveGDriveStorageInput,
  SaveLiteratureConfigInput,
  SaveSideAskNoteInput,
  SideAskNoteRecord,
  UpdateResearchNodeInput,
  ImportVpsSessionInput,
  ImportVpsSessionResult,
  InteractiveQuestionRequest,
  InteractiveQuestionResolution,
  LocalCliInstallResult,
  LocalCliInstallTarget,
  McpProbeResult,
  McpServerConfig,
  MiracleAskInput,
  MiracleDesktopWindow,
  MiracleDiaryAddInput,
  MiracleDiaryNote,
  MiracleScreenWatchStartInput,
  MiracleSessionSnapshot,
  MiracleSopUpdateInput,
  MiracleTelemetryInput,
  MiracleUpdatedEvent,
  NasEntry,
  NasPullInput,
  NasPushInput,
  NasStorageConfig,
  NasTestResult,
  NasTransferResult,
  NormalizedEvent,
  ResearchUpdatedEvent,
  ParallelReviewInput,
  ProviderHealth,
  ProviderQuota,
  RoundtableInput,
  RunComputeJobInput,
  RunRecord,
  SaveComputeNodeInput,
  SaveNasStorageInput,
  SaveVpsProfileInput,
  SideAskInput,
  SkillItem,
  StartGoalInput,
  StartMiracleSessionInput,
  StartRunInput,
  TaskState,
  TrashedTaskItem,
  UpdateTaskDocsInput,
  UpdateWorkspaceInput,
  VpsBrowserSessionInfo,
  VpsClaudeLoginState,
  VpsClaudeSessionSummary,
  VpsInspectionResult,
  VpsProfile,
  VpsProvisionOptions,
  VpsProvisionProgress,
  WorkspaceConfig,
} from '@theteam/shared';

const DEFAULT_DAEMON_URL = 'http://127.0.0.1:47821';

let cachedDaemonUrl: string | null = null;
const unauthorizedListeners = new Set<() => void>();

export function subscribeRemoteUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

function notifyRemoteUnauthorized(): void {
  for (const fn of unauthorizedListeners) {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  }
}

export function isTauriDesktopEnv(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
}

function resolveBrowserOriginDaemonUrl(): string | null {
  if (typeof window === 'undefined') return null;
  if (isTauriDesktopEnv()) return null;
  const { protocol, origin, port } = window.location;
  // When opened directly in a mobile/remote browser served by the daemon (or reverse proxy / tunnel),
  // talk to the same origin so cookies & WebSocket work transparently.
  // Keep loopback 47821 during Vite dev server (:1420).
  if ((protocol === 'http:' || protocol === 'https:') && port !== '1420') {
    return origin.replace(/\/+$/, '');
  }
  return null;
}

export function getCachedDaemonUrl(): string {
  return cachedDaemonUrl ?? resolveBrowserOriginDaemonUrl() ?? DEFAULT_DAEMON_URL;
}

export async function getDaemonUrl(): Promise<string> {
  if (cachedDaemonUrl) return cachedDaemonUrl;
  try {
    if (isTauriDesktopEnv()) {
      const { invoke } = await import('@tauri-apps/api/core');
      cachedDaemonUrl = await invoke<string>('get_daemon_url');
      return cachedDaemonUrl;
    }
  } catch {
    // Fallback below
  }
  cachedDaemonUrl = resolveBrowserOriginDaemonUrl() ?? DEFAULT_DAEMON_URL;
  return cachedDaemonUrl;
}

export async function openInLocalIde(targetPath: string): Promise<void> {
  try {
    const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
    if (win.__TAURI_INTERNALS__) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('open_in_ide', { targetPath });
      return;
    }
  } catch (err) {
    console.error('open_in_ide failed:', err);
  }
  await navigator.clipboard?.writeText(targetPath);
}

export async function openExternalPath(targetPath: string): Promise<void> {
  try {
    const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
    if (win.__TAURI_INTERNALS__) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('open_external_path', { targetPath });
      return;
    }
  } catch (err) {
    console.error('open_external_path failed:', err);
  }
  await copyTextToClipboard(targetPath);
}

export async function revealInExplorer(targetPath: string): Promise<void> {
  try {
    const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
    if (win.__TAURI_INTERNALS__) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('reveal_in_explorer', { targetPath });
      return;
    }
  } catch (err) {
    console.error('reveal_in_explorer failed:', err);
  }
  await copyTextToClipboard(targetPath);
}

/**
 * Copies a local file object (Windows CF_HDROP / macOS POSIX file / Linux text/uri-list)
 * directly to the OS clipboard so the user can Ctrl+V paste the actual file into Explorer,
 * Desktop, WeChat, PowerPoint, Word, etc.
 */
export async function copyFileToClipboard(targetPath: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
    if (win.__TAURI_INTERNALS__) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('copy_file_to_clipboard', { targetPath });
      return { ok: true };
    }
    return { ok: false, error: '当前处于浏览器访问模式，请使用桌面端复制文件对象' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('copy_file_to_clipboard failed:', err);
    return { ok: false, error: msg };
  }
}

/**
 * Copies an image artifact's decoded PNG pixels to the clipboard so it can be pasted
 * inline into rich editors, Notion, browsers, PowerPoint, etc.
 */
export async function copyArtifactImageToClipboard(
  workspaceId: string,
  artifactId: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
      return { ok: false, error: '当前环境不支持写入图片剪贴板' };
    }
    const url = await daemonApi.artifactRawUrl(workspaceId, artifactId);
    const res = await fetch(url);
    if (!res.ok) {
      return { ok: false, error: `读取图片失败 (HTTP ${res.status})` };
    }
    const blob = await res.blob();
    let pngBlob: Blob = blob;
    if (blob.type !== 'image/png') {
      const bmp = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法初始化画布');
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      pngBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 转换失败'))), 'image/png');
      });
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('copyArtifactImageToClipboard failed:', err);
    return { ok: false, error: msg };
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export async function pickLocalFolder(): Promise<string | null> {
  try {
    const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
    if (win.__TAURI_INTERNALS__) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<string | null>('pick_folder');
    }
  } catch (err) {
    console.error('Tauri pick_folder failed, falling back to daemon:', err);
  }
  try {
    const res = await apiFetch<{ path: string | null }>('/api/system/pick-folder', { method: 'POST' });
    return res.path;
  } catch {
    return null;
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const base = await getDaemonUrl();
  const resp = await fetch(`${base}${path}`, {
    ...(isTauriDesktopEnv() ? {} : { credentials: 'include' as const }),
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  const data = await resp.json().catch(() => ({}));
  if (resp.status === 401 && (data as { error?: string }).error === 'REMOTE_AUTH_REQUIRED') {
    notifyRemoteUnauthorized();
  }
  if (!resp.ok) {
    const payload = data as {
      error?: string;
      message?: string;
      result?: { message?: string; error?: string };
    };
    const msg =
      payload.error ||
      payload.result?.message ||
      payload.result?.error ||
      payload.message ||
      `HTTP ${resp.status}`;
    throw new Error(msg);
  }
  return data as T;
}

export interface AppUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName: string;
  releaseNotes: string;
  releaseUrl: string;
  publishedAt?: string;
  downloadUrl?: string;
  assetName?: string;
  assetSize?: number;
  checkedAt: string;
}

export interface AppUpdateProgress {
  state: 'idle' | 'downloading' | 'launching' | 'launched' | 'error';
  percent: number;
  bytesDownloaded: number;
  totalBytes: number;
  assetName?: string;
  installerPath?: string;
  error?: string;
}

export async function setWebviewZoom(scale: number): Promise<void> {
  const clamped = Math.max(0.8, Math.min(1.45, scale));
  const tauri = (
    window as unknown as { __TAURI__?: { core?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> } } }
  ).__TAURI__;
  if (typeof window !== 'undefined' && tauri?.core?.invoke) {
    try {
      await tauri.core.invoke('set_webview_zoom', { scale: clamped });
      return;
    } catch {
      // fallback below if outside Tauri
    }
  }
  if (typeof document !== 'undefined') {
    document.documentElement.style.fontSize = `${Math.round(16 * clamped * 100) / 100}px`;
  }
}

export async function exitDesktopApp(): Promise<void> {
  const tauri = (
    window as unknown as { __TAURI__?: { core?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> } } }
  ).__TAURI__;
  if (typeof window !== 'undefined' && tauri?.core?.invoke) {
    try {
      await tauri.core.invoke('exit_app');
    } catch {
      // ignore if outside Tauri
    }
  }
}

export const daemonApi = {
  health: () => apiFetch<{ ok: boolean; pid: number; dataDir: string }>('/api/health'),

  providersHealth: (workspaceId?: string, force?: boolean) => {
    const qs = new URLSearchParams();
    if (workspaceId) qs.set('workspaceId', workspaceId);
    if (force) qs.set('force', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{ providers: ProviderHealth[] }>(`/api/providers/health${suffix}`);
  },

  providersQuotas: (refresh?: boolean) =>
    apiFetch<{ quotas: ProviderQuota[] }>(`/api/providers/quotas${refresh ? '?refresh=1' : ''}`),

  consumeCodexResetCredit: (creditId?: string) =>
    apiFetch<{ outcome: ConsumeResetCreditOutcome; quota: ProviderQuota | null }>(
      '/api/providers/codex-local/reset-credit',
      {
        method: 'POST',
        body: JSON.stringify(creditId ? { creditId } : {}),
      },
    ),

  // VPS Profiles
  listVpsProfiles: () => apiFetch<{ profiles: VpsProfile[] }>('/api/vps-profiles'),
  saveVpsProfile: (input: SaveVpsProfileInput) =>
    apiFetch<{ profile: VpsProfile; keyProvisioned?: boolean; keyNotice?: string }>('/api/vps-profiles', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  rotateVpsKey: (id: string, password?: string) =>
    apiFetch<{ profile: VpsProfile; keyProvisioned?: boolean; keyNotice?: string }>(
      `/api/vps-profiles/${encodeURIComponent(id)}/rotate-key`,
      {
        method: 'POST',
        body: JSON.stringify(password ? { password } : {}),
      },
    ),
  deleteVpsProfile: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/vps-profiles/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  inspectVpsProfile: (id: string) =>
    apiFetch<{ inspection: VpsInspectionResult }>(`/api/vps-profiles/${encodeURIComponent(id)}/inspect`, {
      method: 'POST',
    }),
  startVpsProvision: (id: string, options: VpsProvisionOptions) =>
    apiFetch<{ progress: VpsProvisionProgress }>(`/api/vps-profiles/${encodeURIComponent(id)}/provision`, {
      method: 'POST',
      body: JSON.stringify(options),
    }),
  getVpsProvisionProgress: (jobId: string) =>
    apiFetch<{ progress: VpsProvisionProgress }>(`/api/vps-provision/${encodeURIComponent(jobId)}`),
  getLatestVpsProvision: (id: string) =>
    apiFetch<{ progress: VpsProvisionProgress | null }>(`/api/vps-profiles/${encodeURIComponent(id)}/provision-latest`),

  // Built-in VPS Remote Browser
  listVpsBrowserSessions: () => apiFetch<{ sessions: VpsBrowserSessionInfo[] }>('/api/vps-browser/sessions'),
  startVpsBrowser: (input: {
    vpsProfileId: string;
    url?: string;
    width?: number;
    height?: number;
    restart?: boolean;
  }) =>
    apiFetch<{ session: VpsBrowserSessionInfo }>('/api/vps-browser/start', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  openVpsBrowserUrl: (sessionId: string, url: string) =>
    apiFetch<{ ok: boolean }>(`/api/vps-browser/${encodeURIComponent(sessionId)}/open-url`, {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  closeVpsBrowser: (sessionId: string) =>
    apiFetch<{ ok: boolean }>(`/api/vps-browser/${encodeURIComponent(sessionId)}/close`, {
      method: 'POST',
    }),

  // One-Click Claude OAuth Login on VPS
  startVpsClaudeLogin: (id: string) =>
    apiFetch<{ login: VpsClaudeLoginState }>(`/api/vps-profiles/${encodeURIComponent(id)}/claude-login/start`, {
      method: 'POST',
    }),
  getVpsClaudeLoginState: (loginId: string) =>
    apiFetch<{ login: VpsClaudeLoginState }>(`/api/vps-claude-login/${encodeURIComponent(loginId)}`),
  submitVpsClaudeLoginCode: (loginId: string, code: string) =>
    apiFetch<{ ok: boolean }>(`/api/vps-claude-login/${encodeURIComponent(loginId)}/code`, {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  cancelVpsClaudeLogin: (loginId: string) =>
    apiFetch<{ ok: boolean }>(`/api/vps-claude-login/${encodeURIComponent(loginId)}/cancel`, {
      method: 'POST',
    }),

  // ClaudeWeb Read-Only VPS Session Importer
  listVpsClaudeWebSessions: (workspaceId?: string, vpsProfileId?: string) => {
    const params = new URLSearchParams();
    if (workspaceId) params.set('workspaceId', workspaceId);
    if (vpsProfileId) params.set('vpsProfileId', vpsProfileId);
    const qs = params.toString();
    return apiFetch<{ sessions: VpsClaudeSessionSummary[] }>(
      `/api/vps/claudeweb-sessions${qs ? `?${qs}` : ''}`,
    );
  },
  importVpsClaudeWebSession: (input: ImportVpsSessionInput) =>
    apiFetch<ImportVpsSessionResult>('/api/vps/claudeweb-import', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // Workspaces
  listWorkspaces: () => apiFetch<{ workspaces: WorkspaceConfig[] }>('/api/workspaces'),
  reorderWorkspaces: (body: { orderedIds?: string[]; reset?: boolean }) =>
    apiFetch<{ workspaces: WorkspaceConfig[] }>('/api/workspaces/reorder', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createWorkspace: (input: CreateWorkspaceInput) =>
    apiFetch<{ workspace: WorkspaceConfig }>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateWorkspace: (id: string, patch: UpdateWorkspaceInput) =>
    apiFetch<{ workspace: WorkspaceConfig }>(`/api/workspaces/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteWorkspace: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  uploadAttachment: (
    workspaceId: string,
    payload: { name?: string; mimeType?: string; dataBase64?: string; sourcePath?: string },
  ) =>
    apiFetch<{ attachment: AttachmentItem }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/attachments`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  attachmentFullUrl: async (relativeUrl: string) => {
    const base = await getDaemonUrl();
    return relativeUrl.startsWith('http') ? relativeUrl : `${base}${relativeUrl}`;
  },
  listWorkspaceFiles: (workspaceId: string) =>
    apiFetch<{ files: string[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/files`),
  getGitDiff: (workspaceId: string) =>
    apiFetch<{ diff: string }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/git-diff`),

  // Tasks
  listTasks: (workspaceId: string) =>
    apiFetch<{ tasks: TaskState[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/tasks`),
  reorderTasks: (workspaceId: string, body: { orderedIds?: string[]; reset?: boolean }) =>
    apiFetch<{ tasks: TaskState[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/reorder`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createTask: (workspaceId: string, input: CreateTaskInput) =>
    apiFetch<{ task: TaskState }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/tasks`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateTask: (
    taskId: string,
    patch: { title?: string; status?: 'active' | 'archived'; pinned?: boolean; workspaceId?: string },
  ) =>
    apiFetch<{ task: TaskState }>(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  renameTask: (taskId: string, title: string) =>
    apiFetch<{ task: TaskState }>(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  deleteTask: (taskId: string, options?: { permanent?: boolean }) =>
    apiFetch<{ ok: boolean; permanent?: boolean }>(
      `/api/tasks/${encodeURIComponent(taskId)}${options?.permanent ? '?permanent=true' : ''}`,
      { method: 'DELETE' },
    ),
  listTrashedTasks: () => apiFetch<{ tasks: TrashedTaskItem[] }>('/api/tasks/trash'),
  restoreTask: (taskId: string) =>
    apiFetch<{ task: TaskState }>(`/api/tasks/${encodeURIComponent(taskId)}/restore`, { method: 'POST' }),
  emptyTrash: () => apiFetch<{ ok: boolean; deleted: number }>('/api/tasks/trash', { method: 'DELETE' }),
  previewRewind: (taskId: string, runId: string) =>
    apiFetch<RewindPreviewResult>(
      `/api/tasks/${encodeURIComponent(taskId)}/rewind-preview?runId=${encodeURIComponent(runId)}`,
    ),
  rewindTask: (taskId: string, runId: string, revertFiles = false) =>
    apiFetch<RewindTaskResult>(
      `/api/tasks/${encodeURIComponent(taskId)}/rewind`,
      {
        method: 'POST',
        body: JSON.stringify({ runId, revertFiles }),
      },
    ),
  branchTask: (
    taskId: string,
    payload: { upToRunId: string; includeTargetRun?: boolean; title?: string },
  ) =>
    apiFetch<{ task: TaskState; copiedTurns: number }>(
      `/api/tasks/${encodeURIComponent(taskId)}/branch`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  deleteRun: (taskId: string, runId: string) =>
    apiFetch<{ ok: boolean }>(
      `/api/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}`,
      { method: 'DELETE' },
    ),
  listActiveRuns: () => apiFetch<{ runs: ActiveRunSummary[] }>('/api/runs/active'),
  setTaskNode: (taskId: string, nodeId: string | null) =>
    apiFetch<{ task: TaskState }>(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ nodeId }),
    }),

  // Research DAG (科研进度树)
  getResearchGraph: (workspaceId: string) =>
    apiFetch<{ graph: ResearchGraph }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/research`),
  setResearchEnabled: (workspaceId: string, enabled: boolean) =>
    apiFetch<{ graph: ResearchGraph }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/research`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  createResearchStage: (workspaceId: string, title: string, color?: string) =>
    apiFetch<{ stage: ResearchStage }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/research/stages`, {
      method: 'POST',
      body: JSON.stringify({ title, ...(color ? { color } : {}) }),
    }),
  updateResearchStage: (stageId: string, patch: { title?: string; orderIndex?: number; color?: string | null }) =>
    apiFetch<{ stage: ResearchStage }>(`/api/research/stages/${encodeURIComponent(stageId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteResearchStage: (stageId: string) =>
    apiFetch<{ ok: boolean }>(`/api/research/stages/${encodeURIComponent(stageId)}`, { method: 'DELETE' }),
  reorderResearchStages: (workspaceId: string, orderedIds: string[]) =>
    apiFetch<{ stages: ResearchStage[] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/research/stages/reorder`,
      {
        method: 'POST',
        body: JSON.stringify({ orderedIds }),
      },
    ),
  proposeResearchOrganization: (
    workspaceId: string,
    input: {
      mode: ResearchOrganizeMode;
      taskId?: string;
      provider?: ProviderId;
      model?: string;
      userHint?: string;
    },
  ) =>
    apiFetch<{ proposal: ResearchOrganizeProposal }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/research/organize/propose`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ),
  applyResearchOrganization: (
    workspaceId: string,
    proposal: ResearchOrganizeProposal,
    options?: { applyStages?: boolean },
  ) =>
    apiFetch<{ graph: ResearchGraph }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/research/organize/apply`,
      {
        method: 'POST',
        body: JSON.stringify({ proposal, applyStages: options?.applyStages }),
      },
    ),
  createResearchNode: (workspaceId: string, input: CreateResearchNodeInput) =>
    apiFetch<{ node: ResearchNode }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/research/nodes`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateResearchNode: (nodeId: string, patch: UpdateResearchNodeInput) =>
    apiFetch<{ node: ResearchNode }>(`/api/research/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteResearchNode: (nodeId: string) =>
    apiFetch<{ ok: boolean }>(`/api/research/nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE' }),
  publishResearchCard: (nodeId: string) =>
    apiFetch<{ node: ResearchNode }>(`/api/research/nodes/${encodeURIComponent(nodeId)}/publish`, { method: 'POST' }),
  openResearchNodeTask: (nodeId: string) =>
    apiFetch<{ task: TaskState }>(`/api/research/nodes/${encodeURIComponent(nodeId)}/open-task`, { method: 'POST' }),
  draftResearchNode: (nodeId: string, kind: 'card' | 'tombstone', provider?: ProviderId) =>
    apiFetch<{ run: RunRecord }>(`/api/research/nodes/${encodeURIComponent(nodeId)}/draft`, {
      method: 'POST',
      body: JSON.stringify({ kind, provider }),
    }),
  addResearchEdge: (fromId: string, toId: string) =>
    apiFetch<{ ok: boolean }>('/api/research/edges', { method: 'POST', body: JSON.stringify({ fromId, toId }) }),
  removeResearchEdge: (fromId: string, toId: string) =>
    apiFetch<{ ok: boolean }>('/api/research/edges', { method: 'DELETE', body: JSON.stringify({ fromId, toId }) }),

  // User Profile (global display name, preferred salutation, bio, avatar)
  getUserProfile: () =>
    apiFetch<{ profile: import('@theteam/shared').UserProfile }>('/api/user-profile'),
  saveUserProfile: (patch: Partial<import('@theteam/shared').UserProfile>) =>
    apiFetch<{ profile: import('@theteam/shared').UserProfile }>('/api/user-profile', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  // Skills Registry
  listSkills: (workspaceId?: string) =>
    apiFetch<{ skills: SkillItem[] }>(
      `/api/skills${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ''}`,
    ),
  getSkillDetail: (skillId: string, workspaceId?: string) =>
    apiFetch<{ skill: SkillItem }>(
      `/api/skills/${encodeURIComponent(skillId)}${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ''}`,
    ),
  saveCustomSkill: (input: { name: string; description: string; body: string }) =>
    apiFetch<{ skill: SkillItem }>('/api/skills', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  setSkillEnabled: (skillId: string, enabled: boolean) =>
    apiFetch<{ ok: boolean }>(`/api/skills/${encodeURIComponent(skillId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  deleteCustomSkill: (skillId: string) =>
    apiFetch<{ ok: boolean }>(`/api/skills/${encodeURIComponent(skillId)}`, { method: 'DELETE' }),

  // MCP Servers
  listMcpServers: () => apiFetch<{ servers: McpServerConfig[] }>('/api/mcp-servers'),
  saveMcpServer: (input: Partial<McpServerConfig> & { name: string }) =>
    apiFetch<{ server: McpServerConfig }>('/api/mcp-servers', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deleteMcpServer: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/mcp-servers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  probeMcpServer: (id: string) =>
    apiFetch<McpProbeResult>(`/api/mcp-servers/${encodeURIComponent(id)}/probe`, { method: 'POST' }),
  importLocalMcpServers: () =>
    apiFetch<{ imported: McpServerConfig[]; totalDiscovered: number; servers: McpServerConfig[] }>(
      '/api/mcp-servers/import-local',
      { method: 'POST' },
    ),
  readTaskDocs: (taskId: string) =>
    apiFetch<{ docs: { spec: string; memory: string; handoff: string } }>(
      `/api/tasks/${encodeURIComponent(taskId)}/docs`,
    ),
  writeTaskDocs: (taskId: string, docs: UpdateTaskDocsInput) =>
    apiFetch<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/docs`, {
      method: 'PUT',
      body: JSON.stringify(docs),
    }),
  buildContextPack: (
    taskId: string,
    body: {
      overrides?: Array<Partial<ContextItem> & { id: string }>;
      extraFilePaths?: string[];
      includeGitDiff?: boolean;
    },
  ) =>
    apiFetch<{ pack: ContextPack }>(`/api/tasks/${encodeURIComponent(taskId)}/context-pack`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  redistillHandoff: (taskId: string) =>
    apiFetch<{ run: RunRecord }>(`/api/tasks/${encodeURIComponent(taskId)}/redistill-handoff`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  syncTaskDoc: (taskId: string, target: 'spec' | 'memory' | 'both', provider?: ProviderId) =>
    apiFetch<{
      target: 'spec' | 'memory' | 'both';
      updatedTargets?: Array<'spec' | 'memory'>;
      provider: ProviderId;
      content: string;
      docs: { spec: string; memory: string; handoff: string };
    }>(`/api/tasks/${encodeURIComponent(taskId)}/sync-doc`, {
      method: 'POST',
      body: JSON.stringify({ target, ...(provider ? { provider } : {}) }),
    }),

  // Runs (supports paginated lazy loading for long conversations)
  listRuns: (taskId: string, options?: { limit?: number; beforeSeq?: number }) => {
    const params = new URLSearchParams();
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.beforeSeq !== undefined) params.set('beforeSeq', String(options.beforeSeq));
    const qs = params.toString();
    return apiFetch<{
      runs: RunRecord[];
      totalCount: number;
      hasMore: boolean;
      oldestSeq?: number;
    }>(`/api/tasks/${encodeURIComponent(taskId)}/runs${qs ? `?${qs}` : ''}`);
  },
  listRunEvents: (runId: string) =>
    apiFetch<{ events: NormalizedEvent[] }>(`/api/runs/${encodeURIComponent(runId)}/events`),
  listRunEventsBatch: (runIds: string[]) =>
    apiFetch<{ eventsByRunId: Record<string, NormalizedEvent[]> }>('/api/runs/events-batch', {
      method: 'POST',
      body: JSON.stringify({ runIds }),
    }),
  startRun: (input: StartRunInput) =>
    apiFetch<{ run: RunRecord }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  startParallelReview: (input: ParallelReviewInput) =>
    apiFetch<{ runs: RunRecord[] }>('/api/runs/parallel-review', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  startRoundtable: (input: RoundtableInput) =>
    apiFetch<{ roundtableId: string; participants: string[] }>('/api/runs/roundtable', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  startBlindProposal: (input: BlindProposalInput) =>
    apiFetch<{ runs: RunRecord[] }>('/api/runs/blind-proposal', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  streamSideAsk: async (
    input: SideAskInput,
    handlers: {
      signal?: AbortSignal;
      onDelta?: (delta: string) => void;
      onStatus?: (status: string) => void;
    },
  ): Promise<string> => {
    const base = await getDaemonUrl();
    const resp = await fetch(`${base}/api/side-ask`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: handlers.signal,
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let full = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 2);
        if (!frame.startsWith('data:')) continue;
        const raw = frame.slice(5).trim();
        if (!raw) continue;
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (ev.type === 'delta' && typeof ev.delta === 'string') {
          full += ev.delta;
          handlers.onDelta?.(ev.delta);
        } else if (ev.type === 'status' && typeof ev.status === 'string') {
          handlers.onStatus?.(ev.status);
        } else if (ev.type === 'done' && typeof ev.text === 'string') {
          full = ev.text || full;
        } else if (ev.type === 'error') {
          throw new Error(String(ev.message ?? '侧边问执行失败'));
        }
      }
    }
    return full;
  },
  abortRun: (runId: string) =>
    apiFetch<{ aborted: boolean }>(`/api/runs/${encodeURIComponent(runId)}/abort`, { method: 'POST' }),
  promoteQueuedRun: (runId: string, interruptActive = true) =>
    apiFetch<{ ok: boolean; interruptedRunIds: string[] }>(
      `/api/runs/${encodeURIComponent(runId)}/promote`,
      {
        method: 'POST',
        body: JSON.stringify({ interruptActive }),
      },
    ),
  cancelQueuedRun: (runId: string) =>
    apiFetch<{ ok: boolean; userMessage?: string }>(
      `/api/runs/${encodeURIComponent(runId)}/cancel-queued`,
      { method: 'POST' },
    ),
  /** Re-run a peer_dispatch order the executing model flagged as off-intent, without the self-check. */
  confirmDispatch: (runId: string) =>
    apiFetch<{ run: RunRecord }>(`/api/runs/${encodeURIComponent(runId)}/confirm-dispatch`, { method: 'POST' }),

  // Approvals
  listApprovals: () => apiFetch<{ pending: ApprovalRequest[] }>('/api/approvals'),
  resolveApproval: (approvalId: string, decision: ApprovalDecision) =>
    apiFetch<{ ok: boolean }>(`/api/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    }),
  pauseApprovalAutoResolve: (approvalId: string) =>
    apiFetch<{ ok: boolean; request?: ApprovalRequest }>(
      `/api/approvals/${encodeURIComponent(approvalId)}/pause`,
      { method: 'POST', body: JSON.stringify({}) },
    ),

  // Interactive Questions (mid-turn ask_user_question)
  listQuestions: () => apiFetch<{ pending: InteractiveQuestionRequest[] }>('/api/questions'),
  answerQuestion: (questionId: string, resolution: InteractiveQuestionResolution) =>
    apiFetch<{ ok: boolean }>(`/api/questions/${encodeURIComponent(questionId)}/answer`, {
      method: 'POST',
      body: JSON.stringify(resolution),
    }),

  // App Version & Updater
  getAppVersion: () => apiFetch<{ version: string }>('/api/app/version'),
  checkAppUpdate: () => apiFetch<AppUpdateInfo>('/api/app/update-check'),
  getAppUpdateStatus: () => apiFetch<AppUpdateProgress>('/api/app/update-status'),
  installAppUpdate: (downloadUrl: string, assetName: string) =>
    apiFetch<AppUpdateProgress>('/api/app/update-install', {
      method: 'POST',
      body: JSON.stringify({ downloadUrl, assetName }),
    }),

  // Artifacts
  listArtifacts: (workspaceId: string) =>
    apiFetch<{ artifacts: ArtifactItem[] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/artifacts`,
    ),
  registerArtifact: (workspaceId: string, localPath: string) =>
    apiFetch<{ artifact: ArtifactItem }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/artifacts`,
      {
        method: 'POST',
        body: JSON.stringify({ localPath }),
      },
    ),
  artifactRawUrl: async (workspaceId: string, artifactId: string) => {
    const base = await getDaemonUrl();
    return `${base}/api/artifacts/${encodeURIComponent(artifactId)}/raw?workspaceId=${encodeURIComponent(workspaceId)}`;
  },

  // Compute Nodes (Local + Remote GPU / Lab Workstations)
  getLocalComputeMetrics: () =>
    apiFetch<{ metrics: ComputeNodeMetrics }>('/api/compute/local-metrics'),
  getLocalComputePrefs: () =>
    apiFetch<{ prefs: LocalComputePreferences }>('/api/compute/local-prefs'),
  updateLocalComputePrefs: (patch: Partial<LocalComputePreferences>) =>
    apiFetch<{ prefs: LocalComputePreferences }>('/api/compute/local-prefs', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  listComputeNodes: () => apiFetch<{ nodes: ComputeNode[] }>('/api/compute/nodes'),
  saveComputeNode: (input: SaveComputeNodeInput) =>
    apiFetch<{ node: ComputeNode }>('/api/compute/nodes', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deleteComputeNode: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/compute/nodes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  importComputeInvite: (inviteCode: string, customName?: string) =>
    apiFetch<{ node: ComputeNode; metrics: ComputeNodeMetrics }>('/api/compute/import-invite', {
      method: 'POST',
      body: JSON.stringify({ inviteCode, customName }),
    }),
  listComputeNodeUsers: (id: string) =>
    apiFetch<{ users: ComputeMemberRecord[] }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/users`,
    ),
  createComputeMemberInvite: (
    id: string,
    input: {
      userId: string;
      label?: string;
      rotate?: boolean;
      preferDirectOnly?: boolean;
      includeNas?: boolean;
      claimTtlMinutes?: number;
      accessTtlDays?: number | null;
    },
  ) =>
    apiFetch<{ invite: ComputeInviteResult }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/users/invite`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  extendComputeNodeUser: (id: string, userId: string, accessTtlDays: number | null) =>
    apiFetch<{ ok: boolean; user?: ComputeMemberRecord }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/users/${encodeURIComponent(userId)}/extend`,
      { method: 'POST', body: JSON.stringify({ accessTtlDays }) },
    ),
  revokeComputeNodeUser: (id: string, userId: string) =>
    apiFetch<{ ok: boolean; revokedUserId: string }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/users/${encodeURIComponent(userId)}/revoke`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  provisionComputeRelay: (id: string) =>
    apiFetch<{ result: ComputeRelayProvisionResult; node: ComputeNode | null }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/provision-relay`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  getComputeDeployBundle: (id: string) =>
    apiFetch<{ bundle: ComputeDeployBundle }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/deploy-bundle`,
    ),
  upgradeComputeNodeAgent: (id: string, force = false) =>
    apiFetch<{ result: ComputeAgentUpgradeResult }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/upgrade-agent`,
      { method: 'POST', body: JSON.stringify({ force }) },
    ),
  getComputeNodeMetrics: (id: string) =>
    apiFetch<{ metrics: ComputeNodeMetrics }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/metrics`,
    ),
  listComputeJobs: (id: string) =>
    apiFetch<{ jobs: ComputeJobRecord[] }>(`/api/compute/nodes/${encodeURIComponent(id)}/jobs`),
  runComputeJob: (id: string, input: RunComputeJobInput) =>
    apiFetch<{ job: ComputeJobRecord }>(`/api/compute/nodes/${encodeURIComponent(id)}/jobs/run`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // Google Colab Cloud GPU (Single Personal Account via official google-colab-cli)
  getColabStatus: (force = false) =>
    apiFetch<{ status: ColabStatusSnapshot }>(`/api/compute/colab/status${force ? '?force=1' : ''}`),
  updateColabPrefs: (patch: Partial<ColabComputePreferences>) =>
    apiFetch<{ prefs: ColabComputePreferences }>('/api/compute/colab/prefs', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  installColabCli: () =>
    apiFetch<{ progress: ColabCliInstallProgress }>('/api/compute/colab/install-cli', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getColabCliInstallStatus: () =>
    apiFetch<{ progress: ColabCliInstallProgress }>('/api/compute/colab/install-cli/status'),
  startColabLogin: () =>
    apiFetch<{ result: ColabLoginStartResult }>('/api/compute/colab/login/start', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  submitColabLoginCode: (loginId: string, code: string) =>
    apiFetch<{ result: ColabLoginSubmitResult }>('/api/compute/colab/login/submit', {
      method: 'POST',
      body: JSON.stringify({ loginId, code }),
    }),
  cancelColabLogin: () =>
    apiFetch<{ ok: boolean }>('/api/compute/colab/login/cancel', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  logoutColab: () =>
    apiFetch<{ result: { ok: boolean; message: string } }>('/api/compute/colab/logout', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  stopColabSessions: (opts?: { session?: string; all?: boolean }) =>
    apiFetch<{ result: { ok: boolean; message: string } }>('/api/compute/colab/sessions/stop', {
      method: 'POST',
      body: JSON.stringify(opts ?? { all: true }),
    }),

  // NAS Shared Transfer & Archive Storage Hub
  getNasConfig: () => apiFetch<{ config: NasStorageConfig }>('/api/nas'),
  saveNasConfig: (input: SaveNasStorageInput) =>
    apiFetch<{ config: NasStorageConfig }>('/api/nas', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  testNasConnection: (nodeId = 'local') =>
    apiFetch<{ result: NasTestResult }>('/api/nas/test', {
      method: 'POST',
      body: JSON.stringify({ nodeId }),
    }),
  listNasEntries: (remotePath = '/') =>
    apiFetch<{ path: string; entries: NasEntry[] }>(
      `/api/nas/list?path=${encodeURIComponent(remotePath)}`,
    ),
  readNasManifest: (remotePath: string) =>
    apiFetch<{ manifest: Record<string, unknown> | null }>(
      `/api/nas/manifest?path=${encodeURIComponent(remotePath)}`,
    ),
  pushToNas: (input: NasPushInput) =>
    apiFetch<{ result: NasTransferResult }>('/api/nas/push', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  pullFromNas: (input: NasPullInput) =>
    apiFetch<{ result: NasTransferResult }>('/api/nas/pull', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // Google Drive Shared Transfer & Archive Storage Hub
  getGDriveConfig: () => apiFetch<{ config: GDriveStorageConfig }>('/api/gdrive'),
  saveGDriveConfig: (input: SaveGDriveStorageInput) =>
    apiFetch<{ config: GDriveStorageConfig }>('/api/gdrive', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  startGDriveAuth: (input?: { customClientId?: string; customClientSecret?: string }) =>
    apiFetch<{ auth: GDriveAuthStartResult }>('/api/gdrive/auth/start', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    }),
  getGDriveAuthStatus: () => apiFetch<{ auth: GDriveAuthState }>('/api/gdrive/auth/status'),
  cancelGDriveAuth: () =>
    apiFetch<{ auth: GDriveAuthState }>('/api/gdrive/auth/cancel', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  disconnectGDrive: () =>
    apiFetch<{ config: GDriveStorageConfig }>('/api/gdrive/auth/disconnect', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  testGDriveConnection: (nodeId = 'local') =>
    apiFetch<{ result: NasTestResult }>('/api/gdrive/test', {
      method: 'POST',
      body: JSON.stringify({ nodeId }),
    }),
  listGDriveEntries: (remotePath = '/') =>
    apiFetch<{ path: string; entries: NasEntry[] }>(
      `/api/gdrive/list?path=${encodeURIComponent(remotePath)}`,
    ),
  readGDriveManifest: (remotePath: string) =>
    apiFetch<{ manifest: Record<string, unknown> | null }>(
      `/api/gdrive/manifest?path=${encodeURIComponent(remotePath)}`,
    ),
  pushToGDrive: (input: NasPushInput) =>
    apiFetch<{ result: NasTransferResult }>('/api/gdrive/push', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  pullFromGDrive: (input: NasPullInput) =>
    apiFetch<{ result: NasTransferResult }>('/api/gdrive/pull', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getComputeJobLogs: (id: string, jobId: string, offset = 0) =>
    apiFetch<ComputeJobLogsResult>(
      `/api/compute/nodes/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}/logs?offset=${offset}`,
    ),
  killComputeJob: (id: string, jobId: string) =>
    apiFetch<{ job: ComputeJobRecord }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}/kill`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  deleteComputeJob: (id: string, jobId: string) =>
    apiFetch<{ ok: boolean; deletedJobId: string }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}`,
      { method: 'DELETE' },
    ),
  cleanupComputeJobs: (
    id: string,
    input?: { statuses?: Array<'failed' | 'killed' | 'completed'>; jobIds?: string[]; ownerScope?: string },
  ) =>
    apiFetch<{ ok: boolean; deletedIds: string[]; deletedCount: number }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/jobs/cleanup`,
      { method: 'POST', body: JSON.stringify(input ?? {}) },
    ),
  listComputeWatches: () =>
    apiFetch<{ watches: ComputeWatchRecord[] }>('/api/compute/watches'),
  analyzeComputeWatch: (watchId: string) =>
    apiFetch<{ run: RunRecord }>(`/api/compute/watches/${encodeURIComponent(watchId)}/analyze`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  dismissComputeWatch: (watchId: string) =>
    apiFetch<{ ok: boolean; watch?: ComputeWatchRecord }>(
      `/api/compute/watches/${encodeURIComponent(watchId)}/dismiss`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  updateComputeWatchNotifyMode: (watchId: string, notifyMode: ComputeWatchNotifyMode) =>
    apiFetch<{ ok: boolean; watch?: ComputeWatchRecord }>(
      `/api/compute/watches/${encodeURIComponent(watchId)}/notify-mode`,
      { method: 'PATCH', body: JSON.stringify({ notifyMode }) },
    ),

  // Local CLI 1-Click Install / Update (agy / codex)
  installOrUpdateLocalCli: (target: LocalCliInstallTarget) =>
    apiFetch<{ result: LocalCliInstallResult }>('/api/cli/install-or-update', {
      method: 'POST',
      body: JSON.stringify({ target }),
    }),

  // Activity Heatmap (多模型协作真实热图)
  getActivityHeatmap: (options?: { days?: number; workspaceId?: string; endDate?: string }) => {
    const qs = new URLSearchParams();
    if (options?.days) qs.set('days', String(options.days));
    if (options?.workspaceId) qs.set('workspaceId', options.workspaceId);
    if (options?.endDate) qs.set('endDate', options.endDate);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{ heatmap: ActivityHeatmapResponse }>(`/api/activity/heatmap${suffix}`);
  },

  // Daily Work Digest (今日工作总结)
  listDailyDigests: (dateKey?: string) =>
    apiFetch<{ digests: DailyDigestRecord[]; todayOverview: DailyActivityOverview }>(
      `/api/daily-digests${dateKey ? `?date=${encodeURIComponent(dateKey)}` : ''}`,
    ),
  getDailyActivityOverview: (dateKey?: string) =>
    apiFetch<{ overview: DailyActivityOverview }>(
      `/api/daily-digests/overview${dateKey ? `?date=${encodeURIComponent(dateKey)}` : ''}`,
    ),
  generateDailyDigest: (input?: {
    dateKey?: string;
    kind?: 'daily' | 'weekly';
    provider?: ProviderId;
    model?: string;
  }) =>
    apiFetch<{ digest: DailyDigestRecord; overview: DailyActivityOverview }>('/api/daily-digests/generate', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    }),
  updateDailyDigest: (dateKey: string, patch: { title?: string; markdown?: string }) =>
    apiFetch<{ digest: DailyDigestRecord }>(`/api/daily-digests/${encodeURIComponent(dateKey)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteDailyDigest: (dateKey: string) =>
    apiFetch<{ ok: boolean }>(`/api/daily-digests/${encodeURIComponent(dateKey)}`, {
      method: 'DELETE',
    }),

  // Project-Local Research Lab Notebook (科研实验记录本)
  getLabNotebook: (workspaceId: string) =>
    apiFetch<{ notebook: LabNotebookDocument }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/lab-notebook`,
    ),
  listLabNotebookImages: (workspaceId: string) =>
    apiFetch<{ images: Array<{ virtualPath: string; name: string; mtimeMs: number; sizeBytes: number }> }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/lab-notebook/images`,
    ),
  createLabEntry: (workspaceId: string, input: SaveLabEntryInput) =>
    apiFetch<{ entry: LabNotebookEntry; notebook: LabNotebookDocument }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/lab-notebook/entries`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  updateLabEntry: (workspaceId: string, entryId: string, patch: Partial<SaveLabEntryInput>) =>
    apiFetch<{ entry: LabNotebookEntry; notebook: LabNotebookDocument }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/lab-notebook/entries/${encodeURIComponent(entryId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    ),
  deleteLabEntry: (workspaceId: string, entryId: string) =>
    apiFetch<{ deleted: boolean; notebook: LabNotebookDocument }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/lab-notebook/entries/${encodeURIComponent(entryId)}`,
      { method: 'DELETE' },
    ),
  reorderLabNotebook: (
    workspaceId: string,
    payload: { orderedIds?: string[]; sectionOrder?: string[]; entrySectionUpdates?: Record<string, string> },
  ) =>
    apiFetch<{ notebook: LabNotebookDocument }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/lab-notebook/reorder`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  renameLabSection: (workspaceId: string, oldName: string, newName: string) =>
    apiFetch<{ notebook: LabNotebookDocument }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/lab-notebook/sections/rename`,
      { method: 'POST', body: JSON.stringify({ oldName, newName }) },
    ),
  mergeLabEntries: (workspaceId: string, payload: { entryIds: string[]; title?: string; section?: string }) =>
    apiFetch<{ merged: LabNotebookEntry; notebook: LabNotebookDocument }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/lab-notebook/merge`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  extractLabEntries: (
    workspaceId: string,
    payload?: { dateKey?: string; days?: number; taskId?: string; provider?: ProviderId; model?: string },
  ) =>
    apiFetch<{ added: LabNotebookEntry[]; notebook: LabNotebookDocument; provider: ProviderId; model?: string }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/lab-notebook/extract`,
      { method: 'POST', body: JSON.stringify(payload ?? {}) },
    ),
  polishLabEntry: (
    workspaceId: string,
    entryId: string,
    payload?: { instruction?: string; provider?: ProviderId; model?: string },
  ) =>
    apiFetch<{ entry: LabNotebookEntry; notebook: LabNotebookDocument; provider: ProviderId; model?: string }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/lab-notebook/entries/${encodeURIComponent(entryId)}/polish`,
      { method: 'POST', body: JSON.stringify(payload ?? {}) },
    ),
  exportLabNotebook: (
    workspaceId: string,
    payload: { format: 'html' | 'markdown'; entryIds?: string[]; sections?: string[]; title?: string },
  ) =>
    apiFetch<{ exported: LabNotebookExportResult }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/lab-notebook/export`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  // Remote / Mobile Multi-Device Gateway & Pairing Auth
  checkRemoteAuth: () => apiFetch<RemoteAuthState>('/api/remote-auth/me'),
  pairRemoteDevice: (payload: { pairToken?: string; code?: string; deviceLabel?: string }) =>
    apiFetch<{ ok: boolean; session: RemoteDeviceSession }>('/api/remote-auth/pair', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  logoutRemoteDevice: () =>
    apiFetch<{ ok: boolean }>('/api/remote-auth/logout', { method: 'POST', body: JSON.stringify({}) }),
  getRemoteAccessStatus: (preferredHost?: string) =>
    apiFetch<{ status: RemoteAccessStatus }>(
      `/api/remote-access/status${preferredHost ? `?host=${encodeURIComponent(preferredHost)}` : ''}`,
    ),
  updateRemoteAccessConfig: (patch: Partial<RemoteAccessConfig>) =>
    apiFetch<{ status: RemoteAccessStatus }>('/api/remote-access/config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  generateRemotePairingCode: () =>
    apiFetch<{ pairingCode: RemotePairingCodeInfo; status: RemoteAccessStatus }>(
      '/api/remote-access/pairing-code',
      { method: 'POST', body: JSON.stringify({}) },
    ),
  rotateRemoteAccessSecret: () =>
    apiFetch<{ status: RemoteAccessStatus }>('/api/remote-access/rotate', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  revokeRemoteDeviceSession: (sessionId: string) =>
    apiFetch<{ status: RemoteAccessStatus }>(
      `/api/remote-access/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' },
    ),

  // ---- Miracle Time (奇迹时间 · RayNeo iO AR Glasses Copilot) ----
  getMiracleState: () => apiFetch<{ snapshot: MiracleSessionSnapshot }>('/api/miracle/state'),
  startMiracleSession: (input: StartMiracleSessionInput) =>
    apiFetch<{ snapshot: MiracleSessionSnapshot }>('/api/miracle/session/start', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  stopMiracleSession: (archiveToNotebook = true) =>
    apiFetch<{
      snapshot: MiracleSessionSnapshot;
      archivedEntryTitle?: string;
      archivedEntryId?: string;
    }>('/api/miracle/session/stop', {
      method: 'POST',
      body: JSON.stringify({ archiveToNotebook }),
    }),
  extractMiracleSop: (taskId?: string, markdown?: string) =>
    apiFetch<{ steps: Array<{ title: string; detail?: string }> }>('/api/miracle/sop/extract', {
      method: 'POST',
      body: JSON.stringify({ taskId, markdown }),
    }),
  updateMiracleSop: (input: MiracleSopUpdateInput) =>
    apiFetch<{ snapshot: MiracleSessionSnapshot }>('/api/miracle/sop', {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  pushMiracleTelemetry: (input: MiracleTelemetryInput) =>
    apiFetch<{ ok: boolean; snapshot: MiracleSessionSnapshot }>('/api/miracle/telemetry', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  listMiracleWindows: () =>
    apiFetch<{ windows: MiracleDesktopWindow[] }>('/api/miracle/screen-watch/windows'),
  startMiracleScreenWatch: (input: MiracleScreenWatchStartInput) =>
    apiFetch<{ snapshot: MiracleSessionSnapshot }>('/api/miracle/screen-watch/start', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  stopMiracleScreenWatch: () =>
    apiFetch<{ snapshot: MiracleSessionSnapshot }>('/api/miracle/screen-watch/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  snapMiracleScreenWatch: (goal?: string) =>
    apiFetch<{ snapshot: MiracleSessionSnapshot }>('/api/miracle/screen-watch/snap', {
      method: 'POST',
      body: JSON.stringify({ goal }),
    }),
  askMiracleTeam: (input: MiracleAskInput) =>
    apiFetch<{ ok: boolean; runIds: string[]; snapshot: MiracleSessionSnapshot }>('/api/miracle/ask', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  addMiracleDiary: (input: MiracleDiaryAddInput) =>
    apiFetch<{ note: MiracleDiaryNote; snapshot: MiracleSessionSnapshot }>('/api/miracle/diary', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  resolveMiracleApproval: (approvalId: string, decision: 'allow' | 'deny' | 'pause') =>
    apiFetch<{ ok: boolean; snapshot: MiracleSessionSnapshot }>(
      `/api/miracle/approval/${encodeURIComponent(approvalId)}`,
      {
        method: 'POST',
        body: JSON.stringify({ decision }),
      },
    ),

  // Goal Mode (Long-Running Autonomous Verification Loop)
  listGoals: (taskId?: string) =>
    apiFetch<{ goals: GoalSession[]; active: GoalSession | null }>(
      taskId ? `/api/goals?taskId=${encodeURIComponent(taskId)}` : '/api/goals',
    ),
  startGoal: (input: StartGoalInput) =>
    apiFetch<{ goal: GoalSession; firstRun: RunRecord }>('/api/goals', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  pauseGoal: (goalId: string) =>
    apiFetch<{ ok: boolean; goal: GoalSession | null }>(`/api/goals/${encodeURIComponent(goalId)}/pause`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  resumeGoal: (goalId: string, opts?: { addIterations?: number; note?: string }) =>
    apiFetch<{ ok: boolean; goal?: GoalSession; run?: RunRecord }>(
      `/api/goals/${encodeURIComponent(goalId)}/resume`,
      {
        method: 'POST',
        body: JSON.stringify(opts ?? {}),
      },
    ),
  stopGoal: (goalId: string) =>
    apiFetch<{ ok: boolean; goal: GoalSession | null }>(`/api/goals/${encodeURIComponent(goalId)}/stop`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  // Literature Search Enhancement (文献检索增强)
  getLiteratureConfig: () => apiFetch<{ config: LiteratureConfig }>('/api/literature/config'),
  saveLiteratureConfig: (input: SaveLiteratureConfigInput) =>
    apiFetch<{ config: LiteratureConfig }>('/api/literature/config', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  testLiteratureConnections: () =>
    apiFetch<{ results: LiteratureTestProviderStatus[] }>('/api/literature/test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  searchLiterature: (input: {
    query: string;
    limit?: number;
    yearFrom?: number;
    yearTo?: number;
    providers?: LiteratureProviderId[];
    openAccessOnly?: boolean;
    preferNonOa?: boolean;
  }) =>
    apiFetch<LiteratureSearchResult>('/api/literature/search', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  resolveLiteratureDoi: (doi: string) =>
    apiFetch<LiteratureResolveDoiResult>('/api/literature/resolve-doi', {
      method: 'POST',
      body: JSON.stringify({ doi }),
    }),
  fetchLiteratureFullText: (input: {
    workspaceId: string;
    doi?: string;
    arxivId?: string;
    subdir?: string;
    filename?: string;
  }) =>
    apiFetch<LiteratureFetchResult>('/api/literature/fetch', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // Official Connectors Hub (GitHub / Cloudflare)
  listConnectors: (opts?: { probeCli?: boolean }) =>
    apiFetch<{ connectors: ConnectorStatusItem[] }>(
      `/api/connectors${opts?.probeCli ? '?probeCli=1' : ''}`,
    ),
  connectConnectorCli: (id: ConnectorId) =>
    apiFetch<{
      result: ConnectorTestResult;
      connector?: ConnectorStatusItem;
      connectors: ConnectorStatusItem[];
    }>(`/api/connectors/${encodeURIComponent(id)}/connect-cli`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  connectConnectorToken: (id: ConnectorId, token: string) =>
    apiFetch<{
      result: ConnectorTestResult;
      connector?: ConnectorStatusItem;
      connectors: ConnectorStatusItem[];
    }>(`/api/connectors/${encodeURIComponent(id)}/connect-token`, {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  startConnectorOAuth: (id: ConnectorId) =>
    apiFetch<ConnectorOAuthStartResult>(`/api/connectors/${encodeURIComponent(id)}/oauth/start`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  cancelConnectorOAuth: (id: ConnectorId) =>
    apiFetch<{ ok: boolean }>(`/api/connectors/${encodeURIComponent(id)}/oauth/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  setConnectorEnabled: (id: ConnectorId, enabled: boolean) =>
    apiFetch<{
      ok: boolean;
      connector?: ConnectorStatusItem;
      connectors: ConnectorStatusItem[];
    }>(`/api/connectors/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  testConnector: (id: ConnectorId) =>
    apiFetch<{
      result: ConnectorTestResult;
      connector?: ConnectorStatusItem;
      connectors: ConnectorStatusItem[];
    }>(`/api/connectors/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  disconnectConnector: (id: ConnectorId) =>
    apiFetch<{ ok: boolean; connectors: ConnectorStatusItem[] }>(
      `/api/connectors/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  listConnectorTools: (id: ConnectorId, opts?: { query?: string; refresh?: boolean }) => {
    const qs = new URLSearchParams();
    if (opts?.query) qs.set('query', opts.query);
    if (opts?.refresh) qs.set('refresh', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{ connectorId: ConnectorId; count: number; tools: ConnectorToolSummary[] }>(
      `/api/connectors/${encodeURIComponent(id)}/tools${suffix}`,
    );
  },
  callConnectorTool: (id: ConnectorId, toolName: string, args?: Record<string, unknown>) =>
    apiFetch<ConnectorCallResult>(`/api/connectors/${encodeURIComponent(id)}/call`, {
      method: 'POST',
      body: JSON.stringify({ toolName, arguments: args ?? {} }),
    }),

  // Pinned Side-Ask Margin Notes (侧边提问原文常驻批注)
  listSideAskNotes: (taskId: string) =>
    apiFetch<{ notes: SideAskNoteRecord[] }>(
      `/api/tasks/${encodeURIComponent(taskId)}/side-ask-notes`,
    ),
  saveSideAskNote: (input: SaveSideAskNoteInput) =>
    apiFetch<{ note: SideAskNoteRecord }>(
      `/api/tasks/${encodeURIComponent(input.taskId)}/side-ask-notes`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ),
  deleteSideAskNote: (noteId: string) =>
    apiFetch<{ ok: boolean }>(`/api/side-ask-notes/${encodeURIComponent(noteId)}`, {
      method: 'DELETE',
    }),
};

export function subscribeEvents(
  onEvent: (ev: NormalizedEvent) => void,
  onStatus?: (connected: boolean) => void,
  onResearch?: (ev: ResearchUpdatedEvent) => void,
  onComputeWatch?: (ev: ComputeWatchUpdatedEvent) => void,
  onMiracle?: (ev: MiracleUpdatedEvent) => void,
  onGoalUpdated?: (ev: GoalUpdatedEvent) => void,
): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const connect = async () => {
    if (closed) return;
    const base = await getDaemonUrl();
    if (closed) return;
    const wsUrl = base.replace(/^http/, 'ws') + '/ws';
    try {
      const socket = new WebSocket(wsUrl);
      ws = socket;
      socket.onopen = () => {
        if (closed) {
          socket.close();
          return;
        }
        onStatus?.(true);
      };
      socket.onmessage = (msg) => {
        if (closed) return;
        try {
          const parsed = JSON.parse(String(msg.data)) as
            | NormalizedEvent
            | ResearchUpdatedEvent
            | ComputeWatchUpdatedEvent
            | MiracleUpdatedEvent
            | GoalUpdatedEvent;
          // Non-run broadcasts stay out of the run event stream.
          if (parsed.type === 'research.updated') {
            onResearch?.(parsed);
            return;
          }
          if (parsed.type === 'compute.watch.updated') {
            onComputeWatch?.(parsed);
            return;
          }
          if (parsed.type === 'miracle.updated') {
            onMiracle?.(parsed);
            return;
          }
          if (parsed.type === 'goal.updated') {
            onGoalUpdated?.(parsed);
            return;
          }
          onEvent(parsed);
        } catch {
          // ignore malformed messages
        }
      };
      socket.onclose = (ev) => {
        if (ws === socket) ws = null;
        onStatus?.(false);
        if (ev.code === 4401) {
          notifyRemoteUnauthorized();
          return;
        }
        if (!closed) {
          retryTimer = setTimeout(() => void connect(), 2000);
        }
      };
      socket.onerror = () => socket.close();
    } catch {
      onStatus?.(false);
      if (!closed) {
        retryTimer = setTimeout(() => void connect(), 2000);
      }
    }
  };

  void connect();

  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    ws?.close();
  };
}
