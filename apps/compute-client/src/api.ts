import type {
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
  GDriveAuthStartResult,
  GDriveAuthState,
  GDriveStorageConfig,
  NasEntry,
  NasPullInput,
  NasPushInput,
  NasStorageConfig,
  NasTestResult,
  NasTransferResult,
  RunComputeJobInput,
  SaveComputeNodeInput,
  SaveGDriveStorageInput,
  SaveNasStorageInput,
} from '@theteam/shared';

declare global {
  interface Window {
    __TAURI__?: {
      core?: {
        invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
      };
    };
  }
}

let cachedBaseUrl: string | null = null;

export async function getBridgeBaseUrl(): Promise<string> {
  if (cachedBaseUrl) return cachedBaseUrl;
  try {
    if (window.__TAURI__?.core?.invoke) {
      const url = await window.__TAURI__.core.invoke<string>('get_compute_daemon_url');
      if (url) {
        cachedBaseUrl = url.replace(/\/+$/, '');
        return cachedBaseUrl;
      }
    }
  } catch {
    // fallback to default loopback port
  }
  cachedBaseUrl = 'http://127.0.0.1:47980';
  return cachedBaseUrl;
}

export async function pickLocalFolder(): Promise<string | null> {
  try {
    if (window.__TAURI__?.core?.invoke) {
      return await window.__TAURI__.core.invoke<string | null>('pick_folder');
    }
  } catch {
    // ignore
  }
  return null;
}

async function apiFetch<T>(urlPath: string, init?: RequestInit): Promise<T> {
  const base = await getBridgeBaseUrl();
  const doRequest = () =>
    fetch(`${base}${urlPath}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });

  let res: Response;
  try {
    res = await doRequest();
  } catch (err) {
    // If the embedded local bridge daemon stopped/restarted, attempt a single auto-revive via Tauri
    if (window.__TAURI__?.core?.invoke) {
      try {
        await window.__TAURI__.core.invoke<string>('ensure_compute_daemon');
        res = await doRequest();
      } catch (retryErr) {
        const detail = retryErr instanceof Error ? retryErr.message : String(retryErr);
        throw new Error(
          `无法连接本机算力桥后台服务（${base}）：${detail}。请重试或重启「奇迹算力桥」，仍异常请检查 %APPDATA%\\theteam-compute\\compute-daemon.log`,
        );
      }
    } else {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`无法连接本机算力桥后台服务（${base}）：${detail}`);
    }
  }
  const text = await res.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 180)}`);
  }
  if (!res.ok) {
    let errMsg = `HTTP ${res.status}`;
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as {
        error?: unknown;
        message?: unknown;
        result?: { message?: unknown; error?: unknown };
      };
      const candidate =
        obj.error ?? obj.result?.message ?? obj.result?.error ?? obj.message;
      if (candidate !== undefined && candidate !== null && String(candidate).trim()) {
        errMsg = String(candidate);
      }
    }
    throw new Error(errMsg);
  }
  return parsed as T;
}

export async function exitComputeApp(): Promise<void> {
  try {
    if (window.__TAURI__?.core?.invoke) {
      await window.__TAURI__.core.invoke('exit_app');
      return;
    }
  } catch {
    // ignore
  }
  window.close();
}

export async function openExternalUrl(url: string): Promise<void> {
  try {
    if (window.__TAURI__?.core?.invoke) {
      await window.__TAURI__.core.invoke('open_external_url', { url });
      return;
    }
  } catch {
    // fallback
  }
  window.open(url, '_blank', 'noopener,noreferrer');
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

export interface ComputeClientHealth {
  ok: boolean;
  app: string;
  version: string;
  port: number;
  bundledAgentVersion: string;
  cliScriptPath: string | null;
  nodeExecPath: string;
}

export interface ComputeClientSettings {
  defaultWorkspaceDir?: string;
  defaultNodeId?: string;
}

export interface AiIntegrationKit {
  bridgeUrl: string;
  mcpUrl: string;
  promptText: string;
  skillMarkdown: string;
  mcpConfigJson: string;
  claudeCodeMcpCommand: string;
}

export const computeApi = {
  health: () => apiFetch<ComputeClientHealth>('/api/health'),
  checkAppUpdate: () => apiFetch<AppUpdateInfo>('/api/app/check-update'),
  startAppUpdate: (downloadUrl: string, assetName: string) =>
    apiFetch<AppUpdateProgress>('/api/app/update/start', {
      method: 'POST',
      body: JSON.stringify({ downloadUrl, assetName }),
    }),
  getAppUpdateStatus: () => apiFetch<AppUpdateProgress>('/api/app/update/status'),
  getSettings: () => apiFetch<{ settings: ComputeClientSettings }>('/api/compute/settings'),
  saveSettings: (patch: Partial<ComputeClientSettings>) =>
    apiFetch<{ settings: ComputeClientSettings }>('/api/compute/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  getAiKit: (opts?: { workspaceDir?: string; nodeId?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.workspaceDir) qs.set('workspaceDir', opts.workspaceDir);
    if (opts?.nodeId) qs.set('nodeId', opts.nodeId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{ kit: AiIntegrationKit }>(`/api/compute/ai-kit${suffix}`);
  },
  getLocalMetrics: () => apiFetch<{ metrics: ComputeNodeMetrics }>('/api/compute/local-metrics'),
  listNodes: () => apiFetch<{ nodes: ComputeNode[] }>('/api/compute/nodes'),
  saveNode: (input: SaveComputeNodeInput) =>
    apiFetch<{ node: ComputeNode }>('/api/compute/nodes', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deleteNode: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/compute/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  importInvite: (inviteCode: string, customName?: string) =>
    apiFetch<{ node: ComputeNode; metrics: ComputeNodeMetrics }>('/api/compute/import-invite', {
      method: 'POST',
      body: JSON.stringify({ inviteCode, customName }),
    }),
  getNodeMetrics: (id: string) =>
    apiFetch<{ metrics: ComputeNodeMetrics }>(`/api/compute/nodes/${encodeURIComponent(id)}/metrics`),
  getDeployBundle: (id: string) =>
    apiFetch<{ bundle: ComputeDeployBundle }>(`/api/compute/nodes/${encodeURIComponent(id)}/deploy-bundle`),
  upgradeAgent: (id: string, force = false) =>
    apiFetch<{ result: ComputeAgentUpgradeResult }>(`/api/compute/nodes/${encodeURIComponent(id)}/upgrade-agent`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  listUsers: (id: string) =>
    apiFetch<{ users: ComputeMemberRecord[] }>(`/api/compute/nodes/${encodeURIComponent(id)}/users`),
  createInvite: (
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
    apiFetch<{ invite: ComputeInviteResult }>(`/api/compute/nodes/${encodeURIComponent(id)}/users/invite`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  revokeUser: (id: string, userId: string) =>
    apiFetch<{ ok: boolean; revokedUserId: string }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/users/${encodeURIComponent(userId)}/revoke`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  listJobs: (id: string) =>
    apiFetch<{ jobs: ComputeJobRecord[] }>(`/api/compute/nodes/${encodeURIComponent(id)}/jobs`),
  runJob: (id: string, input: RunComputeJobInput) =>
    apiFetch<{ job: ComputeJobRecord }>(`/api/compute/nodes/${encodeURIComponent(id)}/jobs/run`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getJobLogs: (id: string, jobId: string, offset = 0) =>
    apiFetch<ComputeJobLogsResult>(
      `/api/compute/nodes/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}/logs?offset=${offset}`,
    ),
  killJob: (id: string, jobId: string) =>
    apiFetch<{ job: ComputeJobRecord }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}/kill`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  deleteJob: (id: string, jobId: string) =>
    apiFetch<{ ok: boolean; deletedJobId: string }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}`,
      { method: 'DELETE' },
    ),
  cleanupJobs: (
    id: string,
    input: {
      statuses?: Array<'failed' | 'killed' | 'completed'>;
      jobIds?: string[];
      ownerScope?: string;
    },
  ) =>
    apiFetch<{ ok: boolean; deletedIds: string[]; deletedCount: number }>(
      `/api/compute/nodes/${encodeURIComponent(id)}/jobs/cleanup`,
      { method: 'POST', body: JSON.stringify(input) },
    ),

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
};
