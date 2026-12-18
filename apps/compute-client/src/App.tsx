import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  HardDrive,
  KeyRound,
  Laptop,
  LayoutGrid,
  Loader2,
  Menu,
  Moon,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Sparkles,
  Square,
  Sun,
  Terminal,
  Trash2,
  Upload,
  UserPlus,
  Users,
  Wifi,
  WifiOff,
  X,
  XCircle,
} from 'lucide-react';
import type {
  ColabStatusSnapshot,
  ComputeJobKind,
  ComputeJobRecord,
  ComputeMemberRecord,
  ComputeNode,
  ComputeNodeMetrics,
  ComputeOsHint,
  ComputeInviteResult,
  GDriveStorageConfig,
  NasStorageConfig,
} from '@theteam/shared';
import {
  computeApi,
  exitComputeApp,
  openExternalUrl,
  pickLocalFolder,
  type AiIntegrationKit,
  type AppUpdateInfo,
  type AppUpdateProgress,
  type ComputeClientHealth,
  type ComputeClientSettings,
} from './api';
import {
  Win11AreaGraph,
  Win11MiniSparkline,
  Win11PerCoreGrid,
  Win11ProgressBar,
} from './components/Win11Charts';
import { ColabBridgeView } from './components/ColabBridgeView';
import { GDriveStorageView } from './components/GDriveStorageView';
import { NasStorageView } from './components/NasStorageView';

type NavTab = 'tasks' | 'performance' | 'ai-connect' | 'nodes' | 'colab' | 'nas' | 'gdrive' | 'members' | 'settings';
type PerfResource = 'cpu' | 'memory' | 'disk' | 'runtimes' | `gpu-${number}`;
type AiKitTab = 'prompt' | 'mcp' | 'skill';

interface TelemetryHistory {
  cpu: number[];
  cores: number[][];
  mem: number[];
  gpus: Record<number, { util: number[]; vram: number[] }>;
}

const MAX_HISTORY_POINTS = 30; // 30 samples * 2s = 60 seconds

function pushSample(arr: number[], value: number): number[] {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  const next = arr.length >= MAX_HISTORY_POINTS ? arr.slice(arr.length - MAX_HISTORY_POINTS + 1) : [...arr];
  next.push(clamped);
  return next;
}

function appendTelemetryHistory(prev: TelemetryHistory | undefined, m: ComputeNodeMetrics): TelemetryHistory {
  const base: TelemetryHistory = prev ?? { cpu: [], cores: [], mem: [], gpus: {} };
  const cpuPct = typeof m.cpuPercent === 'number' ? m.cpuPercent : 0;
  const memPct =
    m.memoryUsedMB !== undefined && m.memoryTotalMB
      ? (m.memoryUsedMB / Math.max(1, m.memoryTotalMB)) * 100
      : 0;

  let nextCores = base.cores;
  if (Array.isArray(m.cpuPerCorePercent) && m.cpuPerCorePercent.length > 0) {
    nextCores = m.cpuPerCorePercent.map((val, idx) => pushSample(base.cores[idx] ?? [], val));
  }

  const nextGpus: Record<number, { util: number[]; vram: number[] }> = { ...base.gpus };
  for (const gpu of m.gpus ?? []) {
    const existing = nextGpus[gpu.index] ?? { util: [], vram: [] };
    const vramPct = (gpu.memoryUsedMiB / Math.max(1, gpu.memoryTotalMiB)) * 100;
    nextGpus[gpu.index] = {
      util: pushSample(existing.util, gpu.utilizationPct ?? 0),
      vram: pushSample(existing.vram, vramPct),
    };
  }

  return {
    cpu: pushSample(base.cpu, cpuPct),
    cores: nextCores,
    mem: pushSample(base.mem, memPct),
    gpus: nextGpus,
  };
}

function formatMemoryGB(mb?: number): string {
  if (mb === undefined || !Number.isFinite(mb)) return '-';
  return `${(mb / 1024).toFixed(1)} GB`;
}

function formatUptime(sec?: number): string {
  if (sec === undefined || !Number.isFinite(sec) || sec < 0) return '--:--:--:--';
  const total = Math.floor(sec);
  const days = Math.floor(total / 86400);
  const hrs = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${days}:${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
}

function formatTimeShort(iso?: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return iso;
  }
}

function formatDuration(startedAt?: string, finishedAt?: string): string {
  if (!startedAt) return '-';
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '-';
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  const sec = Math.max(0, Math.floor((end - start) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const mins = Math.floor(sec / 60);
  const remS = sec % 60;
  if (mins < 60) return `${mins} 分 ${remS} 秒`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return `${hrs} 小时 ${remM} 分`;
}

function heatBgForPct(pct?: number): string {
  if (pct === undefined || pct < 1) return 'transparent';
  if (pct < 20) return 'var(--tm-heat-1)';
  if (pct < 50) return 'var(--tm-heat-2)';
  if (pct < 80) return 'var(--tm-heat-3)';
  return 'var(--tm-heat-4)';
}

export default function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('theteam-compute-theme-v2');
    return saved === 'dark' ? 'dark' : 'light';
  });
  const [defaultStartPage, setDefaultStartPage] = useState<'performance' | 'tasks' | 'ai-connect'>(() => {
    const saved = localStorage.getItem('theteam-compute-start-page');
    if (saved === 'tasks' || saved === 'ai-connect' || saved === 'performance') return saved;
    return 'performance';
  });
  const [activeNav, setActiveNav] = useState<NavTab>(() => {
    const saved = localStorage.getItem('theteam-compute-start-page');
    if (saved === 'tasks' || saved === 'ai-connect' || saved === 'performance') return saved;
    return 'performance';
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Core daemon & nodes state
  const [health, setHealth] = useState<ComputeClientHealth | null>(null);
  const [daemonError, setDaemonError] = useState<string | null>(null);
  const [nodes, setNodes] = useState<ComputeNode[]>([]);
  const [localMetrics, setLocalMetrics] = useState<ComputeNodeMetrics | null>(null);
  const [metricsByNode, setMetricsByNode] = useState<Record<string, ComputeNodeMetrics>>({});
  const [telemetryHistory, setTelemetryHistory] = useState<Record<string, TelemetryHistory>>({});
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [selectedNodeId, setSelectedNodeId] = useState<'local' | string>('local');
  const [settings, setSettings] = useState<ComputeClientSettings>({});
  const [workspaceInput, setWorkspaceInput] = useState('');
  const [aiKit, setAiKit] = useState<AiIntegrationKit | null>(null);
  const [aiKitTab, setAiKitTab] = useState<AiKitTab>('prompt');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Performance tab state
  const [selectedPerfRes, setSelectedPerfRes] = useState<PerfResource>('cpu');
  const [cpuGraphMode, setCpuGraphMode] = useState<'logical' | 'overall'>('logical');

  // Tasks tab state
  const [jobs, setJobs] = useState<ComputeJobRecord[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [jobOwnerFilter, setJobOwnerFilter] = useState<'mine' | 'all' | string>('mine');
  const [jobOnlyRunning, setJobOnlyRunning] = useState(false);
  const [cleanupMenuOpen, setCleanupMenuOpen] = useState(false);
  const [cleaningJobs, setCleaningJobs] = useState(false);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [jobKind, setJobKind] = useState<ComputeJobKind>('matlab');
  const [jobCmd, setJobCmd] = useState('disp(gpuDevice)');
  const [jobLabel, setJobLabel] = useState('');
  const [startingJob, setStartingJob] = useState(false);
  const [jobErr, setJobErr] = useState<string | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [logDrawerOpen, setLogDrawerOpen] = useState(false);
  const [logContent, setLogContent] = useState('');
  const [logOffset, setLogOffset] = useState(0);
  const logRef = useRef<HTMLPreElement>(null);

  // Nodes add / invite import state
  const [nodeSubView, setNodeSubView] = useState<'list' | 'import-invite' | 'add-direct'>('list');
  const [inviteCode, setInviteCode] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [importing, setImporting] = useState(false);
  const [importErr, setImportErr] = useState<string | null>(null);
  const [directName, setDirectName] = useState('实验室算力机');
  const [directHost, setDirectHost] = useState('');
  const [directPort, setDirectPort] = useState(47921);
  const [directToken, setDirectToken] = useState('');
  const [directOs, setDirectOs] = useState<ComputeOsHint>('windows');
  const [savingDirect, setSavingDirect] = useState(false);
  const [directErr, setDirectErr] = useState<string | null>(null);
  const [upgradingNodeId, setUpgradingNodeId] = useState<string | null>(null);
  const [upgradeNotice, setUpgradeNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // Members tab state (admin nodes)
  const [members, setMembers] = useState<ComputeMemberRecord[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [membersErr, setMembersErr] = useState<string | null>(null);
  const [newMemberId, setNewMemberId] = useState('');
  const [newMemberLabel, setNewMemberLabel] = useState('');
  const [inviteIncludeNas, setInviteIncludeNas] = useState(false);
  const [inviteClaimTtlMinutes, setInviteClaimTtlMinutes] = useState<number>(30);
  const [inviteAccessTtlDays, setInviteAccessTtlDays] = useState<number | null>(null);
  const [issuingInvite, setIssuingInvite] = useState(false);
  const [latestInvite, setLatestInvite] = useState<ComputeInviteResult | null>(null);
  const [revokingUserId, setRevokingUserId] = useState<string | null>(null);

  // NAS Shared Storage Hub, Google Drive Relay & Google Colab state
  const [nasConfig, setNasConfig] = useState<NasStorageConfig | null>(null);
  const [gdriveConfig, setGdriveConfig] = useState<GDriveStorageConfig | null>(null);
  const [colabStatus, setColabStatus] = useState<ColabStatusSnapshot | null>(null);
  const [pushingJobToNas, setPushingJobToNas] = useState(false);
  const [jobNasNotice, setJobNasNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // Settings / Auto-Updater state
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateProgress, setUpdateProgress] = useState<AppUpdateProgress | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('theteam-compute-theme-v2', theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem('theteam-compute-start-page', defaultStartPage);
  }, [defaultStartPage]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!cleanupMenuOpen) return;
    const onWinClick = () => setCleanupMenuOpen(false);
    window.addEventListener('click', onWinClick);
    return () => window.removeEventListener('click', onWinClick);
  }, [cleanupMenuOpen]);

  const selectedNode = useMemo(
    () => (selectedNodeId === 'local' ? null : nodes.find((n) => n.id === selectedNodeId) ?? null),
    [nodes, selectedNodeId],
  );
  const activeTargetId = selectedNodeId === 'local' ? 'local' : selectedNode?.id ?? 'local';
  const activeMetrics = selectedNodeId === 'local' ? localMetrics : metricsByNode[selectedNodeId] ?? null;
  const activeHistory = telemetryHistory[activeTargetId];

  const recordMetricsHistory = useCallback((targetId: string, m: ComputeNodeMetrics) => {
    if (!m.online) return;
    setTelemetryHistory((prev) => ({
      ...prev,
      [targetId]: appendTelemetryHistory(prev[targetId], m),
    }));
  }, []);

  const probeNode = useCallback(
    async (nodeId: string, silent = false) => {
      if (!silent) setProbingIds((p) => ({ ...p, [nodeId]: true }));
      try {
        const { metrics } = await computeApi.getNodeMetrics(nodeId);
        setMetricsByNode((p) => ({ ...p, [nodeId]: metrics }));
        recordMetricsHistory(nodeId, metrics);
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
    },
    [recordMetricsHistory],
  );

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
      const [h, localRes, nodesRes, setRes, nasRes, gdriveRes] = await Promise.all([
        computeApi.health(),
        computeApi.getLocalMetrics(),
        computeApi.listNodes(),
        computeApi.getSettings(),
        computeApi.getNasConfig().catch(() => null),
        computeApi.getGDriveConfig().catch(() => null),
      ]);
      setHealth(h);
      setDaemonError(null);
      setLocalMetrics(localRes.metrics);
      recordMetricsHistory('local', localRes.metrics);
      setNodes(nodesRes.nodes);
      setSettings(setRes.settings);
      setWorkspaceInput(setRes.settings.defaultWorkspaceDir || '');
      if (nasRes?.config) setNasConfig(nasRes.config);
      if (gdriveRes?.config) setGdriveConfig(gdriveRes.config);

      setSelectedNodeId((prev) => {
        if (prev !== 'local' && nodesRes.nodes.some((n) => n.id === prev)) return prev;
        return nodesRes.nodes[0]?.id ?? 'local';
      });

      // Warm Colab cloud quota asynchronously so Compute Bridge cold-starts in <200ms
      void computeApi
        .getColabStatus(false)
        .then((colabRes) => {
          if (colabRes?.status) setColabStatus(colabRes.status);
        })
        .catch(() => {});

      await Promise.all(nodesRes.nodes.map((n) => probeNode(n.id)));
      await refreshAiKit(setRes.settings.defaultWorkspaceDir, setRes.settings.defaultNodeId ?? nodesRes.nodes[0]?.id);
    } catch (err) {
      setDaemonError(err instanceof Error ? err.message : '无法连接本地算力桥服务');
    }
  }, [probeNode, recordMetricsHistory, refreshAiKit]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Auto-retry if embedded bridge takes a moment on cold start
  useEffect(() => {
    if (!daemonError) return;
    const timer = window.setTimeout(() => {
      void refreshAll();
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [daemonError, refreshAll]);

  // Silent startup update check (once after health connects)
  const checkedUpdateOnceRef = useRef(false);
  useEffect(() => {
    if (!health || checkedUpdateOnceRef.current) return;
    checkedUpdateOnceRef.current = true;
    void computeApi
      .checkAppUpdate()
      .then((info) => setUpdateInfo(info))
      .catch(() => {});
  }, [health]);

  // Live telemetry polling: 2s on Performance tab (authentic Win11 60s rolling charts), 5s elsewhere
  useEffect(() => {
    const intervalMs = activeNav === 'performance' ? 2000 : 5000;
    const timer = window.setInterval(() => {
      void computeApi
        .getLocalMetrics()
        .then(({ metrics }) => {
          setLocalMetrics(metrics);
          recordMetricsHistory('local', metrics);
        })
        .catch(() => {});
      if (selectedNodeId !== 'local' && metricsByNode[selectedNodeId]?.online) {
        void probeNode(selectedNodeId, true);
      }
    }, intervalMs);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeNav, selectedNodeId, probeNode, recordMetricsHistory]);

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
    setJobOwnerFilter('mine');
    setCleanupMenuOpen(false);
    setSelectedJobId(null);
    setLogDrawerOpen(false);
    setLogContent('');
    setLogOffset(0);
    setSelectedPerfRes('cpu');
  }, [activeTargetId]);

  useEffect(() => {
    if (activeNav === 'tasks') {
      void refreshJobs(activeTargetId);
    }
  }, [activeNav, activeTargetId, refreshJobs]);

  // Auto-refresh running jobs list on Tasks tab
  useEffect(() => {
    if (activeNav !== 'tasks') return;
    const timer = window.setInterval(() => {
      void computeApi
        .listJobs(activeTargetId)
        .then(({ jobs: list }) => setJobs(list))
        .catch(() => {});
    }, 3500);
    return () => window.clearInterval(timer);
  }, [activeNav, activeTargetId]);

  // Incremental live log polling
  useEffect(() => {
    if (activeNav !== 'tasks' || !logDrawerOpen || !selectedJobId) return;
    let cancelled = false;
    let curOffset = 0;
    setLogContent('');
    setLogOffset(0);

    const poll = async () => {
      try {
        const res = await computeApi.getJobLogs(activeTargetId, selectedJobId, curOffset);
        if (cancelled) return;
        if (res.content) {
          setLogContent((prev) => prev + res.content);
          window.requestAnimationFrame(() => {
            if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
          });
        }
        curOffset = res.nextOffset;
        setLogOffset(curOffset);
        setJobs((prev) => prev.map((j) => (j.id === res.job.id ? res.job : j)));
      } catch {
        // ignore transient poll error
      }
    };

    void poll();
    const timer = window.setInterval(() => void poll(), 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeNav, logDrawerOpen, selectedJobId, activeTargetId]);

  const refreshMembers = useCallback(async (nodeId: string) => {
    setLoadingMembers(true);
    setMembersErr(null);
    try {
      const { users } = await computeApi.listUsers(nodeId);
      setMembers(users);
    } catch (err) {
      setMembersErr(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMembers(false);
    }
  }, []);

  useEffect(() => {
    if (activeNav === 'members' && selectedNode && selectedNode.role !== 'member') {
      void refreshMembers(selectedNode.id);
    }
  }, [activeNav, selectedNode, refreshMembers]);

  // Poll update download progress when downloading
  useEffect(() => {
    if (!updateProgress || (updateProgress.state !== 'downloading' && updateProgress.state !== 'launching')) {
      return;
    }
    const timer = window.setInterval(() => {
      void computeApi
        .getAppUpdateStatus()
        .then((p) => {
          setUpdateProgress(p);
          if (p.state === 'launched') {
            window.setTimeout(() => void exitComputeApp(), 1200);
          }
        })
        .catch(() => {});
    }, 450);
    return () => window.clearInterval(timer);
  }, [updateProgress]);

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1600);
    } catch {
      // ignore
    }
  };

  const handleDownloadText = (filename: string, content: string) => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleSaveWorkspace = async (dir: string) => {
    const trimmed = dir.trim();
    setWorkspaceInput(trimmed);
    try {
      const { settings: saved } = await computeApi.saveSettings({
        defaultWorkspaceDir: trimmed || undefined,
        defaultNodeId: selectedNodeId === 'local' ? undefined : selectedNodeId,
      });
      setSettings(saved);
      await refreshAiKit(trimmed || undefined, selectedNodeId);
    } catch {
      // ignore
    }
  };

  const handlePickFolder = async () => {
    const picked = await pickLocalFolder();
    if (picked) {
      await handleSaveWorkspace(picked);
    }
  };

  const handleImportInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteCode.trim() || importing) return;
    setImporting(true);
    setImportErr(null);
    try {
      const { node, metrics } = await computeApi.importInvite(
        inviteCode.trim(),
        inviteName.trim() || undefined,
      );
      setNodes((prev) => [node, ...prev.filter((n) => n.id !== node.id)]);
      setMetricsByNode((prev) => ({ ...prev, [node.id]: metrics }));
      recordMetricsHistory(node.id, metrics);
      setSelectedNodeId(node.id);
      setInviteCode('');
      setInviteName('');
      setNodeSubView('list');
      await computeApi.getNasConfig().then(({ config }) => setNasConfig(config)).catch(() => {});
      await refreshAiKit(settings.defaultWorkspaceDir, node.id);
    } catch (err) {
      setImportErr(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  const handleSaveDirectNode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!directHost.trim() || !directToken.trim() || savingDirect) return;
    setSavingDirect(true);
    setDirectErr(null);
    try {
      const { node } = await computeApi.saveNode({
        name: directName.trim() || '实验室算力机',
        connectionMode: 'direct',
        directHost: directHost.trim(),
        agentPort: Number(directPort) || 47921,
        authToken: directToken.trim(),
        osHint: directOs,
        workRoot: directOs === 'windows' ? 'C:\\TheTeamCompute' : '~/TheTeamCompute',
      });
      setNodes((prev) => [node, ...prev.filter((n) => n.id !== node.id)]);
      setSelectedNodeId(node.id);
      setNodeSubView('list');
      await probeNode(node.id);
      await refreshAiKit(settings.defaultWorkspaceDir, node.id);
    } catch (err) {
      setDirectErr(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingDirect(false);
    }
  };

  const handleDeleteNode = async (node: ComputeNode) => {
    if (!window.confirm(`确定移除算力节点「${node.name}」吗？（不会影响远端正在运行的任务）`)) return;
    try {
      await computeApi.deleteNode(node.id);
      setNodes((prev) => prev.filter((n) => n.id !== node.id));
      if (selectedNodeId === node.id) setSelectedNodeId('local');
    } catch (err) {
      setDaemonError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUpgradeAgent = async (nodeId: string, force = false) => {
    if (upgradingNodeId) return;
    setUpgradingNodeId(nodeId);
    setUpgradeNotice(null);
    try {
      const { result } = await computeApi.upgradeAgent(nodeId, force);
      setUpgradeNotice({ ok: result.ok, text: result.message });
      await probeNode(nodeId);
    } catch (err) {
      setUpgradeNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setUpgradingNodeId(null);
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
        label: jobLabel.trim() || undefined,
        subdir: activeTargetId === 'local' ? settings.defaultWorkspaceDir || undefined : undefined,
      });
      setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
      setSelectedJobId(job.id);
      setLogDrawerOpen(true);
      setNewTaskOpen(false);
      setActiveNav('tasks');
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
      if (selectedJobId === jobId) {
        setSelectedJobId(null);
        setLogDrawerOpen(false);
      }
    } catch (err) {
      setJobErr(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCleanupJobs = async (
    statuses: Array<'failed' | 'killed' | 'completed'>,
    ownerScope?: string,
  ) => {
    if (cleaningJobs) return;
    setCleaningJobs(true);
    setCleanupMenuOpen(false);
    setJobErr(null);
    try {
      const res = await computeApi.cleanupJobs(activeTargetId, {
        statuses,
        ...(ownerScope ? { ownerScope } : {}),
      });
      const del = new Set(res.deletedIds);
      if (del.size > 0) {
        setJobs((prev) => prev.filter((j) => !del.has(j.id)));
        if (selectedJobId && del.has(selectedJobId)) {
          setSelectedJobId(null);
          setLogDrawerOpen(false);
        }
      }
    } catch (err) {
      setJobErr(err instanceof Error ? err.message : String(err));
    } finally {
      setCleaningJobs(false);
    }
  };

  const handleIssueInvite = async (opts?: {
    userId?: string;
    label?: string;
    rotate?: boolean;
    activeMember?: boolean;
  }) => {
    if (!selectedNode || issuingInvite) return;
    const uid = (opts?.userId ?? newMemberId).trim().toLowerCase();
    if (!uid) {
      setMembersErr('请输入成员 ID（如 zhangsan，仅支持小写字母、数字、下划线或短横线）');
      return;
    }
    if (opts?.rotate && opts?.activeMember) {
      const ttlText = inviteClaimTtlMinutes >= 60 ? `${Math.round(inviteClaimTtlMinutes / 60)} 小时` : `${inviteClaimTtlMinutes} 分钟`;
      const ok = window.confirm(
        `确定为已连接成员 @${uid} 重签一次性邀请码（有效期 ${ttlText}）吗？对方兑换新码前原设备仍可正常使用，兑换后自动切换。`,
      );
      if (!ok) return;
    }
    setIssuingInvite(true);
    setMembersErr(null);
    try {
      const { invite } = await computeApi.createInvite(selectedNode.id, {
        userId: uid,
        label: (opts?.label ?? newMemberLabel).trim() || undefined,
        rotate: opts?.rotate,
        includeNas: inviteIncludeNas && Boolean(nasConfig?.enabled && nasConfig.host),
        claimTtlMinutes: inviteClaimTtlMinutes,
        accessTtlDays: inviteAccessTtlDays,
      });
      setLatestInvite(invite);
      if (!opts?.userId) {
        setNewMemberId('');
        setNewMemberLabel('');
      }
      await refreshMembers(selectedNode.id);
    } catch (err) {
      setMembersErr(err instanceof Error ? err.message : String(err));
    } finally {
      setIssuingInvite(false);
    }
  };

  const handleRevokeMember = async (userId: string) => {
    if (!selectedNode || revokingUserId) return;
    if (!window.confirm(`确定吊销成员 @${userId} 的访问令牌吗？吊销后其立即无法连接算力机。`)) return;
    setRevokingUserId(userId);
    setMembersErr(null);
    try {
      await computeApi.revokeUser(selectedNode.id, userId);
      await refreshMembers(selectedNode.id);
    } catch (err) {
      setMembersErr(err instanceof Error ? err.message : String(err));
    } finally {
      setRevokingUserId(null);
    }
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    setUpdateError(null);
    try {
      const info = await computeApi.checkAppUpdate();
      setUpdateInfo(info);
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleStartUpdate = async () => {
    if (!updateInfo?.downloadUrl || !updateInfo?.assetName) return;
    setUpdateError(null);
    try {
      const prog = await computeApi.startAppUpdate(updateInfo.downloadUrl, updateInfo.assetName);
      setUpdateProgress(prog);
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    }
  };

  // Filtered task list calculations
  const isAdminRemoteNode = Boolean(selectedNode && selectedNode.role !== 'member');
  const otherMembersInJobs = useMemo(
    () =>
      isAdminRemoteNode
        ? Array.from(
            new Set(jobs.map((j) => j.owner).filter((o): o is string => Boolean(o && o !== 'admin'))),
          )
        : [],
    [isAdminRemoteNode, jobs],
  );
  const otherRunningJobsCount = useMemo(
    () =>
      isAdminRemoteNode
        ? jobs.filter((j) => j.owner && j.owner !== 'admin' && j.status === 'running').length
        : 0,
    [isAdminRemoteNode, jobs],
  );

  const ownerScopedJobs = useMemo(() => {
    if (!isAdminRemoteNode || jobOwnerFilter === 'all') return jobs;
    if (jobOwnerFilter === 'mine') return jobs.filter((j) => !j.owner || j.owner === 'admin');
    return jobs.filter((j) => j.owner === jobOwnerFilter);
  }, [isAdminRemoteNode, jobOwnerFilter, jobs]);

  const filteredJobs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return ownerScopedJobs.filter((j) => {
      if (jobOnlyRunning && j.status !== 'running') return false;
      if (!q) return true;
      return (
        j.label.toLowerCase().includes(q) ||
        j.command.toLowerCase().includes(q) ||
        j.id.toLowerCase().includes(q) ||
        j.kind.toLowerCase().includes(q) ||
        (j.owner || '').toLowerCase().includes(q)
      );
    });
  }, [ownerScopedJobs, jobOnlyRunning, searchQuery]);

  const selectedJob = useMemo(
    () => filteredJobs.find((j) => j.id === selectedJobId) ?? jobs.find((j) => j.id === selectedJobId) ?? null,
    [filteredJobs, jobs, selectedJobId],
  );

  const runningCount = ownerScopedJobs.filter((j) => j.status === 'running').length;
  const failedOrKilledCount = ownerScopedJobs.filter((j) => j.status === 'failed' || j.status === 'killed').length;
  const completedCount = ownerScopedJobs.filter((j) => j.status === 'completed').length;
  const cleanableCount = failedOrKilledCount + completedCount;
  const activeCleanupScope = isAdminRemoteNode ? jobOwnerFilter : undefined;

  const activeCpuPct = Math.round(activeMetrics?.cpuPercent ?? 0);
  const activeMemPct =
    activeMetrics?.memoryUsedMB !== undefined && activeMetrics?.memoryTotalMB
      ? Math.min(100, Math.round((activeMetrics.memoryUsedMB / Math.max(1, activeMetrics.memoryTotalMB)) * 100))
      : 0;
  const activePrimaryGpu = activeMetrics?.gpus?.[0];
  const activeGpuPct = activePrimaryGpu ? Math.round(activePrimaryGpu.utilizationPct ?? 0) : 0;
  const activeDiskPct =
    activeMetrics?.diskTotalGB && activeMetrics.diskFreeGB !== undefined
      ? Math.min(
          100,
          Math.round(((activeMetrics.diskTotalGB - activeMetrics.diskFreeGB) / Math.max(1, activeMetrics.diskTotalGB)) * 100),
        )
      : 0;

  const navItems: Array<{ id: NavTab; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'tasks', label: '任务', icon: <LayoutGrid className="h-[17px] w-[17px]" />, badge: activeMetrics?.activeJobsCount || undefined },
    { id: 'performance', label: '性能', icon: <Activity className="h-[17px] w-[17px]" /> },
    { id: 'ai-connect', label: 'AI 接入', icon: <Sparkles className="h-[17px] w-[17px]" /> },
    { id: 'nodes', label: '算力节点', icon: <Server className="h-[17px] w-[17px]" />, badge: nodes.length || undefined },
    { id: 'colab', label: 'Google Colab', icon: <Cloud className="h-[17px] w-[17px]" />, badge: colabStatus?.sessions.length || undefined },
    { id: 'nas', label: 'NAS 中转', icon: <HardDrive className="h-[17px] w-[17px]" /> },
    { id: 'gdrive', label: 'Google Drive', icon: <Cloud className="h-[17px] w-[17px]" /> },
    { id: 'members', label: '成员与邀请', icon: <Users className="h-[17px] w-[17px]" /> },
  ];

  // Ensure selectedPerfRes stays valid if node GPU count changes
  const selectedGpuIndex = selectedPerfRes.startsWith('gpu-') ? Number(selectedPerfRes.slice(4)) : -1;
  const selectedGpu =
    selectedGpuIndex >= 0
      ? activeMetrics?.gpus?.find((g) => g.index === selectedGpuIndex) ?? activeMetrics?.gpus?.[0]
      : undefined;

  const showPerCoreGrid =
    cpuGraphMode === 'logical' &&
    Boolean(activeHistory?.cores && activeHistory.cores.length > 0);

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[var(--tm-mica)] text-[var(--tm-text)]">
      {/* Top Windows 11 Mica Title/Search Bar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setSidebarCollapsed((v) => !v)}
            title={sidebarCollapsed ? '展开导航' : '折叠导航'}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[var(--tm-text-secondary)] transition hover:bg-[var(--tm-hover)] hover:text-[var(--tm-text)]"
          >
            <Menu className="h-4 w-4" />
          </button>
          <div className="flex items-center gap-2">
            <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--tm-accent)] text-white shadow-xs">
              <Activity className="h-3.5 w-3.5" />
            </div>
            <span className="hidden text-[13px] font-semibold tracking-tight sm:inline">奇迹算力桥</span>
          </div>

          {/* Active Node Quick Switcher */}
          <div className="ml-1 flex items-center gap-1 rounded-md border border-[var(--tm-border)] bg-[var(--tm-card)] px-2 py-1 text-xs">
            {selectedNodeId === 'local' ? (
              <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--tm-accent)]" />
            ) : (
              <Server className="h-3.5 w-3.5 shrink-0 text-[var(--tm-accent)]" />
            )}
            <select
              value={selectedNodeId}
              onChange={(e) => {
                const nextId = e.target.value;
                setSelectedNodeId(nextId);
                void refreshAiKit(settings.defaultWorkspaceDir, nextId);
              }}
              aria-label="切换监控算力设备"
              className="max-w-[160px] cursor-pointer bg-transparent text-xs font-medium text-[var(--tm-text)] outline-none"
            >
              <option value="local">本机设备 (LOCAL)</option>
              {nodes.map((n) => {
                const m = metricsByNode[n.id];
                return (
                  <option key={n.id} value={n.id}>
                    {n.name} {m?.online ? '(在线)' : '(离线)'}
                  </option>
                );
              })}
            </select>
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                activeMetrics?.online ? 'bg-emerald-500' : 'bg-zinc-400'
              }`}
            />
          </div>
        </div>

        {/* Center Win11 Search Bar */}
        <div className="relative flex w-full max-w-[420px] items-center">
          <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-[var(--tm-text-muted)]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              if (e.target.value.trim() && activeNav !== 'tasks') {
                setActiveNav('tasks');
              }
            }}
            placeholder="键入任务名称、成员、命令或 Job ID"
            className="h-8 w-full rounded-[5px] border border-[var(--tm-border-strong)] border-b-[var(--tm-text-muted)] bg-[var(--tm-card)] pl-8 pr-7 text-xs text-[var(--tm-text)] placeholder:text-[var(--tm-text-muted)] outline-none transition focus:border-b-2 focus:border-b-[var(--tm-accent)]"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2 rounded p-0.5 text-[var(--tm-text-muted)] hover:bg-[var(--tm-hover)] hover:text-[var(--tm-text)]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        {/* Right Quick Actions */}
        <div className="flex shrink-0 items-center gap-1.5">
          {updateInfo?.hasUpdate && (
            <button
              type="button"
              onClick={() => setActiveNav('settings')}
              className="hidden items-center gap-1 rounded-full bg-[var(--tm-accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--tm-accent)] transition hover:opacity-90 md:inline-flex"
            >
              <Download className="h-3 w-3" />
              <span>新版本 v{updateInfo.latestVersion}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              void refreshAll();
              if (activeNav === 'tasks') void refreshJobs(activeTargetId);
            }}
            title="立即刷新所有节点数据"
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--tm-border)] bg-[var(--tm-card)] px-2.5 text-xs text-[var(--tm-text-secondary)] transition hover:bg-[var(--tm-hover)] hover:text-[var(--tm-text)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">刷新</span>
          </button>
        </div>
      </header>

      {/* Main Win11 NavigationView + Rounded Surface */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Navigation Rail */}
        <aside
          className={`flex shrink-0 flex-col justify-between px-1.5 pb-2 pt-1 transition-[width] duration-150 ${
            sidebarCollapsed ? 'w-[54px]' : 'w-[196px]'
          }`}
        >
          <nav className="space-y-0.5">
            {navItems.map((item) => {
              const active = activeNav === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  title={sidebarCollapsed ? item.label : undefined}
                  onClick={() => {
                    setActiveNav(item.id);
                    if (item.id === 'nodes') setNodeSubView('list');
                  }}
                  className={`group relative flex h-9 w-full items-center gap-3 rounded-md px-3 text-[13px] transition ${
                    active
                      ? 'bg-[var(--tm-active)] font-medium text-[var(--tm-text)]'
                      : 'text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)] hover:text-[var(--tm-text)]'
                  }`}
                >
                  {active && (
                    <span className="absolute left-0.5 top-2 bottom-2 w-[3px] rounded-full bg-[var(--tm-accent)]" />
                  )}
                  <span className={active ? 'text-[var(--tm-accent)]' : 'text-[var(--tm-text-secondary)]'}>
                    {item.icon}
                  </span>
                  {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
                  {!sidebarCollapsed && item.badge ? (
                    <span className="ml-auto rounded-full bg-[var(--tm-accent-soft)] px-1.5 py-0.2 font-mono text-[10px] font-medium text-[var(--tm-accent)]">
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>

          {/* Bottom Pinned Settings (Exact Win11 Task Manager placement!) */}
          <div className="border-t border-[var(--tm-border)] pt-1.5">
            <button
              type="button"
              title={sidebarCollapsed ? '设置' : undefined}
              onClick={() => setActiveNav('settings')}
              className={`relative flex h-9 w-full items-center gap-3 rounded-md px-3 text-[13px] transition ${
                activeNav === 'settings'
                  ? 'bg-[var(--tm-active)] font-medium text-[var(--tm-text)]'
                  : 'text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)] hover:text-[var(--tm-text)]'
              }`}
            >
              {activeNav === 'settings' && (
                <span className="absolute left-0.5 top-2 bottom-2 w-[3px] rounded-full bg-[var(--tm-accent)]" />
              )}
              <Settings
                className={`h-[17px] w-[17px] ${
                  activeNav === 'settings' ? 'text-[var(--tm-accent)]' : 'text-[var(--tm-text-secondary)]'
                }`}
              />
              {!sidebarCollapsed && <span>设置</span>}
              {updateInfo?.hasUpdate && (
                <span className="ml-auto h-2 w-2 rounded-full bg-[var(--tm-accent)]" title="有可用更新" />
              )}
            </button>
          </div>
        </aside>

        {/* Main Rounded Content Card */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-tl-xl border-l border-t border-[var(--tm-border)] bg-[var(--tm-surface)]">
          {daemonError && (
            <div className="flex items-center justify-between gap-2 border-b border-rose-500/30 bg-rose-500/10 px-4 py-2 text-xs text-rose-600 dark:text-rose-300">
              <span>本地算力桥服务暂未就绪：{daemonError}</span>
              <button
                type="button"
                onClick={() => void refreshAll()}
                className="rounded border border-rose-500/40 px-2 py-0.5 text-[11px] font-medium hover:bg-rose-500/15"
              >
                重试连接
              </button>
            </div>
          )}

          {/* ==================== TAB 1: 性能 (Win11 Performance) ==================== */}
          {activeNav === 'performance' && (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* Sub-header */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tm-border)] px-5 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-[18px] font-semibold tracking-tight">性能</h1>
                  <div className="ml-2 flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setSelectedNodeId('local')}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition ${
                        selectedNodeId === 'local'
                          ? 'border-[var(--tm-accent)] bg-[var(--tm-accent-soft)] font-medium text-[var(--tm-accent)]'
                          : 'border-[var(--tm-border)] bg-[var(--tm-card)] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]'
                      }`}
                    >
                      <Laptop className="h-3 w-3" />
                      <span>本机</span>
                    </button>
                    {nodes.map((n) => {
                      const m = metricsByNode[n.id];
                      const active = selectedNodeId === n.id;
                      return (
                        <button
                          key={n.id}
                          type="button"
                          onClick={() => setSelectedNodeId(n.id)}
                          className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition ${
                            active
                              ? 'border-[var(--tm-accent)] bg-[var(--tm-accent-soft)] font-medium text-[var(--tm-accent)]'
                              : 'border-[var(--tm-border)] bg-[var(--tm-card)] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]'
                          }`}
                        >
                          <span className={`h-1.5 w-1.5 rounded-full ${m?.online ? 'bg-emerald-500' : 'bg-zinc-400'}`} />
                          <span>{n.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setActiveNav('tasks');
                    setNewTaskOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-3 py-1.5 text-xs font-medium text-[var(--tm-text)] shadow-2xs transition hover:bg-[var(--tm-hover)]"
                >
                  <Plus className="h-3.5 w-3.5 text-[var(--tm-accent)]" />
                  <span>运行新任务</span>
                </button>
              </div>

              {/* Offline Banner for remote node */}
              {selectedNode && activeMetrics && !activeMetrics.online ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
                  <WifiOff className="h-9 w-9 text-[var(--tm-text-muted)]" />
                  <div className="text-sm font-semibold">「{selectedNode.name}」当前离线</div>
                  <div className="max-w-md text-xs text-[var(--tm-text-muted)]">
                    {activeMetrics.error || '请检查远程算力机是否在线或邀请码是否有效。'}
                  </div>
                  <button
                    type="button"
                    onClick={() => void probeNode(selectedNode.id)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[var(--tm-accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--tm-accent-hover)]"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${probingIds[selectedNode.id] ? 'animate-spin' : ''}`} />
                    <span>重新检测连接</span>
                  </button>
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 overflow-hidden">
                  {/* Left Resource Thumbnail Strip (Exact Win11 Performance sidebar) */}
                  <div className="w-[228px] shrink-0 space-y-1 overflow-y-auto border-r border-[var(--tm-border)] p-2.5">
                    {/* CPU */}
                    <button
                      type="button"
                      onClick={() => setSelectedPerfRes('cpu')}
                      className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition ${
                        selectedPerfRes === 'cpu'
                          ? 'bg-[var(--tm-active)]'
                          : 'hover:bg-[var(--tm-hover)]'
                      }`}
                    >
                      <Win11MiniSparkline values={activeHistory?.cpu ?? []} color="cpu" />
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium text-[var(--tm-text)]">CPU</div>
                        <div className="truncate font-mono text-[11px] text-[var(--tm-text-secondary)]">
                          {activeCpuPct}%{activeMetrics?.cpuSpeedGHz ? ` ${activeMetrics.cpuSpeedGHz.toFixed(2)} GHz` : ` · ${activeMetrics?.cpuCores ?? '-'}核`}
                        </div>
                      </div>
                    </button>

                    {/* Memory */}
                    <button
                      type="button"
                      onClick={() => setSelectedPerfRes('memory')}
                      className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition ${
                        selectedPerfRes === 'memory'
                          ? 'bg-[var(--tm-active)]'
                          : 'hover:bg-[var(--tm-hover)]'
                      }`}
                    >
                      <Win11MiniSparkline values={activeHistory?.mem ?? []} color="mem" />
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium text-[var(--tm-text)]">内存</div>
                        <div className="truncate font-mono text-[11px] text-[var(--tm-text-secondary)]">
                          {activeMetrics?.memoryUsedMB !== undefined && activeMetrics?.memoryTotalMB
                            ? `${(activeMetrics.memoryUsedMB / 1024).toFixed(1)}/${(activeMetrics.memoryTotalMB / 1024).toFixed(1)} GB (${activeMemPct}%)`
                            : '-'}
                        </div>
                      </div>
                    </button>

                    {/* Disk */}
                    {activeMetrics?.diskTotalGB !== undefined && (
                      <button
                        type="button"
                        onClick={() => setSelectedPerfRes('disk')}
                        className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition ${
                          selectedPerfRes === 'disk'
                            ? 'bg-[var(--tm-active)]'
                            : 'hover:bg-[var(--tm-hover)]'
                        }`}
                      >
                        <Win11MiniSparkline values={[activeDiskPct, activeDiskPct]} color="disk" />
                        <div className="min-w-0 flex-1">
                          <div className="text-[13px] font-medium text-[var(--tm-text)]">计算盘</div>
                          <div className="truncate font-mono text-[11px] text-[var(--tm-text-secondary)]">
                            剩余 {activeMetrics.diskFreeGB} GB ({activeDiskPct}%)
                          </div>
                        </div>
                      </button>
                    )}

                    {/* GPUs */}
                    {(activeMetrics?.gpus ?? []).map((gpu) => {
                      const key: PerfResource = `gpu-${gpu.index}`;
                      const vramPct = Math.round((gpu.memoryUsedMiB / Math.max(1, gpu.memoryTotalMiB)) * 100);
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setSelectedPerfRes(key)}
                          className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition ${
                            selectedPerfRes === key
                              ? 'bg-[var(--tm-active)]'
                              : 'hover:bg-[var(--tm-hover)]'
                          }`}
                        >
                          <Win11MiniSparkline
                            values={activeHistory?.gpus[gpu.index]?.util ?? []}
                            color="gpu"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="text-[13px] font-medium text-[var(--tm-text)]">GPU {gpu.index}</div>
                            <div className="truncate text-[10.5px] text-[var(--tm-text-muted)]">{gpu.name}</div>
                            <div className="truncate font-mono text-[10.5px] text-[var(--tm-text-secondary)]">
                              {Math.round(gpu.utilizationPct)}%
                              {gpu.temperatureC !== undefined ? ` (${gpu.temperatureC} °C)` : ''} · 显存 {vramPct}%
                            </div>
                          </div>
                        </button>
                      );
                    })}

                    {/* Runtimes */}
                    <button
                      type="button"
                      onClick={() => setSelectedPerfRes('runtimes')}
                      className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition ${
                        selectedPerfRes === 'runtimes'
                          ? 'bg-[var(--tm-active)]'
                          : 'hover:bg-[var(--tm-hover)]'
                      }`}
                    >
                      <div className="flex h-[34px] w-[56px] shrink-0 items-center justify-center border border-[var(--tm-border-strong)] bg-[var(--tm-card)] text-[var(--tm-accent)]">
                        <Terminal className="h-4 w-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium text-[var(--tm-text)]">运行环境</div>
                        <div className="truncate text-[10.5px] text-[var(--tm-text-muted)]">
                          {[
                            activeMetrics?.runtimes?.matlab ? 'MATLAB' : null,
                            activeMetrics?.runtimes?.python ? 'Python' : null,
                            activeMetrics?.runtimes?.node ? 'Node' : null,
                          ]
                            .filter(Boolean)
                            .join(' · ') || '探测中...'}
                        </div>
                      </div>
                    </button>
                  </div>

                  {/* Right Live Chart Detail Pane */}
                  <div className="min-w-0 flex-1 overflow-y-auto p-5">
                    {selectedPerfRes === 'cpu' && (
                      <div className="space-y-4">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <h2 className="text-[24px] font-semibold tracking-tight">CPU</h2>
                          <div className="text-right text-[14px] font-medium text-[var(--tm-text-secondary)]">
                            {activeMetrics?.cpuModel || `${activeMetrics?.cpuCores ?? '-'} 逻辑处理器`}
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between text-[11px] text-[var(--tm-text-muted)]">
                            <div className="flex items-center gap-2">
                              <span>60 秒内的利用率 %</span>
                              {activeHistory?.cores && activeHistory.cores.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setCpuGraphMode((m) => (m === 'logical' ? 'overall' : 'logical'))
                                  }
                                  className="rounded border border-[var(--tm-border)] bg-[var(--tm-card)] px-2 py-0.5 text-[10.5px] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)] hover:text-[var(--tm-text)]"
                                >
                                  {cpuGraphMode === 'logical' ? '切至总体利用率' : `切至逻辑处理器 (${activeHistory.cores.length})`}
                                </button>
                              )}
                            </div>
                            <span className="font-mono">100%</span>
                          </div>

                          {showPerCoreGrid ? (
                            <Win11PerCoreGrid coreHistories={activeHistory!.cores} />
                          ) : (
                            <Win11AreaGraph values={activeHistory?.cpu ?? []} color="cpu" height={240} />
                          )}

                          <div className="flex items-center justify-between text-[10.5px] text-[var(--tm-text-muted)]">
                            <span>60 秒</span>
                            <span>0</span>
                          </div>
                        </div>

                        {/* Overall CPU Progress Bar */}
                        <Win11ProgressBar
                          percent={activeCpuPct}
                          color="cpu"
                          label="CPU 总体使用率"
                          valueText={`${activeMetrics?.cpuPercent ?? 0}%`}
                        />

                        {/* Win11 Bottom Stats Grid */}
                        <div className="grid grid-cols-1 gap-6 border-t border-[var(--tm-border)] pt-4 md:grid-cols-2">
                          <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3">
                            <div>
                              <div className="text-[11px] text-[var(--tm-text-muted)]">利用率</div>
                              <div className="mt-0.5 font-mono text-[22px] font-normal leading-tight">
                                {activeCpuPct}%
                              </div>
                            </div>
                            <div>
                              <div className="text-[11px] text-[var(--tm-text-muted)]">基准速度</div>
                              <div className="mt-0.5 font-mono text-[22px] font-normal leading-tight">
                                {activeMetrics?.cpuSpeedGHz ? `${activeMetrics.cpuSpeedGHz.toFixed(2)} GHz` : '-'}
                              </div>
                            </div>
                            <div>
                              <div className="text-[11px] text-[var(--tm-text-muted)]">活跃算力任务</div>
                              <div className="mt-0.5 font-mono text-[22px] font-normal leading-tight">
                                {activeMetrics?.activeJobsCount ?? 0}
                              </div>
                            </div>
                            <div className="col-span-2 sm:col-span-3">
                              <div className="text-[11px] text-[var(--tm-text-muted)]">正常运行时间</div>
                              <div className="mt-0.5 font-mono text-[20px] font-normal leading-tight">
                                {formatUptime(activeMetrics?.uptimeSeconds)}
                              </div>
                            </div>
                          </div>

                          <div className="space-y-1.5 text-xs">
                            <div className="flex justify-between gap-4">
                              <span className="text-[var(--tm-text-muted)]">逻辑处理器:</span>
                              <span className="font-mono font-medium">{activeMetrics?.cpuCores ?? '-'}</span>
                            </div>
                            <div className="flex justify-between gap-4">
                              <span className="text-[var(--tm-text-muted)]">主机名:</span>
                              <span className="truncate font-mono">{activeMetrics?.hostname || '-'}</span>
                            </div>
                            <div className="flex justify-between gap-4">
                              <span className="text-[var(--tm-text-muted)]">操作系统:</span>
                              <span className="truncate font-mono">{activeMetrics?.platform || '-'}</span>
                            </div>
                            <div className="flex justify-between gap-4">
                              <span className="text-[var(--tm-text-muted)]">连接方式:</span>
                              <span className="font-mono">
                                {activeMetrics?.route === 'local'
                                  ? '本机直连'
                                  : activeMetrics?.route === 'vps-relay'
                                    ? `VPS 加密中继 (${activeMetrics.latencyMs ?? '-'} ms)`
                                    : `局域网直连 (${activeMetrics?.latencyMs ?? '-'} ms)`}
                              </span>
                            </div>
                            {activeMetrics?.agentVersion && (
                              <div className="flex items-center justify-between gap-4">
                                <span className="text-[var(--tm-text-muted)]">Agent 版本:</span>
                                <span className="inline-flex items-center gap-2 font-mono">
                                  <span>v{activeMetrics.agentVersion}</span>
                                  {selectedNode &&
                                    selectedNode.role !== 'member' &&
                                    activeMetrics.bundledAgentVersion &&
                                    activeMetrics.agentVersion !== activeMetrics.bundledAgentVersion && (
                                      <button
                                        type="button"
                                        disabled={upgradingNodeId === selectedNode.id}
                                        onClick={() => void handleUpgradeAgent(selectedNode.id)}
                                        className="rounded bg-[var(--tm-accent)] px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-[var(--tm-accent-hover)] disabled:opacity-50"
                                      >
                                        {upgradingNodeId === selectedNode.id
                                          ? '升级中...'
                                          : `热升级至 v${activeMetrics.bundledAgentVersion}`}
                                      </button>
                                    )}
                                </span>
                              </div>
                            )}
                          </div>
                        </div>
                        {upgradeNotice && (
                          <div
                            className={`rounded-md border px-3 py-2 text-xs ${
                              upgradeNotice.ok
                                ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                : 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                            }`}
                          >
                            {upgradeNotice.text}
                          </div>
                        )}
                      </div>
                    )}

                    {selectedPerfRes === 'memory' && (
                      <div className="space-y-4">
                        <div className="flex items-baseline justify-between gap-2">
                          <h2 className="text-[24px] font-semibold tracking-tight">内存</h2>
                          <div className="font-mono text-[15px] font-medium text-[var(--tm-text-secondary)]">
                            {formatMemoryGB(activeMetrics?.memoryTotalMB)}
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between text-[11px] text-[var(--tm-text-muted)]">
                            <span>60 秒内的内存使用率 %</span>
                            <span className="font-mono">{formatMemoryGB(activeMetrics?.memoryTotalMB)}</span>
                          </div>
                          <Win11AreaGraph values={activeHistory?.mem ?? []} color="mem" height={240} />
                          <div className="flex items-center justify-between text-[10.5px] text-[var(--tm-text-muted)]">
                            <span>60 秒</span>
                            <span>0</span>
                          </div>
                        </div>

                        <Win11ProgressBar
                          percent={activeMemPct}
                          color="mem"
                          label="内存占用"
                          valueText={`${formatMemoryGB(activeMetrics?.memoryUsedMB)} / ${formatMemoryGB(activeMetrics?.memoryTotalMB)} (${activeMemPct}%)`}
                        />

                        <div className="grid grid-cols-3 gap-6 border-t border-[var(--tm-border)] pt-4">
                          <div>
                            <div className="text-[11px] text-[var(--tm-text-muted)]">使用中</div>
                            <div className="mt-0.5 font-mono text-[22px]">
                              {formatMemoryGB(activeMetrics?.memoryUsedMB)}
                            </div>
                          </div>
                          <div>
                            <div className="text-[11px] text-[var(--tm-text-muted)]">可用</div>
                            <div className="mt-0.5 font-mono text-[22px]">
                              {activeMetrics?.memoryTotalMB && activeMetrics?.memoryUsedMB !== undefined
                                ? formatMemoryGB(Math.max(0, activeMetrics.memoryTotalMB - activeMetrics.memoryUsedMB))
                                : '-'}
                            </div>
                          </div>
                          <div>
                            <div className="text-[11px] text-[var(--tm-text-muted)]">使用比例</div>
                            <div className="mt-0.5 font-mono text-[22px]">{activeMemPct}%</div>
                          </div>
                        </div>
                      </div>
                    )}

                    {selectedPerfRes === 'disk' && (
                      <div className="space-y-4">
                        <div className="flex items-baseline justify-between gap-2">
                          <h2 className="text-[24px] font-semibold tracking-tight">计算盘</h2>
                          <div className="truncate font-mono text-xs text-[var(--tm-text-secondary)]">
                            {activeMetrics?.workRoot || '本地工作区'}
                          </div>
                        </div>
                        <Win11ProgressBar
                          percent={activeDiskPct}
                          color="disk"
                          label="已用容量占比"
                          valueText={
                            activeMetrics?.diskTotalGB !== undefined && activeMetrics?.diskFreeGB !== undefined
                              ? `${(activeMetrics.diskTotalGB - activeMetrics.diskFreeGB).toFixed(1)} GB / ${activeMetrics.diskTotalGB} GB (${activeDiskPct}%)`
                              : '-'
                          }
                        />
                        <div className="grid grid-cols-3 gap-6 border-t border-[var(--tm-border)] pt-4">
                          <div>
                            <div className="text-[11px] text-[var(--tm-text-muted)]">剩余可用</div>
                            <div className="mt-0.5 font-mono text-[22px]">
                              {activeMetrics?.diskFreeGB !== undefined ? `${activeMetrics.diskFreeGB} GB` : '-'}
                            </div>
                          </div>
                          <div>
                            <div className="text-[11px] text-[var(--tm-text-muted)]">总容量</div>
                            <div className="mt-0.5 font-mono text-[22px]">
                              {activeMetrics?.diskTotalGB !== undefined ? `${activeMetrics.diskTotalGB} GB` : '-'}
                            </div>
                          </div>
                          <div>
                            <div className="text-[11px] text-[var(--tm-text-muted)]">工作目录</div>
                            <div className="mt-1 truncate font-mono text-xs text-[var(--tm-text-secondary)]">
                              {activeMetrics?.workRoot || '-'}
                            </div>
                          </div>
                        </div>
                      </div>
                    )}

                    {selectedPerfRes.startsWith('gpu-') && selectedGpu && (
                      <div className="space-y-4">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <h2 className="text-[24px] font-semibold tracking-tight">GPU {selectedGpu.index}</h2>
                          <div className="text-[14px] font-medium text-[var(--tm-text-secondary)]">
                            {selectedGpu.name}
                          </div>
                        </div>

                        {(() => {
                          const gpuHist = activeHistory?.gpus[selectedGpu.index];
                          const utilPct = Math.min(100, Math.round(selectedGpu.utilizationPct ?? 0));
                          const vramPct = Math.min(
                            100,
                            Math.round((selectedGpu.memoryUsedMiB / Math.max(1, selectedGpu.memoryTotalMiB)) * 100),
                          );
                          return (
                            <>
                              <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
                                <div className="space-y-2">
                                  <div className="flex items-center justify-between text-[11px] text-[var(--tm-text-muted)]">
                                    <span>GPU 计算使用率（60 秒）</span>
                                    <span className="font-mono">100%</span>
                                  </div>
                                  <Win11AreaGraph values={gpuHist?.util ?? []} color="gpu" height={170} />
                                  <Win11ProgressBar
                                    percent={utilPct}
                                    color="gpu"
                                    label="GPU 使用率"
                                    valueText={`${utilPct}%`}
                                  />
                                </div>
                                <div className="space-y-2">
                                  <div className="flex items-center justify-between text-[11px] text-[var(--tm-text-muted)]">
                                    <span>专用 GPU 显存占用（60 秒）</span>
                                    <span className="font-mono">
                                      {(selectedGpu.memoryTotalMiB / 1024).toFixed(1)} GB
                                    </span>
                                  </div>
                                  <Win11AreaGraph values={gpuHist?.vram ?? []} color="mem" height={170} />
                                  <Win11ProgressBar
                                    percent={vramPct}
                                    color="mem"
                                    label="显存占用"
                                    valueText={`${(selectedGpu.memoryUsedMiB / 1024).toFixed(2)} / ${(selectedGpu.memoryTotalMiB / 1024).toFixed(1)} GB (${vramPct}%)`}
                                  />
                                </div>
                              </div>

                              <div className="grid grid-cols-2 gap-6 border-t border-[var(--tm-border)] pt-4 sm:grid-cols-4">
                                <div>
                                  <div className="text-[11px] text-[var(--tm-text-muted)]">利用率</div>
                                  <div className="mt-0.5 font-mono text-[22px]">{utilPct}%</div>
                                </div>
                                <div>
                                  <div className="text-[11px] text-[var(--tm-text-muted)]">专用 GPU 内存</div>
                                  <div className="mt-0.5 font-mono text-[22px]">
                                    {(selectedGpu.memoryUsedMiB / 1024).toFixed(1)} /{' '}
                                    {(selectedGpu.memoryTotalMiB / 1024).toFixed(0)} GB
                                  </div>
                                </div>
                                <div>
                                  <div className="text-[11px] text-[var(--tm-text-muted)]">GPU 温度</div>
                                  <div className="mt-0.5 font-mono text-[22px]">
                                    {selectedGpu.temperatureC !== undefined ? `${selectedGpu.temperatureC} °C` : '-'}
                                  </div>
                                </div>
                                <div>
                                  <div className="text-[11px] text-[var(--tm-text-muted)]">驱动程序版本</div>
                                  <div className="mt-1 font-mono text-[14px] font-medium">
                                    {selectedGpu.driverVersion || '-'}
                                  </div>
                                </div>
                              </div>
                            </>
                          );
                        })()}
                      </div>
                    )}

                    {selectedPerfRes === 'runtimes' && (
                      <div className="space-y-4">
                        <h2 className="text-[24px] font-semibold tracking-tight">已探测计算运行环境</h2>
                        <div className="divide-y divide-[var(--tm-border)] rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)]">
                          {(
                            [
                              ['MATLAB', activeMetrics?.runtimes?.matlab],
                              ['Python', activeMetrics?.runtimes?.python],
                              ['Node.js', activeMetrics?.runtimes?.node],
                            ] as const
                          ).map(([name, val]) => (
                            <div key={name} className="flex items-center justify-between gap-4 px-4 py-3 text-xs">
                              <span className="font-semibold text-[var(--tm-text)]">{name}</span>
                              <span className="truncate font-mono text-[var(--tm-text-secondary)]">
                                {val || '未检测到'}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ==================== TAB 2: 任务 (Win11 Processes -> Tasks) ==================== */}
          {activeNav === 'tasks' && (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* Win11 Processes Top Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tm-border)] px-5 py-3">
                <div className="flex items-center gap-2.5">
                  <h1 className="text-[18px] font-semibold tracking-tight">任务</h1>
                  <span className="rounded-full bg-[var(--tm-mica)] px-2 py-0.5 font-mono text-[11px] text-[var(--tm-text-secondary)]">
                    {activeTargetId === 'local' ? '本机设备' : selectedNode?.name} · {filteredJobs.length} 条
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setNewTaskOpen((v) => !v)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2.5 py-1.5 text-xs font-medium text-[var(--tm-text)] transition hover:bg-[var(--tm-hover)]"
                  >
                    <Plus className="h-3.5 w-3.5 text-[var(--tm-accent)]" />
                    <span>运行新任务</span>
                  </button>
                  <button
                    type="button"
                    disabled={!selectedJob || selectedJob.status !== 'running'}
                    onClick={() => selectedJob && void handleKillJob(selectedJob.id)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2.5 py-1.5 text-xs font-medium text-[var(--tm-text)] transition hover:bg-[var(--tm-hover)] disabled:opacity-40"
                  >
                    <XCircle className="h-3.5 w-3.5 text-rose-500" />
                    <span>结束任务</span>
                  </button>
                  {nasConfig?.enabled && nasConfig.host && (
                    <button
                      type="button"
                      disabled={!selectedJob || selectedJob.status === 'running' || pushingJobToNas}
                      onClick={() => {
                        if (!selectedJob) return;
                        setPushingJobToNas(true);
                        setJobNasNotice(null);
                        void computeApi
                          .pushToNas({
                            nodeId: activeTargetId,
                            jobId: selectedJob.id,
                            label: selectedJob.label,
                            localDir: activeTargetId === 'local' ? selectedJob.cwd || settings.defaultWorkspaceDir : undefined,
                          })
                          .then(({ result }) => {
                            setJobNasNotice(
                              result.ok
                                ? {
                                    ok: true,
                                    text: `已归档到 NAS ${result.remoteNasDir}（${result.transferredFiles.length} 个文件，${result.speedMBps} MB/s）`,
                                  }
                                : { ok: false, text: `归档失败：${result.error || '未知错误'}` },
                            );
                          })
                          .catch((err) => {
                            setJobNasNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
                          })
                          .finally(() => setPushingJobToNas(false));
                      }}
                      title="将选中的已完成任务直接归档推送至 NAS datatransfer"
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2.5 py-1.5 text-xs font-medium text-[var(--tm-text)] transition hover:bg-[var(--tm-hover)] disabled:opacity-40"
                    >
                      {pushingJobToNas ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--tm-accent)]" />
                      ) : (
                        <Upload className="h-3.5 w-3.5 text-[var(--tm-accent)]" />
                      )}
                      <span>推到 NAS</span>
                    </button>
                  )}
                  {gdriveConfig?.enabled && gdriveConfig.authenticated && (
                    <button
                      type="button"
                      disabled={!selectedJob || selectedJob.status === 'running' || pushingJobToNas}
                      onClick={() => {
                        if (!selectedJob) return;
                        setPushingJobToNas(true);
                        setJobNasNotice(null);
                        void computeApi
                          .pushToGDrive({
                            nodeId: activeTargetId,
                            jobId: selectedJob.id,
                            label: selectedJob.label,
                            localDir: activeTargetId === 'local' ? selectedJob.cwd || settings.defaultWorkspaceDir : undefined,
                          })
                          .then(({ result }) => {
                            setJobNasNotice(
                              result.ok
                                ? {
                                    ok: true,
                                    text: result.background
                                      ? `已转入后台归档到 Google Drive ${result.remoteNasDir}（任务 ${result.transferJobId}）`
                                      : `已归档到 Google Drive ${result.remoteNasDir}（${result.transferredFiles.length} 个文件，${result.speedMBps} MB/s）`,
                                  }
                                : { ok: false, text: `归档到 Drive 失败：${result.error || '未知错误'}` },
                            );
                          })
                          .catch((err) => {
                            setJobNasNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
                          })
                          .finally(() => setPushingJobToNas(false));
                      }}
                      title="将选中的已完成任务直接归档推送至 Google Drive 中转"
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2.5 py-1.5 text-xs font-medium text-[var(--tm-text)] transition hover:bg-[var(--tm-hover)] disabled:opacity-40"
                    >
                      {pushingJobToNas ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-500" />
                      ) : (
                        <Cloud className="h-3.5 w-3.5 text-emerald-500" />
                      )}
                      <span>推到 Drive</span>
                    </button>
                  )}

                  {/* Unified Cleanup Dropdown */}
                  <div className="relative" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      disabled={cleaningJobs || cleanableCount === 0}
                      onClick={() => setCleanupMenuOpen((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2.5 py-1.5 text-xs font-medium text-[var(--tm-text)] transition hover:bg-[var(--tm-hover)] disabled:opacity-40"
                    >
                      {cleaningJobs ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5 text-[var(--tm-text-secondary)]" />
                      )}
                      <span>清理</span>
                      <ChevronDown className="h-3 w-3" />
                    </button>
                    {cleanupMenuOpen && (
                      <div className="absolute right-0 top-full z-30 mt-1 w-52 rounded-lg border border-[var(--tm-border-strong)] bg-[var(--tm-card)] p-1 text-xs shadow-xl">
                        <button
                          type="button"
                          disabled={failedOrKilledCount === 0}
                          onClick={() => void handleCleanupJobs(['failed', 'killed'], activeCleanupScope)}
                          className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-rose-600 hover:bg-[var(--tm-hover)] disabled:opacity-40 dark:text-rose-400"
                        >
                          <span>清理失败 / 已终止</span>
                          <span className="font-mono text-[11px]">{failedOrKilledCount}</span>
                        </button>
                        <button
                          type="button"
                          disabled={completedCount === 0}
                          onClick={() => void handleCleanupJobs(['completed'], activeCleanupScope)}
                          className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[var(--tm-text)] hover:bg-[var(--tm-hover)] disabled:opacity-40"
                        >
                          <span>清理已完成</span>
                          <span className="font-mono text-[11px]">{completedCount}</span>
                        </button>
                        <div className="my-1 border-t border-[var(--tm-border)]" />
                        <button
                          type="button"
                          onClick={() =>
                            void handleCleanupJobs(['failed', 'killed', 'completed'], activeCleanupScope)
                          }
                          className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left font-medium text-amber-700 hover:bg-[var(--tm-hover)] dark:text-amber-300"
                        >
                          <span>清理全部历史</span>
                          <span className="font-mono text-[11px]">{cleanableCount}</span>
                        </button>
                        {isAdminRemoteNode && jobOwnerFilter !== 'all' && (
                          <div className="mt-1 border-t border-[var(--tm-border)] px-2.5 pt-1 text-[10.5px] text-[var(--tm-text-muted)]">
                            范围：{jobOwnerFilter === 'mine' ? '仅清理我的记录' : `仅清理 @${jobOwnerFilter}`}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Filter Strip (Owner filter for Admin + Running Only toggle) */}
              {jobNasNotice && (
                <div
                  className={`border-b px-5 py-2 text-xs ${
                    jobNasNotice.ok
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                  }`}
                >
                  {jobNasNotice.text}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tm-border)] bg-[var(--tm-card-subtle)] px-5 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  {isAdminRemoteNode ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setJobOwnerFilter('mine')}
                        className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                          jobOwnerFilter === 'mine'
                            ? 'border-[var(--tm-accent)] bg-[var(--tm-accent-soft)] text-[var(--tm-accent)]'
                            : 'border-[var(--tm-border)] bg-[var(--tm-card)] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]'
                        }`}
                      >
                        仅我的任务
                      </button>
                      <button
                        type="button"
                        onClick={() => setJobOwnerFilter('all')}
                        className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                          jobOwnerFilter === 'all'
                            ? 'border-[var(--tm-accent)] bg-[var(--tm-accent-soft)] text-[var(--tm-accent)]'
                            : 'border-[var(--tm-border)] bg-[var(--tm-card)] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]'
                        }`}
                      >
                        全部成员 ({jobs.length})
                        {otherRunningJobsCount > 0 && jobOwnerFilter === 'mine' && (
                          <span className="ml-1 text-amber-600 dark:text-amber-400">
                            · 他人 {otherRunningJobsCount} 运行中
                          </span>
                        )}
                      </button>
                      {otherMembersInJobs.map((uid) => (
                        <button
                          key={uid}
                          type="button"
                          onClick={() => setJobOwnerFilter(uid)}
                          className={`rounded-md border px-2 py-1 font-mono text-[11px] transition ${
                            jobOwnerFilter === uid
                              ? 'border-[var(--tm-accent)] bg-[var(--tm-accent-soft)] text-[var(--tm-accent)]'
                              : 'border-[var(--tm-border)] bg-[var(--tm-card)] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]'
                          }`}
                        >
                          @{uid}
                        </button>
                      ))}
                    </>
                  ) : (
                    <span className="text-[11px] text-[var(--tm-text-muted)]">
                      {selectedNode?.role === 'member'
                        ? `隔离视图：仅显示 @${selectedNode.memberUserId} 自己的任务`
                        : '本机后台作业列表'}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setJobOnlyRunning((v) => !v)}
                    className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                      jobOnlyRunning
                        ? 'border-[var(--tm-accent)] bg-[var(--tm-accent-soft)] text-[var(--tm-accent)]'
                        : 'border-[var(--tm-border)] bg-[var(--tm-card)] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]'
                    }`}
                  >
                    仅运行中 ({runningCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => void refreshJobs(activeTargetId)}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)] hover:text-[var(--tm-text)]"
                  >
                    <RefreshCw className={`h-3 w-3 ${loadingJobs ? 'animate-spin' : ''}`} />
                    <span>刷新</span>
                  </button>
                </div>
              </div>

              {/* Inline Run New Task Panel */}
              {newTaskOpen && (
                <div className="border-b border-[var(--tm-border)] bg-[var(--tm-card)] px-5 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={jobKind}
                      onChange={(e) => setJobKind(e.target.value as ComputeJobKind)}
                      className="h-8 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2 text-xs text-[var(--tm-text)] outline-none"
                    >
                      <option value="matlab">MATLAB (-batch)</option>
                      <option value="python">Python</option>
                      <option value="shell">Shell / PowerShell</option>
                    </select>
                    <input
                      type="text"
                      value={jobLabel}
                      onChange={(e) => setJobLabel(e.target.value)}
                      placeholder="任务名称（可选）"
                      className="h-8 w-44 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                    />
                    <input
                      type="text"
                      value={jobCmd}
                      onChange={(e) => setJobCmd(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleRunJob();
                      }}
                      placeholder="输入运行命令，如 disp(gpuDevice) 或 train.py"
                      className="h-8 min-w-[220px] flex-1 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                    />
                    <button
                      type="button"
                      disabled={startingJob || !jobCmd.trim()}
                      onClick={() => void handleRunJob()}
                      className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--tm-accent)] px-3.5 text-xs font-medium text-white hover:bg-[var(--tm-accent-hover)] disabled:opacity-50"
                    >
                      {startingJob ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                      <span>开始运行</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setNewTaskOpen(false)}
                      className="rounded-md p-1.5 text-[var(--tm-text-muted)] hover:bg-[var(--tm-hover)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {jobErr && (
                <div className="border-b border-rose-500/30 bg-rose-500/10 px-5 py-2 text-xs text-rose-600 dark:text-rose-300">
                  {jobErr}
                </div>
              )}

              {/* Win11 Task Manager Data Table */}
              <div className="min-h-0 flex-1 overflow-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="sticky top-0 z-10 border-b border-[var(--tm-border)] bg-[var(--tm-surface)]">
                    <tr>
                      <th className="px-4 py-2 font-normal text-[var(--tm-text-secondary)]">
                        <div className="pt-4 text-[11px]">名称</div>
                      </th>
                      <th className="w-28 border-l border-[var(--tm-border)] px-3 py-2 text-right font-normal">
                        <div className="font-mono text-[15px] font-medium text-[var(--tm-text)]">
                          {runningCount}
                        </div>
                        <div className="text-[11px] text-[var(--tm-text-secondary)]">状态</div>
                      </th>
                      <th className="w-24 border-l border-[var(--tm-border)] px-3 py-2 text-right font-normal">
                        <div className="font-mono text-[15px] font-medium text-[var(--tm-text)]">
                          {activeCpuPct}%
                        </div>
                        <div className="text-[11px] text-[var(--tm-text-secondary)]">类型 / CPU</div>
                      </th>
                      <th className="w-28 border-l border-[var(--tm-border)] px-3 py-2 text-right font-normal">
                        <div className="font-mono text-[15px] font-medium text-[var(--tm-text)]">
                          {activeMemPct}%
                        </div>
                        <div className="text-[11px] text-[var(--tm-text-secondary)]">归属 / 内存</div>
                      </th>
                      <th className="w-36 border-l border-[var(--tm-border)] px-3 py-2 text-right font-normal">
                        <div className="font-mono text-[15px] font-medium text-[var(--tm-text)]">
                          {activePrimaryGpu ? `${activeGpuPct}%` : '-'}
                        </div>
                        <div className="text-[11px] text-[var(--tm-text-secondary)]">耗时 / GPU</div>
                      </th>
                      <th className="w-28 border-l border-[var(--tm-border)] px-3 py-2 text-right font-normal text-[var(--tm-text-secondary)]">
                        <div className="pt-4 text-[11px]">操作</div>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--tm-border)]/60">
                    {filteredJobs.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-16 text-center text-xs text-[var(--tm-text-muted)]">
                          {jobOnlyRunning
                            ? '当前筛选范围内没有运行中的任务'
                            : searchQuery.trim()
                              ? `未找到匹配「${searchQuery}」的任务`
                              : isAdminRemoteNode && jobOwnerFilter === 'mine' && jobs.length > 0
                                ? '你暂无任务记录（可切换「全部成员」查看他人任务）'
                                : '暂无算力任务记录，点击右上角「运行新任务」或通过 AI 发起计算'}
                        </td>
                      </tr>
                    ) : (
                      filteredJobs.map((job) => {
                        const isSelected = selectedJobId === job.id;
                        const isRunning = job.status === 'running';
                        // Reference nowTick so running durations refresh cleanly
                        void nowTick;
                        const durationStr = formatDuration(job.startedAt, job.finishedAt);
                        return (
                          <tr
                            key={job.id}
                            onClick={() => {
                              setSelectedJobId(job.id);
                              setLogDrawerOpen(true);
                            }}
                            className={`cursor-pointer transition ${
                              isSelected ? 'bg-[var(--tm-selected-row)]' : 'hover:bg-[var(--tm-hover)]'
                            }`}
                          >
                            <td className="max-w-[360px] px-4 py-2">
                              <div className="flex items-center gap-2">
                                <span
                                  className={`h-2 w-2 shrink-0 rounded-full ${
                                    isRunning
                                      ? 'animate-pulse bg-amber-500'
                                      : job.status === 'completed'
                                        ? 'bg-emerald-500'
                                        : 'bg-rose-500'
                                  }`}
                                />
                                <div className="min-w-0">
                                  <div className="truncate font-medium text-[var(--tm-text)]">{job.label}</div>
                                  <div className="truncate font-mono text-[10.5px] text-[var(--tm-text-muted)]">
                                    #{job.id} · {job.command}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td
                              className="border-l border-[var(--tm-border)]/50 px-3 py-2 text-right font-medium"
                              style={{ backgroundColor: isRunning ? 'var(--tm-heat-2)' : 'var(--tm-heat-1)' }}
                            >
                              <span
                                className={
                                  isRunning
                                    ? 'text-[var(--tm-accent)]'
                                    : job.status === 'completed'
                                      ? 'text-emerald-600 dark:text-emerald-400'
                                      : 'text-rose-600 dark:text-rose-400'
                                }
                              >
                                {isRunning
                                  ? '运行中'
                                  : job.status === 'completed'
                                    ? '已完成'
                                    : job.status === 'killed'
                                      ? '已终止'
                                      : `失败 (${job.exitCode ?? '?'})`}
                              </span>
                            </td>
                            <td
                              className="border-l border-[var(--tm-border)]/50 px-3 py-2 text-right font-mono uppercase text-[var(--tm-text)]"
                              style={{ backgroundColor: isRunning ? heatBgForPct(activeCpuPct) : 'transparent' }}
                            >
                              {job.kind}
                            </td>
                            <td
                              className="border-l border-[var(--tm-border)]/50 px-3 py-2 text-right font-mono text-[11px] text-[var(--tm-text-secondary)]"
                              style={{ backgroundColor: isRunning ? 'var(--tm-heat-1)' : 'transparent' }}
                            >
                              {!job.owner || job.owner === 'admin' ? '我' : `@${job.owner}`}
                            </td>
                            <td className="border-l border-[var(--tm-border)]/50 px-3 py-2 text-right font-mono text-[11px] text-[var(--tm-text-secondary)]">
                              <div>{durationStr}</div>
                              <div className="text-[10px] text-[var(--tm-text-muted)]">
                                {formatTimeShort(job.startedAt)}
                              </div>
                            </td>
                            <td className="border-l border-[var(--tm-border)]/50 px-3 py-2 text-right">
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  title="查看实时日志"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectedJobId(job.id);
                                    setLogDrawerOpen(true);
                                  }}
                                  className="rounded p-1 text-[var(--tm-text-secondary)] hover:bg-[var(--tm-active)] hover:text-[var(--tm-text)]"
                                >
                                  <Terminal className="h-3.5 w-3.5" />
                                </button>
                                {isRunning ? (
                                  <button
                                    type="button"
                                    title="终止任务"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleKillJob(job.id);
                                    }}
                                    className="rounded p-1 text-rose-500 hover:bg-rose-500/15"
                                  >
                                    <Square className="h-3.5 w-3.5 fill-current" />
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    title="删除记录"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleDeleteJob(job.id);
                                    }}
                                    className="rounded p-1 text-[var(--tm-text-muted)] hover:bg-rose-500/15 hover:text-rose-500"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {/* Live Output Log Drawer */}
              {logDrawerOpen && selectedJob && (
                <div className="flex h-56 shrink-0 flex-col border-t border-[var(--tm-border-strong)] bg-[var(--tm-log-bg)] text-[var(--tm-log-fg)]">
                  <div className="flex items-center justify-between border-b border-white/10 px-4 py-1.5 text-[11px]">
                    <div className="flex min-w-0 items-center gap-2">
                      <Terminal className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                      <span className="truncate font-medium">{selectedJob.label}</span>
                      <span className="font-mono text-[10px] text-zinc-400">
                        #{selectedJob.id} · {logOffset} bytes
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleCopy('log', logContent)}
                        className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px] text-zinc-300 hover:bg-white/10"
                      >
                        {copiedKey === 'log' ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                        <span>{copiedKey === 'log' ? '已复制' : '复制日志'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setLogDrawerOpen(false)}
                        className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  <pre
                    ref={logRef}
                    className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-4 py-2.5 font-mono text-[11.5px] leading-relaxed"
                  >
                    {logContent || '等待进程输出...'}
                  </pre>
                </div>
              )}
            </div>
          )}

          {/* ==================== TAB 3: AI 接入 ==================== */}
          {activeNav === 'ai-connect' && (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5">
              <div className="mx-auto w-full max-w-4xl space-y-4">
                <div>
                  <h1 className="text-[18px] font-semibold tracking-tight">AI 接入</h1>
                  <p className="mt-0.5 text-xs text-[var(--tm-text-secondary)]">
                    让 Claude Code、Cursor、Codex、Gemini CLI 或任意本地 AI 直接调用你已连接的算力机（自动同步代码与回传结果）。
                  </p>
                </div>

                {/* Local Project Folder Picker */}
                <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold">默认本地项目文件夹</span>
                    <span className="font-mono text-[11px] text-[var(--tm-text-muted)]">
                      MCP: {aiKit?.mcpUrl || 'http://127.0.0.1:47980/mcp'}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={workspaceInput}
                      onChange={(e) => setWorkspaceInput(e.target.value)}
                      onBlur={() => void handleSaveWorkspace(workspaceInput)}
                      placeholder="例如 D:\Projects\my-simulation"
                      className="h-8 min-w-[240px] flex-1 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                    />
                    <button
                      type="button"
                      onClick={() => void handlePickFolder()}
                      className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-3 text-xs font-medium text-[var(--tm-text)] hover:bg-[var(--tm-hover)]"
                    >
                      <FolderOpen className="h-3.5 w-3.5 text-[var(--tm-accent)]" />
                      <span>浏览文件夹</span>
                    </button>
                  </div>
                </div>

                {/* Kit Tabs */}
                <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tm-border)] pb-2.5">
                    <div className="flex items-center gap-1">
                      {(
                        [
                          { id: 'prompt', label: '万能 AI 提示词（推荐）' },
                          { id: 'mcp', label: 'MCP 配置 JSON' },
                          { id: 'skill', label: 'SKILL.md 技能文件' },
                        ] as const
                      ).map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => setAiKitTab(t.id)}
                          className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                            aiKitTab === t.id
                              ? 'bg-[var(--tm-accent)] text-white'
                              : 'text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]'
                          }`}
                        >
                          {t.label}
                        </button>
                      ))}
                    </div>

                    {aiKit && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy(
                              `kit-${aiKitTab}`,
                              aiKitTab === 'prompt'
                                ? aiKit.promptText
                                : aiKitTab === 'mcp'
                                  ? aiKit.mcpConfigJson
                                  : aiKit.skillMarkdown,
                            )
                          }
                          className="inline-flex items-center gap-1 rounded-md bg-[var(--tm-accent)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--tm-accent-hover)]"
                        >
                          {copiedKey === `kit-${aiKitTab}` ? (
                            <Check className="h-3.5 w-3.5" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          <span>{copiedKey === `kit-${aiKitTab}` ? '已复制' : '一键复制'}</span>
                        </button>
                        {aiKitTab === 'skill' && (
                          <button
                            type="button"
                            onClick={() => handleDownloadText('SKILL.md', aiKit.skillMarkdown)}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--tm-border-strong)] px-2.5 py-1.5 text-xs hover:bg-[var(--tm-hover)]"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>下载 SKILL.md</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {aiKitTab === 'mcp' && aiKit?.claudeCodeMcpCommand && (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--tm-border)] bg-[var(--tm-card-subtle)] px-3 py-2 text-xs">
                      <code className="truncate font-mono text-[11px]">{aiKit.claudeCodeMcpCommand}</code>
                      <button
                        type="button"
                        onClick={() => void handleCopy('claude-cmd', aiKit.claudeCodeMcpCommand)}
                        className="shrink-0 rounded border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2 py-0.5 text-[11px] hover:bg-[var(--tm-hover)]"
                      >
                        {copiedKey === 'claude-cmd' ? '已复制' : '复制 Claude 命令'}
                      </button>
                    </div>
                  )}

                  <pre className="max-h-[420px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--tm-border)] bg-[var(--tm-card-subtle)] p-3.5 font-mono text-[11.5px] leading-relaxed text-[var(--tm-text)]">
                    {!aiKit
                      ? '正在生成接入配置...'
                      : aiKitTab === 'prompt'
                        ? aiKit.promptText
                        : aiKitTab === 'mcp'
                          ? aiKit.mcpConfigJson
                          : aiKit.skillMarkdown}
                  </pre>
                </div>
              </div>
            </div>
          )}

          {/* ==================== TAB 4: 算力节点 (Win11 Services -> Nodes) ==================== */}
          {activeNav === 'nodes' && (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5">
              <div className="mx-auto w-full max-w-4xl space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h1 className="text-[18px] font-semibold tracking-tight">算力节点</h1>
                    <p className="mt-0.5 text-xs text-[var(--tm-text-secondary)]">
                      管理本机与已接入的实验室 / 云端算力服务器，支持粘贴邀请码一键连接。
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setNodeSubView((v) => (v === 'import-invite' ? 'list' : 'import-invite'));
                        setImportErr(null);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[var(--tm-accent)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--tm-accent-hover)]"
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      <span>粘贴邀请码连接</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setNodeSubView((v) => (v === 'add-direct' ? 'list' : 'add-direct'));
                        setDirectErr(null);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--tm-hover)]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>手动添加直连节点</span>
                    </button>
                  </div>
                </div>

                {/* Invite Import Form */}
                {nodeSubView === 'import-invite' && (
                  <form
                    onSubmit={(e) => void handleImportInvite(e)}
                    className="space-y-3 rounded-lg border border-[var(--tm-accent)]/50 bg-[var(--tm-card)] p-4"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold">粘贴一次性算力邀请码（theteam-compute://v2/...）</span>
                      <button
                        type="button"
                        onClick={() => setNodeSubView('list')}
                        className="text-xs text-[var(--tm-text-muted)] hover:text-[var(--tm-text)]"
                      >
                        取消
                      </button>
                    </div>
                    <textarea
                      rows={3}
                      value={inviteCode}
                      onChange={(e) => setInviteCode(e.target.value)}
                      placeholder="粘贴管理员发给你的 theteam-compute://v2/... 一次性邀请码（同时兼容旧版 v1）"
                      className="w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] p-2.5 font-mono text-xs outline-none focus:border-[var(--tm-accent)]"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={inviteName}
                        onChange={(e) => setInviteName(e.target.value)}
                        placeholder="自定义节点名称（可选）"
                        className="h-8 w-56 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 text-xs outline-none focus:border-[var(--tm-accent)]"
                      />
                      <button
                        type="submit"
                        disabled={importing || !inviteCode.trim()}
                        className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--tm-accent)] px-4 text-xs font-medium text-white hover:bg-[var(--tm-accent-hover)] disabled:opacity-50"
                      >
                        {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <KeyRound className="h-3.5 w-3.5" />}
                        <span>验证并连接</span>
                      </button>
                    </div>
                    {importErr && <div className="text-xs text-rose-600 dark:text-rose-400">{importErr}</div>}
                  </form>
                )}

                {/* Direct Node Form */}
                {nodeSubView === 'add-direct' && (
                  <form
                    onSubmit={(e) => void handleSaveDirectNode(e)}
                    className="space-y-3 rounded-lg border border-[var(--tm-border-strong)] bg-[var(--tm-card)] p-4"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold">手动添加局域网直连算力服务器</span>
                      <button
                        type="button"
                        onClick={() => setNodeSubView('list')}
                        className="text-xs text-[var(--tm-text-muted)] hover:text-[var(--tm-text)]"
                      >
                        取消
                      </button>
                    </div>
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <input
                        type="text"
                        value={directName}
                        onChange={(e) => setDirectName(e.target.value)}
                        placeholder="节点名称（如 实验室算力机）"
                        className="h-8 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 text-xs outline-none"
                      />
                      <input
                        type="text"
                        value={directHost}
                        onChange={(e) => setDirectHost(e.target.value)}
                        placeholder="服务器 IP 或主机名"
                        className="h-8 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs outline-none"
                      />
                      <input
                        type="number"
                        value={directPort}
                        onChange={(e) => setDirectPort(Number(e.target.value))}
                        placeholder="端口 (默认 47921)"
                        className="h-8 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs outline-none"
                      />
                      <select
                        value={directOs}
                        onChange={(e) => setDirectOs(e.target.value as ComputeOsHint)}
                        className="h-8 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 text-xs outline-none"
                      >
                        <option value="windows">Windows</option>
                        <option value="linux">Linux</option>
                        <option value="macos">macOS</option>
                      </select>
                    </div>
                    <input
                      type="password"
                      value={directToken}
                      onChange={(e) => setDirectToken(e.target.value)}
                      placeholder="Agent Bearer Token"
                      className="h-8 w-full rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs outline-none"
                    />
                    <button
                      type="submit"
                      disabled={savingDirect || !directHost.trim() || !directToken.trim()}
                      className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--tm-accent)] px-4 text-xs font-medium text-white hover:bg-[var(--tm-accent-hover)] disabled:opacity-50"
                    >
                      {savingDirect ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                      <span>保存并连接</span>
                    </button>
                    {directErr && <div className="text-xs text-rose-600 dark:text-rose-400">{directErr}</div>}
                  </form>
                )}

                {/* Node Overview Cards (with CPU + GPU Util + GPU VRAM bars) */}
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {/* Local Card */}
                  <div
                    onClick={() => {
                      setSelectedNodeId('local');
                      setActiveNav('performance');
                    }}
                    className={`cursor-pointer space-y-2.5 rounded-lg border p-4 transition ${
                      selectedNodeId === 'local'
                        ? 'border-[var(--tm-accent)] bg-[var(--tm-card)]'
                        : 'border-[var(--tm-border)] bg-[var(--tm-card)] hover:border-[var(--tm-border-strong)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Laptop className="h-4 w-4 text-[var(--tm-accent)]" />
                        <span className="text-sm font-semibold">本机设备</span>
                      </div>
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-medium text-emerald-600 dark:text-emerald-400">
                        LOCAL
                      </span>
                    </div>
                    {localMetrics && (
                      <div className="space-y-2">
                        <Win11ProgressBar
                          percent={localMetrics.cpuPercent ?? 0}
                          color="cpu"
                          label={`CPU (${localMetrics.cpuCores ?? '?'}核)`}
                          valueText={`${localMetrics.cpuPercent ?? 0}%`}
                        />
                        {localMetrics.gpus?.[0] && (
                          <>
                            <Win11ProgressBar
                              percent={localMetrics.gpus[0].utilizationPct}
                              color="gpu"
                              label={`GPU · ${localMetrics.gpus[0].name}`}
                              valueText={`${Math.round(localMetrics.gpus[0].utilizationPct)}%`}
                            />
                            <Win11ProgressBar
                              percent={(localMetrics.gpus[0].memoryUsedMiB / Math.max(1, localMetrics.gpus[0].memoryTotalMiB)) * 100}
                              color="mem"
                              label="显存"
                              valueText={`${(localMetrics.gpus[0].memoryUsedMiB / 1024).toFixed(1)} / ${(localMetrics.gpus[0].memoryTotalMiB / 1024).toFixed(0)} GB`}
                            />
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Remote Nodes */}
                  {nodes.map((node) => {
                    const m = metricsByNode[node.id];
                    const gpu = m?.gpus?.[0];
                    return (
                      <div
                        key={node.id}
                        onClick={() => {
                          setSelectedNodeId(node.id);
                          setActiveNav('performance');
                        }}
                        className={`cursor-pointer space-y-2.5 rounded-lg border p-4 transition ${
                          selectedNodeId === node.id
                            ? 'border-[var(--tm-accent)] bg-[var(--tm-card)]'
                            : 'border-[var(--tm-border)] bg-[var(--tm-card)] hover:border-[var(--tm-border-strong)]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <Server className="h-4 w-4 shrink-0 text-[var(--tm-accent)]" />
                            <span className="truncate text-sm font-semibold">{node.name}</span>
                            {node.role === 'member' && node.memberUserId && (
                              <span className="rounded bg-[var(--tm-accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--tm-accent)]">
                                @{node.memberUserId}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                                m?.online
                                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                  : 'bg-zinc-500/15 text-[var(--tm-text-muted)]'
                              }`}
                            >
                              {m?.online ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
                              <span>{m?.online ? '在线' : '离线'}</span>
                            </span>
                            <button
                              type="button"
                              title="移除节点"
                              onClick={() => void handleDeleteNode(node)}
                              className="rounded p-1 text-[var(--tm-text-muted)] hover:bg-rose-500/15 hover:text-rose-500"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        {m?.online ? (
                          <div className="space-y-2">
                            <Win11ProgressBar
                              percent={m.cpuPercent ?? 0}
                              color="cpu"
                              label={`CPU (${m.cpuCores ?? '?'}核)`}
                              valueText={`${m.cpuPercent ?? 0}%`}
                            />
                            {gpu && (
                              <>
                                <Win11ProgressBar
                                  percent={gpu.utilizationPct}
                                  color="gpu"
                                  label={`GPU · ${gpu.name}`}
                                  valueText={`${Math.round(gpu.utilizationPct)}%`}
                                />
                                <Win11ProgressBar
                                  percent={(gpu.memoryUsedMiB / Math.max(1, gpu.memoryTotalMiB)) * 100}
                                  color="mem"
                                  label="显存"
                                  valueText={`${(gpu.memoryUsedMiB / 1024).toFixed(1)} / ${(gpu.memoryTotalMiB / 1024).toFixed(0)} GB`}
                                />
                              </>
                            )}
                          </div>
                        ) : (
                          <div className="text-xs text-[var(--tm-text-muted)]">
                            {m?.error || '等待连接检测...'}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* ==================== TAB 5: 成员与邀请 (Win11 Users -> Members) ==================== */}
          {activeNav === 'members' && (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5">
              <div className="mx-auto w-full max-w-4xl space-y-4">
                <div>
                  <h1 className="text-[18px] font-semibold tracking-tight">成员与邀请</h1>
                  <p className="mt-0.5 text-xs text-[var(--tm-text-secondary)]">
                    多用户目录与任务隔离管理（仅管理员节点可签发与吊销成员邀请码）。
                  </p>
                </div>

                {!selectedNode || selectedNode.role === 'member' ? (
                  <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-6 text-center space-y-2">
                    <ShieldCheck className="mx-auto h-8 w-8 text-[var(--tm-accent)]" />
                    <div className="text-sm font-semibold">
                      {!selectedNode
                        ? '当前选中的是本机设备'
                        : `当前以成员身份（@${selectedNode.memberUserId}）连接「${selectedNode.name}」`}
                    </div>
                    <p className="mx-auto max-w-md text-xs text-[var(--tm-text-muted)]">
                      {!selectedNode
                        ? '请在顶部下拉框切换到一个管理员权限的远程算力机，即可签发隔离邀请码。'
                        : '你的文件与作业严格隔离在专属目录 workspaces/u_' +
                          selectedNode.memberUserId +
                          '/ 下，与他人互不干扰。'}
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-3">
                      <div className="flex items-center gap-2 text-xs font-semibold">
                        <UserPlus className="h-4 w-4 text-[var(--tm-accent)]" />
                        <span>为「{selectedNode.name}」新增成员并生成邀请码</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          value={newMemberId}
                          onChange={(e) => setNewMemberId(e.target.value)}
                          placeholder="成员 ID（如 zhangsan）"
                          className="h-8 w-44 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs outline-none focus:border-[var(--tm-accent)]"
                        />
                        <input
                          type="text"
                          value={newMemberLabel}
                          onChange={(e) => setNewMemberLabel(e.target.value)}
                          placeholder="备注姓名（如 张三）"
                          className="h-8 w-44 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 text-xs outline-none focus:border-[var(--tm-accent)]"
                        />
                        <button
                          type="button"
                          disabled={issuingInvite || !newMemberId.trim()}
                          onClick={() => void handleIssueInvite()}
                          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--tm-accent)] px-3.5 text-xs font-medium text-white hover:bg-[var(--tm-accent-hover)] disabled:opacity-50"
                        >
                          {issuingInvite ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <KeyRound className="h-3.5 w-3.5" />}
                          <span>生成邀请码</span>
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-4 text-[11px]">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[var(--tm-text-secondary)]">兑换码有效期：</span>
                          {[
                            { min: 15, label: '15 分钟' },
                            { min: 30, label: '30 分钟' },
                            { min: 120, label: '2 小时' },
                          ].map((opt) => (
                            <button
                              key={opt.min}
                              type="button"
                              onClick={() => setInviteClaimTtlMinutes(opt.min)}
                              className={`rounded border px-2 py-0.5 font-medium transition ${
                                inviteClaimTtlMinutes === opt.min
                                  ? 'border-[var(--tm-accent)] bg-[var(--tm-accent-soft)] text-[var(--tm-accent)]'
                                  : 'border-[var(--tm-border)] bg-[var(--tm-surface)] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]'
                              }`}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="text-[var(--tm-text-secondary)]">绑定后权限：</span>
                          {[
                            { days: null as number | null, label: '长期' },
                            { days: 7, label: '7 天' },
                            { days: 30, label: '30 天' },
                            { days: 90, label: '90 天' },
                          ].map((opt) => (
                            <button
                              key={String(opt.days)}
                              type="button"
                              onClick={() => setInviteAccessTtlDays(opt.days)}
                              className={`rounded border px-2 py-0.5 font-medium transition ${
                                inviteAccessTtlDays === opt.days
                                  ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                  : 'border-[var(--tm-border)] bg-[var(--tm-surface)] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]'
                              }`}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      {nasConfig?.enabled && nasConfig.host && (
                        <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--tm-accent)]">
                          <input
                            type="checkbox"
                            checked={inviteIncludeNas}
                            onChange={(e) => setInviteIncludeNas(e.target.checked)}
                            className="h-3.5 w-3.5 accent-[var(--tm-accent)]"
                          />
                          <span>邀请码同时附带实验室 NAS 中转配置（datatransfer）</span>
                        </label>
                      )}
                      {membersErr && <div className="text-xs text-rose-600 dark:text-rose-400">{membersErr}</div>}

                      {latestInvite && (
                        <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 p-3 space-y-2">
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                              已生成 @{latestInvite.userId} 的专属邀请码
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleCopy('invite-code', latestInvite.inviteCode)}
                              className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
                            >
                              {copiedKey === 'invite-code' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                              <span>{copiedKey === 'invite-code' ? '已复制' : '复制邀请码'}</span>
                            </button>
                          </div>
                          <pre className="max-h-20 overflow-auto break-all rounded bg-black/10 p-2 font-mono text-[10.5px]">
                            {latestInvite.inviteCode}
                          </pre>
                        </div>
                      )}
                    </div>

                    <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4">
                      <div className="mb-3 flex items-center justify-between">
                        <span className="text-xs font-semibold">已授权成员 ({members.length})</span>
                        <button
                          type="button"
                          onClick={() => void refreshMembers(selectedNode.id)}
                          className="inline-flex items-center gap-1 text-xs text-[var(--tm-text-secondary)] hover:text-[var(--tm-text)]"
                        >
                          <RefreshCw className={`h-3 w-3 ${loadingMembers ? 'animate-spin' : ''}`} />
                          <span>刷新</span>
                        </button>
                      </div>
                      {members.length === 0 ? (
                        <div className="py-8 text-center text-xs text-[var(--tm-text-muted)]">
                          暂无共享成员
                        </div>
                      ) : (
                        <div className="divide-y divide-[var(--tm-border)]">
                          {members.map((m) => {
                            const status = m.status || 'active';
                            const remainMin =
                              (status === 'pending-claim' || m.pendingClaim) &&
                              typeof m.claimRemainingSeconds === 'number'
                                ? Math.max(0, Math.ceil(m.claimRemainingSeconds / 60))
                                : (status === 'pending-claim' || m.pendingClaim) && m.claimExpiresAt
                                  ? Math.max(0, Math.ceil((Date.parse(m.claimExpiresAt) - Date.now()) / 60000))
                                  : null;
                            return (
                            <div key={m.userId} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                              <div>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-mono font-semibold text-[var(--tm-accent)]">@{m.userId}</span>
                                  <span>{m.label}</span>
                                  {status === 'pending-claim' ? (
                                    <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10.5px] text-sky-600 dark:text-sky-300">
                                      待兑换{remainMin !== null ? ` · 剩 ${remainMin} 分` : ''}
                                    </span>
                                  ) : status === 'expired' ? (
                                    <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[10.5px] text-rose-600 dark:text-rose-300">
                                      已过期
                                    </span>
                                  ) : (
                                    <>
                                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] text-emerald-600 dark:text-emerald-300">
                                        {m.deviceName ? `已绑定 · ${m.deviceName}` : '已连接'}
                                      </span>
                                      {m.pendingClaim && (
                                        <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10.5px] text-sky-600 dark:text-sky-300">
                                          有待兑换新码{remainMin !== null ? ` · 剩 ${remainMin} 分` : ''}
                                        </span>
                                      )}
                                    </>
                                  )}
                                  {m.activeJobsCount > 0 && (
                                    <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] text-amber-600 dark:text-amber-300">
                                      {m.activeJobsCount} 运行中
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 font-mono text-[10.5px] text-[var(--tm-text-muted)]">
                                  目录 workspaces/u_{m.userId}/ · 历史任务 {m.totalJobsCount}
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleIssueInvite({
                                      userId: m.userId,
                                      label: m.label,
                                      rotate: true,
                                      activeMember: status === 'active',
                                    })
                                  }
                                  className="rounded-md border border-[var(--tm-border-strong)] px-2.5 py-1 text-[11px] hover:bg-[var(--tm-hover)]"
                                >
                                  重签邀请码
                                </button>
                                <button
                                  type="button"
                                  disabled={revokingUserId === m.userId}
                                  onClick={() => void handleRevokeMember(m.userId)}
                                  className="rounded-md border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] text-rose-600 hover:bg-rose-500/20 dark:text-rose-400"
                                >
                                  {revokingUserId === m.userId ? '吊销中...' : '立即吊销'}
                                </button>
                              </div>
                            </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {/* ==================== TAB 5.4: Google Colab 云端 GPU ==================== */}
          {activeNav === 'colab' && (
            <ColabBridgeView
              defaultWorkspaceDir={settings.defaultWorkspaceDir}
              onStatusChange={(snap) => {
                setColabStatus(snap);
                void refreshAiKit(settings.defaultWorkspaceDir, settings.defaultNodeId ?? nodes[0]?.id);
              }}
            />
          )}

          {/* ==================== TAB 5.5: NAS 中转存储 (datatransfer) ==================== */}
          {activeNav === 'nas' && (
            <NasStorageView
              nodes={nodes}
              metricsByNode={metricsByNode}
              defaultWorkspaceDir={settings.defaultWorkspaceDir}
              onConfigChange={setNasConfig}
            />
          )}

          {/* ==================== TAB 5.6: Google Drive 中转存储 ==================== */}
          {activeNav === 'gdrive' && (
            <GDriveStorageView
              nodes={nodes}
              metricsByNode={metricsByNode}
              defaultWorkspaceDir={settings.defaultWorkspaceDir}
              nasConfigured={Boolean(nasConfig?.enabled && nasConfig.host)}
              onConfigChange={setGdriveConfig}
            />
          )}

          {/* ==================== TAB 6: 设置 (Win11 Settings + Auto Updater) ==================== */}
          {activeNav === 'settings' && (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5">
              <div className="mx-auto w-full max-w-3xl space-y-4">
                <h1 className="text-[18px] font-semibold tracking-tight">设置</h1>

                {/* Version & Update Card */}
                <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="text-sm font-semibold">版本与软件更新</div>
                      <div className="mt-0.5 font-mono text-xs text-[var(--tm-text-secondary)]">
                        奇迹算力桥 · The Team Compute v{health?.version || '0.1.36'}
                        {health?.bundledAgentVersion ? ` · 内置 Agent v${health.bundledAgentVersion}` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={checkingUpdate}
                        onClick={() => void handleCheckUpdate()}
                        className="inline-flex items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--tm-hover)] disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
                        <span>{checkingUpdate ? '正在检查...' : '检查更新'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void openExternalUrl('https://github.com/AronKenway/theteam/releases')}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--tm-border)] px-2.5 py-1.5 text-xs text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>GitHub Releases</span>
                      </button>
                    </div>
                  </div>

                  {updateError && (
                    <div className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
                      {updateError}
                    </div>
                  )}

                  {updateInfo && (
                    <div
                      className={`rounded-md border p-3 text-xs space-y-2 ${
                        updateInfo.hasUpdate
                          ? 'border-[var(--tm-accent)]/50 bg-[var(--tm-accent-soft)]'
                          : 'border-emerald-500/35 bg-emerald-500/10'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold">
                          {updateInfo.hasUpdate
                            ? `发现新版本 v${updateInfo.latestVersion}（${updateInfo.releaseName}）`
                            : `已是最新版本 (v${updateInfo.currentVersion})`}
                        </span>
                        {updateInfo.hasUpdate && updateInfo.downloadUrl && updateInfo.assetName && (
                          <button
                            type="button"
                            disabled={
                              updateProgress?.state === 'downloading' ||
                              updateProgress?.state === 'launching'
                            }
                            onClick={() => void handleStartUpdate()}
                            className="inline-flex items-center gap-1.5 rounded-md bg-[var(--tm-accent)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--tm-accent-hover)] disabled:opacity-50"
                          >
                            {updateProgress?.state === 'downloading' ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Download className="h-3.5 w-3.5" />
                            )}
                            <span>
                              {updateProgress?.state === 'downloading'
                                ? `下载中 ${updateProgress.percent}%`
                                : updateProgress?.state === 'launched'
                                  ? '已启动安装程序，正在退出...'
                                  : '一键下载并更新'}
                            </span>
                          </button>
                        )}
                      </div>

                      {updateProgress && updateProgress.state === 'downloading' && (
                        <Win11ProgressBar
                          percent={updateProgress.percent}
                          color="cpu"
                          label={updateProgress.assetName || '正在下载安装包...'}
                          valueText={`${updateProgress.percent}%`}
                        />
                      )}
                      {updateProgress?.state === 'error' && updateProgress.error && (
                        <div className="text-rose-600 dark:text-rose-400">{updateProgress.error}</div>
                      )}
                      {updateInfo.hasUpdate && !updateInfo.downloadUrl && (
                        <div className="text-[11px] text-[var(--tm-text-secondary)]">
                          当前 Release 尚未附带算力桥 Windows 安装包，可点击右上角打开 GitHub Releases 查看。
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Appearance & Start Page */}
                <div className="divide-y divide-[var(--tm-border)] rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)]">
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                    <div>
                      <div className="text-xs font-semibold">应用主题</div>
                      <div className="text-[11px] text-[var(--tm-text-muted)]">
                        默认采用 Windows 11 原生云母浅色，可随时切换深色模式
                      </div>
                    </div>
                    <div className="inline-flex rounded-md border border-[var(--tm-border)] bg-[var(--tm-mica)] p-0.5 text-xs">
                      <button
                        type="button"
                        onClick={() => setTheme('light')}
                        className={`inline-flex items-center gap-1.5 rounded px-3 py-1 font-medium transition ${
                          theme === 'light'
                            ? 'bg-[var(--tm-card)] text-[var(--tm-text)] shadow-2xs'
                            : 'text-[var(--tm-text-secondary)]'
                        }`}
                      >
                        <Sun className="h-3.5 w-3.5" />
                        <span>浅色</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setTheme('dark')}
                        className={`inline-flex items-center gap-1.5 rounded px-3 py-1 font-medium transition ${
                          theme === 'dark'
                            ? 'bg-[var(--tm-card)] text-[var(--tm-text)] shadow-2xs'
                            : 'text-[var(--tm-text-secondary)]'
                        }`}
                      >
                        <Moon className="h-3.5 w-3.5" />
                        <span>深色</span>
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                    <div>
                      <div className="text-xs font-semibold">默认起始页</div>
                      <div className="text-[11px] text-[var(--tm-text-muted)]">
                        每次打开奇迹算力桥时自动显示的页面
                      </div>
                    </div>
                    <select
                      value={defaultStartPage}
                      onChange={(e) =>
                        setDefaultStartPage(e.target.value as 'performance' | 'tasks' | 'ai-connect')
                      }
                      className="h-8 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 text-xs outline-none"
                    >
                      <option value="performance">性能</option>
                      <option value="tasks">任务</option>
                      <option value="ai-connect">AI 接入</option>
                    </select>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                    <div>
                      <div className="text-xs font-semibold">默认本地项目目录</div>
                      <div className="font-mono text-[11px] text-[var(--tm-text-muted)]">
                        {settings.defaultWorkspaceDir || '尚未设置'}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handlePickFolder()}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-3 py-1.5 text-xs hover:bg-[var(--tm-hover)]"
                    >
                      <FolderOpen className="h-3.5 w-3.5 text-[var(--tm-accent)]" />
                      <span>选择文件夹</span>
                    </button>
                  </div>
                </div>

                {/* Local Bridge Diagnostics */}
                <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-2 text-xs">
                  <div className="font-semibold">本地算力桥服务信息</div>
                  <div className="grid grid-cols-1 gap-1.5 font-mono text-[11px] text-[var(--tm-text-secondary)]">
                    <div>HTTP API: http://127.0.0.1:{health?.port ?? 47980}</div>
                    <div>MCP Endpoint: http://127.0.0.1:{health?.port ?? 47980}/mcp</div>
                    {health?.cliScriptPath && <div className="truncate">CLI: {health.cliScriptPath}</div>}
                    {health?.nodeExecPath && <div className="truncate">Node: {health.nodeExecPath}</div>}
                  </div>
                </div>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
