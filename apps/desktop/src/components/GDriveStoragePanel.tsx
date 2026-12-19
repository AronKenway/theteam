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
  FolderOpen,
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
import { daemonApi, openExternalPath, pickLocalFolder } from '../lib/api';

interface GDriveStoragePanelProps {
  nodes: ComputeNode[];
  metricsByNode: Record<string, ComputeNodeMetrics>;
  activeWorkspaceRoot?: string;
  nasConfigured?: boolean;
  onConfigChange?: (cfg: GDriveStorageConfig) => void;
}

type DriveSubTab = 'config' | 'browse';

function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export const GDriveStoragePanel: React.FC<GDriveStoragePanelProps> = ({
  nodes,
  metricsByNode,
  activeWorkspaceRoot,
  nasConfigured,
  onConfigChange,
}) => {
  const [subTab, setSubTab] = useState<DriveSubTab>('config');
  const [config, setConfig] = useState<GDriveStorageConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // Editable form fields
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

  // OAuth flow state
  const [authState, setAuthState] = useState<GDriveAuthState>({ status: 'idle' });
  const [authBusy, setAuthBusy] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const pollTimerRef = useRef<number | null>(null);

  // Connectivity test results per node
  const [testingNodeId, setTestingNodeId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, NasTestResult>>({});

  // Online Drive directory browser
  const [browsePath, setBrowsePath] = useState('/');
  const [entries, setEntries] = useState<NasEntry[]>([]);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [manifest, setManifest] = useState<Record<string, unknown> | null>(null);
  const [pullTargetNode, setPullTargetNode] = useState<string>('local');
  const [transferBusy, setTransferBusy] = useState<string | null>(null);
  const [transferResult, setTransferResult] = useState<NasTransferResult | null>(null);
  const [transferErr, setTransferErr] = useState<string | null>(null);

  const hydrateForm = useCallback((cfg: GDriveStorageConfig) => {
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
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const refreshConfig = useCallback(async () => {
    setLoading(true);
    try {
      const [{ config: cfg }, { auth }] = await Promise.all([
        daemonApi.getGDriveConfig(),
        daemonApi.getGDriveAuthStatus().catch(() => ({ auth: { status: 'idle' as const } })),
      ]);
      hydrateForm(cfg);
      setAuthState(auth);
      onConfigChange?.(cfg);
    } catch (err) {
      setSaveNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  }, [hydrateForm, onConfigChange]);

  useEffect(() => {
    void refreshConfig();
    return () => stopPolling();
  }, [refreshConfig, stopPolling]);

  const startAuthPolling = useCallback(() => {
    stopPolling();
    pollTimerRef.current = window.setInterval(async () => {
      try {
        const { auth } = await daemonApi.getGDriveAuthStatus();
        setAuthState(auth);
        if (auth.config) {
          hydrateForm(auth.config);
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
        // ignore transient poll errors
      }
    }, 1200);
  }, [hydrateForm, onConfigChange, stopPolling]);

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
    startAuthPolling();
    try {
      const { auth } = await daemonApi.startGDriveAuth({
        customClientId: customClientId.trim() || undefined,
        customClientSecret: customClientSecret.trim() || undefined,
      });
      if (auth.authUrl) {
        void openExternalPath(auth.authUrl);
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
      const { auth } = await daemonApi.cancelGDriveAuth();
      setAuthState(auth);
    } catch {
      setAuthState({ status: 'idle' });
    }
  };

  const handleDisconnect = async () => {
    setSaveNotice(null);
    try {
      const { config: next } = await daemonApi.disconnectGDrive();
      hydrateForm(next);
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
      const { config: saved } = await daemonApi.saveGDriveConfig({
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
      hydrateForm(saved);
      onConfigChange?.(saved);
      setSaveNotice({ ok: true, text: 'Google Drive 中转配置与节点路由已加密保存。' });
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
      const { config: saved } = await daemonApi.saveGDriveConfig({ nodePreferredStorage: next });
      hydrateForm(saved);
      onConfigChange?.(saved);
    } catch {
      // keep optimistic
    }
  };

  const handleNodeSyncChange = async (nodeId: string, mode: NasAutoSyncMode) => {
    const next = { ...nodeSyncModes, [nodeId]: mode };
    setNodeSyncModes(next);
    try {
      const { config: saved } = await daemonApi.saveGDriveConfig({ nodeSyncModes: next });
      hydrateForm(saved);
      onConfigChange?.(saved);
    } catch {
      // keep optimistic
    }
  };

  const handleTestNode = async (nodeId: string) => {
    setTestingNodeId(nodeId);
    try {
      const { result } = await daemonApi.testGDriveConnection(nodeId);
      setTestResults((prev) => ({ ...prev, [nodeId]: result }));
      if (result.ok) {
        setAuthState((prev) => (prev.status === 'error' ? { status: 'idle' } : prev));
      }
      const { config: refreshed } = await daemonApi.getGDriveConfig();
      hydrateForm(refreshed);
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

  const loadBrowsePath = useCallback(async (dirPath: string) => {
    setBrowseLoading(true);
    setBrowseError(null);
    setManifest(null);
    try {
      const res = await daemonApi.listGDriveEntries(dirPath);
      setBrowsePath(res.path);
      setEntries(res.entries);
      if (res.entries.some((e) => !e.isDir && e.name === 'manifest.json')) {
        const mRes = await daemonApi.readGDriveManifest(res.path).catch(() => ({ manifest: null }));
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
    if (subTab === 'browse' && config?.authenticated) {
      void loadBrowsePath(browsePath);
    }
  }, [subTab, config?.authenticated, browsePath, loadBrowsePath]);

  const handlePullEntry = async (entry: NasEntry) => {
    setTransferBusy(entry.path);
    setTransferResult(null);
    setTransferErr(null);
    try {
      const destDir =
        pullTargetNode === 'local' && activeWorkspaceRoot
          ? `${activeWorkspaceRoot.replace(/[\\/]+$/, '')}\\gdrive_downloads`
          : undefined;
      const { result } = await daemonApi.pullFromGDrive({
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

  const handlePushLocalFolderToInbox = async () => {
    const picked = await pickLocalFolder();
    if (!picked) return;
    const baseName = picked.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'dataset';
    const safeSlug = baseName.replace(/[^\w\u4e00-\u9fff.-]+/g, '-').slice(0, 40) || 'dataset';
    setTransferBusy('__upload__');
    setTransferResult(null);
    setTransferErr(null);
    try {
      const { result } = await daemonApi.pushToGDrive({
        nodeId: 'local',
        localDir: picked,
        remoteDir: `/_inbox/${safeSlug}`,
        label: safeSlug,
        minFileSizeMb: 0,
      });
      setTransferResult(result);
      if (!result.ok) {
        setTransferErr(result.error || '上传失败');
      } else {
        void loadBrowsePath('/_inbox');
      }
    } catch (err) {
      setTransferErr(err instanceof Error ? err.message : String(err));
    } finally {
      setTransferBusy(null);
    }
  };

  if (loading && !config) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>正在读取 Google Drive 中转配置...</span>
      </div>
    );
  }

  const breadcrumbs = browsePath === '/' ? [] : browsePath.split('/').filter(Boolean);
  const usedPct =
    config?.storageTotalBytes && config.storageUsedBytes !== undefined
      ? Math.min(100, Math.round((config.storageUsedBytes / Math.max(1, config.storageTotalBytes)) * 100))
      : null;
  const freeBytes =
    config?.storageTotalBytes !== undefined && config.storageUsedBytes !== undefined
      ? Math.max(0, config.storageTotalBytes - config.storageUsedBytes)
      : undefined;

  const routeTargets: Array<{ id: string; label: string; subtitle: string; isOnline?: boolean; isLocal?: boolean; isColab?: boolean }> = [
    { id: 'local', label: '本机设备', subtitle: '当前电脑本地工作区', isOnline: true, isLocal: true },
    ...nodes.map((n) => ({
      id: n.id,
      label: n.name,
      subtitle: n.directHost ? `${n.directHost}:${n.agentPort}` : n.connectionMode === 'vps-relay' ? 'VPS 加密中继' : '远程节点',
      isOnline: metricsByNode[n.id]?.online,
    })),
    { id: COLAB_COMPUTE_NODE_ID, label: 'Google Colab 云端 GPU', subtitle: 'Google 机房直连 Drive（百 MB/s）', isOnline: true, isColab: true },
  ];

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Cloud className="h-4 w-4 text-emerald-400" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">Google Drive 云端共享中转</h3>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                config?.authenticated && enabled
                  ? 'bg-emerald-500/15 text-emerald-400'
                  : config?.authenticated
                    ? 'bg-sky-500/15 text-sky-300'
                    : 'bg-zinc-500/15 text-[var(--text-muted)]'
              }`}
            >
              {config?.authenticated ? (enabled ? '已启用' : '已授权 · 未启用') : '未连接'}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            专为校外私人算力机（如 5070）与 Google Colab 打造的跨网中转盘；严格隔离在专属文件夹{' '}
            <code className="font-mono text-[var(--text-secondary)]">/{rootFolderName}</code> 内，远程机零登录、不落盘永久密钥。
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          {config?.webUrl && (
            <button
              type="button"
              onClick={() => void openExternalPath(config.webUrl!)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
              title="在浏览器中打开 Google Drive 专属目录"
            >
              <ExternalLink className="h-3.5 w-3.5 text-emerald-400" />
              <span>打开 Drive 目录</span>
            </button>
          )}
          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setSubTab('config')}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                subTab === 'config'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              授权与节点路由
            </button>
            <button
              type="button"
              onClick={() => setSubTab('browse')}
              disabled={!config?.authenticated}
              className={`rounded-md px-2.5 py-1 font-medium transition disabled:opacity-40 ${
                subTab === 'browse'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              云端目录浏览
            </button>
          </div>
        </div>
      </div>

      {subTab === 'config' ? (
        <div className="space-y-4">
          {/* Account & OAuth Card */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
                  <Cloud className="h-4 w-4" />
                </div>
                <div>
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    {config?.authenticated
                      ? `${config.accountEmail || '已连接 Google 账号'}${config.accountName ? ` (${config.accountName})` : ''}`
                      : '连接个人 Google Drive 账号'}
                  </div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">
                    {config?.authenticated
                      ? `专属目录：/${config.rootFolderName}${freeBytes !== undefined ? ` · 剩余空间 ${formatBytes(freeBytes)} / ${formatBytes(config.storageTotalBytes)}` : ''}`
                      : '首次点击将自动下载绿色单文件 rclone (~20 MB) 完成永久 OAuth 登录，不会 7 天过期'}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {config?.authenticated ? (
                  <>
                    <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2.5 py-1.5 text-xs">
                      <input
                        type="checkbox"
                        checked={enabled}
                        onChange={(e) => setEnabled(e.target.checked)}
                        className="h-3.5 w-3.5 accent-emerald-400"
                      />
                      <span className="text-[var(--text-primary)]">启用中转</span>
                    </label>
                    <button
                      type="button"
                      disabled={authBusy}
                      onClick={() => void handleStartAuth()}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>重新授权</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDisconnect()}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300 hover:bg-rose-500/20"
                    >
                      <LogOut className="h-3 w-3" />
                      <span>断开</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={authBusy}
                    onClick={() => void handleStartAuth()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
                  >
                    {authBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                    <span>{authBusy ? '授权进行中...' : '一键授权 Google Drive'}</span>
                  </button>
                )}
              </div>
            </div>

            {usedPct !== null && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                  <span>Drive 空间使用率</span>
                  <span className="font-mono">
                    已用 {formatBytes(config?.storageUsedBytes)} / {formatBytes(config?.storageTotalBytes)} ({usedPct}%)
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-[#5CC6FC]"
                    style={{ width: `${usedPct}%` }}
                  />
                </div>
              </div>
            )}

            {/* Live OAuth progress / browser link */}
            {(authState.status === 'installing_rclone' || authState.status === 'waiting_browser') && (
              <div className="rounded-lg border border-sky-500/35 bg-sky-500/10 p-3 text-xs space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sky-200">
                    <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                    <span>{authState.message}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCancelAuth()}
                    className="shrink-0 rounded border border-sky-400/30 px-2 py-0.5 text-[11px] text-sky-200 hover:bg-sky-500/20"
                  >
                    取消
                  </button>
                </div>
                {authState.authUrl && (
                  <div className="flex items-center gap-2">
                    <input
                      readOnly
                      value={authState.authUrl}
                      className="min-w-0 flex-1 rounded border border-sky-500/30 bg-[var(--bg-canvas)] px-2 py-1 font-mono text-[10.5px] text-[var(--text-secondary)]"
                    />
                    <button
                      type="button"
                      onClick={() => void openExternalPath(authState.authUrl!)}
                      className="shrink-0 rounded bg-sky-500/25 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/35"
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
                      className="shrink-0 rounded border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)]"
                    >
                      {copiedUrl ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                    </button>
                  </div>
                )}
              </div>
            )}

            {authState.status === 'error' && authState.error && (
              <div className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
                <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{authState.error}</span>
              </div>
            )}
          </div>

          {/* Per-node Routing & Connectivity Matrix */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  各节点中转通道选择 &amp; 连通测速
                </div>
                <div className="text-[10.5px] text-[var(--text-muted)]">
                  校内算力机推荐走 <strong className="text-[#5CC6FC]">实验室 NAS</strong>，校外内网机（如私人 5070）和 Colab 推荐走{' '}
                  <strong className="text-emerald-400">Google Drive</strong>；AI 工具按此处默认路由自动选择。
                </div>
              </div>
            </div>

            <div className="space-y-2">
              {routeTargets.map((target) => {
                const pref = nodePreferredStorage[target.id] ?? 'auto';
                const syncMode = nodeSyncModes[target.id] ?? autoSyncMode;
                const tr = testResults[target.id];
                const isTesting = testingNodeId === target.id;
                return (
                  <div
                    key={target.id}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 p-2.5 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        {target.isLocal ? (
                          <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        ) : target.isColab ? (
                          <Cloud className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                        ) : (
                          <Server className="h-3.5 w-3.5 shrink-0 text-[#5CC6FC]" />
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-[var(--text-primary)]">{target.label}</div>
                          <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">{target.subtitle}</div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {/* Preferred storage relay */}
                        <select
                          value={pref}
                          onChange={(e) => void handleNodePrefChange(target.id, e.target.value as SharedStorageSelector)}
                          title="此节点默认共享存储中转方式"
                          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none focus:border-emerald-400"
                        >
                          <option value="auto">中转：自动推荐</option>
                          {nasConfigured && <option value="nas">优先：实验室 NAS</option>}
                          <option value="gdrive">优先：Google Drive</option>
                        </select>

                        {/* Auto-sync policy for Drive */}
                        {!target.isColab && (
                          <select
                            value={syncMode}
                            onChange={(e) => void handleNodeSyncChange(target.id, e.target.value as NasAutoSyncMode)}
                            title="任务完成后自动归档到 Google Drive"
                            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-[11px] text-[var(--text-secondary)] outline-none"
                          >
                            <option value="off">自动归档：关</option>
                            <option value="large-only">仅大文件(&ge;{largeFileThresholdMb}MB)</option>
                            <option value="all">全部自动归档</option>
                          </select>
                        )}

                        {!target.isColab && (
                          <button
                            type="button"
                            disabled={!config?.authenticated || isTesting || (!target.isLocal && !target.isOnline)}
                            onClick={() => void handleTestNode(target.id)}
                            className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/12 px-2 py-1 text-[11px] font-medium text-emerald-300 transition hover:bg-emerald-500/20 disabled:opacity-40"
                          >
                            {isTesting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Wifi className="h-3 w-3" />}
                            <span>测速</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Optional per-remote-node proxy override */}
                    {!target.isLocal && !target.isColab && (
                      <div className="flex items-center gap-2 text-[10.5px]">
                        <span className="shrink-0 text-[var(--text-muted)]">节点代理（选填）:</span>
                        <input
                          value={nodeProxyUrls[target.id] ?? ''}
                          onChange={(e) =>
                            setNodeProxyUrls((prev) => ({
                              ...prev,
                              [target.id]: e.target.value,
                            }))
                          }
                          placeholder="留空自动读取该机 Windows 系统代理，例如 http://127.0.0.1:7897"
                          className="min-w-0 flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[10.5px] text-[var(--text-primary)] outline-none focus:border-emerald-400"
                        />
                      </div>
                    )}

                    {tr && (
                      <div
                        className={`flex items-start gap-1.5 rounded-md px-2 py-1.5 text-[10.5px] ${
                          tr.ok ? 'bg-emerald-500/10 text-emerald-300' : 'bg-rose-500/10 text-rose-300'
                        }`}
                      >
                        {tr.ok ? (
                          <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0" />
                        ) : (
                          <XCircle className="mt-0.5 h-3 w-3 shrink-0" />
                        )}
                        <span>{tr.detail}</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* General & Proxy Settings */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-4 space-y-3">
            <div className="text-xs font-semibold text-[var(--text-primary)]">基础与代理设置</div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block text-xs">
                <span className="mb-1 block text-[var(--text-secondary)]">显示名称</span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 text-xs outline-none focus:border-emerald-400"
                />
              </label>
              <label className="block text-xs">
                <span className="mb-1 block text-[var(--text-secondary)]">Drive 专属隔离根目录</span>
                <input
                  value={rootFolderName}
                  onChange={(e) => setRootFolderName(e.target.value)}
                  placeholder="TheTeamTransfer"
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 font-mono text-xs outline-none focus:border-emerald-400"
                />
              </label>
              <label className="block text-xs">
                <span className="mb-1 block text-[var(--text-secondary)]">成员目录名（/projects/&lt;项目&gt;/&lt;成员&gt;/）</span>
                <input
                  value={defaultMemberSlug}
                  onChange={(e) => setDefaultMemberSlug(e.target.value)}
                  placeholder="例如 aron（留空自动使用系统用户名）"
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 font-mono text-xs outline-none focus:border-emerald-400"
                />
              </label>
              <label className="block text-xs">
                <span className="mb-1 block text-[var(--text-secondary)]">大文件阈值（MB）</span>
                <input
                  type="number"
                  min={0}
                  value={largeFileThresholdMb}
                  onChange={(e) => setLargeFileThresholdMb(Number(e.target.value))}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 font-mono text-xs outline-none focus:border-emerald-400"
                />
              </label>
              <label className="block text-xs sm:col-span-2">
                <span className="mb-1 block text-[var(--text-secondary)]">本机代理地址（可选，留空自动继承 Windows 系统代理）</span>
                <input
                  value={proxyUrl}
                  onChange={(e) => setProxyUrl(e.target.value)}
                  placeholder="例如 http://127.0.0.1:7897 或 http://127.0.0.1:12000"
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 font-mono text-xs outline-none focus:border-emerald-400"
                />
              </label>
            </div>

            {/* Advanced custom Google Cloud OAuth */}
            <div className="pt-1">
              <button
                type="button"
                onClick={() => setShowAdvancedOAuth((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                {showAdvancedOAuth ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                <span>高级：自定义 Google Cloud OAuth Client ID（推荐：独享 12,000 次/分钟配额，免 rclone 原生登录）</span>
              </button>
              {showAdvancedOAuth && (
                <div className="mt-2 space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 p-3">
                  <div className="text-[10.5px] text-[var(--text-muted)]">
                    在 Google Cloud 创建「桌面应用 (Desktop app)」OAuth 客户端即可免费独享配额；支持直接把下载的{' '}
                    <code className="font-mono">client_secret_*.json</code> 全文粘贴进 Client ID 框自动解析填充。
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <label className="block text-xs">
                      <span className="mb-1 block text-[var(--text-secondary)]">Client ID</span>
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
                                setSaveNotice({ ok: true, text: '已自动识别并填入 Client ID 与 Client Secret，请点击「保存配置」后重新授权。' });
                                return;
                              }
                            } catch {
                              // fall through
                            }
                          }
                          setCustomClientId(raw);
                        }}
                        placeholder="xxx.apps.googleusercontent.com（或直接粘贴 JSON）"
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono text-[11px] outline-none"
                      />
                    </label>
                    <label className="block text-xs">
                      <span className="mb-1 block text-[var(--text-secondary)]">
                        Client Secret {config?.hasCustomClientSecret ? '（已加密保存，留空不改）' : ''}
                      </span>
                      <input
                        type="password"
                        value={customClientSecret}
                        onChange={(e) => setCustomClientSecret(e.target.value)}
                        placeholder="GOCSPX-..."
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono text-[11px] outline-none"
                      />
                    </label>
                  </div>
                </div>
              )}
            </div>

            {saveNotice && (
              <div
                className={`flex items-center gap-1.5 rounded-lg px-3 py-2 text-[11px] ${
                  saveNotice.ok ? 'bg-emerald-500/12 text-emerald-300' : 'bg-rose-500/12 text-rose-300'
                }`}
              >
                {saveNotice.ok ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> : <XCircle className="h-3.5 w-3.5 shrink-0" />}
                <span>{saveNotice.text}</span>
              </div>
            )}

            <div className="flex justify-end">
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                <span>保存配置</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        /* Browse Tab */
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 px-3 py-2">
            <div className="flex flex-wrap items-center gap-1 text-xs">
              {(['/', '/_inbox', '/projects', '/_staging'] as const).map((root) => (
                <button
                  key={root}
                  type="button"
                  onClick={() => setBrowsePath(root)}
                  className={`rounded-md px-2 py-1 font-mono text-[11px] transition ${
                    browsePath === root
                      ? 'bg-emerald-500/20 font-semibold text-emerald-300'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  {root === '/' ? '根目录' : root}
                </button>
              ))}
              {breadcrumbs.length > 0 && (
                <div className="ml-1 flex items-center gap-1 font-mono text-[11px] text-[var(--text-muted)]">
                  <span>/</span>
                  {breadcrumbs.map((seg, i) => {
                    const segPath = `/${breadcrumbs.slice(0, i + 1).join('/')}`;
                    return (
                      <React.Fragment key={segPath}>
                        {i > 0 && <span>/</span>}
                        <button
                          type="button"
                          onClick={() => setBrowsePath(segPath)}
                          className="hover:text-[var(--text-primary)]"
                        >
                          {seg}
                        </button>
                      </React.Fragment>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <select
                value={pullTargetNode}
                onChange={(e) => setPullTargetNode(e.target.value)}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
                title="点击「拉取」时的目标设备"
              >
                <option value="local">拉取到：本机工作区</option>
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    拉取到：{n.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={transferBusy !== null}
                onClick={() => void handlePushLocalFolderToInbox()}
                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {transferBusy === '__upload__' ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Upload className="h-3 w-3" />
                )}
                <span>传文件夹到 /_inbox</span>
              </button>
              <button
                type="button"
                onClick={() => void loadBrowsePath(browsePath)}
                className="rounded-lg border border-[var(--border-subtle)] p-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${browseLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {transferResult && (
            <div
              className={`rounded-lg px-3 py-2 text-[11px] ${
                transferResult.ok ? 'bg-emerald-500/12 text-emerald-300' : 'bg-rose-500/12 text-rose-300'
              }`}
            >
              {transferResult.ok
                ? transferResult.background
                  ? `大批量传输已转入后台继续（任务 ${transferResult.transferJobId}），目标 ${transferResult.remoteNasDir}`
                  : `${transferResult.direction === 'push' ? '上传' : '拉取'}完成：${transferResult.transferredFiles.length} 个文件（${transferResult.speedMBps} MB/s）${transferResult.localTargetDir ? ` → ${transferResult.localTargetDir}` : ` → ${transferResult.remoteNasDir}`}`
                : `传输失败：${transferResult.error || transferErr}`}
            </div>
          )}

          {browseError && (
            <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {browseError}
            </div>
          )}

          {manifest && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/8 p-3 text-[11px] text-emerald-200">
              <div className="flex items-center gap-1.5 font-semibold">
                <HardDrive className="h-3.5 w-3.5" />
                <span>归档清单 manifest.json</span>
              </div>
              <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10.5px] opacity-90">
                {Boolean(manifest.nodeName) && <span>来源节点: {String(manifest.nodeName)}</span>}
                {Boolean(manifest.totalFiles !== undefined) && <span>文件数: {String(manifest.totalFiles)}</span>}
                {typeof manifest.totalBytes === 'number' && <span>总大小: {formatBytes(manifest.totalBytes)}</span>}
                {Boolean(manifest.createdAt) && <span>时间: {String(manifest.createdAt).replace('T', ' ').slice(0, 19)}</span>}
              </div>
            </div>
          )}

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 divide-y divide-[var(--border-subtle)]/60">
            {browseLoading ? (
              <div className="flex items-center justify-center gap-2 py-10 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>正在读取 Google Drive 目录...</span>
              </div>
            ) : entries.length === 0 ? (
              <div className="py-10 text-center text-xs text-[var(--text-muted)]">此目录为空</div>
            ) : (
              entries.map((entry) => (
                <div
                  key={entry.path}
                  className="flex items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-[var(--bg-hover)]/60"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (entry.isDir) setBrowsePath(entry.path);
                    }}
                    className={`flex min-w-0 flex-1 items-center gap-2 text-left ${
                      entry.isDir ? 'cursor-pointer text-[var(--text-primary)]' : 'cursor-default text-[var(--text-secondary)]'
                    }`}
                  >
                    {entry.isDir ? (
                      <Folder className="h-4 w-4 shrink-0 text-amber-400" />
                    ) : (
                      <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                    )}
                    <span className="truncate font-mono">{entry.name}</span>
                  </button>
                  <div className="flex shrink-0 items-center gap-3 text-[10.5px] text-[var(--text-muted)]">
                    <span className="font-mono">{entry.isDir ? '目录' : formatBytes(entry.size)}</span>
                    {entry.mtime && <span className="hidden font-mono sm:inline">{entry.mtime}</span>}
                    {browsePath !== '/' && (
                      <button
                        type="button"
                        disabled={transferBusy !== null}
                        onClick={() => void handlePullEntry(entry)}
                        className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-medium text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-45"
                      >
                        {transferBusy === entry.path ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Download className="h-3 w-3" />
                        )}
                        <span>拉取</span>
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
          {!browseLoading && entries.length > 0 && browsePath !== '/' && (
            <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
              <FolderOpen className="h-3.5 w-3.5" />
              <span>提示：支持将整个归档文件夹或单个文件直接从 Google Drive 拉取到本机或任意远程算力机。</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
