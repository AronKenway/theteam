import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bot,
  Check,
  Copy,
  Cpu,
  Download,
  FolderOpen,
  HardDrive,
  KeyRound,
  Laptop,
  Loader2,
  Moon,
  Play,
  Plus,
  RefreshCw,
  Server,
  Sparkles,
  Square,
  Sun,
  Terminal,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  ComputeJobKind,
  ComputeJobRecord,
  ComputeNode,
  ComputeNodeMetrics,
  ComputeOsHint,
} from '@theteam/shared';
import {
  computeApi,
  pickLocalFolder,
  type AiIntegrationKit,
  type ComputeClientHealth,
  type ComputeClientSettings,
} from './api';

type MainTab = 'ai-connect' | 'status' | 'jobs';

function formatMemoryGB(mb?: number): string {
  if (mb === undefined || !Number.isFinite(mb)) return '-';
  return `${(mb / 1024).toFixed(1)} GB`;
}

function formatTimeShort(iso?: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return iso;
  }
}

export default function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('theteam-compute-theme');
    return saved === 'light' ? 'light' : 'dark';
  });
  const [health, setHealth] = useState<ComputeClientHealth | null>(null);
  const [daemonError, setDaemonError] = useState<string | null>(null);
  const [nodes, setNodes] = useState<ComputeNode[]>([]);
  const [localMetrics, setLocalMetrics] = useState<ComputeNodeMetrics | null>(null);
  const [metricsByNode, setMetricsByNode] = useState<Record<string, ComputeNodeMetrics>>({});
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [selectedId, setSelectedId] = useState<'local' | string>('local');
  const [mainTab, setMainTab] = useState<MainTab>('ai-connect');
  const [settings, setSettings] = useState<ComputeClientSettings>({});
  const [workspaceInput, setWorkspaceInput] = useState('');
  const [aiKit, setAiKit] = useState<AiIntegrationKit | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Invite modal / form state
  const [viewMode, setViewMode] = useState<'detail' | 'import-invite' | 'add-direct'>('detail');
  const [inviteCode, setInviteCode] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [importing, setImporting] = useState(false);
  const [importErr, setImportErr] = useState<string | null>(null);

  // Manual direct node form state
  const [directName, setDirectName] = useState('实验室算力机');
  const [directHost, setDirectHost] = useState('');
  const [directPort, setDirectPort] = useState(47921);
  const [directToken, setDirectToken] = useState('');
  const [directOs, setDirectOs] = useState<ComputeOsHint>('windows');
  const [savingDirect, setSavingDirect] = useState(false);
  const [directErr, setDirectErr] = useState<string | null>(null);

  // Jobs tab state
  const [jobs, setJobs] = useState<ComputeJobRecord[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [jobKind, setJobKind] = useState<ComputeJobKind>('matlab');
  const [jobCmd, setJobCmd] = useState('disp(gpuDevice)');
  const [startingJob, setStartingJob] = useState(false);
  const [jobErr, setJobErr] = useState<string | null>(null);
  const [activeLogJobId, setActiveLogJobId] = useState<string | null>(null);
  const [logContent, setLogContent] = useState('');
  const [logOffset, setLogOffset] = useState(0);
  const logRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('theteam-compute-theme', theme);
  }, [theme]);

  const selectedNode = useMemo(
    () => (selectedId === 'local' ? null : nodes.find((n) => n.id === selectedId) ?? null),
    [nodes, selectedId],
  );
  const activeTargetId = selectedId === 'local' ? 'local' : selectedNode?.id ?? 'local';
  const activeMetrics = selectedId === 'local' ? localMetrics : metricsByNode[selectedId] ?? null;

  const probeNode = useCallback(async (nodeId: string, silent = false) => {
    if (!silent) setProbingIds((p) => ({ ...p, [nodeId]: true }));
    try {
      const { metrics } = await computeApi.getNodeMetrics(nodeId);
      setMetricsByNode((p) => ({ ...p, [nodeId]: metrics }));
      return metrics;
    } catch (err) {
      if (silent) return undefined;
      const fallback: ComputeNodeMetrics = {
        nodeId,
        name: nodeId,
        online: false,
        route: 'offline',
        gpus: [],
        runtimes: {},
        activeJobsCount: 0,
        error: err instanceof Error ? err.message : String(err),
        checkedAt: new Date().toISOString(),
      };
      setMetricsByNode((p) => ({ ...p, [nodeId]: fallback }));
      return fallback;
    } finally {
      if (!silent) setProbingIds((p) => ({ ...p, [nodeId]: false }));
    }
  }, []);

  const refreshAiKit = useCallback(async (wsDir?: string, nodeId?: string) => {
    try {
      const { kit } = await computeApi.getAiKit({
        workspaceDir: wsDir,
        nodeId: nodeId === 'local' ? undefined : nodeId,
      });
      setAiKit(kit);
    } catch {
      // ignore
    }
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [h, localRes, nodesRes, setRes] = await Promise.all([
        computeApi.health(),
        computeApi.getLocalMetrics(),
        computeApi.listNodes(),
        computeApi.getSettings(),
      ]);
      setHealth(h);
      setDaemonError(null);
      setLocalMetrics(localRes.metrics);
      setNodes(nodesRes.nodes);
      setSettings(setRes.settings);
      setWorkspaceInput(setRes.settings.defaultWorkspaceDir || '');

      // Auto-select first remote node on initial load if available
      setSelectedId((prev) => {
        if (prev !== 'local' && nodesRes.nodes.some((n) => n.id === prev)) return prev;
        return nodesRes.nodes[0]?.id ?? 'local';
      });

      await Promise.all(nodesRes.nodes.map((n) => probeNode(n.id)));
      await refreshAiKit(setRes.settings.defaultWorkspaceDir, setRes.settings.defaultNodeId ?? nodesRes.nodes[0]?.id);
    } catch (err) {
      setDaemonError(err instanceof Error ? err.message : '无法连接本地算力桥服务');
    }
  }, [probeNode, refreshAiKit]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // If the embedded bridge takes a moment longer on cold start, retry automatically.
  useEffect(() => {
    if (!daemonError) return;
    const timer = window.setTimeout(() => {
      void refreshAll();
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [daemonError, refreshAll]);

  // Auto-refresh live metrics every 5s
  useEffect(() => {
    const timer = window.setInterval(() => {
      void computeApi
        .getLocalMetrics()
        .then(({ metrics }) => setLocalMetrics(metrics))
        .catch(() => {});
      if (selectedId !== 'local' && metricsByNode[selectedId]?.online) {
        void probeNode(selectedId, true);
      }
    }, 5000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, probeNode]);

  const refreshJobs = useCallback(async (targetId: string) => {
    setLoadingJobs(true);
    setJobErr(null);
    try {
      const { jobs: list } = await computeApi.listJobs(targetId);
      setJobs(list);
    } catch (err) {
      setJobErr(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingJobs(false);
    }
  }, []);

  useEffect(() => {
    if (viewMode === 'detail' && mainTab === 'jobs') {
      void refreshJobs(activeTargetId);
    }
  }, [viewMode, mainTab, activeTargetId, refreshJobs]);

  // Live log tailing
  useEffect(() => {
    if (viewMode !== 'detail' || mainTab !== 'jobs' || !activeLogJobId) return;
    let cancelled = false;
    let curOffset = logOffset;
    let timer: number | null = null;

    const poll = async () => {
      try {
        const res = await computeApi.getJobLogs(activeTargetId, activeLogJobId, curOffset);
        if (cancelled) return;
        if (res.content) {
          setLogContent((prev) => prev + res.content);
          curOffset = res.nextOffset;
          setLogOffset(res.nextOffset);
          window.setTimeout(() => {
            if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
          }, 20);
        }
        setJobs((prev) => prev.map((j) => (j.id === res.job.id ? res.job : j)));
        if (res.job.status !== 'running' && !res.truncated && timer !== null) {
          window.clearInterval(timer);
          timer = null;
        }
      } catch {
        // ignore transient poll errors
      }
    };
    void poll();
    timer = window.setInterval(() => void poll(), activeTargetId === 'local' ? 1200 : 1800);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, mainTab, activeTargetId, activeLogJobId]);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      // ignore
    }
  };

  const downloadFile = (filename: string, content: string) => {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleSaveWorkspaceDir = async (dir: string) => {
    setWorkspaceInput(dir);
    try {
      const { settings: saved } = await computeApi.saveSettings({
        defaultWorkspaceDir: dir,
        defaultNodeId: selectedId === 'local' ? settings.defaultNodeId : selectedId,
      });
      setSettings(saved);
      await refreshAiKit(saved.defaultWorkspaceDir, selectedId === 'local' ? saved.defaultNodeId : selectedId);
    } catch {
      // ignore
    }
  };

  const handlePickWorkspace = async () => {
    const picked = await pickLocalFolder();
    if (picked) {
      await handleSaveWorkspaceDir(picked);
    }
  };

  const handleImportInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteCode.trim() || importing) return;
    setImporting(true);
    setImportErr(null);
    try {
      const { node, metrics } = await computeApi.importInvite(inviteCode.trim(), inviteName.trim() || undefined);
      setNodes((prev) => {
        const exists = prev.some((x) => x.id === node.id);
        return exists ? prev.map((x) => (x.id === node.id ? node : x)) : [node, ...prev];
      });
      setMetricsByNode((prev) => ({ ...prev, [node.id]: metrics }));
      await computeApi.saveSettings({ defaultNodeId: node.id });
      setInviteCode('');
      setInviteName('');
      setViewMode('detail');
      setSelectedId(node.id);
      setMainTab('ai-connect');
      await refreshAiKit(workspaceInput, node.id);
    } catch (err) {
      setImportErr(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  const handleAddDirectNode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!directHost.trim() || !directToken.trim() || savingDirect) {
      setDirectErr('请填写算力机 IP/域名 与 Bearer 令牌');
      return;
    }
    setSavingDirect(true);
    setDirectErr(null);
    try {
      const { node } = await computeApi.saveNode({
        name: directName.trim() || '直连算力机',
        connectionMode: 'direct',
        directHost: directHost.trim(),
        agentPort: Number(directPort) || 47921,
        authToken: directToken.trim(),
        osHint: directOs,
        role: 'member',
      });
      setNodes((prev) => [node, ...prev.filter((x) => x.id !== node.id)]);
      setViewMode('detail');
      setSelectedId(node.id);
      setDirectToken('');
      await probeNode(node.id);
      await refreshAiKit(workspaceInput, node.id);
    } catch (err) {
      setDirectErr(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingDirect(false);
    }
  };

  const handleDeleteNode = async (node: ComputeNode) => {
    if (!window.confirm(`确定移除算力节点「${node.name}」吗？（不会影响算力机上的文件）`)) return;
    await computeApi.deleteNode(node.id);
    const rest = nodes.filter((x) => x.id !== node.id);
    setNodes(rest);
    if (selectedId === node.id) {
      setSelectedId(rest[0]?.id ?? 'local');
    }
  };

  const handleRunJob = async () => {
    if (!jobCmd.trim() || startingJob) return;
    setStartingJob(true);
    setJobErr(null);
    try {
      const { job } = await computeApi.runJob(activeTargetId, {
        kind: jobKind,
        command: jobCmd.trim(),
        subdir: activeTargetId === 'local' ? workspaceInput || undefined : undefined,
      });
      setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
      setActiveLogJobId(job.id);
      setLogContent('');
      setLogOffset(0);
    } catch (err) {
      setJobErr(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingJob(false);
    }
  };

  const handleKillJob = async (jobId: string) => {
    try {
      const { job } = await computeApi.killJob(activeTargetId, jobId);
      setJobs((prev) => prev.map((j) => (j.id === job.id ? job : j)));
    } catch (err) {
      setJobErr(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    try {
      await computeApi.deleteJob(activeTargetId, jobId);
      setJobs((prev) => prev.filter((j) => j.id !== jobId));
      if (activeLogJobId === jobId) {
        setActiveLogJobId(null);
        setLogContent('');
        setLogOffset(0);
      }
    } catch (err) {
      setJobErr(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex h-full flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Top Bar */}
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/80 px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-[#3186FF] to-[#9B72CB] text-white shadow-sm">
            <Server className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold">
              <span>奇迹算力桥 · The Team Compute</span>
              {health ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-medium text-emerald-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  127.0.0.1:{health.port} · MCP 就绪
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-300">
                  正在连接本地桥...
                </span>
              )}
            </div>
            <div className="text-[11px] text-[var(--text-muted)]">
              单 AI 用户的轻量算力桥 · 粘贴邀请码即连实验室 GPU，一键复制 Prompt / MCP 给你的 Claude Code、Cursor、Antigravity 或 Codex
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void refreshAll()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>刷新全部</span>
          </button>
          <button
            type="button"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            title="切换深色/浅色主题"
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>
        </div>
      </header>

      {daemonError && (
        <div className="border-b border-rose-500/35 bg-rose-500/12 px-4 py-2 text-xs text-rose-300">
          {daemonError}（请稍候点右上角「刷新全部」重试）
        </div>
      )}

      {/* Main Split Layout */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Sidebar */}
        <aside className="flex w-76 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/60 p-3">
          <div className="mb-2 px-1 text-[11px] font-medium text-[var(--text-muted)]">本机设备</div>
          <button
            type="button"
            onClick={() => {
              setViewMode('detail');
              setSelectedId('local');
            }}
            className={`mb-3 flex w-full flex-col rounded-xl border p-3 text-left transition ${
              viewMode === 'detail' && selectedId === 'local'
                ? 'border-[var(--accent)]/65 bg-[var(--bg-active)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 hover:bg-[var(--bg-hover)]'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Laptop className="h-4 w-4 text-[var(--accent)]" />
                <span className="text-xs font-semibold">本机设备</span>
              </div>
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                LOCAL
              </span>
            </div>
            {localMetrics ? (
              <div className="mt-2 space-y-1.5">
                <div className="flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
                  <span>CPU {localMetrics.cpuCores ?? '?'}核</span>
                  <span className="font-mono">
                    {localMetrics.cpuPercent !== undefined ? `${localMetrics.cpuPercent}%` : '-'} · 内存{' '}
                    {formatMemoryGB(localMetrics.memoryUsedMB)}/{formatMemoryGB(localMetrics.memoryTotalMB)}
                  </span>
                </div>
                <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
                  <div
                    className="h-full rounded-full bg-[#5CC6FC] transition-all"
                    style={{ width: `${Math.min(100, Math.round(localMetrics.cpuPercent ?? 0))}%` }}
                  />
                </div>
                {localMetrics.gpus[0] && (
                  <div>
                    <div className="flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
                      <span className="truncate">{localMetrics.gpus[0].name}</span>
                      <span className="shrink-0 font-mono">
                        {(localMetrics.gpus[0].memoryUsedMiB / 1024).toFixed(1)}/
                        {(localMetrics.gpus[0].memoryTotalMiB / 1024).toFixed(0)}G · {localMetrics.gpus[0].utilizationPct}%
                      </span>
                    </div>
                    <div className="mt-0.5 h-1 w-full overflow-hidden rounded-full bg-white/10">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-[#5CC6FC] to-[#9B72CB] transition-all"
                        style={{
                          width: `${Math.min(
                            100,
                            Math.round(
                              (localMetrics.gpus[0].memoryUsedMiB / Math.max(1, localMetrics.gpus[0].memoryTotalMiB)) *
                                100,
                            ),
                          )}%`,
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="mt-1.5 text-[11px] text-[var(--text-muted)]">正在采集硬件信息...</div>
            )}
          </button>

          <div className="mb-2 flex items-center justify-between px-1">
            <span className="text-[11px] font-medium text-[var(--text-muted)]">
              已连算力节点 ({nodes.length})
            </span>
          </div>

          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
            {nodes.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-card)]/40 p-4 text-center text-[11px] leading-relaxed text-[var(--text-muted)]">
                尚未连接任何远程算力机。
                <br />
                点击下方「粘贴邀请码一键连接」即可接入实验室 GPU！
              </div>
            ) : (
              nodes.map((node) => {
                const m = metricsByNode[node.id];
                const probing = Boolean(probingIds[node.id]);
                const isSelected = viewMode === 'detail' && selectedId === node.id;
                const gpu0 = m?.gpus?.[0];
                return (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => {
                      setViewMode('detail');
                      setSelectedId(node.id);
                      void refreshAiKit(workspaceInput, node.id);
                    }}
                    className={`flex w-full flex-col rounded-xl border p-3 text-left transition ${
                      isSelected
                        ? 'border-[var(--accent)]/65 bg-[var(--bg-active)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold">{node.name}</span>
                      {m?.online ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                          在线
                        </span>
                      ) : probing ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                      ) : (
                        <span className="rounded-full bg-zinc-500/15 px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                          离线
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                      <span>{node.connectionMode === 'vps-relay' ? '加密中继' : '直连'}</span>
                      <span>·</span>
                      <span className="uppercase">{node.osHint}</span>
                      {node.memberUserId && (
                        <span className="rounded-full bg-sky-500/15 px-1.5 font-mono text-[9.5px] text-sky-300">
                          @{node.memberUserId}
                        </span>
                      )}
                      {m?.activeJobsCount ? (
                        <span className="ml-auto rounded-full bg-amber-500/20 px-1.5 font-medium text-amber-300">
                          全机 {m.activeJobsCount} 任务
                        </span>
                      ) : null}
                    </div>
                    {m?.online && (
                      <div className="mt-2 space-y-1.5">
                        <div className="flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
                          <span>CPU {m.cpuCores ?? '?'}核</span>
                          <span className="font-mono">
                            {m.cpuPercent !== undefined ? `${m.cpuPercent}%` : '-'} · 内存{' '}
                            {formatMemoryGB(m.memoryUsedMB)}/{formatMemoryGB(m.memoryTotalMB)}
                          </span>
                        </div>
                        <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
                          <div
                            className="h-full rounded-full bg-[#5CC6FC] transition-all"
                            style={{ width: `${Math.min(100, Math.round(m.cpuPercent ?? 0))}%` }}
                          />
                        </div>
                        {gpu0 && (
                          <div>
                            <div className="flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
                              <span className="truncate">{gpu0.name}</span>
                              <span className="shrink-0 font-mono">
                                {(gpu0.memoryUsedMiB / 1024).toFixed(1)}/{(gpu0.memoryTotalMiB / 1024).toFixed(0)}G ·{' '}
                                {gpu0.utilizationPct}%
                              </span>
                            </div>
                            <div className="mt-0.5 h-1 w-full overflow-hidden rounded-full bg-white/10">
                              <div
                                className="h-full rounded-full bg-gradient-to-r from-[#5CC6FC] to-[#9B72CB] transition-all"
                                style={{
                                  width: `${Math.min(
                                    100,
                                    Math.round((gpu0.memoryUsedMiB / Math.max(1, gpu0.memoryTotalMiB)) * 100),
                                  )}%`,
                                }}
                              />
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>

          <div className="mt-3 space-y-1.5">
            <button
              type="button"
              onClick={() => {
                setViewMode('import-invite');
                setImportErr(null);
              }}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3 py-2 text-xs font-semibold text-white transition hover:opacity-90"
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span>粘贴邀请码一键连接</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setViewMode('add-direct');
                setDirectErr(null);
              }}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>手动添加直连算力机</span>
            </button>
          </div>
        </aside>

        {/* Right Detail Panel */}
        <main className="min-w-0 flex-1 overflow-y-auto p-5">
          {viewMode === 'import-invite' ? (
            <form onSubmit={(e) => void handleImportInvite(e)} className="mx-auto max-w-2xl space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-[#5CC6FC]" />
                  <h2 className="text-base font-semibold">粘贴邀请码 · 一键接入实验室算力机</h2>
                </div>
                <button
                  type="button"
                  onClick={() => setViewMode('detail')}
                  className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="rounded-xl border border-[#5CC6FC]/30 bg-[#5CC6FC]/10 p-3.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                向管理员获取 <code className="font-mono text-[#5CC6FC]">theteam-compute://v1/...</code> 邀请码并粘贴到下方：
                <br />• 你的文件与作业运行在专属隔离目录中，与其他同学互不覆盖；
                <br />• 接入后即可到「AI 一键接入」页复制 Prompt 或 MCP 配置，让你的 AI 自动调用算力！
              </div>
              {importErr && (
                <div className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-xs text-rose-300">
                  {importErr}
                </div>
              )}
              <div>
                <label className="mb-1 block text-xs text-[var(--text-secondary)]">算力邀请码</label>
                <textarea
                  rows={4}
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                  placeholder="粘贴 theteam-compute://v1/..."
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] p-3 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-[var(--text-secondary)]">自定义显示名（可选）</label>
                <input
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                  placeholder="留空则使用默认名称（如 实验室算力机）"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setViewMode('detail')}
                  className="rounded-xl border border-[var(--border-subtle)] px-4 py-2 text-xs text-[var(--text-secondary)]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={importing || !inviteCode.trim()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                >
                  {importing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>导入并连接</span>
                </button>
              </div>
            </form>
          ) : viewMode === 'add-direct' ? (
            <form onSubmit={(e) => void handleAddDirectNode(e)} className="mx-auto max-w-xl space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold">手动添加局域网 / 公网直连算力机</h2>
                <button
                  type="button"
                  onClick={() => setViewMode('detail')}
                  className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              {directErr && (
                <div className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-xs text-rose-300">
                  {directErr}
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-xs text-[var(--text-secondary)]">设备名称</label>
                  <input
                    value={directName}
                    onChange={(e) => setDirectName(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-2 text-xs outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-[var(--text-secondary)]">操作系统</label>
                  <select
                    value={directOs}
                    onChange={(e) => setDirectOs(e.target.value as ComputeOsHint)}
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-2 text-xs outline-none"
                  >
                    <option value="windows">Windows</option>
                    <option value="linux">Linux</option>
                    <option value="macos">macOS</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="mb-1 block text-xs text-[var(--text-secondary)]">算力机 IP / 域名</label>
                  <input
                    value={directHost}
                    onChange={(e) => setDirectHost(e.target.value)}
                    placeholder="例如 192.168.3.37"
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-2 font-mono text-xs outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-[var(--text-secondary)]">端口</label>
                  <input
                    type="number"
                    value={directPort}
                    onChange={(e) => setDirectPort(Number(e.target.value) || 47921)}
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-2 font-mono text-xs outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs text-[var(--text-secondary)]">成员 Bearer Token</label>
                <input
                  value={directToken}
                  onChange={(e) => setDirectToken(e.target.value)}
                  placeholder="输入算力机签发的访问令牌"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-2 font-mono text-xs outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setViewMode('detail')}
                  className="rounded-xl border border-[var(--border-subtle)] px-4 py-2 text-xs text-[var(--text-secondary)]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={savingDirect}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                >
                  {savingDirect && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>保存并连接</span>
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              {/* Selected Device Header */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-base font-semibold">
                      {selectedNode ? selectedNode.name : '本机设备'}
                    </h2>
                    {selectedNode?.memberUserId && (
                      <span className="rounded-full bg-sky-500/15 px-2 py-0.5 font-mono text-[10.5px] font-medium text-sky-300">
                        成员隔离 · @{selectedNode.memberUserId}
                      </span>
                    )}
                    {selectedNode ? (
                      activeMetrics?.online ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-400">
                          <Wifi className="h-3 w-3" />
                          {activeMetrics.route === 'direct' ? '直连在线' : '加密中继在线'}
                          {activeMetrics.latencyMs !== undefined ? ` · ${activeMetrics.latencyMs}ms` : ''}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-zinc-500/15 px-2 py-0.5 text-[11px] text-[var(--text-muted)]">
                          <WifiOff className="h-3 w-3" />
                          未连线
                        </span>
                      )
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-400">
                        本机在线
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 text-xs text-[var(--text-muted)]">
                    {selectedNode
                      ? activeMetrics?.online
                        ? `整机运行中任务 ${activeMetrics.activeJobsCount} 个${activeMetrics.myActiveJobsCount !== undefined ? `（其中我的 ${activeMetrics.myActiveJobsCount} 个）` : ''}`
                        : activeMetrics?.error || '点击右侧「检测连接」重试'
                      : '查看本机硬件占用，或通过下方「AI 一键接入」把本机与远程算力一起交给你的 AI 调度'}
                  </div>
                </div>
                {selectedNode && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={Boolean(probingIds[selectedNode.id])}
                      onClick={() => void probeNode(selectedNode.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${probingIds[selectedNode.id] ? 'animate-spin' : ''}`}
                      />
                      <span>检测连接</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteNode(selectedNode)}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-1.5 text-rose-400 hover:border-rose-500/40 hover:bg-rose-500/10"
                      title="移除此节点"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {/* Navigation Tabs */}
              <div className="flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 p-1">
                {(
                  [
                    { id: 'ai-connect', label: '把算力交给我的 AI（Prompt & MCP）', icon: Sparkles },
                    { id: 'status', label: '硬件状态与实时占用', icon: Activity },
                    { id: 'jobs', label: '后台任务与实时日志', icon: Terminal },
                  ] as const
                ).map((tab) => {
                  const Icon = tab.icon;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => {
                        setMainTab(tab.id);
                        if (tab.id === 'ai-connect') {
                          void refreshAiKit(workspaceInput, selectedId === 'local' ? settings.defaultNodeId : selectedId);
                        }
                      }}
                      className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                        mainTab === tab.id
                          ? 'bg-[var(--bg-active)] text-[var(--text-primary)] shadow-sm'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>{tab.label}</span>
                    </button>
                  );
                })}
              </div>

              {/* TAB 1: AI Integration (Copy Prompt / Export Skill / Copy MCP JSON) */}
              {mainTab === 'ai-connect' && (
                <div className="space-y-4">
                  {/* Workspace Selector */}
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/80 p-4 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs font-semibold">1. 指定你的本地项目目录（AI 跑远程任务前自动增量同步这里的代码）</div>
                      <button
                        type="button"
                        onClick={() => void handlePickWorkspace()}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:border-[var(--accent)]"
                      >
                        <FolderOpen className="h-3.5 w-3.5 text-[#5CC6FC]" />
                        <span>选择文件夹</span>
                      </button>
                    </div>
                    <div className="flex gap-2">
                      <input
                        value={workspaceInput}
                        onChange={(e) => setWorkspaceInput(e.target.value)}
                        onBlur={() => void handleSaveWorkspaceDir(workspaceInput)}
                        placeholder="例如 D:\Research\my_matlab_project（可留空，调用时由 AI 传入）"
                        className="min-w-0 flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                      <button
                        type="button"
                        onClick={() => void handleSaveWorkspaceDir(workspaceInput)}
                        className="rounded-xl bg-[var(--accent-solid)] px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90"
                      >
                        更新 Prompt
                      </button>
                    </div>
                  </div>

                  {/* Option A: Universal AI Prompt */}
                  <div className="rounded-xl border border-[#5CC6FC]/35 bg-gradient-to-br from-[#5CC6FC]/8 via-[var(--bg-card)] to-[#9B72CB]/8 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2 text-xs font-semibold">
                          <Bot className="h-4 w-4 text-[#5CC6FC]" />
                          <span>方式 A · 通用 Prompt（复制发给任何 AI 立刻生效）</span>
                        </div>
                        <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                          适用 Claude Code、Cursor、Antigravity、Codex、Cline、Windsurf 等所有带终端/工具的 AI；直接贴进对话开头或项目规范文件即可。
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={!aiKit}
                          onClick={() => aiKit && void copyText('prompt', aiKit.promptText)}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                        >
                          {copiedKey === 'prompt' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                          <span>{copiedKey === 'prompt' ? '已复制 Prompt！' : '一键复制 AI Prompt'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={!aiKit}
                          onClick={() => aiKit && downloadFile('SKILL.md', aiKit.skillMarkdown)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-45"
                        >
                          <Download className="h-3.5 w-3.5" />
                          <span>导出 SKILL.md</span>
                        </button>
                      </div>
                    </div>
                    <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--border-subtle)] bg-black/45 p-3 font-mono text-[11px] leading-relaxed text-zinc-200">
                      {aiKit?.promptText || '正在生成接入 Prompt...'}
                    </pre>
                  </div>

                  {/* Option B: Native MCP Server Config */}
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/80 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-semibold">
                          方式 B · 原生 MCP 自动接入（Cursor / Claude Code / Antigravity / Codex 推荐）
                        </div>
                        <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                          本软件已自动在 <code className="font-mono text-[#5CC6FC]">{aiKit?.mcpUrl || 'http://127.0.0.1:47980/mcp'}</code> 启动标准 MCP 服务，直接提供 5 个原生算力工具（零命令行转义、体验最佳）。
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={!aiKit}
                          onClick={() => aiKit && void copyText('mcp-json', aiKit.mcpConfigJson)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs font-medium hover:border-[var(--accent)]"
                        >
                          {copiedKey === 'mcp-json' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                          <span>{copiedKey === 'mcp-json' ? '已复制 JSON' : '复制 MCP JSON'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={!aiKit}
                          onClick={() => aiKit && void copyText('claude-cmd', aiKit.claudeCodeMcpCommand)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                        >
                          {copiedKey === 'claude-cmd' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                          <span>{copiedKey === 'claude-cmd' ? '已复制命令' : '复制 Claude Code 安装命令'}</span>
                        </button>
                      </div>
                    </div>
                    <pre className="overflow-auto rounded-xl border border-[var(--border-subtle)] bg-black/45 p-3 font-mono text-[11px] text-zinc-200">
                      {aiKit?.mcpConfigJson || '{}'}
                    </pre>
                  </div>
                </div>
              )}

              {/* TAB 2: Hardware Status */}
              {mainTab === 'status' && <MetricsCards metrics={activeMetrics} />}

              {/* TAB 3: Background Jobs & Live Logs */}
              {mainTab === 'jobs' && (
                <div className="space-y-4">
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/75 p-3.5 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold">快捷下发后台计算任务</span>
                      <div className="flex items-center gap-1.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => {
                            setJobKind('matlab');
                            setJobCmd('disp(gpuDevice)');
                          }}
                          className="rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-[var(--text-secondary)] hover:border-[var(--accent)]"
                        >
                          测 MATLAB GPU
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setJobKind('python');
                            setJobCmd('import platform, os; print(platform.node(), os.cpu_count())');
                          }}
                          className="rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-[var(--text-secondary)] hover:border-[var(--accent)]"
                        >
                          测 Python
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <select
                        value={jobKind}
                        onChange={(e) => setJobKind(e.target.value as ComputeJobKind)}
                        className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 py-2 text-xs outline-none"
                      >
                        <option value="matlab">MATLAB (-batch)</option>
                        <option value="python">Python</option>
                        <option value="shell">PowerShell / Shell</option>
                      </select>
                      <input
                        value={jobCmd}
                        onChange={(e) => setJobCmd(e.target.value)}
                        placeholder="输入命令或脚本..."
                        className="min-w-0 flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs outline-none focus:border-[var(--accent)]"
                      />
                      <button
                        type="button"
                        disabled={startingJob || !jobCmd.trim()}
                        onClick={() => void handleRunJob()}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                      >
                        {startingJob ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                        <span>后台运行</span>
                      </button>
                    </div>
                    {jobErr && (
                      <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-[11px] text-rose-300">
                        {jobErr}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/65 p-3">
                      <div className="mb-2 flex items-center justify-between">
                        <span className="text-xs font-semibold">我的作业记录 ({jobs.length})</span>
                        <div className="flex items-center gap-2">
                          {jobs.some((j) => j.status === 'failed' || j.status === 'killed') && (
                            <button
                              type="button"
                              onClick={async () => {
                                await computeApi.cleanupJobs(activeTargetId, ['failed', 'killed']);
                                void refreshJobs(activeTargetId);
                              }}
                              className="inline-flex items-center gap-1 text-[11px] text-rose-300 hover:text-rose-200"
                            >
                              <Trash2 className="h-3 w-3" />
                              清理失败
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void refreshJobs(activeTargetId)}
                            className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          >
                            <RefreshCw className={`h-3 w-3 ${loadingJobs ? 'animate-spin' : ''}`} />
                            刷新
                          </button>
                        </div>
                      </div>
                      <div className="max-h-72 space-y-1.5 overflow-y-auto">
                        {jobs.length === 0 ? (
                          <div className="py-10 text-center text-[11px] text-[var(--text-muted)]">
                            暂无作业记录
                          </div>
                        ) : (
                          jobs.map((job) => (
                            <div
                              key={job.id}
                              onClick={() => {
                                setActiveLogJobId(job.id);
                                setLogContent('');
                                setLogOffset(0);
                              }}
                              className={`cursor-pointer rounded-lg border p-2.5 transition ${
                                activeLogJobId === job.id
                                  ? 'border-[var(--accent)]/60 bg-[var(--bg-active)]'
                                  : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 hover:bg-[var(--bg-hover)]'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-xs font-medium">{job.label}</span>
                                <span
                                  className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                                    job.status === 'running'
                                      ? 'bg-amber-500/20 text-amber-300'
                                      : job.status === 'completed'
                                        ? 'bg-emerald-500/15 text-emerald-400'
                                        : 'bg-rose-500/15 text-rose-300'
                                  }`}
                                >
                                  {job.status === 'running'
                                    ? '运行中'
                                    : job.status === 'completed'
                                      ? '已完成'
                                      : job.status === 'killed'
                                        ? '已终止'
                                        : `失败 (${job.exitCode ?? '?'})`}
                                </span>
                              </div>
                              <div className="mt-1 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                                <span className="font-mono uppercase">
                                  {job.kind} · {formatTimeShort(job.startedAt)}
                                </span>
                                {job.status === 'running' ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleKillJob(job.id);
                                    }}
                                    className="inline-flex items-center gap-0.5 rounded bg-rose-500/15 px-1.5 py-0.5 text-rose-300 hover:bg-rose-500/25"
                                  >
                                    <Square className="h-2.5 w-2.5 fill-current" />
                                    终止
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleDeleteJob(job.id);
                                    }}
                                    className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-300"
                                  >
                                    <Trash2 className="h-2.5 w-2.5" />
                                    删除
                                  </button>
                                )}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </div>

                    <div className="flex flex-col rounded-xl border border-[var(--border-subtle)] bg-black/50 p-3">
                      <div className="mb-1.5 text-[11px] text-zinc-400">
                        实时输出日志 {activeLogJobId ? `(#${activeLogJobId})` : ''}
                      </div>
                      <pre
                        ref={logRef}
                        className="h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-zinc-200"
                      >
                        {activeLogJobId ? logContent || '等待输出...' : '点击左侧任意任务查看实时日志'}
                      </pre>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

function MetricsCards({ metrics }: { metrics: ComputeNodeMetrics | null }) {
  if (!metrics) {
    return (
      <div className="flex items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/40 py-10 text-xs text-[var(--text-muted)]">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-[var(--accent)]" />
        正在采集硬件状态...
      </div>
    );
  }
  const memPct =
    metrics.memoryUsedMB && metrics.memoryTotalMB
      ? Math.min(100, Math.round((metrics.memoryUsedMB / metrics.memoryTotalMB) * 100))
      : 0;

  return (
    <div className="space-y-4">
      {metrics.gpus.length > 0 ? (
        <div className="space-y-2.5">
          {metrics.gpus.map((gpu) => {
            const vramPct = Math.min(100, Math.round((gpu.memoryUsedMiB / Math.max(1, gpu.memoryTotalMiB)) * 100));
            return (
              <div
                key={gpu.index}
                className="rounded-xl border border-[var(--border-strong)] bg-gradient-to-br from-[#5CC6FC]/10 via-[var(--bg-card)] to-[#9B72CB]/10 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)]">
                      GPU {gpu.index}
                    </span>
                    <span className="text-sm font-semibold">{gpu.name}</span>
                  </div>
                  <div className="flex items-center gap-3 font-mono text-[11px] text-[var(--text-secondary)]">
                    <span>利用率 {gpu.utilizationPct}%</span>
                    {gpu.temperatureC !== undefined && <span>{gpu.temperatureC}°C</span>}
                    {gpu.driverVersion && <span className="text-[var(--text-muted)]">驱动 {gpu.driverVersion}</span>}
                  </div>
                </div>
                <div className="mt-3">
                  <div className="mb-1 flex items-center justify-between text-[11px]">
                    <span className="text-[var(--text-muted)]">显存占用</span>
                    <span className="font-mono">
                      {(gpu.memoryUsedMiB / 1024).toFixed(2)} GB / {(gpu.memoryTotalMiB / 1024).toFixed(1)} GB ({vramPct}%)
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-[#5CC6FC] to-[#9B72CB] transition-all"
                      style={{ width: `${vramPct}%` }}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        metrics.online && (
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/50 px-4 py-3 text-xs text-[var(--text-muted)]">
            未检测到 NVIDIA GPU，可作为多核 CPU 节点使用。
          </div>
        )
      )}

      {metrics.online && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/75 p-3.5">
            <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5 text-[#5CC6FC]" />
                <span>CPU</span>
              </span>
              {metrics.cpuPercent !== undefined && <span className="font-mono">{metrics.cpuPercent}%</span>}
            </div>
            <div className="mt-1.5 text-sm font-semibold">{metrics.cpuCores ?? '-'} 逻辑核心</div>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full bg-[#5CC6FC] transition-all"
                style={{ width: `${Math.min(100, Math.round(metrics.cpuPercent ?? 0))}%` }}
              />
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/75 p-3.5">
            <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <Activity className="h-3.5 w-3.5 text-[#9B72CB]" />
                <span>系统内存</span>
              </span>
              {metrics.memoryTotalMB ? <span className="font-mono">{memPct}%</span> : null}
            </div>
            <div className="mt-1.5 text-sm font-semibold">
              {formatMemoryGB(metrics.memoryUsedMB)} / {formatMemoryGB(metrics.memoryTotalMB)}
            </div>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
              <div className="h-full rounded-full bg-[#9B72CB] transition-all" style={{ width: `${memPct}%` }} />
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/75 p-3.5">
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <HardDrive className="h-3.5 w-3.5 text-emerald-400" />
              <span>计算盘剩余空间</span>
            </div>
            <div className="mt-1.5 text-sm font-semibold">
              {metrics.diskFreeGB !== undefined ? `${metrics.diskFreeGB} GB 可用` : '本地工作区'}
            </div>
            <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
              {metrics.diskTotalGB !== undefined ? `总容量 ${metrics.diskTotalGB} GB` : metrics.platform || ''}
            </div>
          </div>
        </div>
      )}

      {metrics.online && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/75 p-3.5">
          <div className="mb-2 text-xs font-semibold">已探测计算运行环境</div>
          <div className="space-y-1.5 font-mono text-[11px]">
            <div className="flex items-center gap-2">
              <span className="w-16 shrink-0 text-[var(--text-muted)]">MATLAB</span>
              <span className={metrics.runtimes.matlab ? 'truncate text-emerald-400' : 'text-[var(--text-muted)]'}>
                {metrics.runtimes.matlab || '未检测到'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-16 shrink-0 text-[var(--text-muted)]">Python</span>
              <span className={metrics.runtimes.python ? 'truncate text-[#5CC6FC]' : 'text-[var(--text-muted)]'}>
                {metrics.runtimes.python || '未检测到'}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
