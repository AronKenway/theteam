import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  Cloud,
  Copy,
  Cpu,
  Download,
  HardDrive,
  KeyRound,
  Laptop,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Upload,
  UserPlus,
  Users,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  COLAB_COMPUTE_NODE_ID,
  type ColabStatusSnapshot,
  type ComputeConnectionMode,
  type ComputeDeployBundle,
  type ComputeInviteResult,
  type ComputeJobKind,
  type ComputeJobRecord,
  type ComputeMemberRecord,
  type ComputeNode,
  type ComputeNodeMetrics,
  type ComputeOsHint,
  type ComputePolicy,
  type ComputeWatchNotifyMode,
  type GDriveStorageConfig,
  type LocalComputePreferences,
  type NasStorageConfig,
  type SharedStorageBackend,
  type VpsProfile,
} from '@theteam/shared';
import { daemonApi } from '../lib/api';
import { useCompactViewport } from '../lib/useCompactViewport';
import { ColabComputePanel } from './ColabComputePanel';
import { GDriveStoragePanel } from './GDriveStoragePanel';
import { NasStoragePanel } from './NasStoragePanel';

interface ComputeNodesModalProps {
  open: boolean;
  onClose: () => void;
  vpsProfiles: VpsProfile[];
  computePolicy: ComputePolicy;
  onChangeComputePolicy: (policy: ComputePolicy) => void;
  preferredNodeId?: string;
  onChangePreferredNodeId: (nodeId: string) => void;
  onNodesSummaryChange?: (summary: { total: number; onlineCount: number; runningJobs: number }) => void;
  initialNodeId?: 'local' | string;
  initialTab?: NodeDetailTab;
  initialJobId?: string | null;
  activeWorkspaceRoot?: string;
}

type NodeDetailTab = 'status' | 'deploy' | 'jobs' | 'members';

interface NodeFormState {
  id?: string;
  name: string;
  connectionMode: ComputeConnectionMode;
  vpsProfileId: string;
  relayPort: number;
  tunnelUser: string;
  directHost: string;
  agentPort: number;
  workRoot: string;
  osHint: ComputeOsHint;
}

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

export const ComputeNodesModal: React.FC<ComputeNodesModalProps> = ({
  open,
  onClose,
  vpsProfiles,
  computePolicy,
  onChangeComputePolicy,
  preferredNodeId,
  onChangePreferredNodeId,
  onNodesSummaryChange,
  initialNodeId,
  initialTab,
  initialJobId,
  activeWorkspaceRoot,
}) => {
  const { isCompact, isShortLandscape } = useCompactViewport();
  const [nodes, setNodes] = useState<ComputeNode[]>([]);
  const [localMetrics, setLocalMetrics] = useState<ComputeNodeMetrics | null>(null);
  const [localPrefs, setLocalPrefs] = useState<LocalComputePreferences>({
    defaultNotifyMode: 'notify',
    syncWaitSeconds: 60,
  });
  const [savingLocalPrefs, setSavingLocalPrefs] = useState(false);
  const [metricsByNode, setMetricsByNode] = useState<Record<string, ComputeNodeMetrics>>({});
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [selectedId, setSelectedId] = useState<'local' | string>('local');
  const [detailTab, setDetailTab] = useState<NodeDetailTab>('status');
  const wasOpenRef = useRef(false);
  const [editingForm, setEditingForm] = useState<NodeFormState | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Deploy tab state
  const [provisioning, setProvisioning] = useState(false);
  const [provisionMsg, setProvisionMsg] = useState<string | null>(null);
  const [provisionErr, setProvisionErr] = useState<string | null>(null);
  const [deployBundle, setDeployBundle] = useState<ComputeDeployBundle | null>(null);
  const [deployOsTab, setDeployOsTab] = useState<'windows' | 'posix'>('windows');
  const [copiedScript, setCopiedScript] = useState(false);

  // Jobs tab state
  const [jobs, setJobs] = useState<ComputeJobRecord[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [jobKind, setJobKind] = useState<ComputeJobKind>('matlab');
  const [jobCmd, setJobCmd] = useState('disp(gpuDevice)');
  const [jobLabel, setJobLabel] = useState('');
  const [startingJob, setStartingJob] = useState(false);
  const [jobError, setJobError] = useState<string | null>(null);
  const [activeLogJobId, setActiveLogJobId] = useState<string | null>(null);
  const [logContent, setLogContent] = useState('');
  const [logOffset, setLogOffset] = useState(0);
  const logBoxRef = useRef<HTMLPreElement>(null);
  const [deletingJobId, setDeletingJobId] = useState<string | null>(null);
  const [cleaningJobs, setCleaningJobs] = useState(false);
  const [jobOwnerFilter, setJobOwnerFilter] = useState<'mine' | 'all' | string>('mine');
  const [jobOnlyRunning, setJobOnlyRunning] = useState(false);
  const [cleanupMenuOpen, setCleanupMenuOpen] = useState(false);
  const [jobContextMenu, setJobContextMenu] = useState<{
    x: number;
    y: number;
    job: ComputeJobRecord;
  } | null>(null);
  const [upgradingAgent, setUpgradingAgent] = useState(false);
  const [upgradeNotice, setUpgradeNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // Invite import view state
  const [inviteImportOpen, setInviteImportOpen] = useState(false);
  const [inviteCodeInput, setInviteCodeInput] = useState('');
  const [inviteCustomName, setInviteCustomName] = useState('');
  const [importingInvite, setImportingInvite] = useState(false);
  const [inviteImportErr, setInviteImportErr] = useState<string | null>(null);

  // Admin member management state
  const [members, setMembers] = useState<ComputeMemberRecord[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [membersErr, setMembersErr] = useState<string | null>(null);
  const [newMemberUserId, setNewMemberUserId] = useState('');
  const [newMemberLabel, setNewMemberLabel] = useState('');
  const [inviteDirectOnly, setInviteDirectOnly] = useState(false);
  const [inviteIncludeNas, setInviteIncludeNas] = useState(false);
  const [inviteClaimTtlMinutes, setInviteClaimTtlMinutes] = useState<number>(30);
  const [inviteAccessTtlDays, setInviteAccessTtlDays] = useState<number | null>(null);
  const [extendingUserId, setExtendingUserId] = useState<string | null>(null);
  const [issuingInvite, setIssuingInvite] = useState(false);
  const [latestInvite, setLatestInvite] = useState<ComputeInviteResult | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [revokingUserId, setRevokingUserId] = useState<string | null>(null);

  // NAS Storage Hub, Google Drive Relay & Google Colab Cloud state
  const [nasConfig, setNasConfig] = useState<NasStorageConfig | null>(null);
  const [gdriveConfig, setGdriveConfig] = useState<GDriveStorageConfig | null>(null);
  const [colabStatus, setColabStatus] = useState<ColabStatusSnapshot | null>(null);
  const [pushingJobId, setPushingJobId] = useState<string | null>(null);
  const [jobNasNotice, setJobNasNotice] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!jobContextMenu) return;
    const close = () => setJobContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
    };
  }, [jobContextMenu]);

  useEffect(() => {
    if (!open) setJobContextMenu(null);
  }, [open]);

  const selectedNode = useMemo(
    () =>
      selectedId === 'local' || selectedId === 'nas' || selectedId === 'gdrive' || selectedId === COLAB_COMPUTE_NODE_ID
        ? null
        : nodes.find((n) => n.id === selectedId) ?? null,
    [nodes, selectedId],
  );
  const activeTargetId: string | null =
    selectedId === 'local'
      ? 'local'
      : selectedId === 'nas' || selectedId === 'gdrive' || selectedId === COLAB_COMPUTE_NODE_ID
        ? null
        : selectedNode?.id ?? null;

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    if (initialNodeId) {
      setEditingForm(null);
      setSelectedId(initialNodeId);
    }
    if (initialTab) {
      setDetailTab(initialNodeId === 'local' && initialTab === 'deploy' ? 'status' : initialTab);
    }
    if (initialJobId) {
      setActiveLogJobId(initialJobId);
      setLogContent('');
      setLogOffset(0);
    }
  }, [open, initialNodeId, initialTab, initialJobId]);

  const probeNode = useCallback(async (nodeId: string, silent = false) => {
    if (!silent) {
      setProbingIds((prev) => ({ ...prev, [nodeId]: true }));
    }
    try {
      const { metrics } = await daemonApi.getComputeNodeMetrics(nodeId);
      setMetricsByNode((prev) => ({ ...prev, [nodeId]: metrics }));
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
      setMetricsByNode((prev) => ({ ...prev, [nodeId]: fallback }));
      return fallback;
    } finally {
      if (!silent) {
        setProbingIds((prev) => ({ ...prev, [nodeId]: false }));
      }
    }
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [localRes, nodesRes, prefsRes, nasRes, gdriveRes] = await Promise.all([
        daemonApi.getLocalComputeMetrics(),
        daemonApi.listComputeNodes(),
        daemonApi.getLocalComputePrefs().catch(() => null),
        daemonApi.getNasConfig().catch(() => null),
        daemonApi.getGDriveConfig().catch(() => null),
      ]);
      setLocalMetrics(localRes.metrics);
      setNodes(nodesRes.nodes);
      if (prefsRes?.prefs) setLocalPrefs(prefsRes.prefs);
      if (nasRes?.config) setNasConfig(nasRes.config);
      if (gdriveRes?.config) setGdriveConfig(gdriveRes.config);
      // Probe remote nodes and Colab cloud quota asynchronously so the modal renders in <200ms
      void Promise.all(nodesRes.nodes.map((n) => probeNode(n.id)));
      void daemonApi
        .getColabStatus(false)
        .then((colabRes) => {
          if (colabRes?.status) setColabStatus(colabRes.status);
        })
        .catch(() => {});
    } catch {
      // ignore transient daemon error
    }
  }, [probeNode]);

  const handlePushJobToStorage = async (
    nodeId: string,
    job: ComputeJobRecord,
    backend: SharedStorageBackend = 'nas',
  ) => {
    if (pushingJobId) return;
    setPushingJobId(job.id);
    setJobNasNotice(null);
    const tag = backend === 'gdrive' ? 'Google Drive' : 'NAS';
    try {
      const payload = {
        nodeId,
        jobId: job.id,
        storage: backend,
        label: job.label,
        localDir: nodeId === 'local' ? job.cwd || activeWorkspaceRoot : undefined,
      };
      const { result } =
        backend === 'gdrive' ? await daemonApi.pushToGDrive(payload) : await daemonApi.pushToNas(payload);
      if (result.ok) {
        setJobNasNotice({
          ok: true,
          text: result.background
            ? `已转入后台归档到 ${tag} ${result.remoteNasDir}（任务 ${result.transferJobId}）`
            : `已归档到 ${tag} ${result.remoteNasDir}（${result.transferredFiles.length} 个文件，${result.speedMBps} MB/s）`,
        });
      } else {
        setJobNasNotice({ ok: false, text: `归档到 ${tag} 失败：${result.error || '未知错误'}` });
      }
    } catch (err) {
      setJobNasNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPushingJobId(null);
    }
  };

  const handleChangeLocalNotifyMode = async (mode: ComputeWatchNotifyMode) => {
    if (savingLocalPrefs) return;
    setSavingLocalPrefs(true);
    try {
      const { prefs } = await daemonApi.updateLocalComputePrefs({ defaultNotifyMode: mode });
      setLocalPrefs(prefs);
    } finally {
      setSavingLocalPrefs(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    void refreshAll();
  }, [open, refreshAll]);

  // Auto-refresh live CPU / RAM / GPU metrics every 5s while the panel is open
  useEffect(() => {
    if (!open || editingForm) return;
    const timer = window.setInterval(() => {
      if (selectedId === 'local') {
        void daemonApi
          .getLocalComputeMetrics()
          .then(({ metrics }) => setLocalMetrics(metrics))
          .catch(() => {});
      } else if (selectedId && selectedId !== 'nas' && selectedId !== 'gdrive' && selectedId !== COLAB_COMPUTE_NODE_ID) {
        const cur = metricsByNode[selectedId];
        if (cur?.online) {
          void probeNode(selectedId, true);
        }
      }
    }, 5000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editingForm, selectedId, probeNode]);

  // Report summary upward for topbar indicator dot/count (includes local running background jobs!)
  useEffect(() => {
    let onlineCount = 0;
    let runningJobs = localMetrics?.activeJobsCount || 0;
    for (const n of nodes) {
      const m = metricsByNode[n.id];
      if (m?.online) {
        onlineCount += 1;
        runningJobs += m.activeJobsCount || 0;
      }
    }
    onNodesSummaryChange?.({ total: nodes.length, onlineCount, runningJobs });
  }, [nodes, metricsByNode, localMetrics?.activeJobsCount, onNodesSummaryChange]);

  // Load deploy bundle when viewing deploy tab
  const loadDeployBundle = useCallback(async (nodeId: string) => {
    try {
      const { bundle } = await daemonApi.getComputeDeployBundle(nodeId);
      setDeployBundle(bundle);
      setDeployOsTab(bundle.osHint === 'windows' ? 'windows' : 'posix');
    } catch {
      setDeployBundle(null);
    }
  }, []);

  useEffect(() => {
    if (open && selectedNode && detailTab === 'deploy') {
      void loadDeployBundle(selectedNode.id);
    }
  }, [open, selectedNode, detailTab, loadDeployBundle]);

  // Load jobs when viewing jobs tab (works uniformly for both 'local' and remote nodes!)
  const refreshJobs = useCallback(async (nodeId: string) => {
    setLoadingJobs(true);
    setJobError(null);
    try {
      const { jobs: list } = await daemonApi.listComputeJobs(nodeId);
      setJobs(list);
      const runningCount = list.filter((j) => j.status === 'running').length;
      if (nodeId === 'local') {
        setLocalMetrics((prev) => (prev ? { ...prev, activeJobsCount: runningCount } : prev));
      } else {
        setMetricsByNode((prev) =>
          prev[nodeId] ? { ...prev, [nodeId]: { ...prev[nodeId], activeJobsCount: runningCount } } : prev,
        );
      }
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingJobs(false);
    }
  }, []);

  useEffect(() => {
    if (open && activeTargetId && detailTab === 'jobs') {
      void refreshJobs(activeTargetId);
    }
  }, [open, activeTargetId, detailTab, refreshJobs]);

  const refreshMembers = useCallback(async (nodeId: string) => {
    setLoadingMembers(true);
    setMembersErr(null);
    try {
      const { users } = await daemonApi.listComputeNodeUsers(nodeId);
      setMembers(users);
    } catch (err) {
      setMembers([]);
      setMembersErr(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMembers(false);
    }
  }, []);

  useEffect(() => {
    if (open && selectedNode && selectedNode.role !== 'member' && detailTab === 'members') {
      void refreshMembers(selectedNode.id);
    }
  }, [open, selectedNode, detailTab, refreshMembers]);

  const handleIssueMemberInvite = async (opts?: {
    userId?: string;
    label?: string;
    rotate?: boolean;
    activeMember?: boolean;
  }) => {
    if (!selectedNode || issuingInvite) return;
    const uid = (opts?.userId ?? newMemberUserId).trim().toLowerCase();
    if (!uid) {
      setMembersErr('请填写成员 ID（例如 alice、edward，2~32 位小写字母/数字）');
      return;
    }
    if (opts?.rotate && opts?.activeMember) {
      const ttlText = inviteClaimTtlMinutes >= 60 ? `${Math.round(inviteClaimTtlMinutes / 60)} 小时` : `${inviteClaimTtlMinutes} 分钟`;
      const accessText = inviteAccessTtlDays ? `${inviteAccessTtlDays} 天` : '长期';
      const ok = window.confirm(
        `确定为已连接成员 @${uid} 重签一次性邀请码吗？\n\n• 新兑换码有效期：${ttlText}（绑定后 ${accessText} 权限）\n• 对方兑换新码前，原已绑定设备可继续正常使用；兑换新码后自动切换至新设备（需立即断开请点「立即吊销」）。`,
      );
      if (!ok) return;
    }
    setIssuingInvite(true);
    setMembersErr(null);
    try {
      const { invite } = await daemonApi.createComputeMemberInvite(selectedNode.id, {
        userId: uid,
        label: (opts?.label ?? newMemberLabel).trim() || uid,
        rotate: Boolean(opts?.rotate),
        preferDirectOnly: inviteDirectOnly,
        includeNas: inviteIncludeNas && Boolean(nasConfig?.enabled && nasConfig.host),
        claimTtlMinutes: inviteClaimTtlMinutes,
        accessTtlDays: inviteAccessTtlDays,
      });
      setLatestInvite(invite);
      if (!opts?.rotate) {
        setNewMemberUserId('');
        setNewMemberLabel('');
      }
      await refreshMembers(selectedNode.id);
    } catch (err) {
      setMembersErr(err instanceof Error ? err.message : String(err));
    } finally {
      setIssuingInvite(false);
    }
  };

  const handleExtendMember = async (userId: string, days: number | null) => {
    if (!selectedNode || extendingUserId) return;
    setExtendingUserId(userId);
    setMembersErr(null);
    try {
      await daemonApi.extendComputeNodeUser(selectedNode.id, userId, days);
      await refreshMembers(selectedNode.id);
    } catch (err) {
      setMembersErr(err instanceof Error ? err.message : String(err));
    } finally {
      setExtendingUserId(null);
    }
  };

  const handleRevokeMember = async (userId: string) => {
    if (!selectedNode || revokingUserId) return;
    if (!window.confirm(`确定立即吊销成员「${userId}」的算力访问权限吗？对方将立即无法连接（不会删除其历史工作区文件）。`)) {
      return;
    }
    setRevokingUserId(userId);
    setMembersErr(null);
    try {
      await daemonApi.revokeComputeNodeUser(selectedNode.id, userId);
      if (latestInvite?.userId === userId) setLatestInvite(null);
      await refreshMembers(selectedNode.id);
    } catch (err) {
      setMembersErr(err instanceof Error ? err.message : String(err));
    } finally {
      setRevokingUserId(null);
    }
  };

  const handleImportInviteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteCodeInput.trim() || importingInvite) return;
    setImportingInvite(true);
    setInviteImportErr(null);
    try {
      const { node, metrics } = await daemonApi.importComputeInvite(
        inviteCodeInput.trim(),
        inviteCustomName.trim() || undefined,
      );
      setNodes((prev) => {
        const exists = prev.some((x) => x.id === node.id);
        return exists ? prev.map((x) => (x.id === node.id ? node : x)) : [node, ...prev];
      });
      setMetricsByNode((prev) => ({ ...prev, [node.id]: metrics }));
      setInviteImportOpen(false);
      setInviteCodeInput('');
      setInviteCustomName('');
      setEditingForm(null);
      setSelectedId(node.id);
      setDetailTab('status');
      void daemonApi.getNasConfig().then(({ config }) => setNasConfig(config)).catch(() => {});
    } catch (err) {
      setInviteImportErr(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingInvite(false);
    }
  };

  // Live incremental log polling for selected job (local or remote)
  useEffect(() => {
    if (!open || !activeTargetId || detailTab !== 'jobs' || !activeLogJobId) return;
    let cancelled = false;
    let finishedNotified = false;
    let curOffset = logOffset;
    let timer: number | null = null;

    const poll = async () => {
      try {
        const res = await daemonApi.getComputeJobLogs(activeTargetId, activeLogJobId, curOffset);
        if (cancelled) return;
        if (res.content) {
          setLogContent((prev) => prev + res.content);
          curOffset = res.nextOffset;
          setLogOffset(res.nextOffset);
          window.setTimeout(() => {
            if (logBoxRef.current) {
              logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
            }
          }, 20);
        }
        setJobs((prev) => {
          const nextList = prev.map((j) => (j.id === res.job.id ? res.job : j));
          const runningCount = nextList.filter((j) => j.status === 'running').length;
          if (activeTargetId === 'local') {
            setLocalMetrics((lPrev) => (lPrev ? { ...lPrev, activeJobsCount: runningCount } : lPrev));
          } else {
            setMetricsByNode((mPrev) =>
              mPrev[activeTargetId]
                ? { ...mPrev, [activeTargetId]: { ...mPrev[activeTargetId], activeJobsCount: runningCount } }
                : mPrev,
            );
          }
          return nextList;
        });
        if (res.job.status !== 'running' && !res.truncated) {
          if (timer !== null) {
            window.clearInterval(timer);
            timer = null;
          }
          if (!finishedNotified) {
            finishedNotified = true;
            if (activeTargetId === 'local') {
              void daemonApi
                .getLocalComputeMetrics()
                .then(({ metrics }) => setLocalMetrics(metrics))
                .catch(() => {});
            } else {
              void probeNode(activeTargetId);
            }
          }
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
  }, [open, activeTargetId, detailTab, activeLogJobId]);

  const openCreateForm = () => {
    setInviteImportOpen(false);
    const defaultVps = vpsProfiles[0]?.id ?? '';
    setEditingForm({
      name: nodes.length === 0 ? '实验室算力机' : `算力节点 ${nodes.length + 1}`,
      connectionMode: defaultVps ? 'vps-relay' : 'direct',
      vpsProfileId: defaultVps,
      relayPort: 17921 + nodes.length,
      tunnelUser: 'theteam-tunnel',
      directHost: '',
      agentPort: 47921,
      workRoot: 'D:\\TheTeamCompute',
      osHint: 'windows',
    });
    setFormError(null);
  };

  const openEditForm = (node: ComputeNode) => {
    setInviteImportOpen(false);
    setEditingForm({
      id: node.id,
      name: node.name,
      connectionMode: node.connectionMode,
      vpsProfileId: node.vpsProfileId ?? vpsProfiles[0]?.id ?? '',
      relayPort: node.relayPort,
      tunnelUser: node.tunnelUser,
      directHost: node.directHost ?? '',
      agentPort: node.agentPort,
      workRoot: node.workRoot,
      osHint: node.osHint,
    });
    setFormError(null);
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingForm || savingForm) return;
    if (!editingForm.name.trim()) {
      setFormError('请填写算力设备名称');
      return;
    }
    if (editingForm.connectionMode === 'vps-relay' && !editingForm.vpsProfileId) {
      setFormError('VPS 中继模式需要先在设置中配置并选择一个 VPS');
      return;
    }
    if (editingForm.connectionMode === 'direct' && !editingForm.directHost.trim()) {
      setFormError('直连模式请填写算力机的 IP 或域名（如局域网 IP / Tailscale IP）');
      return;
    }
    setSavingForm(true);
    setFormError(null);
    try {
      const { node } = await daemonApi.saveComputeNode({
        id: editingForm.id,
        name: editingForm.name.trim(),
        connectionMode: editingForm.connectionMode,
        vpsProfileId: editingForm.connectionMode === 'vps-relay' ? editingForm.vpsProfileId : null,
        relayPort: Number(editingForm.relayPort) || 17921,
        tunnelUser: editingForm.tunnelUser.trim() || 'theteam-tunnel',
        directHost: editingForm.directHost.trim() || undefined,
        agentPort: Number(editingForm.agentPort) || 47921,
        workRoot: editingForm.workRoot.trim() || (editingForm.osHint === 'windows' ? 'D:\\TheTeamCompute' : '~/theteam_compute'),
        osHint: editingForm.osHint,
      });
      setNodes((prev) => {
        const exists = prev.some((x) => x.id === node.id);
        return exists ? prev.map((x) => (x.id === node.id ? node : x)) : [node, ...prev];
      });
      setEditingForm(null);
      setSelectedId(node.id);
      setDetailTab(node.connectionMode === 'vps-relay' && !node.relayProvisionedAt ? 'deploy' : 'status');
      void probeNode(node.id);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingForm(false);
    }
  };

  const handleDeleteNode = async (node: ComputeNode) => {
    if (!window.confirm(`确定删除算力节点「${node.name}」吗？（不会删除算力机硬盘上的文件）`)) return;
    await daemonApi.deleteComputeNode(node.id);
    setNodes((prev) => prev.filter((x) => x.id !== node.id));
    setMetricsByNode((prev) => {
      const next = { ...prev };
      delete next[node.id];
      return next;
    });
    if (selectedId === node.id) {
      setSelectedId('local');
    }
  };

  const handleProvisionRelay = async () => {
    if (!selectedNode || provisioning) return;
    setProvisioning(true);
    setProvisionMsg(null);
    setProvisionErr(null);
    try {
      const { result, node } = await daemonApi.provisionComputeRelay(selectedNode.id);
      if (node) {
        setNodes((prev) => prev.map((x) => (x.id === node.id ? node : x)));
      }
      setProvisionMsg(result.message);
      await loadDeployBundle(selectedNode.id);
    } catch (err) {
      setProvisionErr(err instanceof Error ? err.message : String(err));
    } finally {
      setProvisioning(false);
    }
  };

  const handleUpgradeAgent = async (force = false) => {
    if (!selectedNode || upgradingAgent) return;
    setUpgradingAgent(true);
    setUpgradeNotice(null);
    try {
      const { result } = await daemonApi.upgradeComputeNodeAgent(selectedNode.id, force);
      setUpgradeNotice({ ok: result.ok, text: result.message });
      await probeNode(selectedNode.id);
      if (detailTab === 'jobs') {
        await refreshJobs(selectedNode.id);
        if (activeLogJobId) {
          // Reload current log from byte 0 so GBK/UTF-8 decoding refreshes immediately!
          const res = await daemonApi.getComputeJobLogs(selectedNode.id, activeLogJobId, 0);
          setLogContent(res.content);
          setLogOffset(res.nextOffset);
        }
      }
    } catch (err) {
      setUpgradeNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setUpgradingAgent(false);
    }
  };

  const handleCopyScript = async () => {
    if (!deployBundle) return;
    const text =
      deployOsTab === 'windows' ? deployBundle.windowsInstallScript : deployBundle.posixInstallScript;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedScript(true);
      window.setTimeout(() => setCopiedScript(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleDownloadScript = () => {
    if (!deployBundle) return;
    const isWin = deployOsTab === 'windows';
    const text = isWin ? deployBundle.windowsInstallScript : deployBundle.posixInstallScript;
    const filename = isWin ? 'setup-theteam-compute.ps1' : 'setup-theteam-compute.sh';
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const refreshActiveNodeMetrics = (targetId: string, silent = false) => {
    if (targetId === 'local') {
      void daemonApi
        .getLocalComputeMetrics()
        .then(({ metrics }) => setLocalMetrics(metrics))
        .catch(() => {});
    } else {
      void probeNode(targetId, silent);
    }
  };

  const handleRunJob = async () => {
    if (!activeTargetId || !jobCmd.trim() || startingJob) return;
    setStartingJob(true);
    setJobError(null);
    try {
      const { job } = await daemonApi.runComputeJob(activeTargetId, {
        kind: jobKind,
        command: jobCmd.trim(),
        label: jobLabel.trim() || undefined,
        subdir: activeTargetId === 'local' ? activeWorkspaceRoot || undefined : undefined,
      });
      setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
      setActiveLogJobId(job.id);
      setLogContent('');
      setLogOffset(0);
      refreshActiveNodeMetrics(activeTargetId);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingJob(false);
    }
  };

  const handleKillJob = async (jobId: string) => {
    if (!activeTargetId) return;
    try {
      const { job } = await daemonApi.killComputeJob(activeTargetId, jobId);
      setJobs((prev) => prev.map((j) => (j.id === job.id ? job : j)));
      refreshActiveNodeMetrics(activeTargetId);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    if (!activeTargetId || deletingJobId) return;
    setDeletingJobId(jobId);
    setJobError(null);
    try {
      await daemonApi.deleteComputeJob(activeTargetId, jobId);
      setJobs((prev) => {
        const next = prev.filter((j) => j.id !== jobId);
        if (activeLogJobId === jobId) {
          setActiveLogJobId(next[0]?.id ?? null);
          setLogContent('');
          setLogOffset(0);
        }
        return next;
      });
      refreshActiveNodeMetrics(activeTargetId, true);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingJobId(null);
    }
  };

  const handleCleanupJobs = async (
    statuses: Array<'failed' | 'killed' | 'completed'>,
    ownerScope?: string,
  ) => {
    if (!activeTargetId || cleaningJobs) return;
    setCleaningJobs(true);
    setCleanupMenuOpen(false);
    setJobError(null);
    try {
      const res = await daemonApi.cleanupComputeJobs(activeTargetId, {
        statuses,
        ...(ownerScope ? { ownerScope } : {}),
      });
      const deletedSet = new Set(res.deletedIds);
      if (deletedSet.size > 0) {
        setJobs((prev) => {
          const next = prev.filter((j) => !deletedSet.has(j.id));
          if (activeLogJobId && deletedSet.has(activeLogJobId)) {
            setActiveLogJobId(next[0]?.id ?? null);
            setLogContent('');
            setLogOffset(0);
          }
          return next;
        });
      }
      refreshActiveNodeMetrics(activeTargetId, true);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
    } finally {
      setCleaningJobs(false);
    }
  };

  useEffect(() => {
    if (!cleanupMenuOpen) return;
    const onWinClick = () => setCleanupMenuOpen(false);
    window.addEventListener('click', onWinClick);
    return () => window.removeEventListener('click', onWinClick);
  }, [cleanupMenuOpen]);

  useEffect(() => {
    setJobOwnerFilter('mine');
    setCleanupMenuOpen(false);
  }, [selectedId]);

  if (!open) return null;

  const activeMetrics = selectedId === 'local' ? localMetrics : metricsByNode[selectedId] ?? null;

  const policyBar = (
    <div
      className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-card)]/45 ${
        isCompact ? 'px-3.5 py-2' : 'px-5 py-2.5'
      }`}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-xs sm:gap-2">
        <span className="font-medium text-[var(--text-secondary)]">AI 计算调度策略</span>
        <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
          {(
            [
              { id: 'local-only', label: '仅本机', title: 'AI 仅使用本机设备，不调用远程算力节点' },
              { id: 'ask', label: '询问我（推荐）', title: 'AI 知道远程算力机，发起计算时在对话流里弹窗让你选本机或远程' },
              { id: 'prefer-remote', label: '优先算力机', title: '自动增量同步代码并直接调度到默认远程算力机' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              title={opt.title}
              onClick={() => onChangeComputePolicy(opt.id)}
              className={`rounded-md px-2 py-1 font-medium transition sm:px-2.5 ${
                computePolicy === opt.id
                  ? 'bg-[var(--accent-solid)] text-white shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
      {(nodes.length > 0 || (colabStatus?.prefs.enabled && colabStatus.authenticated)) &&
        computePolicy !== 'local-only' && (
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
            <span>默认远程算力机：</span>
            <select
              value={preferredNodeId || nodes[0]?.id || COLAB_COMPUTE_NODE_ID}
              onChange={(e) => onChangePreferredNodeId(e.target.value)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            >
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
              {colabStatus?.prefs.enabled && colabStatus.authenticated && (
                <option value={COLAB_COMPUTE_NODE_ID}>
                  Google Colab 云端 GPU ({colabStatus.prefs.defaultAccelerator})
                </option>
              )}
            </select>
          </div>
        )}
    </div>
  );

  const compactDeviceStrip = (
    <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/70 px-3 py-2">
      <button
        type="button"
        onClick={() => {
          setEditingForm(null);
          setSelectedId('local');
        }}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
          !editingForm && selectedId === 'local'
            ? 'border-[var(--accent)]/70 bg-[var(--bg-active)] text-[var(--text-primary)]'
            : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 text-[var(--text-secondary)]'
        }`}
      >
        <Laptop className="h-3.5 w-3.5 text-[var(--accent)]" />
        <span>本机设备</span>
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
      </button>

      {nodes.map((node) => {
        const m = metricsByNode[node.id];
        const isSelected = !editingForm && selectedId === node.id;
        return (
          <button
            key={node.id}
            type="button"
            onClick={() => {
              setEditingForm(null);
              setSelectedId(node.id);
              setProvisionMsg(null);
              setProvisionErr(null);
            }}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
              isSelected
                ? 'border-[var(--accent)]/70 bg-[var(--bg-active)] text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 text-[var(--text-secondary)]'
            }`}
          >
            <Server className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span className="max-w-[140px] truncate">{node.name}</span>
            <span
              className={`h-1.5 w-1.5 rounded-full ${m?.online ? 'bg-emerald-400' : 'bg-zinc-500'}`}
            />
          </button>
        );
      })}

      <button
        type="button"
        onClick={() => {
          setEditingForm(null);
          setInviteImportOpen(false);
          setSelectedId(COLAB_COMPUTE_NODE_ID);
        }}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
          !editingForm && !inviteImportOpen && selectedId === COLAB_COMPUTE_NODE_ID
            ? 'border-amber-400/70 bg-[var(--bg-active)] text-[var(--text-primary)]'
            : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 text-[var(--text-secondary)]'
        }`}
      >
        <Cloud className="h-3.5 w-3.5 text-amber-400" />
        <span>Google Colab</span>
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            colabStatus?.authenticated ? 'bg-emerald-400' : 'bg-zinc-500'
          }`}
        />
      </button>

      <button
        type="button"
        onClick={() => {
          setEditingForm(null);
          setInviteImportOpen(false);
          setSelectedId('nas');
        }}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
          !editingForm && !inviteImportOpen && selectedId === 'nas'
            ? 'border-[var(--accent)]/70 bg-[var(--bg-active)] text-[var(--text-primary)]'
            : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 text-[var(--text-secondary)]'
        }`}
      >
        <HardDrive className="h-3.5 w-3.5 text-[#5CC6FC]" />
        <span>NAS 中转</span>
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            nasConfig?.enabled && nasConfig.host ? 'bg-emerald-400' : 'bg-zinc-500'
          }`}
        />
      </button>

      <button
        type="button"
        onClick={() => {
          setEditingForm(null);
          setInviteImportOpen(false);
          setSelectedId('gdrive');
        }}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
          !editingForm && !inviteImportOpen && selectedId === 'gdrive'
            ? 'border-emerald-400/70 bg-[var(--bg-active)] text-[var(--text-primary)]'
            : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 text-[var(--text-secondary)]'
        }`}
      >
        <Cloud className="h-3.5 w-3.5 text-emerald-400" />
        <span>Google Drive</span>
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            gdriveConfig?.enabled && gdriveConfig.authenticated ? 'bg-emerald-400' : 'bg-zinc-500'
          }`}
        />
      </button>

      <button
        type="button"
        onClick={() => {
          setEditingForm(null);
          setInviteImportOpen(true);
          setInviteImportErr(null);
        }}
        className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)]"
      >
        <KeyRound className="h-3.5 w-3.5 text-[#5CC6FC]" />
        <span>邀请码</span>
      </button>

      <button
        type="button"
        onClick={openCreateForm}
        className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-[var(--accent-solid)] px-2.5 py-1.5 text-xs font-semibold text-white"
      >
        <Plus className="h-3.5 w-3.5" />
        <span>添加</span>
      </button>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-[max(0.5rem,env(safe-area-inset-top))] backdrop-blur-sm sm:px-4">
      <div
        className={`flex w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-popover)] shadow-2xl ${
          isCompact ? 'h-[92dvh] max-h-[92dvh]' : 'h-[84dvh]'
        }`}
      >
        {/* Header */}
        <div
          className={`flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] ${
            isCompact ? 'px-3.5 py-2.5' : 'px-5 py-3.5'
          }`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)] sm:h-8 sm:w-8">
              <Server className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-[var(--text-primary)]">算力设备与远程计算节点</div>
              {!isCompact && (
                <div className="text-[11px] text-[var(--text-muted)]">
                  统一管理本机与实验室/云端 GPU 算力机 · 实时查看显存占用、隔离中继穿透与后台长任务
                </div>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={() => void refreshAll()}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1.5 text-xs text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] sm:px-2.5"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{isCompact ? '刷新' : '刷新全部'}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* AI Compute Routing Policy Bar (pinned on tall viewports; scrolls with body in short landscape) */}
        {!isShortLandscape && policyBar}

        {/* Body */}
        <div
          className={`flex min-h-0 flex-1 ${
            isCompact
              ? isShortLandscape
                ? 'flex-col overflow-y-auto overscroll-contain'
                : 'flex-col overflow-hidden'
              : 'flex-row overflow-hidden'
          }`}
        >
          {isShortLandscape && policyBar}
          {isCompact ? (
            compactDeviceStrip
          ) : (
            /* Left Device List (Desktop) */
            <aside className="flex w-72 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/70 p-3">
            <div className="mb-2 px-1 text-[11px] font-medium text-[var(--text-muted)]">本机设备</div>
              <button
              type="button"
              onClick={() => {
                setEditingForm(null);
                setInviteImportOpen(false);
                setSelectedId('local');
                if (detailTab === 'deploy' || detailTab === 'members') setDetailTab('status');
                setActiveLogJobId(null);
                setLogContent('');
                setLogOffset(0);
              }}
              className={`mb-3 flex w-full flex-col rounded-xl border p-3 text-left transition ${
                !editingForm && !inviteImportOpen && selectedId === 'local'
                  ? 'border-[var(--accent)]/60 bg-[var(--bg-active)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 hover:bg-[var(--bg-hover)]'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Laptop className="h-4 w-4 text-[var(--accent)]" />
                  <span className="text-xs font-semibold text-[var(--text-primary)]">本机设备</span>
                </div>
                <div className="flex items-center gap-1">
                  {localMetrics?.activeJobsCount ? (
                    <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                      {localMetrics.activeJobsCount} 运行中
                    </span>
                  ) : null}
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                    LOCAL
                  </span>
                </div>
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
                  {localMetrics.gpus?.[0] && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
                        <span className="truncate">{localMetrics.gpus[0].name}</span>
                        <span className="shrink-0 font-mono">
                          利用率 {localMetrics.gpus[0].utilizationPct}%
                        </span>
                      </div>
                      <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-[#5CC6FC] transition-all"
                          style={{ width: `${Math.min(100, Math.round(localMetrics.gpus[0].utilizationPct))}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[9.5px] text-[var(--text-muted)]">
                        <span>显存</span>
                        <span className="font-mono">
                          {(localMetrics.gpus[0].memoryUsedMiB / 1024).toFixed(1)}/
                          {(localMetrics.gpus[0].memoryTotalMiB / 1024).toFixed(0)}G
                        </span>
                      </div>
                      <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-[#5CC6FC] to-[#9B72CB] transition-all"
                          style={{
                            width: `${Math.min(
                              100,
                              Math.round(
                                (localMetrics.gpus[0].memoryUsedMiB /
                                  Math.max(1, localMetrics.gpus[0].memoryTotalMiB)) *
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
                <div className="mt-1.5 truncate text-[11px] text-[var(--text-muted)]">正在读取硬件信息...</div>
              )}
            </button>

            <div className="mb-2 flex items-center justify-between px-1">
              <span className="text-[11px] font-medium text-[var(--text-muted)]">
                远程算力节点 ({nodes.length})
              </span>
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
              {nodes.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-card)]/40 p-3.5 text-center text-[11px] leading-relaxed text-[var(--text-muted)]">
                  还没有添加远程算力机。
                  <br />
                  支持实验室 Windows/Linux GPU 机器通过 VPS 隔离隧道或局域网直连。
                </div>
              ) : (
                nodes.map((node) => {
                  const m = metricsByNode[node.id];
                  const probing = Boolean(probingIds[node.id]);
                  const isSelected = !editingForm && !inviteImportOpen && selectedId === node.id;
                  const primaryGpu = m?.gpus?.[0];
                  return (
                    <button
                      key={node.id}
                      type="button"
                      onClick={() => {
                        setEditingForm(null);
                        setInviteImportOpen(false);
                        setSelectedId(node.id);
                        if (node.role === 'member' && (detailTab === 'deploy' || detailTab === 'members')) {
                          setDetailTab('status');
                        }
                        setLatestInvite(null);
                        setProvisionMsg(null);
                        setProvisionErr(null);
                      }}
                      className={`flex w-full flex-col rounded-xl border p-3 text-left transition ${
                        isSelected
                          ? 'border-[var(--accent)]/60 bg-[var(--bg-active)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                          {node.name}
                        </span>
                        {m?.online ? (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                            在线
                          </span>
                        ) : probing ? (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                        ) : (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-zinc-500/15 px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            离线
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                        <span>{node.connectionMode === 'vps-relay' ? 'VPS 加密中继' : '直连'}</span>
                        <span>·</span>
                        <span className="uppercase">{node.osHint}</span>
                        {node.role === 'member' && node.memberUserId && (
                          <span className="rounded-full bg-sky-500/15 px-1.5 py-0.2 font-mono text-[9.5px] text-sky-300">
                            @{node.memberUserId}
                          </span>
                        )}
                        {m?.activeJobsCount ? (
                          <span className="ml-auto rounded-full bg-amber-500/20 px-1.5 py-0.2 font-medium text-amber-300">
                            {m.activeJobsCount} 任务运行中
                          </span>
                        ) : null}
                      </div>
                      {m?.online && (
                        <div className="mt-2 space-y-1.5">
                          <div className="flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
                            <span>CPU {m.cpuCores ?? '?'}核</span>
                            <span className="font-mono">
                              {m.cpuPercent !== undefined ? `${m.cpuPercent}%` : '-'} · 内存 {formatMemoryGB(m.memoryUsedMB)}/{formatMemoryGB(m.memoryTotalMB)}
                            </span>
                          </div>
                          <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
                            <div
                              className="h-full rounded-full bg-[#5CC6FC] transition-all"
                              style={{ width: `${Math.min(100, Math.round(m.cpuPercent ?? 0))}%` }}
                            />
                          </div>
                          {primaryGpu && (
                            <div className="space-y-1">
                              <div className="flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
                                <span className="truncate">{primaryGpu.name}</span>
                                <span className="shrink-0 font-mono">
                                  利用率 {primaryGpu.utilizationPct}%
                                </span>
                              </div>
                              <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
                                <div
                                  className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-[#5CC6FC] transition-all"
                                  style={{ width: `${Math.min(100, Math.round(primaryGpu.utilizationPct))}%` }}
                                />
                              </div>
                              <div className="flex items-center justify-between text-[9.5px] text-[var(--text-muted)]">
                                <span>显存</span>
                                <span className="font-mono">
                                  {(primaryGpu.memoryUsedMiB / 1024).toFixed(1)}/{(primaryGpu.memoryTotalMiB / 1024).toFixed(0)}G
                                </span>
                              </div>
                              <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
                                <div
                                  className="h-full rounded-full bg-gradient-to-r from-[#5CC6FC] to-[#9B72CB] transition-all"
                                  style={{
                                    width: `${Math.min(100, Math.round((primaryGpu.memoryUsedMiB / Math.max(1, primaryGpu.memoryTotalMiB)) * 100))}%`,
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

            <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2.5 space-y-2">
              <div>
                <div className="mb-1.5 px-1 text-[11px] font-medium text-[var(--text-muted)]">云端按需 GPU</div>
                <button
                  type="button"
                  onClick={() => {
                    setEditingForm(null);
                    setInviteImportOpen(false);
                    setSelectedId(COLAB_COMPUTE_NODE_ID);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl border p-2.5 text-left transition ${
                    !editingForm && !inviteImportOpen && selectedId === COLAB_COMPUTE_NODE_ID
                      ? 'border-amber-400/60 bg-[var(--bg-active)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Cloud className="h-4 w-4 shrink-0 text-amber-400" />
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                        Google Colab 云端 GPU
                      </div>
                      <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                        {colabStatus?.authenticated
                          ? `${colabStatus.prefs.defaultAccelerator}${colabStatus.usage?.balanceUnits !== undefined ? ` · ${colabStatus.usage.balanceUnits.toFixed(1)} CCU` : ''}`
                          : colabStatus?.cliInstalled
                            ? '点击绑定个人 Google 账号'
                            : '点击一键安装 Colab CLI'}
                      </div>
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-medium ${
                      colabStatus?.authenticated
                        ? colabStatus.prefs.enabled
                          ? 'bg-emerald-500/15 text-emerald-400'
                          : 'bg-sky-500/15 text-sky-300'
                        : 'bg-zinc-500/15 text-[var(--text-muted)]'
                    }`}
                  >
                    {colabStatus?.authenticated
                      ? colabStatus.prefs.enabled
                        ? '已启用'
                        : '已登录'
                      : colabStatus?.cliInstalled
                        ? '待登录'
                        : '待安装'}
                  </span>
                </button>
              </div>

              <div className="space-y-1.5">
                <div className="px-1 text-[11px] font-medium text-[var(--text-muted)]">共享存储中转</div>
                <button
                  type="button"
                  onClick={() => {
                    setEditingForm(null);
                    setInviteImportOpen(false);
                    setSelectedId('nas');
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl border p-2.5 text-left transition ${
                    !editingForm && !inviteImportOpen && selectedId === 'nas'
                      ? 'border-[var(--accent)]/60 bg-[var(--bg-active)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <HardDrive className="h-4 w-4 shrink-0 text-[#5CC6FC]" />
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                        {nasConfig?.name || 'NAS 共享中转'}
                      </div>
                      <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                        {nasConfig?.host ? `${nasConfig.host}:${nasConfig.port} · datatransfer` : '未配置 SFTP 中转'}
                      </div>
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-medium ${
                      nasConfig?.enabled && nasConfig.host
                        ? 'bg-emerald-500/15 text-emerald-400'
                        : 'bg-zinc-500/15 text-[var(--text-muted)]'
                    }`}
                  >
                    {nasConfig?.enabled && nasConfig.host ? '已启用' : '待配置'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setEditingForm(null);
                    setInviteImportOpen(false);
                    setSelectedId('gdrive');
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl border p-2.5 text-left transition ${
                    !editingForm && !inviteImportOpen && selectedId === 'gdrive'
                      ? 'border-emerald-400/60 bg-[var(--bg-active)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Cloud className="h-4 w-4 shrink-0 text-emerald-400" />
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                        {gdriveConfig?.name || 'Google Drive 中转'}
                      </div>
                      <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                        {gdriveConfig?.authenticated
                          ? `${gdriveConfig.accountEmail || '已连接'} · /${gdriveConfig.rootFolderName}`
                          : '跨网私人机 / Colab 云盘中转'}
                      </div>
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-medium ${
                      gdriveConfig?.enabled && gdriveConfig.authenticated
                        ? 'bg-emerald-500/15 text-emerald-400'
                        : gdriveConfig?.authenticated
                          ? 'bg-sky-500/15 text-sky-300'
                          : 'bg-zinc-500/15 text-[var(--text-muted)]'
                    }`}
                  >
                    {gdriveConfig?.authenticated ? (gdriveConfig.enabled ? '已启用' : '已授权') : '待授权'}
                  </span>
                </button>
              </div>
            </div>

            <div className="mt-3 space-y-1.5">
              <button
                type="button"
                onClick={openCreateForm}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3 py-2 text-xs font-semibold text-white transition hover:opacity-90"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>添加算力服务器</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditingForm(null);
                  setInviteImportOpen(true);
                  setInviteImportErr(null);
                }}
                className={`inline-flex w-full items-center justify-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                  inviteImportOpen
                    ? 'border-[#5CC6FC]/70 bg-[#5CC6FC]/15 text-[#7AD3FF]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                }`}
              >
                <KeyRound className="h-3.5 w-3.5 text-[#5CC6FC]" />
                <span>粘贴邀请码一键连接</span>
              </button>
            </div>
          </aside>
          )}

          {/* Right Detail / Form Area */}
          <div
            className={`min-w-0 flex-1 ${
              isShortLandscape ? 'p-3.5' : 'min-h-0 overflow-y-auto overscroll-contain p-3.5 sm:p-5'
            }`}
          >
            {inviteImportOpen ? (
              <form onSubmit={(e) => void handleImportInviteSubmit(e)} className="mx-auto max-w-2xl space-y-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <KeyRound className="h-4 w-4 text-[#5CC6FC]" />
                    <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                      粘贴算力邀请码 · 一键连接共享算力机
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => setInviteImportOpen(false)}
                    className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    取消
                  </button>
                </div>

                <div className="rounded-xl border border-[#5CC6FC]/30 bg-[#5CC6FC]/8 p-3.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                  粘贴管理员发来的 <code className="font-mono text-[#7AD3FF]">theteam-compute://v2/...</code> 一次性邀请码即可绑定本机并接入实验室算力机（兼容旧版 v1）：
                  <br />• 你的代码与后台作业运行在专属隔离目录中，与其他成员互不干扰；
                  <br />• 可实时查看整机 CPU / 内存 / GPU 显存占用，避免撞车。
                </div>

                {inviteImportErr && (
                  <div className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-xs text-rose-300">
                    {inviteImportErr}
                  </div>
                )}

                <div>
                  <label className="mb-1 block text-xs text-[var(--text-secondary)]">算力邀请码</label>
                  <textarea
                    rows={4}
                    value={inviteCodeInput}
                    onChange={(e) => setInviteCodeInput(e.target.value)}
                    placeholder="在此粘贴 theteam-compute://v2/... 一次性邀请码"
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] p-3 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                    自定义显示名称（可选，留空沿用默认名称）
                  </label>
                  <input
                    value={inviteCustomName}
                    onChange={(e) => setInviteCustomName(e.target.value)}
                    placeholder="例如：实验室 RTX A4000"
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setInviteImportOpen(false)}
                    className="rounded-xl border border-[var(--border-subtle)] px-4 py-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={importingInvite || !inviteCodeInput.trim()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                  >
                    {importingInvite && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>导入并立即连接</span>
                  </button>
                </div>
              </form>
            ) : editingForm ? (
              <form onSubmit={(e) => void handleSaveForm(e)} className="mx-auto max-w-2xl space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    {editingForm.id ? '编辑算力服务器配置' : '新增远程算力服务器'}
                  </h3>
                  <button
                    type="button"
                    onClick={() => setEditingForm(null)}
                    className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    取消
                  </button>
                </div>

                {formError && (
                  <div className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-xs text-rose-300">
                    {formError}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs text-[var(--text-secondary)]">设备名称</label>
                    <input
                      value={editingForm.name}
                      onChange={(e) => setEditingForm({ ...editingForm, name: e.target.value })}
                      placeholder="例如：实验室 RTX A4000"
                      className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-[var(--text-secondary)]">算力机操作系统</label>
                    <select
                      value={editingForm.osHint}
                      onChange={(e) => {
                        const os = e.target.value as ComputeOsHint;
                        setEditingForm({
                          ...editingForm,
                          osHint: os,
                          workRoot:
                            editingForm.id
                              ? editingForm.workRoot
                              : os === 'windows'
                                ? 'D:\\TheTeamCompute'
                                : '~/theteam_compute',
                        });
                      }}
                      className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    >
                      <option value="windows">Windows（Python 3 + MATLAB / PyTorch）</option>
                      <option value="linux">Linux（Ubuntu / Debian / CentOS）</option>
                      <option value="macos">macOS</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">连接穿透方式</label>
                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => setEditingForm({ ...editingForm, connectionMode: 'vps-relay' })}
                      className={`rounded-xl border p-3 text-left transition ${
                        editingForm.connectionMode === 'vps-relay'
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-card)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <div className="text-xs font-semibold text-[var(--text-primary)]">
                        VPS 加密反向中继（推荐）
                      </div>
                      <div className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                        适合校园网/路由器后无公网 IP 的算力机；通过独立无 Shell 转发账号穿墙，绝不触碰 Claude。
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingForm({ ...editingForm, connectionMode: 'direct' })}
                      className={`rounded-xl border p-3 text-left transition ${
                        editingForm.connectionMode === 'direct'
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-card)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <div className="text-xs font-semibold text-[var(--text-primary)]">
                        局域网 / Tailscale / 公网直连
                      </div>
                      <div className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                        无需 VPS，适合同局域网、Tailscale/ZeroTier 组网或自带公网 IP 的云算力机。
                      </div>
                    </button>
                  </div>
                </div>

                {editingForm.connectionMode === 'vps-relay' ? (
                  <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 p-3.5">
                    <div>
                      <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                        选择用于加密中继的服务器（VPS / 校内 NAS 等 Linux SSH 中继）
                      </label>
                      <select
                        value={editingForm.vpsProfileId}
                        onChange={(e) => setEditingForm({ ...editingForm, vpsProfileId: e.target.value })}
                        className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      >
                        <option value="">-- 请选择已配置的 VPS / 中继服务器 --</option>
                        {vpsProfiles.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} ({p.host}:{p.port})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                          VPS 隔离转发账号（自动建无 Shell 账号）
                        </label>
                        <input
                          value={editingForm.tunnelUser}
                          onChange={(e) => setEditingForm({ ...editingForm, tunnelUser: e.target.value })}
                          className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                          VPS 本地回环中继端口（仅 127.0.0.1）
                        </label>
                        <input
                          type="number"
                          value={editingForm.relayPort}
                          onChange={(e) =>
                            setEditingForm({ ...editingForm, relayPort: Number(e.target.value) || 17921 })
                          }
                          className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                        可选：局域网 / Tailscale 优先直连 IP（留空则纯走 VPS 隧道）
                      </label>
                      <input
                        value={editingForm.directHost}
                        onChange={(e) => setEditingForm({ ...editingForm, directHost: e.target.value })}
                        placeholder="可选，例如 192.168.3.37 或 100.x.x.x（直连不通会自动无缝回落 VPS）"
                        className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 p-3.5">
                    <div>
                      <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                        算力机 IP / 域名
                      </label>
                      <input
                        value={editingForm.directHost}
                        onChange={(e) => setEditingForm({ ...editingForm, directHost: e.target.value })}
                        placeholder="例如 192.168.3.37 或 100.64.0.8"
                        className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                        Agent 监听端口
                      </label>
                      <input
                        type="number"
                        value={editingForm.agentPort}
                        onChange={(e) =>
                          setEditingForm({ ...editingForm, agentPort: Number(e.target.value) || 47921 })
                        }
                        className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2">
                    <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                      算力机专属计算根目录（沙箱隔离，自动建 workspaces 与 datasets）
                    </label>
                    <input
                      value={editingForm.workRoot}
                      onChange={(e) => setEditingForm({ ...editingForm, workRoot: e.target.value })}
                      placeholder="例如 D:\TheTeamCompute 或 ~/theteam_compute"
                      className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                      算力机本地端口
                    </label>
                    <input
                      type="number"
                      value={editingForm.agentPort}
                      onChange={(e) =>
                        setEditingForm({ ...editingForm, agentPort: Number(e.target.value) || 47921 })
                      }
                      className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setEditingForm(null)}
                    className="rounded-xl border border-[var(--border-subtle)] px-4 py-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={savingForm}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                  >
                    {savingForm && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>保存配置并生成部署脚本</span>
                  </button>
                </div>
              </form>
            ) : selectedId === COLAB_COMPUTE_NODE_ID ? (
              <ColabComputePanel
                activeWorkspaceRoot={activeWorkspaceRoot}
                onStatusChange={setColabStatus}
              />
            ) : selectedId === 'nas' ? (
              <NasStoragePanel
                nodes={nodes}
                metricsByNode={metricsByNode}
                activeWorkspaceRoot={activeWorkspaceRoot}
                onConfigChange={setNasConfig}
              />
            ) : selectedId === 'gdrive' ? (
              <GDriveStoragePanel
                nodes={nodes}
                metricsByNode={metricsByNode}
                activeWorkspaceRoot={activeWorkspaceRoot}
                nasConfigured={Boolean(nasConfig?.enabled && nasConfig.host)}
                onConfigChange={setGdriveConfig}
              />
            ) : selectedId === 'local' ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-base font-semibold text-[var(--text-primary)]">
                        本机设备
                      </h3>
                      {localMetrics?.activeJobsCount ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          {localMetrics.activeJobsCount} 个任务运行中
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                      低于 30 分钟的本机任务静默执行不打扰；预计 ≥ 30 分钟的长任务弹出调度卡片，40 秒未选择自动按推荐设备执行。
                    </p>
                  </div>
                </div>

                {/* Local Sub-Tabs: Status & Settings vs Background Jobs */}
                <div className="flex items-center gap-1 overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 p-1">
                  {(
                    [
                      { id: 'status', label: '硬件状态与策略', shortLabel: '硬件与策略', icon: Activity },
                      {
                        id: 'jobs',
                        label: `本机试跑与后台任务${localMetrics?.activeJobsCount ? ` (${localMetrics.activeJobsCount})` : ''}`,
                        shortLabel: `后台任务${localMetrics?.activeJobsCount ? ` (${localMetrics.activeJobsCount})` : ''}`,
                        icon: Terminal,
                      },
                    ] as const
                  ).map((t) => {
                    const Icon = t.icon;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setDetailTab(t.id)}
                        className={`flex flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-medium transition sm:px-3 ${
                          (detailTab === 'deploy' ? 'status' : detailTab) === t.id
                            ? 'bg-[var(--bg-active)] text-[var(--text-primary)] shadow-sm'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        <span>{isCompact ? t.shortLabel : t.label}</span>
                      </button>
                    );
                  })}
                </div>

                {detailTab === 'jobs' ? (
                  <div className="space-y-4">
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3.5">
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                          快捷下发本机后台任务（脱离对话运行，不超时、随时看日志与强杀进程树）
                        </span>
                        <div className="flex items-center gap-1.5 text-[11px]">
                          <button
                            type="button"
                            onClick={() => {
                              setJobKind('matlab');
                              setJobCmd('disp(gpuDevice)');
                              setJobLabel('本机 MATLAB GPU 检测');
                            }}
                            className="rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                          >
                            测 MATLAB GPU
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setJobKind('python');
                              setJobCmd('import platform, os; print(platform.node(), os.cpu_count())');
                              setJobLabel('本机 Python 环境检测');
                            }}
                            className="rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                          >
                            测 Python
                          </button>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-2">
                        <select
                          value={jobKind}
                          onChange={(e) => setJobKind(e.target.value as ComputeJobKind)}
                          className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 py-2 text-xs text-[var(--text-primary)] outline-none"
                        >
                          <option value="matlab">MATLAB (-batch)</option>
                          <option value="python">Python</option>
                          <option value="shell">PowerShell / Shell</option>
                        </select>
                        <input
                          value={jobCmd}
                          onChange={(e) => setJobCmd(e.target.value)}
                          placeholder={
                            jobKind === 'matlab'
                              ? 'MATLAB 表达式，如 disp(gpuDevice) 或 run("main.m")'
                              : jobKind === 'python'
                                ? 'Python 代码或脚本，如 train.py --epochs 10'
                                : 'Shell 命令'
                          }
                          className="min-w-0 flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                        <button
                          type="button"
                          disabled={startingJob || !jobCmd.trim()}
                          onClick={() => void handleRunJob()}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                        >
                          {startingJob ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                          <span>本机后台跑</span>
                        </button>
                      </div>

                      {jobError && (
                        <div className="mt-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-[11px] text-rose-300">
                          {jobError}
                        </div>
                      )}
                    </div>

                    {/* Local Jobs List + Live Log */}
                    {(() => {
                      const runningCount = jobs.filter((j) => j.status === 'running').length;
                      const failedOrKilledCount = jobs.filter(
                        (j) => j.status === 'failed' || j.status === 'killed',
                      ).length;
                      const completedCount = jobs.filter((j) => j.status === 'completed').length;
                      const cleanableCount = failedOrKilledCount + completedCount;
                      const visibleJobs = jobOnlyRunning ? jobs.filter((j) => j.status === 'running') : jobs;
                      return (
                        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 p-3">
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-semibold text-[var(--text-primary)]">
                                  本机作业记录 ({visibleJobs.length})
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setJobOnlyRunning((v) => !v)}
                                  className={`rounded-full border px-2 py-0.5 text-[10px] font-medium transition ${
                                    jobOnlyRunning
                                      ? 'border-amber-400/50 bg-amber-500/20 text-amber-200'
                                      : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                  }`}
                                >
                                  仅运行中 ({runningCount})
                                </button>
                              </div>
                              <div className="flex items-center gap-2">
                                {cleanableCount > 0 && (
                                  <div className="relative" onClick={(e) => e.stopPropagation()}>
                                    <button
                                      type="button"
                                      disabled={cleaningJobs}
                                      onClick={() => setCleanupMenuOpen((v) => !v)}
                                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
                                    >
                                      {cleaningJobs ? (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      ) : (
                                        <Trash2 className="h-3 w-3 text-rose-300" />
                                      )}
                                      <span>清理</span>
                                      <ChevronDown className="h-3 w-3" />
                                    </button>
                                    {cleanupMenuOpen && (
                                      <div className="absolute right-0 top-full z-30 mt-1 w-48 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-1 text-[11px] shadow-2xl">
                                        <button
                                          type="button"
                                          disabled={failedOrKilledCount === 0}
                                          onClick={() => void handleCleanupJobs(['failed', 'killed'])}
                                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-rose-300 hover:bg-rose-500/15 disabled:opacity-40"
                                        >
                                          <span>清理失败 / 已终止</span>
                                          <span className="font-mono text-[10px]">{failedOrKilledCount}</span>
                                        </button>
                                        <button
                                          type="button"
                                          disabled={completedCount === 0}
                                          onClick={() => void handleCleanupJobs(['completed'])}
                                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
                                        >
                                          <span>清理已完成</span>
                                          <span className="font-mono text-[10px]">{completedCount}</span>
                                        </button>
                                        <div className="my-1 border-t border-[var(--border-subtle)]" />
                                        <button
                                          type="button"
                                          onClick={() => void handleCleanupJobs(['failed', 'killed', 'completed'])}
                                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-amber-300 hover:bg-amber-500/15"
                                        >
                                          <span>清理全部历史</span>
                                          <span className="font-mono text-[10px]">{cleanableCount}</span>
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                )}
                                <button
                                  type="button"
                                  onClick={() => void refreshJobs('local')}
                                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                >
                                  <RefreshCw className={`h-3 w-3 ${loadingJobs ? 'animate-spin' : ''}`} />
                                  刷新
                                </button>
                              </div>
                            </div>
                            <div
                              onScroll={() => {
                                if (jobContextMenu) setJobContextMenu(null);
                              }}
                              className="max-h-64 space-y-1.5 overflow-y-auto"
                            >
                              {visibleJobs.length === 0 ? (
                                <div className="py-8 text-center text-[11px] text-[var(--text-muted)]">
                                  {jobOnlyRunning ? '当前没有运行中的本机作业' : '暂无本机后台作业记录'}
                                </div>
                              ) : (
                                visibleJobs.map((job) => (
                                  <div
                                    key={job.id}
                                    title="左键查看日志 · 右键删除或管理记录"
                                    onClick={() => {
                                      setActiveLogJobId(job.id);
                                      setLogContent('');
                                      setLogOffset(0);
                                    }}
                                    onContextMenu={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setJobContextMenu({
                                        x: Math.max(8, Math.min(e.clientX, window.innerWidth - 228)),
                                        y: Math.max(8, Math.min(e.clientY, window.innerHeight - 200)),
                                        job,
                                      });
                                    }}
                                    className={`cursor-pointer rounded-lg border p-2.5 transition ${
                                      deletingJobId === job.id ? 'pointer-events-none opacity-45' : ''
                                    } ${
                                      activeLogJobId === job.id
                                        ? 'border-[var(--accent)]/60 bg-[var(--bg-active)]'
                                        : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 hover:bg-[var(--bg-hover)]'
                                    }`}
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                                        {job.label}
                                      </span>
                                      <div className="flex shrink-0 items-center gap-1">
                                        {selectedNode && selectedNode.role !== 'member' && job.owner && job.owner !== 'admin' && (
                                          <span className="rounded-full bg-sky-500/15 px-1.5 py-0.5 font-mono text-[9.5px] text-sky-300">
                                            @{job.owner}
                                          </span>
                                        )}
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
                                    </div>
                                    <div className="mt-1 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                                      <span className="font-mono uppercase">
                                        {job.kind} · {formatTimeShort(job.startedAt)}
                                      </span>
                                      <div className="flex items-center gap-1">
                                        {job.status !== 'running' && nasConfig?.enabled && nasConfig.host && (
                                          <button
                                            type="button"
                                            disabled={pushingJobId !== null}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              void handlePushJobToStorage(activeTargetId ?? 'local', job, 'nas');
                                            }}
                                            title="将此任务输出归档至 NAS datatransfer"
                                            className="inline-flex items-center gap-0.5 rounded bg-[#5CC6FC]/15 px-1.5 py-0.5 text-[#7AD3FF] hover:bg-[#5CC6FC]/25 disabled:opacity-45"
                                          >
                                            {pushingJobId === job.id ? (
                                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                            ) : (
                                              <Upload className="h-2.5 w-2.5" />
                                            )}
                                            推到 NAS
                                          </button>
                                        )}
                                        {job.status !== 'running' && gdriveConfig?.enabled && gdriveConfig.authenticated && (
                                          <button
                                            type="button"
                                            disabled={pushingJobId !== null}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              void handlePushJobToStorage(activeTargetId ?? 'local', job, 'gdrive');
                                            }}
                                            title="将此任务输出归档至 Google Drive 中转"
                                            className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-45"
                                          >
                                            {pushingJobId === job.id ? (
                                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                            ) : (
                                              <Cloud className="h-2.5 w-2.5" />
                                            )}
                                            推到 Drive
                                          </button>
                                        )}
                                        {job.status === 'running' && (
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
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                ))
                              )}
                            </div>
                          </div>

                          <div className="flex flex-col rounded-xl border border-[var(--border-subtle)] bg-black/45 p-3">
                            <div className="mb-1.5 flex items-center justify-between text-[11px] text-zinc-400">
                              <span>实时输出日志 {activeLogJobId ? `(#${activeLogJobId})` : ''}</span>
                            </div>
                            {jobNasNotice && (
                              <div
                                className={`mb-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
                                  jobNasNotice.ok
                                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                                    : 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                                }`}
                              >
                                {jobNasNotice.text}
                              </div>
                            )}
                            <pre
                              ref={logBoxRef}
                              className="h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-zinc-200"
                            >
                              {activeLogJobId
                                ? logContent || '等待本机输出...'
                                : '点击左侧任意任务查看实时日志'}
                            </pre>
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                ) : (
                  <div className="space-y-4">
                    {/* Local Background Default Behavior Switch */}
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <div className="text-xs font-semibold text-[var(--text-primary)]">
                            长耗时后台任务完成后默认行为
                          </div>
                          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                            适用于 ≥ 30 分钟或经卡片确认的后台长任务，调度卡片上也可单次切换。
                          </p>
                        </div>
                        <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
                          <button
                            type="button"
                            disabled={savingLocalPrefs}
                            onClick={() => void handleChangeLocalNotifyMode('notify')}
                            className={`rounded-md px-2.5 py-1.5 font-medium transition ${
                              localPrefs.defaultNotifyMode === 'notify'
                                ? 'bg-[var(--accent-solid)] text-white shadow-sm'
                                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            桌面/界面通知（默认）
                          </button>
                          <button
                            type="button"
                            disabled={savingLocalPrefs}
                            onClick={() => void handleChangeLocalNotifyMode('wake-ai')}
                            className={`rounded-md px-2.5 py-1.5 font-medium transition ${
                              localPrefs.defaultNotifyMode === 'wake-ai'
                                ? 'bg-gradient-to-r from-[#3186FF] to-[#9B72CB] text-white shadow-sm'
                                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            自动唤醒原对话继续
                          </button>
                        </div>
                      </div>
                    </div>

                    {renderMetricsCards(localMetrics)}
                  </div>
                )}
              </div>
            ) : selectedNode ? (
              <div className="space-y-4">
                {/* Node Top Header & Actions */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-base font-semibold text-[var(--text-primary)]">
                        {selectedNode.name}
                      </h3>
                      {selectedNode.role === 'member' && selectedNode.memberUserId && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 font-mono text-[10.5px] font-medium text-sky-300">
                          成员隔离 · @{selectedNode.memberUserId}
                        </span>
                      )}
                      {activeMetrics?.online ? (
                        <>
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-400">
                            <Wifi className="h-3 w-3" />
                            {activeMetrics.route === 'direct' ? '直连在线' : 'VPS 加密中继在线'}
                            {activeMetrics.latencyMs !== undefined ? ` · ${activeMetrics.latencyMs}ms` : ''}
                          </span>
                          {activeMetrics.agentVersion && (
                            <span
                              title="远程算力机当前运行的 compute-agent.py 版本"
                              className="inline-flex items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]"
                            >
                              Agent v{activeMetrics.agentVersion}
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-zinc-500/15 px-2 py-0.5 text-[11px] text-[var(--text-muted)]">
                          <WifiOff className="h-3 w-3" />
                          尚未上线
                        </span>
                      )}
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-[var(--text-muted)]">
                      计算目录：{selectedNode.workRoot}
                      {selectedNode.connectionMode === 'vps-relay'
                        ? ` · 中继端口 127.0.0.1:${selectedNode.relayPort} (${selectedNode.tunnelUser})`
                        : ` · 直连 ${selectedNode.directHost}:${selectedNode.agentPort}`}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {selectedNode.role !== 'member' &&
                      activeMetrics?.online &&
                      activeMetrics.bundledAgentVersion &&
                      activeMetrics.agentVersion !== activeMetrics.bundledAgentVersion && (
                        <button
                          type="button"
                          disabled={upgradingAgent}
                          onClick={() => void handleUpgradeAgent(false)}
                          title="通过现有加密通道无损热升级远程 compute-agent.py（不会中断后台正在运行的 MATLAB/Python 任务）"
                          className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-[#3186FF] to-[#7C5CFF] px-2.5 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:opacity-95 disabled:opacity-50"
                        >
                          {upgradingAgent ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Download className="h-3.5 w-3.5" />
                          )}
                          <span>
                            {upgradingAgent
                              ? '热升级中...'
                              : `热升级 Agent (${activeMetrics.agentVersion ? `v${activeMetrics.agentVersion}` : '旧版'} → v${activeMetrics.bundledAgentVersion})`}
                          </span>
                        </button>
                      )}
                    <button
                      type="button"
                      disabled={Boolean(probingIds[selectedNode.id])}
                      onClick={() => void probeNode(selectedNode.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${probingIds[selectedNode.id] ? 'animate-spin' : ''}`}
                      />
                      <span>检测连接</span>
                    </button>
                    {selectedNode.role !== 'member' && (
                      <button
                        type="button"
                        onClick={() => openEditForm(selectedNode)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        <span>编辑</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleDeleteNode(selectedNode)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs text-rose-400 hover:border-rose-500/40 hover:bg-rose-500/10"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {upgradeNotice && (
                  <div
                    className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
                      upgradeNotice.ok
                        ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                        : 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                    }`}
                  >
                    <span>{upgradeNotice.text}</span>
                    <button
                      type="button"
                      onClick={() => setUpgradeNotice(null)}
                      className="shrink-0 opacity-70 hover:opacity-100"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}

                {/* Sub-Tabs */}
                <div className="flex items-center gap-1 overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 p-1">
                  {(selectedNode.role === 'member'
                    ? ([
                        { id: 'status', label: '硬件状态与占用', shortLabel: '硬件状态', icon: Activity },
                        { id: 'jobs', label: '我的后台任务', shortLabel: '我的任务', icon: Terminal },
                      ] as const)
                    : ([
                        { id: 'status', label: '硬件状态与体检', shortLabel: '硬件状态', icon: Activity },
                        { id: 'deploy', label: '连接部署向导', shortLabel: '部署向导', icon: ShieldCheck },
                        { id: 'jobs', label: '远程试跑与后台任务', shortLabel: '后台任务', icon: Terminal },
                        { id: 'members', label: '成员与邀请码', shortLabel: '成员邀请', icon: Users },
                      ] as const)
                  ).map((t) => {
                    const Icon = t.icon;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setDetailTab(t.id)}
                        className={`flex flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-medium transition sm:px-3 ${
                          detailTab === t.id
                            ? 'bg-[var(--bg-active)] text-[var(--text-primary)] shadow-sm'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        <span>{isCompact ? t.shortLabel : t.label}</span>
                      </button>
                    );
                  })}
                </div>

                {/* Tab 1: Hardware Status */}
                {detailTab === 'status' && (
                  <div className="space-y-4">
                    {activeMetrics && !activeMetrics.online && (
                      <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs text-amber-200">
                        <div className="font-semibold text-amber-300">算力机当前未连线</div>
                        <div className="mt-1 leading-relaxed opacity-90">{activeMetrics.error}</div>
                        <button
                          type="button"
                          onClick={() => setDetailTab('deploy')}
                          className="mt-2.5 inline-flex items-center gap-1 rounded-lg bg-amber-500/20 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/30"
                        >
                          前往「连接部署向导」获取一键上线脚本 →
                        </button>
                      </div>
                    )}
                    {renderMetricsCards(activeMetrics)}
                  </div>
                )}

                {/* Tab 2: Deployment Wizard */}
                {detailTab === 'deploy' && (
                  <div className="space-y-4">
                    {selectedNode.connectionMode === 'vps-relay' && (
                      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                              <span>第 1 步：在 VPS 上初始化隔离转发账号</span>
                              {selectedNode.relayProvisionedAt && (
                                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-400">
                                  <Check className="h-3 w-3" />
                                  已就绪
                                </span>
                              )}
                            </div>
                            <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                              自动在你的 VPS 上创建无 Shell 专用账号{' '}
                              <code className="font-mono text-[var(--text-secondary)]">
                                {selectedNode.tunnelUser}
                              </code>
                              ，仅允许绑定回环端口{' '}
                              <code className="font-mono text-[var(--text-secondary)]">
                                127.0.0.1:{selectedNode.relayPort}
                              </code>
                              ，与 Claude 账号/进程彻底隔离，不修改任何外网路由。
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={provisioning}
                            onClick={() => void handleProvisionRelay()}
                            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                          >
                            {provisioning ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <ShieldCheck className="h-3.5 w-3.5" />
                            )}
                            <span>
                              {selectedNode.relayProvisionedAt ? '重新生成密钥并更新' : '一键初始化 VPS 隔离中继'}
                            </span>
                          </button>
                        </div>
                        {provisionMsg && (
                          <div className="mt-2.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-300">
                            {provisionMsg}
                          </div>
                        )}
                        {provisionErr && (
                          <div className="mt-2.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
                            {provisionErr}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-xs font-semibold text-[var(--text-primary)]">
                            {selectedNode.connectionMode === 'vps-relay'
                              ? '第 2 步：在算力机上运行一键上线脚本（零第三方依赖）'
                              : '在算力机上运行一键上线脚本（零第三方依赖）'}
                          </div>
                          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                            打开算力机终端（如 ToDesk 里的 PowerShell），粘贴或下载运行即可自动释放 Python Agent 并建立断线重连隧道。
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
                            <button
                              type="button"
                              onClick={() => setDeployOsTab('windows')}
                              className={`rounded-md px-2.5 py-1 ${
                                deployOsTab === 'windows'
                                  ? 'bg-[var(--bg-active)] font-medium text-[var(--text-primary)]'
                                  : 'text-[var(--text-muted)]'
                              }`}
                            >
                              Windows PowerShell
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeployOsTab('posix')}
                              className={`rounded-md px-2.5 py-1 ${
                                deployOsTab === 'posix'
                                  ? 'bg-[var(--bg-active)] font-medium text-[var(--text-primary)]'
                                  : 'text-[var(--text-muted)]'
                              }`}
                            >
                              Linux / macOS Bash
                            </button>
                          </div>
                        </div>
                      </div>

                      {deployBundle?.notes?.length ? (
                        <ul className="mt-2.5 space-y-1 text-[11px] text-[var(--text-secondary)]">
                          {deployBundle.notes.map((n, i) => (
                            <li key={i}>• {n}</li>
                          ))}
                        </ul>
                      ) : null}

                      <div className="mt-3 flex items-center gap-2">
                        <button
                          type="button"
                          disabled={!deployBundle || (selectedNode.connectionMode === 'vps-relay' && !deployBundle.vpsRelayReady)}
                          onClick={() => void handleCopyScript()}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)] disabled:opacity-45"
                        >
                          {copiedScript ? (
                            <Check className="h-3.5 w-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          <span>{copiedScript ? '已复制到剪贴板' : '复制完整部署脚本'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={!deployBundle || (selectedNode.connectionMode === 'vps-relay' && !deployBundle.vpsRelayReady)}
                          onClick={handleDownloadScript}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-45"
                        >
                          <Download className="h-3.5 w-3.5" />
                          <span>下载脚本文件</span>
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            const m = await probeNode(selectedNode.id);
                            if (m?.online) setDetailTab('status');
                          }}
                          className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/20 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/30"
                        >
                          <Wifi className="h-3.5 w-3.5" />
                          <span>运行后点此验证上线</span>
                        </button>
                      </div>

                      <pre className="mt-3 max-h-56 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-black/45 p-3 font-mono text-[10.5px] leading-relaxed text-zinc-300">
                        {deployBundle
                          ? deployOsTab === 'windows'
                            ? deployBundle.windowsInstallScript
                            : deployBundle.posixInstallScript
                          : '正在生成部署脚本...'}
                      </pre>
                    </div>
                  </div>
                )}

                {/* Tab 3: Remote Jobs & Quick Test */}
                {detailTab === 'jobs' && (
                  <div className="space-y-4">
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3.5">
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                          快捷下发远程任务（脱离会话后台运行，关本机不断）
                        </span>
                        <div className="flex items-center gap-1.5 text-[11px]">
                          <button
                            type="button"
                            onClick={() => {
                              setJobKind('matlab');
                              setJobCmd('disp(gpuDevice)');
                              setJobLabel('MATLAB GPU 检测');
                            }}
                            className="rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                          >
                            测 MATLAB GPU
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setJobKind('python');
                              setJobCmd('import platform, os; print(platform.node(), os.cpu_count())');
                              setJobLabel('Python 环境检测');
                            }}
                            className="rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                          >
                            测 Python
                          </button>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-2">
                        <select
                          value={jobKind}
                          onChange={(e) => setJobKind(e.target.value as ComputeJobKind)}
                          className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 py-2 text-xs text-[var(--text-primary)] outline-none"
                        >
                          <option value="matlab">MATLAB (-batch)</option>
                          <option value="python">Python</option>
                          <option value="shell">PowerShell / Shell</option>
                        </select>
                        <input
                          value={jobCmd}
                          onChange={(e) => setJobCmd(e.target.value)}
                          placeholder={
                            jobKind === 'matlab'
                              ? 'MATLAB 表达式，如 disp(gpuDevice) 或 run("main.m")'
                              : jobKind === 'python'
                                ? 'Python 代码或脚本，如 train.py --epochs 10'
                                : 'Shell 命令'
                          }
                          className="min-w-0 flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                        <button
                          type="button"
                          disabled={startingJob || !jobCmd.trim()}
                          onClick={() => void handleRunJob()}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                        >
                          {startingJob ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                          <span>远程运行</span>
                        </button>
                      </div>

                      {jobError && (
                        <div className="mt-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-[11px] text-rose-300">
                          {jobError}
                        </div>
                      )}
                    </div>

                    {/* Jobs List + Live Log */}
                    {(() => {
                      const isAdminNode = selectedNode.role !== 'member';
                      const otherMembers = isAdminNode
                        ? Array.from(
                            new Set(
                              jobs
                                .map((j) => j.owner)
                                .filter((o): o is string => Boolean(o && o !== 'admin')),
                            ),
                          )
                        : [];
                      const otherRunningCount = isAdminNode
                        ? jobs.filter((j) => j.owner && j.owner !== 'admin' && j.status === 'running').length
                        : 0;
                      const ownerScopedJobs = !isAdminNode || jobOwnerFilter === 'all'
                        ? jobs
                        : jobOwnerFilter === 'mine'
                          ? jobs.filter((j) => !j.owner || j.owner === 'admin')
                          : jobs.filter((j) => j.owner === jobOwnerFilter);
                      const runningCount = ownerScopedJobs.filter((j) => j.status === 'running').length;
                      const failedOrKilledCount = ownerScopedJobs.filter(
                        (j) => j.status === 'failed' || j.status === 'killed',
                      ).length;
                      const completedCount = ownerScopedJobs.filter((j) => j.status === 'completed').length;
                      const cleanableCount = failedOrKilledCount + completedCount;
                      const visibleJobs = jobOnlyRunning
                        ? ownerScopedJobs.filter((j) => j.status === 'running')
                        : ownerScopedJobs;
                      const activeCleanupScope = isAdminNode ? jobOwnerFilter : undefined;

                      return (
                        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 p-3">
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-[var(--text-primary)]">
                                作业记录 ({visibleJobs.length})
                              </span>
                              <div className="flex items-center gap-2">
                                {cleanableCount > 0 && (
                                  <div className="relative" onClick={(e) => e.stopPropagation()}>
                                    <button
                                      type="button"
                                      disabled={cleaningJobs}
                                      onClick={() => setCleanupMenuOpen((v) => !v)}
                                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
                                    >
                                      {cleaningJobs ? (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      ) : (
                                        <Trash2 className="h-3 w-3 text-rose-300" />
                                      )}
                                      <span>清理</span>
                                      <ChevronDown className="h-3 w-3" />
                                    </button>
                                    {cleanupMenuOpen && (
                                      <div className="absolute right-0 top-full z-30 mt-1 w-52 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-1 text-[11px] shadow-2xl">
                                        <button
                                          type="button"
                                          disabled={failedOrKilledCount === 0}
                                          onClick={() => void handleCleanupJobs(['failed', 'killed'], activeCleanupScope)}
                                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-rose-300 hover:bg-rose-500/15 disabled:opacity-40"
                                        >
                                          <span>清理失败 / 已终止</span>
                                          <span className="font-mono text-[10px]">{failedOrKilledCount}</span>
                                        </button>
                                        <button
                                          type="button"
                                          disabled={completedCount === 0}
                                          onClick={() => void handleCleanupJobs(['completed'], activeCleanupScope)}
                                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
                                        >
                                          <span>清理已完成</span>
                                          <span className="font-mono text-[10px]">{completedCount}</span>
                                        </button>
                                        <div className="my-1 border-t border-[var(--border-subtle)]" />
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void handleCleanupJobs(['failed', 'killed', 'completed'], activeCleanupScope)
                                          }
                                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-amber-300 hover:bg-amber-500/15"
                                        >
                                          <span>清理全部历史</span>
                                          <span className="font-mono text-[10px]">{cleanableCount}</span>
                                        </button>
                                        {isAdminNode && jobOwnerFilter !== 'all' && (
                                          <div className="mt-1 border-t border-[var(--border-subtle)] px-2.5 pt-1 text-[10px] text-[var(--text-muted)]">
                                            范围：{jobOwnerFilter === 'mine' ? '仅清理我的记录' : `仅清理 @${jobOwnerFilter}`}
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                )}
                                <button
                                  type="button"
                                  onClick={() => void refreshJobs(selectedNode.id)}
                                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                >
                                  <RefreshCw className={`h-3 w-3 ${loadingJobs ? 'animate-spin' : ''}`} />
                                  刷新
                                </button>
                              </div>
                            </div>

                            {/* Filter Strip: Owner Scope + Running Only */}
                            <div className="mb-2 flex flex-wrap items-center gap-1.5">
                              {isAdminNode && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => setJobOwnerFilter('mine')}
                                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium transition ${
                                      jobOwnerFilter === 'mine'
                                        ? 'border-[#5CC6FC]/55 bg-[#5CC6FC]/18 text-[#7AD3FF]'
                                        : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                    }`}
                                  >
                                    仅我的任务
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setJobOwnerFilter('all')}
                                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium transition ${
                                      jobOwnerFilter === 'all'
                                        ? 'border-[#5CC6FC]/55 bg-[#5CC6FC]/18 text-[#7AD3FF]'
                                        : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                    }`}
                                  >
                                    全部成员 ({jobs.length})
                                    {otherRunningCount > 0 && jobOwnerFilter === 'mine' && (
                                      <span className="ml-1 text-amber-300">· 他人 {otherRunningCount} 运行中</span>
                                    )}
                                  </button>
                                  {otherMembers.map((uid) => (
                                    <button
                                      key={uid}
                                      type="button"
                                      onClick={() => setJobOwnerFilter(uid)}
                                      className={`rounded-full border px-2 py-0.5 font-mono text-[10px] transition ${
                                        jobOwnerFilter === uid
                                          ? 'border-sky-400/55 bg-sky-500/20 text-sky-200'
                                          : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                      }`}
                                    >
                                      @{uid}
                                    </button>
                                  ))}
                                </>
                              )}
                              <button
                                type="button"
                                onClick={() => setJobOnlyRunning((v) => !v)}
                                className={`ml-auto rounded-full border px-2 py-0.5 text-[10px] font-medium transition ${
                                  jobOnlyRunning
                                    ? 'border-amber-400/50 bg-amber-500/20 text-amber-200'
                                    : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                                }`}
                              >
                                仅运行中 ({runningCount})
                              </button>
                            </div>

                            <div
                              onScroll={() => {
                                if (jobContextMenu) setJobContextMenu(null);
                              }}
                              className="max-h-64 space-y-1.5 overflow-y-auto"
                            >
                              {visibleJobs.length === 0 ? (
                                <div className="py-8 text-center text-[11px] text-[var(--text-muted)]">
                                  {jobOnlyRunning
                                    ? '当前筛选范围内没有运行中的作业'
                                    : isAdminNode && jobOwnerFilter === 'mine' && jobs.length > 0
                                      ? '你暂无作业记录（可切换「全部成员」查看他人任务）'
                                      : '暂无远程作业记录'}
                                </div>
                              ) : (
                                visibleJobs.map((job) => (
                                  <div
                                    key={job.id}
                                    title="左键查看日志 · 右键删除或管理记录"
                                    onClick={() => {
                                      setActiveLogJobId(job.id);
                                      setLogContent('');
                                      setLogOffset(0);
                                    }}
                                    onContextMenu={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setJobContextMenu({
                                        x: Math.max(8, Math.min(e.clientX, window.innerWidth - 228)),
                                        y: Math.max(8, Math.min(e.clientY, window.innerHeight - 200)),
                                        job,
                                      });
                                    }}
                                    className={`cursor-pointer rounded-lg border p-2.5 transition ${
                                      deletingJobId === job.id ? 'pointer-events-none opacity-45' : ''
                                    } ${
                                      activeLogJobId === job.id
                                        ? 'border-[var(--accent)]/60 bg-[var(--bg-active)]'
                                        : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 hover:bg-[var(--bg-hover)]'
                                    }`}
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                                        {job.label}
                                      </span>
                                      <div className="flex shrink-0 items-center gap-1">
                                        {selectedNode && selectedNode.role !== 'member' && job.owner && job.owner !== 'admin' && (
                                          <span className="rounded-full bg-sky-500/15 px-1.5 py-0.5 font-mono text-[9.5px] text-sky-300">
                                            @{job.owner}
                                          </span>
                                        )}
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
                                    </div>
                                    <div className="mt-1 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                                      <span className="font-mono uppercase">
                                        {job.kind} · {formatTimeShort(job.startedAt)}
                                      </span>
                                      <div className="flex items-center gap-1">
                                        {job.status !== 'running' && nasConfig?.enabled && nasConfig.host && (
                                          <button
                                            type="button"
                                            disabled={pushingJobId !== null}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              void handlePushJobToStorage(activeTargetId ?? 'local', job, 'nas');
                                            }}
                                            title="将此任务输出归档至 NAS datatransfer"
                                            className="inline-flex items-center gap-0.5 rounded bg-[#5CC6FC]/15 px-1.5 py-0.5 text-[#7AD3FF] hover:bg-[#5CC6FC]/25 disabled:opacity-45"
                                          >
                                            {pushingJobId === job.id ? (
                                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                            ) : (
                                              <Upload className="h-2.5 w-2.5" />
                                            )}
                                            推到 NAS
                                          </button>
                                        )}
                                        {job.status !== 'running' && gdriveConfig?.enabled && gdriveConfig.authenticated && (
                                          <button
                                            type="button"
                                            disabled={pushingJobId !== null}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              void handlePushJobToStorage(activeTargetId ?? 'local', job, 'gdrive');
                                            }}
                                            title="将此任务输出归档至 Google Drive 中转"
                                            className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-45"
                                          >
                                            {pushingJobId === job.id ? (
                                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                            ) : (
                                              <Cloud className="h-2.5 w-2.5" />
                                            )}
                                            推到 Drive
                                          </button>
                                        )}
                                        {job.status === 'running' && (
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
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                ))
                              )}
                            </div>
                          </div>

                          <div className="flex flex-col rounded-xl border border-[var(--border-subtle)] bg-black/45 p-3">
                            <div className="mb-1.5 flex items-center justify-between text-[11px] text-zinc-400">
                              <span>实时输出日志 {activeLogJobId ? `(#${activeLogJobId})` : ''}</span>
                            </div>
                            {jobNasNotice && (
                              <div
                                className={`mb-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${
                                  jobNasNotice.ok
                                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                                    : 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                                }`}
                              >
                                {jobNasNotice.text}
                              </div>
                            )}
                            <pre
                              ref={logBoxRef}
                              className="h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-zinc-200"
                            >
                              {activeLogJobId
                                ? logContent || '等待远程输出...'
                                : '点击左侧任意任务查看实时日志'}
                            </pre>
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}

                {/* Tab 4: Multi-User Isolation & Invite Codes (Admin Only) */}
                {detailTab === 'members' && selectedNode.role !== 'member' && (
                  <div className="space-y-4">
                    <div className="rounded-xl border border-[#5CC6FC]/30 bg-[#5CC6FC]/8 p-3.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                      <div className="font-semibold text-[var(--text-primary)]">
                        多人共享安全隔离说明（支持奇迹小组与独立客户端「The Team Compute」）
                      </div>
                      <ul className="mt-1.5 space-y-1">
                        <li>• 每位成员拥有独立令牌与专属沙箱目录 <code className="font-mono text-[#7AD3FF]">workspaces/u_&lt;成员ID&gt;/</code>，同名项目互不覆盖；</li>
                        <li>• <strong className="text-[var(--text-primary)]">防转发一次性兑换</strong>：新签发的邀请码不含永久密钥和明文 NAS 凭据，默认 <strong className="text-[var(--text-primary)]">30 分钟内单机兑换即毁</strong>；即使被转发给他人也无法重复使用；</li>
                        <li>• <strong className="text-[var(--text-primary)]">兑换码与权限解耦</strong>：即便赋予对方「长期使用权限」，兑换码本身仍会在设定分钟数后自动失效；老成员连接不受影响，随时可一键续期或吊销。</li>
                      </ul>
                    </div>

                    {membersErr && (
                      <div className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3.5 py-2.5 text-xs text-rose-300">
                        {membersErr}
                      </div>
                    )}

                    {/* Issue New Member Invite */}
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-4 space-y-3">
                      <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                        <UserPlus className="h-4 w-4 text-[#5CC6FC]" />
                        <span>新增共享成员并生成邀请码</span>
                      </div>
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                            成员 ID（英文小写/数字，用于隔离目录）
                          </label>
                          <input
                            value={newMemberUserId}
                            onChange={(e) => setNewMemberUserId(e.target.value)}
                            placeholder="例如 alice、edward、zhangsan"
                            className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                            显示备注（可选）
                          </label>
                          <input
                            value={newMemberLabel}
                            onChange={(e) => setNewMemberLabel(e.target.value)}
                            placeholder="例如 Alice（同门）"
                            className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                          />
                        </div>
                      </div>
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                            一次性兑换码有效期（用完即毁）
                          </label>
                          <div className="grid grid-cols-3 gap-1">
                            {[
                              { min: 15, label: '15 分钟' },
                              { min: 30, label: '30 分钟' },
                              { min: 120, label: '2 小时' },
                            ].map((opt) => (
                              <button
                                key={opt.min}
                                type="button"
                                onClick={() => setInviteClaimTtlMinutes(opt.min)}
                                className={`rounded-lg border py-1.5 text-[11px] font-medium transition ${
                                  inviteClaimTtlMinutes === opt.min
                                    ? 'border-[#5CC6FC] bg-[#5CC6FC]/18 text-[#7AD3FF]'
                                    : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                            绑定设备后的使用权限（与兑换码独立）
                          </label>
                          <div className="grid grid-cols-4 gap-1">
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
                                className={`rounded-lg border py-1.5 text-[11px] font-medium transition ${
                                  inviteAccessTtlDays === opt.days
                                    ? 'border-emerald-400/70 bg-emerald-500/18 text-emerald-300'
                                    : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-3">
                          {selectedNode.connectionMode === 'vps-relay' && selectedNode.directHost ? (
                            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                              <input
                                type="checkbox"
                                checked={inviteDirectOnly}
                                onChange={(e) => setInviteDirectOnly(e.target.checked)}
                                className="h-3.5 w-3.5 accent-[#5CC6FC]"
                              />
                              <span>仅局域网直连（不附带受限中继密钥）</span>
                            </label>
                          ) : (
                            <span className="text-[11px] text-[var(--text-muted)]">
                              {selectedNode.connectionMode === 'vps-relay'
                                ? '将自动签发无 Shell 仅允许单端口转发（permitopen）的受限中继密钥'
                                : `将使用局域网/公网直连地址 ${selectedNode.directHost}:${selectedNode.agentPort}`}
                            </span>
                          )}
                          {nasConfig?.enabled && nasConfig.host && (
                            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[#7AD3FF]">
                              <input
                                type="checkbox"
                                checked={inviteIncludeNas}
                                onChange={(e) => setInviteIncludeNas(e.target.checked)}
                                className="h-3.5 w-3.5 accent-[#5CC6FC]"
                              />
                              <span>同时附带 NAS 中转配置（datatransfer）</span>
                            </label>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={issuingInvite || !newMemberUserId.trim()}
                          onClick={() => void handleIssueMemberInvite()}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                        >
                          {issuingInvite ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <KeyRound className="h-3.5 w-3.5" />
                          )}
                          <span>生成隔离邀请码</span>
                        </button>
                      </div>

                      {latestInvite && (
                        <div className="mt-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-emerald-300">
                              已为 @{latestInvite.userId}（{latestInvite.label}）{latestInvite.rotated ? '重置并生成新' : '生成'}邀请码
                            </span>
                            <span className="font-mono text-[10.5px] text-emerald-200/80">
                              {latestInvite.connectionSummary}
                            </span>
                          </div>
                          {latestInvite.relayWarning && (
                            <div className="text-[11px] text-amber-300">{latestInvite.relayWarning}</div>
                          )}
                          <div className="flex items-start gap-2">
                            <textarea
                              readOnly
                              rows={3}
                              value={latestInvite.inviteCode}
                              onFocus={(e) => e.currentTarget.select()}
                              className="min-w-0 flex-1 rounded-lg border border-emerald-500/30 bg-black/45 p-2 font-mono text-[10.5px] text-emerald-200 outline-none"
                            />
                            <button
                              type="button"
                              onClick={async () => {
                                await navigator.clipboard.writeText(latestInvite.inviteCode).catch(() => {});
                                setCopiedInvite(true);
                                window.setTimeout(() => setCopiedInvite(false), 1800);
                              }}
                              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500/25 px-3 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/35"
                            >
                              {copiedInvite ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                              <span>{copiedInvite ? '已复制' : '复制邀请码'}</span>
                            </button>
                          </div>
                          <div className="text-[10.5px] text-emerald-200/80">
                            一次性防转发邀请码：仅限单台电脑在{' '}
                            {latestInvite.claimTtlMinutes ?? 30} 分钟内兑换 1 次，兑换后原邀请码立即失效；不含永久密钥与明文 NAS 凭据。
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Existing Members List */}
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 p-3.5">
                      <div className="mb-2.5 flex items-center justify-between">
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                          已授权成员 ({members.length})
                        </span>
                        <button
                          type="button"
                          onClick={() => void refreshMembers(selectedNode.id)}
                          className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          <RefreshCw className={`h-3 w-3 ${loadingMembers ? 'animate-spin' : ''}`} />
                          刷新
                        </button>
                      </div>
                      {members.length === 0 ? (
                        <div className="py-6 text-center text-[11px] text-[var(--text-muted)]">
                          暂无其他共享成员。可在上方新增成员并发送隔离邀请码。
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {members.map((m) => {
                            const status = m.status || 'active';
                            const remainMin =
                              (status === 'pending-claim' || m.pendingClaim) &&
                              typeof m.claimRemainingSeconds === 'number'
                                ? Math.max(0, Math.ceil(m.claimRemainingSeconds / 60))
                                : (status === 'pending-claim' || m.pendingClaim) && m.claimExpiresAt
                                  ? Math.max(0, Math.ceil((Date.parse(m.claimExpiresAt) - Date.now()) / 60000))
                                  : null;
                            const accessLabel = m.accessExpiresAt
                              ? `权限至 ${new Date(m.accessExpiresAt).toLocaleDateString('zh-CN')}`
                              : '长期权限';
                            return (
                            <div
                              key={m.userId}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 px-3 py-2"
                            >
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                  <span className="font-mono font-semibold text-[#7AD3FF]">@{m.userId}</span>
                                  <span className="text-[var(--text-primary)]">{m.label}</span>
                                  {status === 'pending-claim' ? (
                                    <span className="rounded-full bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                                      待兑换{remainMin !== null ? ` · 剩 ${remainMin} 分` : ''}
                                    </span>
                                  ) : status === 'expired' ? (
                                    <span className="rounded-full bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-medium text-rose-300">
                                      已过期
                                    </span>
                                  ) : (
                                    <>
                                      <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                                        {m.deviceName ? `已绑定 · ${m.deviceName}` : '已连接'}
                                      </span>
                                      {m.pendingClaim && (
                                        <span className="rounded-full bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                                          有待兑换新码{remainMin !== null ? ` · 剩 ${remainMin} 分` : ''}
                                        </span>
                                      )}
                                    </>
                                  )}
                                  <span className="rounded-full border border-[var(--border-subtle)] px-1.5 py-0.5 text-[9.5px] text-[var(--text-muted)]">
                                    {accessLabel}
                                  </span>
                                  {m.activeJobsCount > 0 && (
                                    <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                                      {m.activeJobsCount} 运行中
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                                  目录 workspaces/u_{m.userId}/ · 令牌 {m.tokenPreview} · 历史任务 {m.totalJobsCount}
                                  {m.lastSeenAt ? ` · 最近活跃 ${formatTimeShort(m.lastSeenAt)}` : ''}
                                  {m.lastSeenIp ? ` (${m.lastSeenIp})` : ''}
                                </div>
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                {(status === 'expired' || Boolean(m.accessExpiresAt)) && m.tokenPreview !== '待兑换' && (
                                  <button
                                    type="button"
                                    disabled={extendingUserId === m.userId}
                                    onClick={() => void handleExtendMember(m.userId, 30)}
                                    title="立即续期 30 天（不换新码，原绑定设备直接恢复）"
                                    className="rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-2 py-1 text-[11px] text-emerald-300 hover:bg-emerald-500/22 disabled:opacity-45"
                                  >
                                    {extendingUserId === m.userId ? '续期中...' : '续期 30 天'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={issuingInvite}
                                  title="按上方所选兑换码有效期重新签发；已绑定成员在兑换新码前原设备保持连接"
                                  onClick={() =>
                                    void handleIssueMemberInvite({
                                      userId: m.userId,
                                      label: m.label,
                                      rotate: true,
                                      activeMember: status === 'active',
                                    })
                                  }
                                  className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)] disabled:opacity-45"
                                >
                                  重签邀请码
                                </button>
                                <button
                                  type="button"
                                  disabled={revokingUserId === m.userId}
                                  onClick={() => void handleRevokeMember(m.userId)}
                                  className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[11px] text-rose-300 hover:bg-rose-500/20 disabled:opacity-45"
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
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {jobContextMenu && (
        <div
          style={{ left: jobContextMenu.x, top: jobContextMenu.y }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          className="fixed z-[70] w-52 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-1.5 text-xs shadow-2xl"
        >
          <button
            type="button"
            onClick={() => {
              const targetId = jobContextMenu.job.id;
              setJobContextMenu(null);
              setActiveLogJobId(targetId);
              setLogContent('');
              setLogOffset(0);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>查看输出日志</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const targetId = jobContextMenu.job.id;
              setJobContextMenu(null);
              void navigator.clipboard.writeText(targetId).catch(() => {});
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Copy className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>复制任务 ID</span>
          </button>

          <div className="my-1 border-t border-[var(--border-subtle)]" />

          {jobContextMenu.job.status === 'running' ? (
            <>
              <button
                type="button"
                onClick={() => {
                  const targetId = jobContextMenu.job.id;
                  setJobContextMenu(null);
                  void handleKillJob(targetId);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-rose-300 hover:bg-rose-500/15"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                <span>终止此任务</span>
              </button>
              <div className="flex items-center gap-2 px-2.5 py-1.5 text-[11px] text-[var(--text-muted)] opacity-60">
                <Trash2 className="h-3.5 w-3.5" />
                <span>删除记录（需先终止）</span>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  const targetId = jobContextMenu.job.id;
                  setJobContextMenu(null);
                  void handleDeleteJob(targetId);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-rose-300 hover:bg-rose-500/15"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>删除此作业记录</span>
              </button>
              {jobs.some((j) => j.status === 'failed' || j.status === 'killed') && (
                <button
                  type="button"
                  onClick={() => {
                    setJobContextMenu(null);
                    void handleCleanupJobs(['failed', 'killed']);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-amber-300 hover:bg-amber-500/15"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>
                    清理全部失败/已终止 ({jobs.filter((j) => j.status === 'failed' || j.status === 'killed').length})
                  </span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};

function renderMetricsCards(metrics: ComputeNodeMetrics | null) {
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
      {/* GPU Cards */}
      {metrics.gpus.length > 0 ? (
        <div className="space-y-2.5">
          {metrics.gpus.map((gpu) => {
            const vramPct = Math.min(
              100,
              Math.round((gpu.memoryUsedMiB / Math.max(1, gpu.memoryTotalMiB)) * 100),
            );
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
                    <span className="text-sm font-semibold text-[var(--text-primary)]">{gpu.name}</span>
                  </div>
                  <div className="flex items-center gap-3 font-mono text-[11px] text-[var(--text-secondary)]">
                    <span>利用率 {gpu.utilizationPct}%</span>
                    {gpu.temperatureC !== undefined && <span>{gpu.temperatureC}°C</span>}
                    {gpu.driverVersion && (
                      <span className="text-[var(--text-muted)]">驱动 {gpu.driverVersion}</span>
                    )}
                  </div>
                </div>
                <div className="mt-3 space-y-2.5">
                  <div>
                    <div className="mb-1 flex items-center justify-between text-[11px]">
                      <span className="text-[var(--text-muted)]">GPU 使用率</span>
                      <span className="font-mono text-[var(--text-primary)]">
                        {Math.min(100, Math.round(gpu.utilizationPct))}%
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-[#5CC6FC] transition-all"
                        style={{ width: `${Math.min(100, Math.round(gpu.utilizationPct))}%` }}
                      />
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 flex items-center justify-between text-[11px]">
                      <span className="text-[var(--text-muted)]">显存占用</span>
                      <span className="font-mono text-[var(--text-primary)]">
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
              </div>
            );
          })}
        </div>
      ) : (
        metrics.online && (
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/50 px-4 py-3 text-xs text-[var(--text-muted)]">
            未检测到 NVIDIA GPU（或未安装 nvidia-smi），可作为多核 CPU 算力节点运行。
          </div>
        )
      )}

      {/* CPU / Memory / Disk Grid */}
      {metrics.online && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3.5">
            <div className="flex items-center justify-between gap-1.5 text-[11px] text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5 text-[#5CC6FC]" />
                <span>CPU</span>
              </span>
              {metrics.cpuPercent !== undefined && (
                <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                  {metrics.cpuPercent}%
                </span>
              )}
            </div>
            <div className="mt-1.5 text-sm font-semibold text-[var(--text-primary)]">
              {metrics.cpuCores ?? '-'} 逻辑核心
            </div>
            {metrics.cpuModel && (
              <div className="mt-0.5 truncate text-[10px] text-[var(--text-muted)]" title={metrics.cpuModel}>
                {metrics.cpuModel}
              </div>
            )}
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full bg-[#5CC6FC] transition-all"
                style={{ width: `${Math.min(100, Math.round(metrics.cpuPercent ?? 0))}%` }}
              />
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3.5">
            <div className="flex items-center justify-between gap-1.5 text-[11px] text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <Activity className="h-3.5 w-3.5 text-[#9B72CB]" />
                <span>系统内存</span>
              </span>
              {metrics.memoryTotalMB ? (
                <span className="font-mono text-[11px] text-[var(--text-secondary)]">{memPct}%</span>
              ) : null}
            </div>
            <div className="mt-1.5 text-sm font-semibold text-[var(--text-primary)]">
              {formatMemoryGB(metrics.memoryUsedMB)} / {formatMemoryGB(metrics.memoryTotalMB)}
            </div>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full bg-[#9B72CB] transition-all"
                style={{ width: `${memPct}%` }}
              />
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3.5">
            <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <HardDrive className="h-3.5 w-3.5 text-emerald-400" />
              <span>计算盘剩余空间</span>
            </div>
            <div className="mt-1.5 text-sm font-semibold text-[var(--text-primary)]">
              {metrics.diskFreeGB !== undefined ? `${metrics.diskFreeGB} GB 可用` : '本地工作区'}
            </div>
            <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
              {metrics.diskTotalGB !== undefined ? `总容量 ${metrics.diskTotalGB} GB` : metrics.platform || ''}
            </div>
          </div>
        </div>
      )}

      {/* Runtimes */}
      {metrics.online && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3.5">
          <div className="mb-2 text-xs font-semibold text-[var(--text-primary)]">已探测计算运行环境</div>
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
            <div className="flex items-center gap-2">
              <span className="w-16 shrink-0 text-[var(--text-muted)]">Node</span>
              <span className={metrics.runtimes.node ? 'truncate text-[var(--text-secondary)]' : 'text-[var(--text-muted)]'}>
                {metrics.runtimes.node || '未检测到（无需安装）'}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
