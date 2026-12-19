import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  LogIn,
  LogOut,
  Play,
  Power,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  COLAB_COMPUTE_NODE_ID,
  type ColabAccelerator,
  type ColabCliInstallProgress,
  type ColabComputePreferences,
  type ColabStatusSnapshot,
  type ComputeJobRecord,
} from '@theteam/shared';
import { copyTextToClipboard, daemonApi, openExternalPath } from '../lib/api';

interface ColabComputePanelProps {
  activeWorkspaceRoot?: string;
  onStatusChange?: (status: ColabStatusSnapshot) => void;
}

type ColabSubTab = 'config' | 'jobs';

const ACCELERATOR_OPTIONS: Array<{ id: ColabAccelerator; label: string; hint: string }> = [
  { id: 'CPU', label: 'CPU', hint: '轻量脚本' },
  { id: 'T4', label: 'T4', hint: '15G 显存' },
  { id: 'L4', label: 'L4', hint: '24G · 推荐' },
  { id: 'G4', label: 'G4', hint: 'Blackwell' },
  { id: 'A100', label: 'A100', hint: '40G · 重度' },
  { id: 'H100', label: 'H100', hint: '80G · 旗舰' },
  { id: 'V5E1', label: 'TPU v5e', hint: 'JAX / 矩阵' },
  { id: 'V6E1', label: 'TPU v6e', hint: '新一代 TPU' },
];

function formatTimeShort(iso?: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return iso;
  }
}

export const ColabComputePanel: React.FC<ColabComputePanelProps> = ({
  activeWorkspaceRoot,
  onStatusChange,
}) => {
  const [subTab, setSubTab] = useState<ColabSubTab>('config');
  const [status, setStatus] = useState<ColabStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // CLI install state (async background job with live progress polling)
  const [installProgress, setInstallProgress] = useState<ColabCliInstallProgress | null>(null);
  const [startingInstall, setStartingInstall] = useState(false);
  const installLogBoxRef = useRef<HTMLPreElement>(null);
  const installingCli = startingInstall || installProgress?.state === 'running';

  // OAuth2 login state
  const [startingLogin, setStartingLogin] = useState(false);
  const [loginSession, setLoginSession] = useState<{ loginId: string; authUrl: string } | null>(null);
  const [authCodeInput, setAuthCodeInput] = useState('');
  const [submittingCode, setSubmittingCode] = useState(false);
  const [copiedAuthUrl, setCopiedAuthUrl] = useState(false);
  const [stoppingSession, setStoppingSession] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);

  // Jobs tab state
  const [jobs, setJobs] = useState<ComputeJobRecord[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [jobKind, setJobKind] = useState<'python' | 'shell'>('python');
  const [jobAccelerator, setJobAccelerator] = useState<ColabAccelerator | ''>('');
  const [jobCmd, setJobCmd] = useState(
    'import torch; print("CUDA:", torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU")',
  );
  const [jobLabel, setJobLabel] = useState('');
  const [syncWorkspace, setSyncWorkspace] = useState(false);
  const [startingJob, setStartingJob] = useState(false);
  const [jobError, setJobError] = useState<string | null>(null);
  const [activeLogJobId, setActiveLogJobId] = useState<string | null>(null);
  const [logContent, setLogContent] = useState('');
  const [logOffset, setLogOffset] = useState(0);
  const [cleanupMenuOpen, setCleanupMenuOpen] = useState(false);
  const [cleaningJobs, setCleaningJobs] = useState(false);
  const logBoxRef = useRef<HTMLPreElement>(null);

  const loadStatus = useCallback(
    async (force = false) => {
      setLoading(true);
      try {
        const { status: snap } = await daemonApi.getColabStatus(force);
        setStatus(snap);
        onStatusChange?.(snap);
        if (snap.loginPending) {
          setLoginSession({ loginId: snap.loginPending.loginId, authUrl: snap.loginPending.authUrl });
        } else if (snap.authenticated) {
          setLoginSession(null);
        }
      } catch (err) {
        setNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
      } finally {
        setLoading(false);
      }
    },
    [onStatusChange],
  );

  const refreshJobs = useCallback(async () => {
    setLoadingJobs(true);
    setJobError(null);
    try {
      const { jobs: list } = await daemonApi.listComputeJobs(COLAB_COMPUTE_NODE_ID);
      setJobs(list);
      setActiveLogJobId((prev) => prev || list[0]?.id || null);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingJobs(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus(false);
    void refreshJobs();
    // If an install was already started before the modal closed, resume live streaming automatically
    void daemonApi
      .getColabCliInstallStatus()
      .then(({ progress }) => {
        if (progress.state === 'running') {
          setInstallProgress(progress);
        }
      })
      .catch(() => {});
  }, [loadStatus, refreshJobs]);

  // Poll live Colab CLI installation progress without holding open a long HTTP socket
  useEffect(() => {
    if (installProgress?.state !== 'running') return;
    let cancelled = false;
    let consecutiveErrors = 0;

    const poll = async () => {
      try {
        const { progress } = await daemonApi.getColabCliInstallStatus();
        if (cancelled) return;
        consecutiveErrors = 0;
        setInstallProgress(progress);
        window.setTimeout(() => {
          if (installLogBoxRef.current) {
            installLogBoxRef.current.scrollTop = installLogBoxRef.current.scrollHeight;
          }
        }, 20);
        if (progress.state === 'done') {
          setNotice({
            ok: true,
            text: progress.result?.message || 'Google Colab CLI 安装成功。',
          });
          void loadStatus(true);
        } else if (progress.state === 'error') {
          setNotice({
            ok: false,
            text: progress.result?.message || '安装 Google Colab CLI 失败，请查看下方日志排查网络或代理。',
          });
        }
      } catch (err) {
        if (cancelled) return;
        consecutiveErrors += 1;
        if (consecutiveErrors >= 5) {
          setInstallProgress((prev) =>
            prev ? { ...prev, state: 'error', stage: '与本地服务连接中断' } : null,
          );
          setNotice({
            ok: false,
            text: `查询安装进度失败：${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    };

    const timer = window.setInterval(() => void poll(), 900);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [installProgress?.state, loadStatus]);

  useEffect(() => {
    if (!cleanupMenuOpen) return;
    const close = () => setCleanupMenuOpen(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [cleanupMenuOpen]);

  // Live incremental log polling for selected Colab job
  useEffect(() => {
    if (subTab !== 'jobs' || !activeLogJobId) return;
    let cancelled = false;
    let curOffset = logOffset;
    let timer: number | null = null;

    const poll = async () => {
      try {
        const res = await daemonApi.getComputeJobLogs(COLAB_COMPUTE_NODE_ID, activeLogJobId, curOffset);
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
        setJobs((prev) => prev.map((j) => (j.id === res.job.id ? res.job : j)));
        if (res.job.status !== 'running' && !res.truncated) {
          if (timer !== null) {
            window.clearInterval(timer);
            timer = null;
          }
          void loadStatus(true);
        }
      } catch {
        // ignore transient errors
      }
    };

    void poll();
    timer = window.setInterval(() => void poll(), 1600);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subTab, activeLogJobId]);

  const updatePrefs = async (patch: Partial<ColabComputePreferences>) => {
    if (savingPrefs) return;
    setSavingPrefs(true);
    try {
      const { prefs } = await daemonApi.updateColabPrefs(patch);
      setStatus((prev) => {
        if (!prev) return prev;
        const next = { ...prev, prefs };
        onStatusChange?.(next);
        return next;
      });
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleInstallCli = async () => {
    if (installingCli) return;
    setStartingInstall(true);
    setNotice(null);
    try {
      const { progress } = await daemonApi.installColabCli();
      setInstallProgress(progress);
      if (progress.state === 'done') {
        setNotice({ ok: true, text: progress.result?.message || 'Google Colab CLI 安装成功。' });
        await loadStatus(true);
      } else if (progress.state === 'error') {
        setNotice({ ok: false, text: progress.result?.message || '安装 Google Colab CLI 失败。' });
      }
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setStartingInstall(false);
    }
  };

  const handleStartLogin = async () => {
    if (startingLogin) return;
    setStartingLogin(true);
    setNotice(null);
    setAuthCodeInput('');
    try {
      const { result } = await daemonApi.startColabLogin();
      if (!result.ok) {
        setNotice({ ok: false, text: result.message || '启动 Google 授权失败' });
        return;
      }
      if (result.alreadyAuthenticated) {
        setNotice({ ok: true, text: result.message || '已检测到本机已登录 Google Colab 账号。' });
        await loadStatus(true);
        return;
      }
      if (result.loginId && result.authUrl) {
        setLoginSession({ loginId: result.loginId, authUrl: result.authUrl });
        setNotice({ ok: true, text: '已在默认浏览器打开 Google 官方授权页，完成后请将页面显示的授权码粘贴到下方。' });
        void openExternalPath(result.authUrl);
      }
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setStartingLogin(false);
    }
  };

  const handleSubmitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginSession || !authCodeInput.trim() || submittingCode) return;
    setSubmittingCode(true);
    setNotice(null);
    try {
      const { result } = await daemonApi.submitColabLoginCode(loginSession.loginId, authCodeInput.trim());
      setNotice({ ok: result.ok, text: result.message });
      if (result.ok) {
        setLoginSession(null);
        setAuthCodeInput('');
        await loadStatus(true);
      }
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSubmittingCode(false);
    }
  };

  const handleCancelLogin = async () => {
    setLoginSession(null);
    setAuthCodeInput('');
    try {
      await daemonApi.cancelColabLogin();
    } catch {
      // ignore
    }
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    if (!window.confirm('确定退出当前绑定的个人 Google Colab 账号吗？（本地凭据库中的 OAuth 令牌将被清除）')) {
      return;
    }
    setLoggingOut(true);
    setNotice(null);
    try {
      const { result } = await daemonApi.logoutColab();
      setNotice({ ok: result.ok, text: result.message });
      setLoginSession(null);
      await loadStatus(true);
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoggingOut(false);
    }
  };

  const handleStopSessions = async (session?: string) => {
    if (stoppingSession) return;
    setStoppingSession(session ?? '__all__');
    setNotice(null);
    try {
      const { result } = await daemonApi.stopColabSessions(session ? { session } : { all: true });
      setNotice({ ok: result.ok, text: result.message });
      await loadStatus(true);
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setStoppingSession(null);
    }
  };

  const handleRunJob = async () => {
    if (!jobCmd.trim() || startingJob) return;
    setStartingJob(true);
    setJobError(null);
    try {
      const { job } = await daemonApi.runComputeJob(COLAB_COMPUTE_NODE_ID, {
        kind: jobKind,
        command: jobCmd.trim(),
        label: jobLabel.trim() || undefined,
        workspaceRoot: syncWorkspace && activeWorkspaceRoot ? activeWorkspaceRoot : undefined,
        syncWorkspace: Boolean(syncWorkspace && activeWorkspaceRoot),
        colabAccelerator: jobAccelerator || undefined,
      });
      setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
      setActiveLogJobId(job.id);
      setLogContent('');
      setLogOffset(0);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingJob(false);
    }
  };

  const handleKillJob = async (jobId: string) => {
    try {
      const { job } = await daemonApi.killComputeJob(COLAB_COMPUTE_NODE_ID, jobId);
      setJobs((prev) => prev.map((j) => (j.id === job.id ? job : j)));
      void loadStatus(true);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    try {
      await daemonApi.deleteComputeJob(COLAB_COMPUTE_NODE_ID, jobId);
      setJobs((prev) => {
        const next = prev.filter((j) => j.id !== jobId);
        if (activeLogJobId === jobId) {
          setActiveLogJobId(next[0]?.id ?? null);
          setLogContent('');
          setLogOffset(0);
        }
        return next;
      });
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCleanup = async (statuses: Array<'failed' | 'killed' | 'completed'>) => {
    if (cleaningJobs) return;
    setCleaningJobs(true);
    setCleanupMenuOpen(false);
    try {
      const res = await daemonApi.cleanupComputeJobs(COLAB_COMPUTE_NODE_ID, { statuses });
      const deleted = new Set(res.deletedIds);
      setJobs((prev) => {
        const next = prev.filter((j) => !deleted.has(j.id));
        if (activeLogJobId && deleted.has(activeLogJobId)) {
          setActiveLogJobId(next[0]?.id ?? null);
          setLogContent('');
          setLogOffset(0);
        }
        return next;
      });
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
    } finally {
      setCleaningJobs(false);
    }
  };

  const runningJobsCount = jobs.filter((j) => j.status === 'running').length;
  const prefs = status?.prefs ?? {
    enabled: false,
    defaultAccelerator: 'L4' as ColabAccelerator,
    highMem: false,
    autoStopAfterJob: true,
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Cloud className="h-4 w-4 text-amber-400" />
            <h3 className="text-base font-semibold text-[var(--text-primary)]">Google Colab 云端 GPU</h3>
            {status?.authenticated ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-400">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                已连接
                {status.usage?.balanceUnits !== undefined
                  ? ` · ${status.usage.balanceUnits.toFixed(2)} CCU`
                  : ''}
              </span>
            ) : status?.cliBroken ? (
              <span className="rounded-full bg-rose-500/18 px-2 py-0.5 text-[11px] font-medium text-rose-300">
                CLI 环境损坏
              </span>
            ) : status?.cliInstalled ? (
              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                待登录 Google 账号
              </span>
            ) : (
              <span className="rounded-full bg-zinc-500/20 px-2 py-0.5 text-[11px] text-[var(--text-muted)]">
                未安装 CLI
              </span>
            )}
            {runningJobsCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-300">
                <Loader2 className="h-3 w-3 animate-spin" />
                {runningJobsCount} 运行中
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            通过 Google 官方 <code className="font-mono">google-colab-cli</code> 按需调用你本人 Google 会员的云端 T4 / L4 / A100 / H100，跑完自动销毁实例止损。
          </p>
        </div>

        <button
          type="button"
          disabled={loading}
          onClick={() => void loadStatus(true)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>刷新余额与会话</span>
        </button>
      </div>

      {/* Sub-tabs */}
      <div className="flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 p-1">
        <button
          type="button"
          onClick={() => setSubTab('config')}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
            subTab === 'config'
              ? 'bg-[var(--accent-solid)] text-white shadow-sm'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Zap className="h-3.5 w-3.5" />
          <span>账号授权与 GPU 规格</span>
        </button>
        <button
          type="button"
          onClick={() => {
            setSubTab('jobs');
            void refreshJobs();
          }}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
            subTab === 'jobs'
              ? 'bg-[var(--accent-solid)] text-white shadow-sm'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Terminal className="h-3.5 w-3.5" />
          <span>云端试跑与作业记录{runningJobsCount > 0 ? ` (${runningJobsCount})` : ''}</span>
        </button>
      </div>

      {notice && (
        <div
          className={`rounded-xl border px-3 py-2 text-xs whitespace-pre-wrap ${
            notice.ok
              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/35 bg-rose-500/12 text-rose-300'
          }`}
        >
          {notice.text}
        </div>
      )}

      {!notice && status?.error && !status.authenticated && (
        <div className="flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-xs text-rose-300 whitespace-pre-wrap">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{status.error}</span>
        </div>
      )}

      {subTab === 'config' ? (
        <div className="space-y-4">
          {/* Single-account safety & MATLAB hybrid guidance banner */}
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/8 p-3 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
            <div className="flex items-center gap-1.5 font-semibold text-amber-300">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
              <span>官方单账号安全策略 · 仅支持 Python / CUDA / Shell</span>
            </div>
            <div className="mt-1 space-y-0.5 text-[11px]">
              <div>• 仅绑定你本人单个 Google 账号（严禁多号轮换借额度，避免触发 Google Colab 风控封禁会员主号）。</div>
              <div>• AI 调度到 Colab 时<strong>必须弹出手动确认卡</strong>（不会自动倒计时扣费），且任务结束后默认自动销毁云端 VM。</div>
              <div>• 不支持直接运行商业版 MATLAB；耗时 MATLAB 数值扫描可让 AI 把计算核改写为 GPU Python（PyTorch / CuPy）并导出 <code className="font-mono">.mat</code> 回本地对拍绘图。</div>
            </div>
          </div>

          {/* Step 1: CLI installation */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                  <span>1. Google 官方 Colab CLI</span>
                  {status?.cliBroken ? (
                    <span className="rounded-full bg-rose-500/18 px-2 py-0.5 text-[10px] text-rose-300">
                      运行环境损坏（需修复重装）
                    </span>
                  ) : status?.cliInstalled ? (
                    <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] text-emerald-400">
                      已安装 {status.cliVersion ? `v${status.cliVersion}` : ''}
                    </span>
                  ) : (
                    <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-300">
                      未安装
                    </span>
                  )}
                </div>
                <div className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                  {status?.cliPath || '原生 Windows 运行（无需 WSL、无需预装 Python），点击一键自动安装 uv + 独立 Python + 官方 google-colab-cli'}
                </div>
              </div>
              <button
                type="button"
                disabled={installingCli}
                onClick={() => void handleInstallCli()}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${
                  status?.cliBroken
                    ? 'border border-rose-500/50 bg-rose-500/20 text-rose-200 hover:bg-rose-500/30'
                    : 'border border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                {installingCli ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                <span>
                  {installingCli
                    ? '正在安装...'
                    : status?.cliBroken
                      ? '修复重装 CLI'
                      : status?.cliInstalled
                        ? '升级 CLI'
                        : '一键安装 Colab CLI'}
                </span>
              </button>
            </div>
            {installProgress?.state === 'running' && (
              <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-[#5CC6FC]/30 bg-[#5CC6FC]/8 px-2.5 py-1.5 text-[11px] text-[#7AD3FF]">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                <span>{installProgress.stage || '正在后台安装 Google Colab CLI...'}</span>
              </div>
            )}
            {installProgress?.logs && (
              <pre
                ref={installLogBoxRef}
                className="mt-2.5 max-h-36 overflow-auto whitespace-pre-wrap rounded-lg bg-black/40 p-2 font-mono text-[10px] text-[var(--text-secondary)]"
              >
                {installProgress.logs}
              </pre>
            )}
          </div>

          {/* Step 2: Account Auth & Live Quota */}
          {status?.cliInstalled && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  2. 个人 Google 账号授权与 Compute Units 额度
                </div>
                {status.authenticated ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={Boolean(stoppingSession)}
                      onClick={() => void handleStopSessions()}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/12 px-2.5 py-1 text-[11px] font-medium text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
                      title="立即停止全部活跃的 Colab 云端实例，防止空转消耗 Compute Units"
                    >
                      {stoppingSession === '__all__' ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Power className="h-3 w-3" />
                      )}
                      <span>停止全部云端会话</span>
                    </button>
                    <button
                      type="button"
                      disabled={loggingOut}
                      onClick={() => void handleLogout()}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-muted)] hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-50"
                    >
                      <LogOut className="h-3 w-3" />
                      <span>退出登录</span>
                    </button>
                  </div>
                ) : !loginSession && !status.cliBroken ? (
                  <button
                    type="button"
                    disabled={startingLogin}
                    onClick={() => void handleStartLogin()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-[#3186FF] to-[#7C5CFF] px-3 py-1.5 text-xs font-semibold text-white shadow-sm hover:opacity-95 disabled:opacity-50"
                  >
                    {startingLogin ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogIn className="h-3.5 w-3.5" />}
                    <span>登录我的 Google 账号</span>
                  </button>
                ) : null}
              </div>

              {status.authenticated ? (
                <>
                  <div className="grid grid-cols-3 gap-2.5">
                    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-2.5">
                      <div className="text-[10.5px] text-[var(--text-muted)]">剩余 Compute Units</div>
                      <div className="mt-1 font-mono text-lg font-semibold text-emerald-400">
                        {status.usage?.balanceUnits !== undefined
                          ? status.usage.balanceUnits.toFixed(2)
                          : '-'}
                        <span className="ml-1 text-[10.5px] font-normal text-[var(--text-muted)]">CCU</span>
                      </div>
                    </div>
                    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-2.5">
                      <div className="text-[10.5px] text-[var(--text-muted)]">当前消耗速率</div>
                      <div className="mt-1 font-mono text-lg font-semibold text-[var(--text-primary)]">
                        {status.usage?.usageRateHourly !== undefined
                          ? status.usage.usageRateHourly.toFixed(2)
                          : '0.00'}
                        <span className="ml-1 text-[10.5px] font-normal text-[var(--text-muted)]">/ hr</span>
                      </div>
                    </div>
                    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-2.5">
                      <div className="text-[10.5px] text-[var(--text-muted)]">云端活跃实例</div>
                      <div className="mt-1 font-mono text-lg font-semibold text-amber-300">
                        {status.sessions.length}
                        <span className="ml-1 text-[10.5px] font-normal text-[var(--text-muted)]">
                          / 已分配 {status.usage?.activeAssignments ?? status.sessions.length}
                        </span>
                      </div>
                    </div>
                  </div>

                  {status.sessions.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-medium text-[var(--text-secondary)]">正在运行的云端 VM</div>
                      {status.sessions.map((s) => {
                        const stopTarget = s.name === '?' ? s.endpoint : s.name;
                        return (
                        <div
                          key={`${s.name}-${s.endpoint}`}
                          className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/8 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-semibold text-[var(--text-primary)]">{s.name === '?' ? s.endpoint : s.name}</span>
                              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                                {s.hardware}{s.shape ? ` · ${s.shape}` : ''}
                              </span>
                              {s.status && (
                                <span className="text-[10.5px] text-emerald-400">{s.status}</span>
                              )}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={stoppingSession === stopTarget}
                            onClick={() => void handleStopSessions(stopTarget)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-rose-500/40 bg-rose-500/12 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                          >
                            {stoppingSession === stopTarget ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Square className="h-3 w-3" />
                            )}
                            <span>销毁</span>
                          </button>
                        </div>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : loginSession ? (
                <form onSubmit={(e) => void handleSubmitCode(e)} className="space-y-2.5 rounded-lg border border-[#5CC6FC]/35 bg-[#5CC6FC]/8 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-primary)]">
                    <span className="font-medium">步骤 A：在浏览器完成 Google 官方授权，复制页面上的授权码</span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void openExternalPath(loginSession.authUrl)}
                        className="inline-flex items-center gap-1 rounded-md border border-[#5CC6FC]/40 bg-[#5CC6FC]/15 px-2 py-1 text-[11px] text-[#7AD3FF] hover:bg-[#5CC6FC]/25"
                      >
                        <ExternalLink className="h-3 w-3" />
                        <span>打开授权页</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          void copyTextToClipboard(loginSession.authUrl);
                          setCopiedAuthUrl(true);
                          setTimeout(() => setCopiedAuthUrl(false), 1800);
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        {copiedAuthUrl ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                        <span>复制链接</span>
                      </button>
                    </div>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    步骤 B：把授权码粘贴到下方输入框（令牌直接加密保存在 Windows 系统凭据库中）：
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      value={authCodeInput}
                      onChange={(e) => setAuthCodeInput(e.target.value)}
                      placeholder="粘贴 4/0A... 开头的 Google 授权码"
                      className="min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                    <button
                      type="submit"
                      disabled={submittingCode || !authCodeInput.trim()}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                    >
                      {submittingCode && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      <span>完成授权</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCancelLogin()}
                      className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      取消
                    </button>
                  </div>
                </form>
              ) : status.cliBroken ? (
                <div className="text-xs text-rose-300">
                  请先点击上方第 1 步的「修复重装 CLI」恢复运行环境；你的登录令牌仍保存在系统凭据库中，修复完成后点「刷新余额与会话」即可恢复连接。
                </div>
              ) : (
                <div className="text-xs text-[var(--text-muted)]">
                  点击右上角「登录我的 Google 账号」，通过 Google 官方 OAuth2 授权页面绑定你的个人 Colab 会员额度。
                </div>
              )}
            </div>
          )}

          {/* Step 3: Default GPU & Cost-Control Preferences */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-[var(--text-primary)]">3. 默认加速卡规格与止损策略</div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-primary)]">
                <input
                  type="checkbox"
                  checked={prefs.enabled}
                  disabled={savingPrefs}
                  onChange={(e) => void updatePrefs({ enabled: e.target.checked })}
                  className="h-3.5 w-3.5 accent-[#5CC6FC]"
                />
                <span>对 AI 开放 Colab 节点</span>
              </label>
            </div>

            <div>
              <div className="mb-1.5 text-[11px] text-[var(--text-muted)]">默认云端加速卡（AI 或试跑时也可按次覆盖）：</div>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-8">
                {ACCELERATOR_OPTIONS.map((opt) => {
                  const active = prefs.defaultAccelerator === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={savingPrefs}
                      onClick={() => void updatePrefs({ defaultAccelerator: opt.id })}
                      className={`rounded-lg border px-2 py-1.5 text-left transition ${
                        active
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <div className="font-mono text-xs font-semibold">{opt.label}</div>
                      <div className="text-[10px] text-[var(--text-muted)]">{opt.hint}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-1 text-xs">
              <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={prefs.highMem}
                  disabled={savingPrefs}
                  onChange={(e) => void updatePrefs({ highMem: e.target.checked })}
                  className="h-3.5 w-3.5 accent-[#5CC6FC]"
                />
                <span>启用大内存机型 (<code className="font-mono text-[10.5px]">--high-mem</code>)</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 text-emerald-300">
                <input
                  type="checkbox"
                  checked={prefs.autoStopAfterJob}
                  disabled={savingPrefs}
                  onChange={(e) => void updatePrefs({ autoStopAfterJob: e.target.checked })}
                  className="h-3.5 w-3.5 accent-emerald-400"
                />
                <span>任务结束 / 报错后自动销毁云端实例（推荐，杜绝空转烧额度）</span>
              </label>
            </div>
          </div>
        </div>
      ) : (
        /* Jobs & Quick Cloud Run Tab */
        <div className="space-y-3.5">
          {!status?.authenticated && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>尚未登录 Google Colab 账号，请先切回「账号授权与 GPU 规格」完成 OAuth2 登录。</span>
            </div>
          )}

          {/* Quick Run Panel */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                快速提交 Colab 云端试跑（自动建机 → 执行 → 跑完销毁）
              </span>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => {
                    setJobKind('python');
                    setJobCmd(
                      'import torch; print("CUDA:", torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU")',
                    );
                    setJobLabel('测 Colab PyTorch GPU');
                  }}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  测 PyTorch GPU
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setJobKind('shell');
                    setJobCmd('nvidia-smi');
                    setJobLabel('测 nvidia-smi');
                  }}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  测 nvidia-smi
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={jobKind}
                onChange={(e) => setJobKind(e.target.value === 'shell' ? 'shell' : 'python')}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none"
              >
                <option value="python">Python (CUDA)</option>
                <option value="shell">Linux Shell</option>
              </select>
              <select
                value={jobAccelerator}
                onChange={(e) => setJobAccelerator(e.target.value as ColabAccelerator | '')}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none"
              >
                <option value="">默认 ({prefs.defaultAccelerator})</option>
                {ACCELERATOR_OPTIONS.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label} ({o.hint})
                  </option>
                ))}
              </select>
              <input
                value={jobCmd}
                onChange={(e) => setJobCmd(e.target.value)}
                placeholder="输入 Python 代码 / 脚本名 或 Bash 命令..."
                className="min-w-[200px] flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                disabled={startingJob || !status?.authenticated || !jobCmd.trim()}
                onClick={() => void handleRunJob()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
              >
                {startingJob ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                <span>云端启动</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
              <input
                value={jobLabel}
                onChange={(e) => setJobLabel(e.target.value)}
                placeholder="可选：任务备注标签（例如：验证 CuPy 矩阵加速）"
                className="w-64 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-2.5 py-1 text-[11px] text-[var(--text-primary)] outline-none"
              />
              {activeWorkspaceRoot && (
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={syncWorkspace}
                    onChange={(e) => setSyncWorkspace(e.target.checked)}
                    className="h-3.5 w-3.5 accent-[#5CC6FC]"
                  />
                  <span>同步当前项目代码到 /content/workspace</span>
                </label>
              )}
            </div>

            {jobError && (
              <div className="rounded-lg border border-rose-500/35 bg-rose-500/12 px-3 py-1.5 text-xs text-rose-300">
                {jobError}
              </div>
            )}
          </div>

          {/* Job List + Live Log Console */}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="space-y-2 lg:col-span-5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-[var(--text-secondary)]">
                  Colab 作业记录 ({jobs.length})
                </span>
                <div className="flex items-center gap-1.5">
                  <div className="relative">
                    <button
                      type="button"
                      disabled={cleaningJobs}
                      onClick={(e) => {
                        e.stopPropagation();
                        setCleanupMenuOpen((v) => !v);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>清理</span>
                      <ChevronDown className="h-3 w-3" />
                    </button>
                    {cleanupMenuOpen && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="absolute right-0 top-full z-20 mt-1 w-36 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-popover)] p-1 shadow-xl"
                      >
                        <button
                          type="button"
                          onClick={() => void handleCleanup(['failed', 'killed'])}
                          className="w-full rounded px-2 py-1.5 text-left text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                        >
                          清理失败/终止
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCleanup(['completed'])}
                          className="w-full rounded px-2 py-1.5 text-left text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                        >
                          清理已完成
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCleanup(['failed', 'killed', 'completed'])}
                          className="w-full rounded px-2 py-1.5 text-left text-[11px] text-rose-300 hover:bg-rose-500/15"
                        >
                          清理全部已结束
                        </button>
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void refreshJobs()}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    <RefreshCw className={`h-3 w-3 ${loadingJobs ? 'animate-spin' : ''}`} />
                    <span>刷新</span>
                  </button>
                </div>
              </div>

              <div className="max-h-72 space-y-1.5 overflow-y-auto pr-0.5">
                {jobs.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-5 text-center text-xs text-[var(--text-muted)]">
                    暂无 Colab 作业记录
                  </div>
                ) : (
                  jobs.map((j) => {
                    const active = activeLogJobId === j.id;
                    return (
                      <div
                        key={j.id}
                        onClick={() => {
                          setActiveLogJobId(j.id);
                          setLogContent('');
                          setLogOffset(0);
                        }}
                        className={`cursor-pointer rounded-xl border p-2.5 transition ${
                          active
                            ? 'border-[var(--accent)]/70 bg-[var(--bg-active)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/70 hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                              {j.label}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                              <span>{j.kind.toUpperCase()}</span>
                              {j.colabAccelerator && (
                                <span className="rounded bg-amber-500/15 px-1 text-amber-300">
                                  {j.colabAccelerator}{j.colabHighMem ? '+' : ''}
                                </span>
                              )}
                              <span>{formatTimeShort(j.startedAt)}</span>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <span
                              className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                                j.status === 'running'
                                  ? 'bg-amber-500/20 text-amber-300'
                                  : j.status === 'completed'
                                    ? 'bg-emerald-500/20 text-emerald-400'
                                    : 'bg-rose-500/20 text-rose-300'
                              }`}
                            >
                              {j.status === 'running'
                                ? '运行中'
                                : j.status === 'completed'
                                  ? '已完成'
                                  : j.status === 'killed'
                                    ? '已终止'
                                    : `失败(${j.exitCode ?? '?'})`}
                            </span>
                            {j.status === 'running' ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleKillJob(j.id);
                                }}
                                className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] text-rose-300 hover:bg-rose-500/35"
                              >
                                终止
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleDeleteJob(j.id);
                                }}
                                title="删除记录"
                                className="rounded p-0.5 text-[var(--text-muted)] hover:text-rose-300"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            <div className="lg:col-span-7">
              <div className="flex items-center justify-between text-xs text-[var(--text-muted)] mb-1.5">
                <span className="font-mono">
                  实时云端日志 {activeLogJobId ? `(${activeLogJobId})` : ''}
                </span>
                <Sparkles className="h-3.5 w-3.5 text-amber-400/70" />
              </div>
              <pre
                ref={logBoxRef}
                className="h-72 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-black/45 p-3 font-mono text-[11px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap"
              >
                {logContent || (activeLogJobId ? '等待 Colab 云端实例输出...' : '点击左侧作业查看云端输出日志')}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
