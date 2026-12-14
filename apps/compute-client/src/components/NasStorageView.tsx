import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Folder,
  Gauge,
  HardDrive,
  Loader2,
  RefreshCw,
  Save,
  ShieldCheck,
  Upload,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type {
  ComputeNode,
  ComputeNodeMetrics,
  NasAuthMethod,
  NasAutoSyncMode,
  NasEntry,
  NasStorageConfig,
  NasTestResult,
  NasTransferResult,
} from '@theteam/shared';
import { computeApi, pickLocalFolder } from '../api';

interface NasStorageViewProps {
  nodes: ComputeNode[];
  metricsByNode: Record<string, ComputeNodeMetrics>;
  defaultWorkspaceDir?: string;
  onConfigChange?: (cfg: NasStorageConfig) => void;
}

type NasViewTab = 'config' | 'browse';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const NasStorageView: React.FC<NasStorageViewProps> = ({
  nodes,
  metricsByNode,
  defaultWorkspaceDir,
  onConfigChange,
}) => {
  const [tab, setTab] = useState<NasViewTab>('config');
  const [config, setConfig] = useState<NasStorageConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // Form fields
  const [enabled, setEnabled] = useState(false);
  const [name, setName] = useState('实验室 NAS 中转');
  const [host, setHost] = useState('');
  const [port, setPort] = useState(2222);
  const [username, setUsername] = useState('datatransfer');
  const [authMethod, setAuthMethod] = useState<NasAuthMethod>('key');
  const [privateKeyPath, setPrivateKeyPath] = useState('');
  const [privateKeyPem, setPrivateKeyPem] = useState('');
  const [password, setPassword] = useState('');
  const [smbBrowsePath, setSmbBrowsePath] = useState('');
  const [defaultMemberSlug, setDefaultMemberSlug] = useState('');
  const [largeFileThresholdMb, setLargeFileThresholdMb] = useState(5);
  const [autoSyncMode, setAutoSyncMode] = useState<NasAutoSyncMode>('large-only');
  const [nodeSyncModes, setNodeSyncModes] = useState<Record<string, NasAutoSyncMode>>({});

  // Speed test state
  const [testingNodeIds, setTestingNodeIds] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<Record<string, NasTestResult>>({});
  const [copiedSmb, setCopiedSmb] = useState(false);

  // File browser state
  const [browsePath, setBrowsePath] = useState('/');
  const [entries, setEntries] = useState<NasEntry[]>([]);
  const [loadingBrowse, setLoadingBrowse] = useState(false);
  const [browseErr, setBrowseErr] = useState<string | null>(null);
  const [manifest, setManifest] = useState<Record<string, unknown> | null>(null);
  const [pullTargetNodeId, setPullTargetNodeId] = useState<string>('local');
  const [transferBusy, setTransferBusy] = useState<string | null>(null);
  const [transferResult, setTransferResult] = useState<NasTransferResult | null>(null);
  const [transferErr, setTransferErr] = useState<string | null>(null);

  const hydrate = useCallback((cfg: NasStorageConfig) => {
    setConfig(cfg);
    setEnabled(cfg.enabled);
    setName(cfg.name || '实验室 NAS 中转');
    setHost(cfg.host || '');
    setPort(cfg.port || 2222);
    setUsername(cfg.username || 'datatransfer');
    setAuthMethod(cfg.authMethod || 'key');
    setPrivateKeyPath(cfg.privateKeyPath || '');
    setSmbBrowsePath(cfg.smbBrowsePath || '');
    setDefaultMemberSlug(cfg.defaultMemberSlug || '');
    setLargeFileThresholdMb(cfg.largeFileThresholdMb ?? 5);
    setAutoSyncMode(cfg.autoSyncMode || 'large-only');
    setNodeSyncModes(cfg.nodeSyncModes || {});
    setPrivateKeyPem('');
    setPassword('');
  }, []);

  const onConfigChangeRef = useRef(onConfigChange);
  onConfigChangeRef.current = onConfigChange;

  useEffect(() => {
    setLoading(true);
    void computeApi
      .getNasConfig()
      .then(({ config: cfg }) => {
        hydrate(cfg);
        onConfigChangeRef.current?.(cfg);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [hydrate]);

  const handleSave = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setSaving(true);
    setSaveNotice(null);
    try {
      const { config: saved } = await computeApi.saveNasConfig({
        enabled,
        name: name.trim() || '实验室 NAS 中转',
        host: host.trim(),
        port: Number(port) || 2222,
        username: username.trim() || 'datatransfer',
        authMethod,
        privateKeyPath: privateKeyPath.trim() || undefined,
        ...(privateKeyPem.trim() ? { privateKeyPem: privateKeyPem.trim() } : {}),
        ...(password ? { password } : {}),
        smbBrowsePath: smbBrowsePath.trim() || undefined,
        defaultMemberSlug: defaultMemberSlug.trim() || undefined,
        largeFileThresholdMb: Math.max(0, Number(largeFileThresholdMb) || 0),
        autoSyncMode,
        nodeSyncModes,
      });
      hydrate(saved);
      onConfigChange?.(saved);
      setSaveNotice({ ok: true, text: 'NAS 配置已加密保存（与奇迹小组共享同一加密配置库）' });
    } catch (err) {
      setSaveNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  const handleChangeNodeSyncMode = async (nodeId: string, mode: NasAutoSyncMode) => {
    const next = { ...nodeSyncModes, [nodeId]: mode };
    setNodeSyncModes(next);
    try {
      const { config: saved } = await computeApi.saveNasConfig({ nodeSyncModes: next });
      setConfig(saved);
      onConfigChange?.(saved);
    } catch {
      // ignore
    }
  };

  const handleTestNode = async (nodeId: string) => {
    setTestingNodeIds((p) => ({ ...p, [nodeId]: true }));
    try {
      const { result } = await computeApi.testNasConnection(nodeId);
      setTestResults((p) => ({ ...p, [nodeId]: result }));
    } catch (err) {
      setTestResults((p) => ({
        ...p,
        [nodeId]: {
          ok: false,
          nodeId,
          nodeName: nodeId === 'local' ? '本机设备' : nodes.find((n) => n.id === nodeId)?.name ?? nodeId,
          detail: err instanceof Error ? err.message : String(err),
          checkedAt: new Date().toISOString(),
        },
      }));
    } finally {
      setTestingNodeIds((p) => ({ ...p, [nodeId]: false }));
    }
  };

  const loadBrowseDir = useCallback(async (dirPath: string) => {
    setLoadingBrowse(true);
    setBrowseErr(null);
    setManifest(null);
    try {
      const res = await computeApi.listNasEntries(dirPath);
      setBrowsePath(res.path);
      setEntries(res.entries);
      if (res.entries.some((e) => !e.isDir && e.name === 'manifest.json')) {
        const mRes = await computeApi.readNasManifest(res.path).catch(() => ({ manifest: null }));
        setManifest(mRes.manifest);
      }
    } catch (err) {
      setBrowseErr(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingBrowse(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'browse' && config?.enabled && config.host) {
      void loadBrowseDir(browsePath);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, config?.enabled, config?.host]);

  const handlePullEntry = async (entry: NasEntry) => {
    setTransferBusy(entry.path);
    setTransferResult(null);
    setTransferErr(null);
    try {
      const destDir =
        pullTargetNodeId === 'local' && defaultWorkspaceDir
          ? `${defaultWorkspaceDir.replace(/[\\/]+$/, '')}/nas_downloads`
          : undefined;
      const { result } = await computeApi.pullFromNas({
        remotePath: entry.path,
        nodeId: pullTargetNodeId,
        destDir,
      });
      setTransferResult(result);
    } catch (err) {
      setTransferErr(err instanceof Error ? err.message : String(err));
    } finally {
      setTransferBusy(null);
    }
  };

  const handleUploadFolder = async () => {
    const picked = await pickLocalFolder();
    if (!picked) return;
    const baseName = picked.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'dataset';
    const slug = baseName.replace(/[^\w\u4e00-\u9fff.-]+/g, '-').slice(0, 40) || 'dataset';
    setTransferBusy('__upload__');
    setTransferResult(null);
    setTransferErr(null);
    try {
      const { result } = await computeApi.pushToNas({
        nodeId: 'local',
        localDir: picked,
        remoteDir: `/_inbox/${slug}`,
        label: slug,
      });
      setTransferResult(result);
      await loadBrowseDir('/_inbox');
    } catch (err) {
      setTransferErr(err instanceof Error ? err.message : String(err));
    } finally {
      setTransferBusy(null);
    }
  };

  const breadcrumbs = (() => {
    const parts = browsePath.split('/').filter(Boolean);
    const items: Array<{ label: string; path: string }> = [{ label: 'datatransfer', path: '/' }];
    let cur = '';
    for (const p of parts) {
      cur = `${cur}/${p}`;
      items.push({ label: p, path: cur });
    }
    return items;
  })();

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-[var(--tm-text-muted)]">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        正在加载 NAS 中转存储配置...
      </div>
    );
  }

  const targetNodes = [
    { id: 'local', name: '本机设备', subtitle: '本机直连 NAS', online: true },
    ...nodes.map((n) => ({
      id: n.id,
      name: n.name,
      subtitle: n.connectionMode === 'vps-relay' ? 'VPS 加密中继节点' : `直连 ${n.directHost || ''}`,
      online: Boolean(metricsByNode[n.id]?.online),
    })),
  ];

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Win11 Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tm-border)] px-5 py-3">
        <div className="flex items-center gap-2.5">
          <HardDrive className="h-5 w-5 text-[var(--tm-accent)]" />
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-[17px] font-semibold text-[var(--tm-text)]">NAS 共享中转</h2>
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  enabled && host
                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                    : 'bg-[var(--tm-hover)] text-[var(--tm-text-muted)]'
                }`}
              >
                {enabled && host ? `SFTP · ${host}:${port}` : '未启用'}
              </span>
            </div>
            <p className="text-[11.5px] text-[var(--tm-text-muted)]">
              高速局域网中转与计算结果归档（chroot 隔离目录 datatransfer），计算仍在各节点本地 SSD 运行
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {smbBrowsePath && (
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(smbBrowsePath);
                setCopiedSmb(true);
                setTimeout(() => setCopiedSmb(false), 1800);
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2.5 py-1.5 text-xs text-[var(--tm-text)] hover:bg-[var(--tm-hover)]"
              title="复制 Windows SMB 路径"
            >
              {copiedSmb ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
              <span className="font-mono text-[11px]">{smbBrowsePath}</span>
            </button>
          )}
          <div className="inline-flex rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card-subtle)] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setTab('config')}
              className={`rounded px-3 py-1 font-medium transition ${
                tab === 'config'
                  ? 'bg-[var(--tm-card)] text-[var(--tm-text)] shadow-xs'
                  : 'text-[var(--tm-text-secondary)] hover:text-[var(--tm-text)]'
              }`}
            >
              配置与测速
            </button>
            <button
              type="button"
              onClick={() => setTab('browse')}
              className={`rounded px-3 py-1 font-medium transition ${
                tab === 'browse'
                  ? 'bg-[var(--tm-card)] text-[var(--tm-text)] shadow-xs'
                  : 'text-[var(--tm-text-secondary)] hover:text-[var(--tm-text)]'
              }`}
            >
              datatransfer 浏览
            </button>
          </div>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto p-5 space-y-4">
        {tab === 'config' ? (
          <>
            <form
              onSubmit={(e) => void handleSave(e)}
              className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--tm-text)]">
                  <ShieldCheck className="h-4 w-4 text-emerald-500" />
                  <span>SFTP 连接参数（datatransfer 专属受限账号）</span>
                </div>
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--tm-text)]">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                    className="h-4 w-4 accent-[var(--tm-accent)]"
                  />
                  <span>启用 NAS 中转存储</span>
                </label>
              </div>

              {saveNotice && (
                <div
                  className={`rounded-md border px-3 py-2 text-xs ${
                    saveNotice.ok
                      ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                  }`}
                >
                  {saveNotice.text}
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--tm-text-secondary)]">显示名称</label>
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--tm-text-secondary)]">NAS 主机 IP / 域名</label>
                  <input
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="10.101.8.6"
                    className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                  />
                </div>
                <div className="grid grid-cols-[84px_1fr] gap-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--tm-text-secondary)]">端口</label>
                    <input
                      type="number"
                      value={port}
                      onChange={(e) => setPort(Number(e.target.value) || 2222)}
                      className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--tm-text-secondary)]">SFTP 账号</label>
                    <input
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--tm-text-secondary)]">认证方式</label>
                  <div className="grid grid-cols-2 gap-2">
                    {(['key', 'password'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setAuthMethod(m)}
                        className={`h-8 rounded-md border text-xs font-medium transition ${
                          authMethod === m
                            ? 'border-[var(--tm-accent)] bg-[var(--tm-accent-soft)] text-[var(--tm-accent)]'
                            : 'border-[var(--tm-border-strong)] bg-[var(--tm-surface)] text-[var(--tm-text-secondary)]'
                        }`}
                      >
                        {m === 'key' ? 'Ed25519 私钥' : '密码登录'}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--tm-text-secondary)]">
                    Windows SMB 浏览路径（可选）
                  </label>
                  <input
                    value={smbBrowsePath}
                    onChange={(e) => setSmbBrowsePath(e.target.value)}
                    placeholder="\\10.101.8.6\datatransfer"
                    className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                  />
                </div>
              </div>

              {authMethod === 'key' ? (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div>
                    <label className="mb-1 flex items-center justify-between text-[11px] text-[var(--tm-text-secondary)]">
                      <span>本机私钥文件路径</span>
                      {config?.hasPrivateKey && (
                        <span className="text-[10.5px] text-emerald-600 dark:text-emerald-400">已加密缓存</span>
                      )}
                    </label>
                    <input
                      value={privateKeyPath}
                      onChange={(e) => setPrivateKeyPath(e.target.value)}
                      placeholder="C:\Users\...\theteam_datatransfer_ed25519"
                      className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--tm-text-secondary)]">
                      或粘贴私钥内容（留空保留已存）
                    </label>
                    <input
                      type="password"
                      value={privateKeyPem}
                      onChange={(e) => setPrivateKeyPem(e.target.value)}
                      placeholder={config?.hasPrivateKey ? '已加密保存' : '-----BEGIN OPENSSH PRIVATE KEY-----'}
                      className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                    />
                  </div>
                </div>
              ) : (
                <div>
                  <label className="mb-1 flex items-center justify-between text-[11px] text-[var(--tm-text-secondary)]">
                    <span>SFTP 密码</span>
                    {config?.hasPassword && (
                      <span className="text-[10.5px] text-emerald-600 dark:text-emerald-400">已保存密码</span>
                    )}
                  </label>
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={config?.hasPassword ? '已保存，留空不修改' : '输入 datatransfer 密码'}
                    className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                  />
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--tm-text-secondary)]">成员目录名</label>
                  <input
                    value={defaultMemberSlug}
                    onChange={(e) => setDefaultMemberSlug(e.target.value)}
                    placeholder="aron"
                    className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--tm-text-secondary)]">大文件阈值 (MB)</label>
                  <input
                    type="number"
                    min={0}
                    value={largeFileThresholdMb}
                    onChange={(e) => setLargeFileThresholdMb(Number(e.target.value) || 0)}
                    className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--tm-text-secondary)]">默认归档策略</label>
                  <select
                    value={autoSyncMode}
                    onChange={(e) => setAutoSyncMode(e.target.value as NasAutoSyncMode)}
                    className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 text-xs text-[var(--tm-text)] outline-none"
                  >
                    <option value="off">关闭（仅手动推送）</option>
                    <option value="large-only">仅大文件自动归档</option>
                    <option value="all">全部结果自动归档</option>
                  </select>
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[var(--tm-accent)] px-4 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                >
                  {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                  <span>保存配置</span>
                </button>
              </div>
            </form>

            {/* Per-Node Speed Benchmark & Sync Policy */}
            <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--tm-text)]">
                    <Gauge className="h-4 w-4 text-[var(--tm-accent)]" />
                    <span>各算力节点直连 NAS 测速与独立归档开关</span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-[var(--tm-text-muted)]">
                    校外/私人算力机可设为关闭；校内节点开启后直接走局域网 SFTP 推送结果，不绕公网中继。
                  </p>
                </div>
                <button
                  type="button"
                  disabled={!host}
                  onClick={() =>
                    void Promise.all(
                      targetNodes.filter((n) => n.online).map((n) => handleTestNode(n.id)),
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-3 py-1.5 text-xs font-medium text-[var(--tm-text)] hover:bg-[var(--tm-hover)] disabled:opacity-45"
                >
                  <Gauge className="h-3.5 w-3.5 text-[var(--tm-accent)]" />
                  <span>一键测速全部在线节点</span>
                </button>
              </div>

              <div className="space-y-2">
                {targetNodes.map((n) => {
                  const effMode = nodeSyncModes[n.id] ?? autoSyncMode;
                  const res = testResults[n.id];
                  const testing = Boolean(testingNodeIds[n.id]);
                  return (
                    <div
                      key={n.id}
                      className="rounded-md border border-[var(--tm-border)] bg-[var(--tm-card-subtle)] p-3 space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 rounded-full ${
                              n.online ? 'bg-emerald-500' : 'bg-zinc-400'
                            }`}
                          />
                          <span className="text-xs font-semibold text-[var(--tm-text)]">{n.name}</span>
                          <span className="text-[11px] text-[var(--tm-text-muted)]">{n.subtitle}</span>
                        </div>

                        <div className="flex items-center gap-2">
                          <select
                            value={effMode}
                            onChange={(e) => void handleChangeNodeSyncMode(n.id, e.target.value as NasAutoSyncMode)}
                            className="h-7 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2 text-[11px] text-[var(--tm-text)] outline-none"
                          >
                            <option value="off">自动归档：关闭</option>
                            <option value="large-only">自动归档：仅大文件 (≥{largeFileThresholdMb}MB)</option>
                            <option value="all">自动归档：全部结果</option>
                          </select>
                          <button
                            type="button"
                            disabled={testing || !n.online || !host}
                            onClick={() => void handleTestNode(n.id)}
                            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2.5 text-[11px] font-medium text-[var(--tm-text)] hover:bg-[var(--tm-hover)] disabled:opacity-45"
                          >
                            {testing ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Gauge className="h-3 w-3 text-[var(--tm-accent)]" />
                            )}
                            <span>测速</span>
                          </button>
                        </div>
                      </div>

                      {res && (
                        <div
                          className={`rounded-md border px-2.5 py-1.5 text-[11px] ${
                            res.ok
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                              : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5">
                              {res.ok ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
                              <span>{res.detail}</span>
                            </span>
                            {res.ok && res.uploadMBps !== undefined && (
                              <span className="font-mono font-semibold">
                                {res.uploadMBps} MB/s · {res.latencyMs ?? 0}ms
                              </span>
                            )}
                          </div>
                          {res.vpnRouteHint && (
                            <div className="mt-1 text-[10.5px] text-amber-600 dark:text-amber-300">
                              {res.vpnRouteHint}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        ) : !config?.enabled || !config.host ? (
          <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-8 text-center text-xs text-[var(--tm-text-muted)]">
            请先在「配置与测速」启用并保存 NAS 连接参数。
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {(['/', '/projects', '/_inbox', '/_staging'] as const).map((root) => (
                  <button
                    key={root}
                    type="button"
                    onClick={() => void loadBrowseDir(root)}
                    className={`rounded-md border px-2.5 py-1 font-mono text-[11px] transition ${
                      browsePath === root
                        ? 'border-[var(--tm-accent)] bg-[var(--tm-accent-soft)] text-[var(--tm-accent)]'
                        : 'border-[var(--tm-border)] bg-[var(--tm-surface)] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]'
                    }`}
                  >
                    {root === '/' ? '根目录' : root}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] text-[var(--tm-text-secondary)]">拉取到：</span>
                <select
                  value={pullTargetNodeId}
                  onChange={(e) => setPullTargetNodeId(e.target.value)}
                  className="h-7 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2 text-[11px] text-[var(--tm-text)] outline-none"
                >
                  <option value="local">本机设备</option>
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={transferBusy !== null}
                  onClick={() => void handleUploadFolder()}
                  className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--tm-accent)] px-2.5 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-45"
                >
                  {transferBusy === '__upload__' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Upload className="h-3 w-3" />
                  )}
                  <span>上传本地目录到 /_inbox</span>
                </button>
                <button
                  type="button"
                  onClick={() => void loadBrowseDir(browsePath)}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2 text-[11px] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]"
                >
                  <RefreshCw className={`h-3 w-3 ${loadingBrowse ? 'animate-spin' : ''}`} />
                  <span>刷新</span>
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1 px-1 text-xs text-[var(--tm-text-secondary)]">
              {breadcrumbs.map((b, idx) => (
                <React.Fragment key={b.path}>
                  {idx > 0 && <ChevronRight className="h-3 w-3 text-[var(--tm-text-muted)]" />}
                  <button
                    type="button"
                    onClick={() => void loadBrowseDir(b.path)}
                    className="rounded px-1.5 py-0.5 font-mono text-[11px] hover:bg-[var(--tm-hover)] hover:text-[var(--tm-text)]"
                  >
                    {b.label}
                  </button>
                </React.Fragment>
              ))}
            </div>

            {transferResult && (
              <div
                className={`rounded-md border px-3 py-2 text-xs ${
                  transferResult.ok
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                }`}
              >
                {transferResult.ok
                  ? `${transferResult.direction === 'push' ? '已上传至' : '已拉取到'} ${transferResult.nodeName}：${
                      transferResult.direction === 'push'
                        ? transferResult.remoteNasDir
                        : transferResult.localTargetDir || transferResult.remoteNasDir
                    }（${transferResult.transferredFiles.length} 个文件，${formatBytes(transferResult.totalBytes)}，${transferResult.speedMBps} MB/s）`
                  : `传输失败：${transferResult.error || '未知错误'}`}
              </div>
            )}

            {(transferErr || browseErr) && (
              <div className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                {transferErr || browseErr}
              </div>
            )}

            {manifest && (
              <div className="rounded-md border border-[var(--tm-accent)]/35 bg-[var(--tm-accent-soft)] p-3 text-xs space-y-1">
                <div className="flex items-center justify-between font-semibold text-[var(--tm-accent)]">
                  <span>任务归档清单（manifest.json）</span>
                  <span className="font-mono text-[11px]">{String(manifest.createdAt ?? '')}</span>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--tm-text-secondary)]">
                  {manifest.nodeName ? <span>来源节点：{String(manifest.nodeName)}</span> : null}
                  {manifest.jobId ? <span className="font-mono">Job: {String(manifest.jobId)}</span> : null}
                  {manifest.fileCount !== undefined ? <span>文件数：{String(manifest.fileCount)}</span> : null}
                  {typeof manifest.totalBytes === 'number' ? (
                    <span>总大小：{formatBytes(manifest.totalBytes)}</span>
                  ) : null}
                </div>
              </div>
            )}

            <div className="overflow-hidden rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] divide-y divide-[var(--tm-border)]">
              {loadingBrowse ? (
                <div className="flex items-center justify-center py-10 text-xs text-[var(--tm-text-muted)]">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  正在读取 NAS 目录...
                </div>
              ) : entries.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--tm-text-muted)]">当前目录为空</div>
              ) : (
                entries.map((entry) => (
                  <div
                    key={entry.path}
                    className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs hover:bg-[var(--tm-hover)]"
                  >
                    <button
                      type="button"
                      onClick={() => entry.isDir && void loadBrowseDir(entry.path)}
                      className={`flex min-w-0 flex-1 items-center gap-2 text-left ${
                        entry.isDir ? 'cursor-pointer' : 'cursor-default'
                      }`}
                    >
                      {entry.isDir ? (
                        <Folder className="h-4 w-4 shrink-0 text-[var(--tm-accent)]" />
                      ) : (
                        <FileText className="h-4 w-4 shrink-0 text-[var(--tm-text-muted)]" />
                      )}
                      <span className="truncate font-mono text-[12px] text-[var(--tm-text)]">{entry.name}</span>
                    </button>
                    <div className="flex shrink-0 items-center gap-3 text-[11px] text-[var(--tm-text-muted)]">
                      {!entry.isDir && <span className="font-mono">{formatBytes(entry.size)}</span>}
                      {entry.mtime && <span className="hidden font-mono sm:inline">{entry.mtime}</span>}
                      {browsePath !== '/' && (
                        <button
                          type="button"
                          disabled={transferBusy !== null}
                          onClick={() => void handlePullEntry(entry)}
                          className="inline-flex items-center gap-1 rounded border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2 py-0.5 text-[11px] text-[var(--tm-text)] hover:bg-[var(--tm-hover)] disabled:opacity-45"
                        >
                          {transferBusy === entry.path ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Download className="h-3 w-3 text-[var(--tm-accent)]" />
                          )}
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
    </div>
  );
};
