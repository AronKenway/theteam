import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Folder,
  FolderOpen,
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
import { daemonApi, openExternalPath, pickLocalFolder } from '../lib/api';

interface NasStoragePanelProps {
  nodes: ComputeNode[];
  metricsByNode: Record<string, ComputeNodeMetrics>;
  activeWorkspaceRoot?: string;
  onConfigChange?: (cfg: NasStorageConfig) => void;
}

type NasSubTab = 'config' | 'browse';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const NasStoragePanel: React.FC<NasStoragePanelProps> = ({
  nodes,
  metricsByNode,
  activeWorkspaceRoot,
  onConfigChange,
}) => {
  const [subTab, setSubTab] = useState<NasSubTab>('config');
  const [config, setConfig] = useState<NasStorageConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // Form fields
  const [enabled, setEnabled] = useState(false);
  const [name, setName] = useState('实验室 NAS 中转');
  const [host, setHost] = useState('');
  const [fallbackHost, setFallbackHost] = useState('');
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

  const hydrateForm = useCallback((cfg: NasStorageConfig) => {
    setConfig(cfg);
    setEnabled(cfg.enabled);
    setName(cfg.name || '实验室 NAS 中转');
    setHost(cfg.host || '');
    setFallbackHost(cfg.fallbackHost || '');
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

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const { config: cfg } = await daemonApi.getNasConfig();
      hydrateForm(cfg);
      onConfigChangeRef.current?.(cfg);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [hydrateForm]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const handleSave = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setSaving(true);
    setSaveNotice(null);
    try {
      const { config: saved } = await daemonApi.saveNasConfig({
        enabled,
        name: name.trim() || '实验室 NAS 中转',
        host: host.trim(),
        fallbackHost: fallbackHost.trim(),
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
      hydrateForm(saved);
      onConfigChange?.(saved);
      setSaveNotice({ ok: true, text: 'NAS 配置已加密保存（私钥/密码仅存本地密钥库，不暴露给 AI）' });
    } catch (err) {
      setSaveNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  const handleChangeNodeSyncMode = async (nodeId: string, mode: NasAutoSyncMode) => {
    const nextModes = { ...nodeSyncModes, [nodeId]: mode };
    setNodeSyncModes(nextModes);
    try {
      const { config: saved } = await daemonApi.saveNasConfig({ nodeSyncModes: nextModes });
      setConfig(saved);
      onConfigChange?.(saved);
    } catch {
      // ignore transient save error
    }
  };

  const handleTestNode = async (nodeId: string) => {
    setTestingNodeIds((prev) => ({ ...prev, [nodeId]: true }));
    try {
      const { result } = await daemonApi.testNasConnection(nodeId);
      setTestResults((prev) => ({ ...prev, [nodeId]: result }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [nodeId]: {
          ok: false,
          nodeId,
          nodeName: nodeId === 'local' ? '本机设备' : nodes.find((n) => n.id === nodeId)?.name ?? nodeId,
          detail: err instanceof Error ? err.message : String(err),
          checkedAt: new Date().toISOString(),
        },
      }));
    } finally {
      setTestingNodeIds((prev) => ({ ...prev, [nodeId]: false }));
    }
  };

  const handleTestAllOnline = async () => {
    const targets = ['local', ...nodes.filter((n) => metricsByNode[n.id]?.online).map((n) => n.id)];
    await Promise.all(targets.map((id) => handleTestNode(id)));
  };

  const loadBrowseDir = useCallback(async (dirPath: string) => {
    setLoadingBrowse(true);
    setBrowseErr(null);
    setManifest(null);
    try {
      const res = await daemonApi.listNasEntries(dirPath);
      setBrowsePath(res.path);
      setEntries(res.entries);
      if (res.entries.some((e) => !e.isDir && e.name === 'manifest.json')) {
        const mRes = await daemonApi.readNasManifest(res.path).catch(() => ({ manifest: null }));
        setManifest(mRes.manifest);
      }
    } catch (err) {
      setBrowseErr(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingBrowse(false);
    }
  }, []);

  useEffect(() => {
    if (subTab === 'browse' && config?.enabled && config.host) {
      void loadBrowseDir(browsePath);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subTab, config?.enabled, config?.host]);

  const handlePullEntry = async (entry: NasEntry) => {
    setTransferBusy(entry.path);
    setTransferResult(null);
    setTransferErr(null);
    try {
      let destDir: string | undefined;
      if (pullTargetNodeId === 'local' && activeWorkspaceRoot) {
        destDir = `${activeWorkspaceRoot.replace(/[\\/]+$/, '')}/nas_downloads`;
      }
      const { result } = await daemonApi.pullFromNas({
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

  const handlePushLocalFolderToInbox = async () => {
    const picked = await pickLocalFolder();
    if (!picked) return;
    const baseName = picked.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'dataset';
    const safeSlug = baseName.replace(/[^\w\u4e00-\u9fff.-]+/g, '-').slice(0, 40) || 'dataset';
    setTransferBusy('__upload__');
    setTransferResult(null);
    setTransferErr(null);
    try {
      const { result } = await daemonApi.pushToNas({
        nodeId: 'local',
        localDir: picked,
        remoteDir: `/_inbox/${safeSlug}`,
        label: safeSlug,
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
      <div className="flex items-center justify-center py-16 text-xs text-[var(--text-muted)]">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        正在读取 NAS 存储配置...
      </div>
    );
  }

  const syncTargetNodes: Array<{ id: string; name: string; subtitle: string; online: boolean }> = [
    {
      id: 'local',
      name: '本机设备',
      subtitle: '当前电脑直连 NAS',
      online: true,
    },
    ...nodes.map((n) => ({
      id: n.id,
      name: n.name,
      subtitle: n.connectionMode === 'vps-relay' ? 'VPS 加密中继节点' : `直连 ${n.directHost || ''}`,
      online: Boolean(metricsByNode[n.id]?.online),
    })),
  ];

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
        <div>
          <div className="flex items-center gap-2">
            <HardDrive className="h-4 w-4 text-[#5CC6FC]" />
            <h3 className="text-base font-semibold text-[var(--text-primary)]">
              {config?.name || 'NAS 共享中转存储'}
            </h3>
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                enabled && host
                  ? 'bg-emerald-500/15 text-emerald-400'
                  : 'bg-zinc-500/15 text-[var(--text-muted)]'
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${enabled && host ? 'bg-emerald-400' : 'bg-zinc-500'}`} />
              {enabled && host ? '已启用 SFTP 中转' : '未启用'}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            计算仍在各节点本地 SSD 执行；完成后可按节点策略高速直传至 NAS <code className="font-mono text-[11px]">datatransfer</code> 中转归档，零干扰在跑任务。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {smbBrowsePath && (
            <>
              <button
                type="button"
                onClick={() => void openExternalPath(smbBrowsePath)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <ExternalLink className="h-3.5 w-3.5 text-[#5CC6FC]" />
                <span>在资源管理器打开</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(smbBrowsePath);
                  setCopiedSmb(true);
                  setTimeout(() => setCopiedSmb(false), 1800);
                }}
                className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                title={`复制 ${smbBrowsePath}`}
              >
                {copiedSmb ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                <span className="font-mono text-[11px]">{smbBrowsePath}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-1">
        <button
          type="button"
          onClick={() => setSubTab('config')}
          className={`flex-1 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
            subTab === 'config'
              ? 'bg-[var(--bg-active)] text-[var(--text-primary)] shadow-sm'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          连接配置与节点归档策略
        </button>
        <button
          type="button"
          onClick={() => setSubTab('browse')}
          className={`flex-1 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
            subTab === 'browse'
              ? 'bg-[var(--bg-active)] text-[var(--text-primary)] shadow-sm'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          datatransfer 文件浏览与跨机拉取
        </button>
      </div>

      {subTab === 'config' ? (
        <div className="space-y-4">
          <form onSubmit={(e) => void handleSave(e)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-4 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                <ShieldCheck className="h-4 w-4 text-emerald-400" />
                <span>SFTP 专属受限账号连接参数（chroot 仅限 datatransfer）</span>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  className="h-4 w-4 accent-[#5CC6FC]"
                />
                <span>启用 NAS 中转存储</span>
              </label>
            </div>

            {saveNotice && (
              <div
                className={`rounded-xl border px-3 py-2 text-xs ${
                  saveNotice.ok
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                    : 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                }`}
              >
                {saveNotice.text}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">显示名称</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="实验室 NAS 中转"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">校内主地址 (IP / 域名)</label>
                <input
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  placeholder="10.101.8.6"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">外网 / Tailscale 备用地址（选填）</label>
                <input
                  value={fallbackHost}
                  onChange={(e) => setFallbackHost(e.target.value)}
                  placeholder="100.94.54.115"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div className="grid grid-cols-[84px_1fr] gap-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">SFTP 端口</label>
                  <input
                    type="number"
                    value={port}
                    onChange={(e) => setPort(Number(e.target.value) || 2222)}
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">SFTP 账号</label>
                  <input
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="datatransfer"
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>
            </div>
            <p className="-mt-1.5 text-[11px] text-[var(--text-muted)]">
              校内设备优先走主地址满速局域网（~1ms 探测），校外设备（如私人 5070）主地址不可达时自动无感回落至备用 Tailscale 地址。
            </p>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">认证方式</label>
                <div className="grid grid-cols-2 gap-2">
                  {(['key', 'password'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setAuthMethod(m)}
                      className={`rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                        authMethod === m
                          ? 'border-[#5CC6FC]/70 bg-[#5CC6FC]/15 text-[#7AD3FF]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {m === 'key' ? 'Ed25519 私钥（推荐）' : '账号密码'}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                  Windows SMB 快捷浏览路径（可选）
                </label>
                <input
                  value={smbBrowsePath}
                  onChange={(e) => setSmbBrowsePath(e.target.value)}
                  placeholder="\\10.101.8.6\datatransfer"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>

            {authMethod === 'key' ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                    <span>本机私钥路径</span>
                    {config?.hasPrivateKey && (
                      <span className="text-[10px] text-emerald-400">已加密缓存（支持远程节点直传）</span>
                    )}
                  </label>
                  <input
                    value={privateKeyPath}
                    onChange={(e) => setPrivateKeyPath(e.target.value)}
                    placeholder="C:\Users\AronKenway\.ssh\theteam_datatransfer_ed25519"
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    或直接粘贴私钥内容（留空保留已存私钥）
                  </label>
                  <input
                    type="password"
                    value={privateKeyPem}
                    onChange={(e) => setPrivateKeyPem(e.target.value)}
                    placeholder={config?.hasPrivateKey ? '已加密保存，无需重填' : '-----BEGIN OPENSSH PRIVATE KEY-----'}
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>
            ) : (
              <div>
                <label className="mb-1 flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                  <span>SFTP 密码（本地 AES-GCM 加密保存）</span>
                  {config?.hasPassword && <span className="text-[10px] text-emerald-400">已保存密码</span>}
                </label>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={config?.hasPassword ? '已保存，留空则不修改' : '输入 datatransfer 专属密码'}
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">我的成员归档目录名</label>
                <input
                  value={defaultMemberSlug}
                  onChange={(e) => setDefaultMemberSlug(e.target.value)}
                  placeholder="aron"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">大文件归档阈值 (MB)</label>
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={largeFileThresholdMb}
                  onChange={(e) => setLargeFileThresholdMb(Number(e.target.value) || 0)}
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">默认归档策略（新节点）</label>
                <select
                  value={autoSyncMode}
                  onChange={(e) => setAutoSyncMode(e.target.value as NasAutoSyncMode)}
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                >
                  <option value="off">关闭（仅手动推送）</option>
                  <option value="large-only">仅大文件（≥阈值自动归档）</option>
                  <option value="all">全部结果自动归档</option>
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="text-[11px] text-[var(--text-muted)]">
                目录规范：<code className="font-mono">/_inbox/项目</code>（输入）· <code className="font-mono">/projects/项目/成员/时间_任务_节点</code>（归档）
              </span>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                <span>保存配置</span>
              </button>
            </div>
          </form>

          {/* Per-node sync strategy & real MB/s speed test */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <Gauge className="h-4 w-4 text-[#5CC6FC]" />
                  <span>各算力节点直连 NAS 测速与独立归档策略</span>
                </div>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  校内节点可开自动归档享内网高速直传；校外/私人节点可单独设为「关闭」，完全不影响计算。
                </p>
              </div>
              <button
                type="button"
                disabled={!host}
                onClick={() => void handleTestAllOnline()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
              >
                <Gauge className="h-3.5 w-3.5 text-[#5CC6FC]" />
                <span>一键测速在线节点</span>
              </button>
            </div>

            <div className="space-y-2">
              {syncTargetNodes.map((item) => {
                const effMode = nodeSyncModes[item.id] ?? autoSyncMode;
                const res = testResults[item.id];
                const testing = Boolean(testingNodeIds[item.id]);
                return (
                  <div
                    key={item.id}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              item.online ? 'bg-emerald-400' : 'bg-zinc-500'
                            }`}
                          />
                          <span className="text-xs font-semibold text-[var(--text-primary)]">{item.name}</span>
                          <span className="text-[11px] text-[var(--text-muted)]">{item.subtitle}</span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          value={effMode}
                          onChange={(e) => void handleChangeNodeSyncMode(item.id, e.target.value as NasAutoSyncMode)}
                          className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        >
                          <option value="off">自动归档：关闭</option>
                          <option value="large-only">自动归档：仅大文件 (≥{largeFileThresholdMb}MB)</option>
                          <option value="all">自动归档：全部结果</option>
                        </select>
                        <button
                          type="button"
                          disabled={testing || !item.online || !host}
                          onClick={() => void handleTestNode(item.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
                        >
                          {testing ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Gauge className="h-3 w-3 text-[#5CC6FC]" />
                          )}
                          <span>测速</span>
                        </button>
                      </div>
                    </div>

                    {res && (
                      <div
                        className={`rounded-lg border px-2.5 py-1.5 text-[11px] ${
                          res.ok
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex flex-wrap items-center gap-1.5">
                            {res.ok ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
                            {res.resolvedHost && (
                              <span
                                className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                                  res.usedFallback
                                    ? 'bg-sky-500/20 text-sky-200 border border-sky-400/30'
                                    : 'bg-emerald-500/20 text-emerald-200 border border-emerald-400/30'
                                }`}
                              >
                                {res.usedFallback ? `Tailscale 备用 ${res.resolvedHost}` : `局域网 ${res.resolvedHost}`}
                              </span>
                            )}
                            <span>{res.detail}</span>
                          </span>
                          {res.ok && res.uploadMBps !== undefined && (
                            <span className="font-mono font-semibold text-emerald-200">
                              {res.uploadMBps} MB/s · {res.latencyMs ?? 0}ms
                            </span>
                          )}
                        </div>
                        {res.vpnRouteHint && (
                          <div className="mt-1 text-[10.5px] text-amber-300">{res.vpnRouteHint}</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        /* Browse & Pull/Push Tab */
        <div className="space-y-3">
          {!config?.enabled || !config.host ? (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-8 text-center text-xs text-[var(--text-muted)]">
              请先在「连接配置与节点归档策略」填写并启用 NAS 连接后再浏览 <code className="font-mono">datatransfer</code> 目录。
            </div>
          ) : (
            <>
              {/* Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3">
                <div className="flex flex-wrap items-center gap-1 text-xs">
                  {(['/', '/projects', '/_inbox', '/_staging'] as const).map((root) => (
                    <button
                      key={root}
                      type="button"
                      onClick={() => void loadBrowseDir(root)}
                      className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] transition ${
                        browsePath === root
                          ? 'border-[#5CC6FC]/70 bg-[#5CC6FC]/15 text-[#7AD3FF]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {root === '/' ? '根目录' : root}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                    <span>拉取目标：</span>
                    <select
                      value={pullTargetNodeId}
                      onChange={(e) => setPullTargetNodeId(e.target.value)}
                      className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none"
                    >
                      <option value="local">本机设备</option>
                      {nodes.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name} {metricsByNode[n.id]?.online ? '(在线)' : '(离线)'}
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    type="button"
                    disabled={transferBusy !== null}
                    onClick={() => void handlePushLocalFolderToInbox()}
                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-45"
                  >
                    {transferBusy === '__upload__' ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Upload className="h-3 w-3" />
                    )}
                    <span>上传本地文件夹到 /_inbox</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void loadBrowseDir(browsePath)}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    <RefreshCw className={`h-3 w-3 ${loadingBrowse ? 'animate-spin' : ''}`} />
                    <span>刷新</span>
                  </button>
                </div>
              </div>

              {/* Breadcrumbs */}
              <div className="flex flex-wrap items-center gap-1 px-1 text-xs text-[var(--text-secondary)]">
                {breadcrumbs.map((b, idx) => (
                  <React.Fragment key={b.path}>
                    {idx > 0 && <ChevronRight className="h-3 w-3 text-[var(--text-muted)]" />}
                    <button
                      type="button"
                      onClick={() => void loadBrowseDir(b.path)}
                      className="rounded px-1.5 py-0.5 font-mono text-[11px] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {b.label}
                    </button>
                  </React.Fragment>
                ))}
              </div>

              {transferResult && (
                <div
                  className={`rounded-xl border px-3 py-2 text-xs ${
                    transferResult.ok
                      ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                      : 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                  }`}
                >
                  {transferResult.ok ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {transferResult.direction === 'push' ? '已上传至' : '已拉取到'} {transferResult.nodeName}：
                        <code className="ml-1 font-mono">
                          {transferResult.direction === 'push'
                            ? transferResult.remoteNasDir
                            : transferResult.localTargetDir || transferResult.remoteNasDir}
                        </code>{' '}
                        （{transferResult.transferredFiles.length} 个文件，{formatBytes(transferResult.totalBytes)}，{transferResult.speedMBps} MB/s）
                      </span>
                      {transferResult.direction === 'pull' && transferResult.nodeId === 'local' && transferResult.localTargetDir && (
                        <button
                          type="button"
                          onClick={() => void openExternalPath(transferResult.localTargetDir!)}
                          className="inline-flex items-center gap-1 rounded-lg border border-emerald-400/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-200 hover:bg-emerald-500/25"
                        >
                          <FolderOpen className="h-3 w-3" />
                          <span>打开目录</span>
                        </button>
                      )}
                    </div>
                  ) : (
                    <span>传输失败：{transferResult.error || '未知错误'}</span>
                  )}
                </div>
              )}

              {transferErr && (
                <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                  {transferErr}
                </div>
              )}

              {browseErr && (
                <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                  {browseErr}
                </div>
              )}

              {/* Inline manifest.json summary if present in current archive dir */}
              {manifest && (
                <div className="rounded-xl border border-[#5CC6FC]/35 bg-[#5CC6FC]/10 p-3 text-xs space-y-1">
                  <div className="flex items-center justify-between font-semibold text-[#7AD3FF]">
                    <span>任务归档清单（manifest.json）</span>
                    <span className="font-mono text-[10.5px] opacity-85">
                      {String(manifest.createdAt ?? '')}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--text-secondary)]">
                    {manifest.nodeName ? <span>来源节点：{String(manifest.nodeName)}</span> : null}
                    {manifest.jobId ? <span className="font-mono">Job: {String(manifest.jobId)}</span> : null}
                    {manifest.fileCount !== undefined ? <span>文件数：{String(manifest.fileCount)}</span> : null}
                    {typeof manifest.totalBytes === 'number' ? (
                      <span>总大小：{formatBytes(manifest.totalBytes)}</span>
                    ) : null}
                  </div>
                </div>
              )}

              {/* Entries List */}
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 divide-y divide-[var(--border-subtle)]">
                {loadingBrowse ? (
                  <div className="flex items-center justify-center py-10 text-xs text-[var(--text-muted)]">
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    正在读取 NAS 目录...
                  </div>
                ) : entries.length === 0 ? (
                  <div className="py-10 text-center text-xs text-[var(--text-muted)]">当前目录为空</div>
                ) : (
                  entries.map((entry) => (
                    <div
                      key={entry.path}
                      className="flex items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-[var(--bg-hover)]/60"
                    >
                      <button
                        type="button"
                        onClick={() => entry.isDir && void loadBrowseDir(entry.path)}
                        className={`flex min-w-0 flex-1 items-center gap-2 text-left ${
                          entry.isDir ? 'cursor-pointer' : 'cursor-default'
                        }`}
                      >
                        {entry.isDir ? (
                          <Folder className="h-4 w-4 shrink-0 text-[#5CC6FC]" />
                        ) : (
                          <FileText className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                        )}
                        <span className="truncate font-mono text-[12px] text-[var(--text-primary)]">
                          {entry.name}
                        </span>
                      </button>
                      <div className="flex shrink-0 items-center gap-3 text-[11px] text-[var(--text-muted)]">
                        {!entry.isDir && <span className="font-mono">{formatBytes(entry.size)}</span>}
                        {entry.mtime && <span className="hidden font-mono sm:inline">{entry.mtime}</span>}
                        {browsePath !== '/' && (
                          <button
                            type="button"
                            disabled={transferBusy !== null}
                            onClick={() => void handlePullEntry(entry)}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
                          >
                            {transferBusy === entry.path ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Download className="h-3 w-3 text-[#5CC6FC]" />
                            )}
                            <span>拉取</span>
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
