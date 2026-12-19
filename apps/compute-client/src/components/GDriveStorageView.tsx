import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Folder,
  HardDrive,
  Laptop,
  Loader2,
  LogOut,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Upload,
  Wifi,
  XCircle,
} from 'lucide-react';
import {
  COLAB_COMPUTE_NODE_ID,
  type ComputeNode,
  type ComputeNodeMetrics,
  type GDriveAuthState,
  type GDriveStorageConfig,
  type NasAutoSyncMode,
  type NasEntry,
  type NasTestResult,
  type NasTransferResult,
  type SharedStorageSelector,
} from '@theteam/shared';
import { computeApi, openExternalUrl, pickLocalFolder } from '../api';

interface GDriveStorageViewProps {
  nodes: ComputeNode[];
  metricsByNode: Record<string, ComputeNodeMetrics>;
  defaultWorkspaceDir?: string;
  nasConfigured?: boolean;
  onConfigChange?: (cfg: GDriveStorageConfig) => void;
}

type DriveViewTab = 'config' | 'browse';

function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export const GDriveStorageView: React.FC<GDriveStorageViewProps> = ({
  nodes,
  metricsByNode,
  defaultWorkspaceDir,
  nasConfigured,
  onConfigChange,
}) => {
  const [tab, setTab] = useState<DriveViewTab>('config');
  const [config, setConfig] = useState<GDriveStorageConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [name, setName] = useState('Google Drive 中转');
  const [rootFolderName, setRootFolderName] = useState('TheTeamTransfer');
  const [defaultMemberSlug, setDefaultMemberSlug] = useState('');
  const [largeFileThresholdMb, setLargeFileThresholdMb] = useState(5);
  const [autoSyncMode, setAutoSyncMode] = useState<NasAutoSyncMode>('off');
  const [nodeSyncModes, setNodeSyncModes] = useState<Record<string, NasAutoSyncMode>>({});
  const [nodePreferredStorage, setNodePreferredStorage] = useState<Record<string, SharedStorageSelector>>({});
  const [proxyUrl, setProxyUrl] = useState('');
  const [nodeProxyUrls, setNodeProxyUrls] = useState<Record<string, string>>({});
  const [showAdvancedOAuth, setShowAdvancedOAuth] = useState(false);
  const [customClientId, setCustomClientId] = useState('');
  const [customClientSecret, setCustomClientSecret] = useState('');

  const [authState, setAuthState] = useState<GDriveAuthState>({ status: 'idle' });
  const [authBusy, setAuthBusy] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const pollRef = useRef<number | null>(null);

  const [testingNodeId, setTestingNodeId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, NasTestResult>>({});

  const [browsePath, setBrowsePath] = useState('/');
  const [entries, setEntries] = useState<NasEntry[]>([]);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [manifest, setManifest] = useState<Record<string, unknown> | null>(null);
  const [pullTargetNode, setPullTargetNode] = useState<string>('local');
  const [transferBusy, setTransferBusy] = useState<string | null>(null);
  const [transferResult, setTransferResult] = useState<NasTransferResult | null>(null);
  const [transferErr, setTransferErr] = useState<string | null>(null);

  const hydrate = useCallback((cfg: GDriveStorageConfig) => {
    setConfig(cfg);
    setEnabled(cfg.enabled);
    setName(cfg.name || 'Google Drive 中转');
    setRootFolderName(cfg.rootFolderName || 'TheTeamTransfer');
    setDefaultMemberSlug(cfg.defaultMemberSlug || '');
    setLargeFileThresholdMb(cfg.largeFileThresholdMb ?? 5);
    setAutoSyncMode(cfg.autoSyncMode || 'off');
    setNodeSyncModes(cfg.nodeSyncModes || {});
    setNodePreferredStorage(cfg.nodePreferredStorage || {});
    setProxyUrl(cfg.proxyUrl || '');
    setNodeProxyUrls(cfg.nodeProxyUrls || {});
    setCustomClientId(cfg.customClientId || '');
  }, []);

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [{ config: cfg }, { auth }] = await Promise.all([
        computeApi.getGDriveConfig(),
        computeApi.getGDriveAuthStatus().catch(() => ({ auth: { status: 'idle' as const } })),
      ]);
      hydrate(cfg);
      setAuthState(auth);
      onConfigChange?.(cfg);
    } catch (err) {
      setSaveNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  }, [hydrate, onConfigChange]);

  useEffect(() => {
    void refresh();
    return () => stopPolling();
  }, [refresh, stopPolling]);

  const startPolling = useCallback(() => {
    stopPolling();
    pollRef.current = window.setInterval(async () => {
      try {
        const { auth } = await computeApi.getGDriveAuthStatus();
        setAuthState(auth);
        if (auth.config) {
          hydrate(auth.config);
          onConfigChange?.(auth.config);
        }
        if (auth.status === 'completed' || auth.status === 'error' || auth.status === 'idle') {
          stopPolling();
          setAuthBusy(false);
          if (auth.status === 'completed') {
            setSaveNotice({ ok: true, text: auth.message || 'Google Drive 授权成功！' });
          }
        }
      } catch {
        // ignore
      }
    }, 1200);
  }, [hydrate, onConfigChange, stopPolling]);

  const handleStartAuth = async () => {
    setAuthBusy(true);
    setSaveNotice(null);
    const hasCustom = Boolean((customClientId.trim() || config?.customClientId) && (customClientSecret.trim() || config?.hasCustomClientSecret));
    setAuthState({
      status: hasCustom ? 'waiting_browser' : 'installing_rclone',
      message: hasCustom
        ? '正在启动专属 OAuth 本地回调服务...'
        : '正在准备授权环境（首次将自动下载 rclone ~20 MB）...',
    });
    startPolling();
    try {
      const { auth } = await computeApi.startGDriveAuth({
        customClientId: customClientId.trim() || undefined,
        customClientSecret: customClientSecret.trim() || undefined,
      });
      if (auth.authUrl) {
        void openExternalUrl(auth.authUrl);
      }
      if (!auth.ok && auth.status === 'error') {
        stopPolling();
        setAuthBusy(false);
        setAuthState({ status: 'error', error: auth.error || auth.message });
      }
    } catch (err) {
      stopPolling();
      setAuthBusy(false);
      setAuthState({ status: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleCancelAuth = async () => {
    stopPolling();
    setAuthBusy(false);
    try {
      const { auth } = await computeApi.cancelGDriveAuth();
      setAuthState(auth);
    } catch {
      setAuthState({ status: 'idle' });
    }
  };

  const handleDisconnect = async () => {
    setSaveNotice(null);
    try {
      const { config: next } = await computeApi.disconnectGDrive();
      hydrate(next);
      onConfigChange?.(next);
      setAuthState({ status: 'idle' });
      setSaveNotice({ ok: true, text: '已断开 Google Drive 账号并清除本地加密令牌。' });
    } catch (err) {
      setSaveNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveNotice(null);
    try {
      const { config: saved } = await computeApi.saveGDriveConfig({
        enabled,
        name: name.trim() || 'Google Drive 中转',
        rootFolderName: rootFolderName.trim() || 'TheTeamTransfer',
        defaultMemberSlug: defaultMemberSlug.trim(),
        largeFileThresholdMb: Math.max(0, Number(largeFileThresholdMb) || 0),
        autoSyncMode,
        nodeSyncModes,
        nodePreferredStorage,
        proxyUrl: proxyUrl.trim(),
        nodeProxyUrls,
        ...(customClientId.trim() ? { customClientId: customClientId.trim() } : { customClientId: '' }),
        ...(customClientSecret.trim() ? { customClientSecret: customClientSecret.trim() } : {}),
      });
      setCustomClientSecret('');
      hydrate(saved);
      onConfigChange?.(saved);
      setSaveNotice({ ok: true, text: 'Google Drive 中转配置已加密保存（与奇迹小组共享同一加密配置库）' });
    } catch (err) {
      setSaveNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  const handleNodePrefChange = async (nodeId: string, pref: SharedStorageSelector) => {
    const next = { ...nodePreferredStorage, [nodeId]: pref };
    setNodePreferredStorage(next);
    try {
      const { config: saved } = await computeApi.saveGDriveConfig({ nodePreferredStorage: next });
      hydrate(saved);
      onConfigChange?.(saved);
    } catch {
      // ignore
    }
  };

  const handleTestNode = async (nodeId: string) => {
    setTestingNodeId(nodeId);
    try {
      const { result } = await computeApi.testGDriveConnection(nodeId);
      setTestResults((prev) => ({ ...prev, [nodeId]: result }));
      if (result.ok) {
        setAuthState((prev) => (prev.status === 'error' ? { status: 'idle' } : prev));
      }
      const { config: refreshed } = await computeApi.getGDriveConfig();
      hydrate(refreshed);
      onConfigChange?.(refreshed);
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [nodeId]: {
          ok: false,
          nodeId,
          nodeName: nodeId === 'local' ? '本机设备' : nodes.find((n) => n.id === nodeId)?.name || nodeId,
          detail: err instanceof Error ? err.message : String(err),
          checkedAt: new Date().toISOString(),
        },
      }));
    } finally {
      setTestingNodeId(null);
    }
  };

  const loadBrowse = useCallback(async (dirPath: string) => {
    setBrowseLoading(true);
    setBrowseError(null);
    setManifest(null);
    try {
      const res = await computeApi.listGDriveEntries(dirPath);
      setBrowsePath(res.path);
      setEntries(res.entries);
      if (res.entries.some((e) => !e.isDir && e.name === 'manifest.json')) {
        const mRes = await computeApi.readGDriveManifest(res.path).catch(() => ({ manifest: null }));
        setManifest(mRes.manifest);
      }
    } catch (err) {
      setBrowseError(err instanceof Error ? err.message : String(err));
      setEntries([]);
    } finally {
      setBrowseLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'browse' && config?.authenticated) {
      void loadBrowse(browsePath);
    }
  }, [tab, config?.authenticated, browsePath, loadBrowse]);

  const handlePull = async (entry: NasEntry) => {
    setTransferBusy(entry.path);
    setTransferResult(null);
    setTransferErr(null);
    try {
      const destDir =
        pullTargetNode === 'local' && defaultWorkspaceDir
          ? `${defaultWorkspaceDir.replace(/[\\/]+$/, '')}\\gdrive_downloads`
          : undefined;
      const { result } = await computeApi.pullFromGDrive({
        remotePath: entry.path,
        nodeId: pullTargetNode,
        destDir,
      });
      setTransferResult(result);
      if (!result.ok) setTransferErr(result.error || '拉取失败');
    } catch (err) {
      setTransferErr(err instanceof Error ? err.message : String(err));
    } finally {
      setTransferBusy(null);
    }
  };

  const handleUploadInbox = async () => {
    const picked = await pickLocalFolder();
    if (!picked) return;
    const baseName = picked.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'dataset';
    const safeSlug = baseName.replace(/[^\w\u4e00-\u9fff.-]+/g, '-').slice(0, 40) || 'dataset';
    setTransferBusy('__upload__');
    setTransferResult(null);
    setTransferErr(null);
    try {
      const { result } = await computeApi.pushToGDrive({
        nodeId: 'local',
        localDir: picked,
        remoteDir: `/_inbox/${safeSlug}`,
        label: safeSlug,
        minFileSizeMb: 0,
      });
      setTransferResult(result);
      if (!result.ok) setTransferErr(result.error || '上传失败');
      else void loadBrowse('/_inbox');
    } catch (err) {
      setTransferErr(err instanceof Error ? err.message : String(err));
    } finally {
      setTransferBusy(null);
    }
  };

  if (loading && !config) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-xs text-[var(--tm-text-muted)]">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>正在读取 Google Drive 中转配置...</span>
      </div>
    );
  }

  const freeBytes =
    config?.storageTotalBytes !== undefined && config.storageUsedBytes !== undefined
      ? Math.max(0, config.storageTotalBytes - config.storageUsedBytes)
      : undefined;
  const routeTargets = [
    { id: 'local', label: '本机设备', subtitle: '当前电脑本地目录', isOnline: true, isLocal: true, isColab: false },
    ...nodes.map((n) => ({
      id: n.id,
      label: n.name,
      subtitle: n.directHost ? `${n.directHost}:${n.agentPort}` : 'VPS 加密中继',
      isOnline: metricsByNode[n.id]?.online,
      isLocal: false,
      isColab: false,
    })),
    { id: COLAB_COMPUTE_NODE_ID, label: 'Google Colab 云端 GPU', subtitle: 'Google 机房直连 Drive', isOnline: true, isLocal: false, isColab: true },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Cloud className="h-5 w-5 text-emerald-500" />
            <h1 className="text-lg font-semibold text-[var(--tm-text)]">Google Drive 中转</h1>
            <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
              {config?.authenticated ? (enabled ? '已启用' : '已授权') : '未连接'}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-[var(--tm-text-muted)]">
            供校外私人算力机与 Google Colab 跨网共享大文件；与实验室 NAS 共用 /_inbox、/projects、/_staging 规范。
          </p>
        </div>

        <div className="flex items-center gap-2">
          {config?.webUrl && (
            <button
              type="button"
              onClick={() => void openExternalUrl(config.webUrl!)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2.5 py-1.5 text-xs text-[var(--tm-text)] hover:bg-[var(--tm-hover)]"
            >
              <ExternalLink className="h-3.5 w-3.5 text-emerald-500" />
              <span>打开 Drive 目录</span>
            </button>
          )}
          <div className="inline-flex rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setTab('config')}
              className={`rounded px-2.5 py-1 font-medium ${
                tab === 'config' ? 'bg-[var(--tm-accent)] text-white' : 'text-[var(--tm-text-muted)]'
              }`}
            >
              授权与路由
            </button>
            <button
              type="button"
              disabled={!config?.authenticated}
              onClick={() => setTab('browse')}
              className={`rounded px-2.5 py-1 font-medium disabled:opacity-40 ${
                tab === 'browse' ? 'bg-[var(--tm-accent)] text-white' : 'text-[var(--tm-text-muted)]'
              }`}
            >
              云端目录
            </button>
          </div>
        </div>
      </div>

      {tab === 'config' ? (
        <div className="space-y-4">
          <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-sm font-medium text-[var(--tm-text)]">
                  {config?.authenticated ? config.accountEmail || '已连接 Google Drive' : '连接个人 Google Drive 账号'}
                </div>
                <div className="text-xs text-[var(--tm-text-muted)]">
                  {config?.authenticated
                    ? `隔离根目录：/${config.rootFolderName}${freeBytes !== undefined ? ` · 剩余 ${formatBytes(freeBytes)}` : ''}`
                    : '首次授权自动下载绿色单文件 rclone (~20 MB) 完成永久 OAuth 登录，不会 7 天过期。'}
                </div>
              </div>
              <div className="flex items-center gap-2">
                {config?.authenticated ? (
                  <>
                    <label className="inline-flex items-center gap-1.5 text-xs text-[var(--tm-text)]">
                      <input
                        type="checkbox"
                        checked={enabled}
                        onChange={(e) => setEnabled(e.target.checked)}
                        className="h-3.5 w-3.5 accent-emerald-500"
                      />
                      <span>启用中转</span>
                    </label>
                    <button
                      type="button"
                      disabled={authBusy}
                      onClick={() => void handleStartAuth()}
                      className="rounded-md border border-[var(--tm-border-strong)] px-2.5 py-1.5 text-xs text-[var(--tm-text)] hover:bg-[var(--tm-hover)]"
                    >
                      重新授权
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDisconnect()}
                      className="inline-flex items-center gap-1 rounded-md border border-rose-500/40 px-2.5 py-1.5 text-xs text-rose-600 dark:text-rose-400"
                    >
                      <LogOut className="h-3.5 w-3.5" />
                      <span>断开</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={authBusy}
                    onClick={() => void handleStartAuth()}
                    className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    {authBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                    <span>{authBusy ? '授权中...' : '一键授权 Google Drive'}</span>
                  </button>
                )}
              </div>
            </div>

            {(authState.status === 'installing_rclone' || authState.status === 'waiting_browser') && (
              <div className="rounded-md border border-sky-500/40 bg-sky-500/10 p-3 text-xs space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>{authState.message}</span>
                  </div>
                  <button type="button" onClick={() => void handleCancelAuth()} className="underline">
                    取消
                  </button>
                </div>
                {authState.authUrl && (
                  <div className="flex items-center gap-2">
                    <input
                      readOnly
                      value={authState.authUrl}
                      className="min-w-0 flex-1 rounded border border-[var(--tm-border-strong)] bg-[var(--tm-bg)] px-2 py-1 font-mono text-[11px]"
                    />
                    <button
                      type="button"
                      onClick={() => void openExternalUrl(authState.authUrl!)}
                      className="rounded bg-[var(--tm-accent)] px-2.5 py-1 text-white"
                    >
                      打开浏览器
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(authState.authUrl!);
                        setCopiedUrl(true);
                        setTimeout(() => setCopiedUrl(false), 1500);
                      }}
                      className="rounded border border-[var(--tm-border-strong)] px-2 py-1"
                    >
                      {copiedUrl ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                )}
              </div>
            )}

            {authState.status === 'error' && authState.error && (
              <div className="flex items-start gap-1.5 rounded-md bg-rose-500/10 p-2.5 text-xs text-rose-600 dark:text-rose-400">
                <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{authState.error}</span>
              </div>
            )}
          </div>

          {/* Node Routing */}
          <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-2.5">
            <div className="text-sm font-medium text-[var(--tm-text)]">节点中转通道选择 &amp; 测速</div>
            {routeTargets.map((t) => {
              const pref = nodePreferredStorage[t.id] ?? 'auto';
              const tr = testResults[t.id];
              return (
                <div
                  key={t.id}
                  className="rounded-md border border-[var(--tm-border)] bg-[var(--tm-bg)]/50 p-2.5 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {t.isLocal ? (
                        <Laptop className="h-4 w-4 text-[var(--tm-accent)]" />
                      ) : t.isColab ? (
                        <Cloud className="h-4 w-4 text-amber-500" />
                      ) : (
                        <Server className="h-4 w-4 text-sky-500" />
                      )}
                      <div>
                        <div className="text-xs font-medium text-[var(--tm-text)]">{t.label}</div>
                        <div className="font-mono text-[10.5px] text-[var(--tm-text-muted)]">{t.subtitle}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <select
                        value={pref}
                        onChange={(e) => void handleNodePrefChange(t.id, e.target.value as SharedStorageSelector)}
                        className="rounded border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2 py-1 text-xs text-[var(--tm-text)]"
                      >
                        <option value="auto">中转：自动推荐</option>
                        {nasConfigured && <option value="nas">优先：实验室 NAS</option>}
                        <option value="gdrive">优先：Google Drive</option>
                      </select>
                      {!t.isColab && (
                        <button
                          type="button"
                          disabled={!config?.authenticated || testingNodeId === t.id || (!t.isLocal && !t.isOnline)}
                          onClick={() => void handleTestNode(t.id)}
                          className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-xs text-emerald-700 dark:text-emerald-300 disabled:opacity-40"
                        >
                          {testingNodeId === t.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Wifi className="h-3 w-3" />}
                          <span>测速</span>
                        </button>
                      )}
                    </div>
                  </div>
                  {!t.isLocal && !t.isColab && (
                    <div className="flex items-center gap-2 text-[11px]">
                      <span className="shrink-0 text-[var(--tm-text-muted)]">节点代理(选填):</span>
                      <input
                        value={nodeProxyUrls[t.id] ?? ''}
                        onChange={(e) => setNodeProxyUrls((p) => ({ ...p, [t.id]: e.target.value }))}
                        placeholder="留空自动读取该机 Windows 系统代理"
                        className="min-w-0 flex-1 rounded border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2 py-1 font-mono text-[11px] text-[var(--tm-text)]"
                      />
                    </div>
                  )}
                  {tr && (
                    <div
                      className={`flex items-start gap-1.5 rounded px-2 py-1 text-[11px] ${
                        tr.ok ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
                      }`}
                    >
                      {tr.ok ? <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0" /> : <XCircle className="mt-0.5 h-3 w-3 shrink-0" />}
                      <span>{tr.detail}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* General Settings */}
          <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block text-xs">
                <span className="mb-1 block text-[var(--tm-text-muted)]">隔离文件夹名</span>
                <input
                  value={rootFolderName}
                  onChange={(e) => setRootFolderName(e.target.value)}
                  className="w-full rounded border border-[var(--tm-border-strong)] bg-[var(--tm-bg)] px-2.5 py-1.5 font-mono text-xs text-[var(--tm-text)]"
                />
              </label>
              <label className="block text-xs">
                <span className="mb-1 block text-[var(--tm-text-muted)]">成员目录名</span>
                <input
                  value={defaultMemberSlug}
                  onChange={(e) => setDefaultMemberSlug(e.target.value)}
                  placeholder="留空自动使用系统用户名"
                  className="w-full rounded border border-[var(--tm-border-strong)] bg-[var(--tm-bg)] px-2.5 py-1.5 font-mono text-xs text-[var(--tm-text)]"
                />
              </label>
              <label className="block text-xs sm:col-span-2">
                <span className="mb-1 block text-[var(--tm-text-muted)]">本机代理覆盖（留空自动继承 Windows 系统代理）</span>
                <input
                  value={proxyUrl}
                  onChange={(e) => setProxyUrl(e.target.value)}
                  placeholder="例如 http://127.0.0.1:7897"
                  className="w-full rounded border border-[var(--tm-border-strong)] bg-[var(--tm-bg)] px-2.5 py-1.5 font-mono text-xs text-[var(--tm-text)]"
                />
              </label>
            </div>
            <button
              type="button"
              onClick={() => setShowAdvancedOAuth((v) => !v)}
              className="inline-flex items-center gap-1 text-xs text-[var(--tm-text-muted)]"
            >
              {showAdvancedOAuth ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              <span>高级：自定义 Google Cloud OAuth Client ID（推荐：免 rclone 原生登录，独享配额）</span>
            </button>
            {showAdvancedOAuth && (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  value={customClientId}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (raw.trim().startsWith('{')) {
                      try {
                        const parsed = JSON.parse(raw) as {
                          installed?: { client_id?: string; client_secret?: string };
                          web?: { client_id?: string; client_secret?: string };
                          client_id?: string;
                          client_secret?: string;
                        };
                        const obj = parsed.installed || parsed.web || parsed;
                        if (obj.client_id) {
                          setCustomClientId(obj.client_id.trim());
                          if (obj.client_secret) setCustomClientSecret(obj.client_secret.trim());
                          return;
                        }
                      } catch {
                        // fall through
                      }
                    }
                    setCustomClientId(raw);
                  }}
                  placeholder="Client ID（或直接粘贴 client_secret JSON）"
                  className="rounded border border-[var(--tm-border-strong)] bg-[var(--tm-bg)] px-2.5 py-1.5 font-mono text-xs"
                />
                <input
                  type="password"
                  value={customClientSecret}
                  onChange={(e) => setCustomClientSecret(e.target.value)}
                  placeholder={config?.hasCustomClientSecret ? 'Client Secret（已保存，留空不改）' : 'Client Secret'}
                  className="rounded border border-[var(--tm-border-strong)] bg-[var(--tm-bg)] px-2.5 py-1.5 font-mono text-xs"
                />
              </div>
            )}
            {saveNotice && (
              <div className={`text-xs ${saveNotice.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                {saveNotice.text}
              </div>
            )}
            <div className="flex justify-end">
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 rounded-md bg-[var(--tm-accent)] px-3.5 py-1.5 text-xs font-medium text-white disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                <span>保存配置</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-2.5">
            <div className="flex flex-wrap items-center gap-1 text-xs">
              {(['/', '/_inbox', '/projects', '/_staging'] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => setBrowsePath(r)}
                  className={`rounded px-2 py-1 font-mono ${
                    browsePath === r ? 'bg-emerald-500/15 font-semibold text-emerald-600 dark:text-emerald-400' : 'text-[var(--tm-text-muted)]'
                  }`}
                >
                  {r === '/' ? '根目录' : r}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1.5">
              <select
                value={pullTargetNode}
                onChange={(e) => setPullTargetNode(e.target.value)}
                className="rounded border border-[var(--tm-border-strong)] bg-[var(--tm-bg)] px-2 py-1 text-xs text-[var(--tm-text)]"
              >
                <option value="local">拉取到：本机目录</option>
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    拉取到：{n.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={transferBusy !== null}
                onClick={() => void handleUploadInbox()}
                className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white disabled:opacity-45"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>传到 /_inbox</span>
              </button>
              <button
                type="button"
                onClick={() => void loadBrowse(browsePath)}
                className="rounded border border-[var(--tm-border-strong)] p-1.5"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${browseLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {transferResult && (
            <div className={`rounded-md p-2.5 text-xs ${transferResult.ok ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'bg-rose-500/10 text-rose-600 dark:text-rose-400'}`}>
              {transferResult.ok
                ? `传输完成：${transferResult.transferredFiles.length} 个文件（${transferResult.speedMBps} MB/s）`
                : `传输失败：${transferResult.error || transferErr}`}
            </div>
          )}
          {browseError && <div className="text-xs text-rose-600 dark:text-rose-400">{browseError}</div>}
          {manifest && (
            <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-xs">
              <div className="flex items-center gap-1.5 font-medium">
                <HardDrive className="h-3.5 w-3.5" />
                <span>manifest.json · 文件数 {String(manifest.totalFiles ?? '-')}</span>
              </div>
            </div>
          )}
          <div className="divide-y divide-[var(--tm-border)] rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)]">
            {browseLoading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-[var(--tm-text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>加载中...</span>
              </div>
            ) : entries.length === 0 ? (
              <div className="py-8 text-center text-xs text-[var(--tm-text-muted)]">空目录</div>
            ) : (
              entries.map((entry) => (
                <div key={entry.path} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                  <button
                    type="button"
                    onClick={() => entry.isDir && setBrowsePath(entry.path)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left text-[var(--tm-text)]"
                  >
                    {entry.isDir ? (
                      <Folder className="h-4 w-4 shrink-0 text-amber-500" />
                    ) : (
                      <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--tm-text-muted)]" />
                    )}
                    <span className="truncate font-mono">{entry.name}</span>
                  </button>
                  <div className="flex items-center gap-3 text-[11px] text-[var(--tm-text-muted)]">
                    <span className="font-mono">{entry.isDir ? '目录' : formatBytes(entry.size)}</span>
                    {browsePath !== '/' && (
                      <button
                        type="button"
                        disabled={transferBusy !== null}
                        onClick={() => void handlePull(entry)}
                        className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-700 dark:text-emerald-300"
                      >
                        <Download className="h-3 w-3" />
                        <span>拉取</span>
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};
