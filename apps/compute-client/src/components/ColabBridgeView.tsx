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
import { computeApi, openExternalUrl } from '../api';

interface ColabBridgeViewProps {
  defaultWorkspaceDir?: string;
  onStatusChange?: (status: ColabStatusSnapshot) => void;
}

type ColabViewTab = 'config' | 'jobs';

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

export const ColabBridgeView: React.FC<ColabBridgeViewProps> = ({
  defaultWorkspaceDir,
  onStatusChange,
}) => {
  const [tab, setTab] = useState<ColabViewTab>('config');
  const [status, setStatus] = useState<ColabStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const [installProgress, setInstallProgress] = useState<ColabCliInstallProgress | null>(null);
  const [startingInstall, setStartingInstall] = useState(false);
  const installLogBoxRef = useRef<HTMLPreElement>(null);
  const installingCli = startingInstall || installProgress?.state === 'running';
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
        const { status: snap } = await computeApi.getColabStatus(force);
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
      const { jobs: list } = await computeApi.listJobs(COLAB_COMPUTE_NODE_ID);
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
    void computeApi
      .getColabCliInstallStatus()
      .then(({ progress }) => {
        if (progress.state === 'running') {
          setInstallProgress(progress);
        }
      })
      .catch(() => {});
  }, [loadStatus, refreshJobs]);

  useEffect(() => {
    if (installProgress?.state !== 'running') return;
    let cancelled = false;
    let consecutiveErrors = 0;

    const poll = async () => {
      try {
        const { progress } = await computeApi.getColabCliInstallStatus();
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
            prev ? { ...prev, state: 'error', stage: '与本地算力桥服务连接中断' } : null,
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

  useEffect(() => {
    if (tab !== 'jobs' || !activeLogJobId) return;
    let cancelled = false;
    let curOffset = logOffset;
    let timer: number | null = null;

    const poll = async () => {
      try {
        const res = await computeApi.getJobLogs(COLAB_COMPUTE_NODE_ID, activeLogJobId, curOffset);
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
        // ignore transient poll errors
      }
    };

    void poll();
    timer = window.setInterval(() => void poll(), 1600);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, activeLogJobId]);

  const updatePrefs = async (patch: Partial<ColabComputePreferences>) => {
    if (savingPrefs) return;
    setSavingPrefs(true);
    try {
      const { prefs } = await computeApi.updateColabPrefs(patch);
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
      const { progress } = await computeApi.installColabCli();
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
      const { result } = await computeApi.startColabLogin();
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
        setNotice({ ok: true, text: '已在默认浏览器打开 Google 官方授权页，完成后请粘贴授权码。' });
        void openExternalUrl(result.authUrl);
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
      const { result } = await computeApi.submitColabLoginCode(loginSession.loginId, authCodeInput.trim());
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
      await computeApi.cancelColabLogin();
    } catch {
      // ignore
    }
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    if (!window.confirm('确定退出当前绑定的个人 Google Colab 账号吗？')) return;
    setLoggingOut(true);
    setNotice(null);
    try {
      const { result } = await computeApi.logoutColab();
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
      const { result } = await computeApi.stopColabSessions(session ? { session } : { all: true });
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
      const { job } = await computeApi.runJob(COLAB_COMPUTE_NODE_ID, {
        kind: jobKind,
        command: jobCmd.trim(),
        label: jobLabel.trim() || undefined,
        workspaceRoot: syncWorkspace && defaultWorkspaceDir ? defaultWorkspaceDir : undefined,
        syncWorkspace: Boolean(syncWorkspace && defaultWorkspaceDir),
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
      const { job } = await computeApi.killJob(COLAB_COMPUTE_NODE_ID, jobId);
      setJobs((prev) => prev.map((j) => (j.id === job.id ? job : j)));
      void loadStatus(true);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    try {
      await computeApi.deleteJob(COLAB_COMPUTE_NODE_ID, jobId);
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
      const res = await computeApi.cleanupJobs(COLAB_COMPUTE_NODE_ID, { statuses });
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

  const runningCount = jobs.filter((j) => j.status === 'running').length;
  const prefs = status?.prefs ?? {
    enabled: false,
    defaultAccelerator: 'L4' as ColabAccelerator,
    highMem: false,
    autoStopAfterJob: true,
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Win11 Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--tm-border)] px-5 py-3">
        <div className="flex items-center gap-2.5">
          <Cloud className="h-5 w-5 text-amber-500" />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[17px] font-semibold tracking-tight text-[var(--tm-text)]">
                Google Colab 云端 GPU
              </h1>
              {status?.authenticated ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  已连接
                  {status.usage?.balanceUnits !== undefined
                    ? ` · ${status.usage.balanceUnits.toFixed(2)} CCU`
                    : ''}
                </span>
              ) : status?.cliBroken ? (
                <span className="rounded-full bg-rose-500/18 px-2 py-0.5 text-[11px] font-medium text-rose-600 dark:text-rose-300">
                  CLI 环境损坏
                </span>
              ) : (
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-600 dark:text-amber-300">
                  {status?.cliInstalled ? '待登录' : '未安装 CLI'}
                </span>
              )}
            </div>
            <p className="text-[11px] text-[var(--tm-text-secondary)]">
              单人个人 Google 账号官方通道 · 按需调取 T4 / L4 / A100 / H100 · MCP 工具支持 <code className="font-mono">nodeId="colab"</code>
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadStatus(true)}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2.5 py-1.5 text-xs text-[var(--tm-text)] hover:bg-[var(--tm-hover)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>
          <div className="inline-flex rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card-subtle)] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setTab('config')}
              className={`inline-flex items-center gap-1 rounded px-3 py-1 font-medium transition ${
                tab === 'config'
                  ? 'bg-[var(--tm-card)] text-[var(--tm-text)] shadow-xs'
                  : 'text-[var(--tm-text-secondary)] hover:text-[var(--tm-text)]'
              }`}
            >
              <Zap className="h-3.5 w-3.5" />
              <span>账号与规格</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('jobs');
                void refreshJobs();
              }}
              className={`inline-flex items-center gap-1 rounded px-3 py-1 font-medium transition ${
                tab === 'jobs'
                  ? 'bg-[var(--tm-card)] text-[var(--tm-text)] shadow-xs'
                  : 'text-[var(--tm-text-secondary)] hover:text-[var(--tm-text)]'
              }`}
            >
              <Terminal className="h-3.5 w-3.5" />
              <span>云端试跑{runningCount > 0 ? ` (${runningCount})` : ''}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto p-5 space-y-4">
        {notice && (
          <div
            className={`rounded-md border px-3 py-2 text-xs whitespace-pre-wrap ${
              notice.ok
                ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300'
            }`}
          >
            {notice.text}
          </div>
        )}

        {!notice && status?.error && !status.authenticated && (
          <div className="flex items-start gap-2 rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300 whitespace-pre-wrap">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{status.error}</span>
          </div>
        )}

        {tab === 'config' ? (
          <>
            <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs text-[var(--tm-text)] space-y-1">
              <div className="flex items-center gap-1.5 font-semibold text-amber-700 dark:text-amber-300">
                <ShieldCheck className="h-4 w-4 shrink-0" />
                <span>官方单账号安全策略 · 仅支持 Python / CUDA / Shell</span>
              </div>
              <div className="text-[11.5px] text-[var(--tm-text-secondary)] leading-relaxed">
                • 仅使用你本人的单个 Google 账号官方 OAuth2 令牌（不支持多号借额度轮换，保护会员主号不被风控）。
                <br />• 任务执行完毕或报错后默认自动销毁云端 VM，杜绝空转消耗 Compute Units；也可随时点击「停止全部云端会话」立即止损。
                <br />• Colab 云端为 Linux 环境，不支持商业版 MATLAB；建议把耗时计算核改写为 GPU Python（PyTorch / CuPy）并输出 <code className="font-mono">.mat</code> 回本地 MATLAB 绘图。
              </div>
            </div>

            {/* Step 1: CLI */}
            <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2 text-xs font-semibold text-[var(--tm-text)]">
                    <span>1. Google 官方 Colab CLI</span>
                    {status?.cliBroken ? (
                      <span className="rounded-full bg-rose-500/18 px-2 py-0.5 text-[10px] text-rose-600 dark:text-rose-300">
                        运行环境损坏（需修复重装）
                      </span>
                    ) : status?.cliInstalled ? (
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] text-emerald-600 dark:text-emerald-400">
                        已安装 {status.cliVersion ? `v${status.cliVersion}` : ''}
                      </span>
                    ) : (
                      <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-600 dark:text-amber-300">
                        未安装
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-[var(--tm-text-secondary)]">
                    {status?.cliPath || '原生 Windows 运行（无需 WSL、无需预装 Python），点击一键自动安装 uv + 独立 Python + 官方 google-colab-cli'}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={installingCli}
                  onClick={() => void handleInstallCli()}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${
                    status?.cliBroken
                      ? 'border border-rose-500/50 bg-rose-500/15 text-rose-600 dark:text-rose-200 hover:bg-rose-500/25'
                      : 'border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] text-[var(--tm-text)] hover:bg-[var(--tm-hover)]'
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
                <div className="mt-2.5 flex items-center gap-2 rounded-md border border-[var(--tm-accent)]/35 bg-[var(--tm-accent)]/10 px-2.5 py-1.5 text-[11px] text-[var(--tm-accent)]">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span>{installProgress.stage || '正在后台安装 Google Colab CLI...'}</span>
                </div>
              )}
              {installProgress?.logs && (
                <pre
                  ref={installLogBoxRef}
                  className="mt-2.5 max-h-36 overflow-auto whitespace-pre-wrap rounded-md border border-[var(--tm-border)] bg-[var(--tm-surface)] p-2 font-mono text-[10.5px] text-[var(--tm-text-secondary)]"
                >
                  {installProgress.logs}
                </pre>
              )}
            </div>

            {/* Step 2: Account & Quota */}
            {status?.cliInstalled && (
              <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-[var(--tm-text)]">
                    2. 个人 Google 账号授权与 Compute Units 额度
                  </div>
                  {status.authenticated ? (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={Boolean(stoppingSession)}
                        onClick={() => void handleStopSessions()}
                        className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-500/25 disabled:opacity-50"
                      >
                        {stoppingSession === '__all__' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Power className="h-3.5 w-3.5" />
                        )}
                        <span>停止全部云端会话</span>
                      </button>
                      <button
                        type="button"
                        disabled={loggingOut}
                        onClick={() => void handleLogout()}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--tm-border-strong)] px-2.5 py-1 text-xs text-[var(--tm-text-secondary)] hover:text-rose-500 disabled:opacity-50"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                        <span>退出登录</span>
                      </button>
                    </div>
                  ) : !loginSession && !status.cliBroken ? (
                    <button
                      type="button"
                      disabled={startingLogin}
                      onClick={() => void handleStartLogin()}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[var(--tm-accent)] px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                    >
                      {startingLogin ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogIn className="h-3.5 w-3.5" />}
                      <span>登录我的 Google 账号</span>
                    </button>
                  ) : null}
                </div>

                {status.authenticated ? (
                  <>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div className="rounded-md border border-[var(--tm-border)] bg-[var(--tm-surface)] p-3">
                        <div className="text-[11px] text-[var(--tm-text-secondary)]">剩余 Compute Units</div>
                        <div className="mt-1 font-mono text-xl font-semibold text-emerald-600 dark:text-emerald-400">
                          {status.usage?.balanceUnits !== undefined ? status.usage.balanceUnits.toFixed(2) : '-'}
                          <span className="ml-1 text-xs font-normal text-[var(--tm-text-secondary)]">CCU</span>
                        </div>
                      </div>
                      <div className="rounded-md border border-[var(--tm-border)] bg-[var(--tm-surface)] p-3">
                        <div className="text-[11px] text-[var(--tm-text-secondary)]">当前消耗速率</div>
                        <div className="mt-1 font-mono text-xl font-semibold text-[var(--tm-text)]">
                          {status.usage?.usageRateHourly !== undefined
                            ? status.usage.usageRateHourly.toFixed(2)
                            : '0.00'}
                          <span className="ml-1 text-xs font-normal text-[var(--tm-text-secondary)]">/ hr</span>
                        </div>
                      </div>
                      <div className="rounded-md border border-[var(--tm-border)] bg-[var(--tm-surface)] p-3">
                        <div className="text-[11px] text-[var(--tm-text-secondary)]">云端活跃实例</div>
                        <div className="mt-1 font-mono text-xl font-semibold text-amber-600 dark:text-amber-400">
                          {status.sessions.length}
                        </div>
                      </div>
                    </div>

                    {status.sessions.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-medium text-[var(--tm-text-secondary)]">活跃云端实例</div>
                        {status.sessions.map((s) => {
                          const stopTarget = s.name === '?' ? s.endpoint : s.name;
                          return (
                          <div
                            key={`${s.name}-${s.endpoint}`}
                            className="flex items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-500/8 px-3 py-2 text-xs"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono font-semibold text-[var(--tm-text)]">{s.name === '?' ? s.endpoint : s.name}</span>
                              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10.5px] text-amber-700 dark:text-amber-300">
                                {s.hardware}{s.shape ? ` · ${s.shape}` : ''}
                              </span>
                              {s.status && <span className="text-[11px] text-emerald-600 dark:text-emerald-400">{s.status}</span>}
                            </div>
                            <button
                              type="button"
                              disabled={stoppingSession === stopTarget}
                              onClick={() => void handleStopSessions(stopTarget)}
                              className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-600 dark:text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                            >
                              {stoppingSession === stopTarget ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
                              <span>销毁</span>
                            </button>
                          </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                ) : loginSession ? (
                  <form
                    onSubmit={(e) => void handleSubmitCode(e)}
                    className="space-y-2.5 rounded-md border border-[var(--tm-accent)]/40 bg-[var(--tm-surface)] p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--tm-text)]">
                      <span className="font-medium">步骤 A：在浏览器完成 Google 官方授权，复制页面显示的授权码</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void openExternalUrl(loginSession.authUrl)}
                          className="inline-flex items-center gap-1 rounded border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2 py-1 text-[11px] text-[var(--tm-accent)] hover:bg-[var(--tm-hover)]"
                        >
                          <ExternalLink className="h-3 w-3" />
                          <span>打开授权页</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard.writeText(loginSession.authUrl);
                            setCopiedAuthUrl(true);
                            setTimeout(() => setCopiedAuthUrl(false), 1800);
                          }}
                          className="inline-flex items-center gap-1 rounded border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2 py-1 text-[11px] text-[var(--tm-text-secondary)] hover:text-[var(--tm-text)]"
                        >
                          {copiedAuthUrl ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                          <span>复制链接</span>
                        </button>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        value={authCodeInput}
                        onChange={(e) => setAuthCodeInput(e.target.value)}
                        placeholder="粘贴 4/0A... 开头的 Google 授权码"
                        className="h-8 min-w-0 flex-1 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                      />
                      <button
                        type="submit"
                        disabled={submittingCode || !authCodeInput.trim()}
                        className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md bg-[var(--tm-accent)] px-3 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                      >
                        {submittingCode && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        <span>完成授权</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCancelLogin()}
                        className="h-8 rounded-md border border-[var(--tm-border-strong)] px-2.5 text-xs text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]"
                      >
                        取消
                      </button>
                    </div>
                  </form>
                ) : status.cliBroken ? (
                  <div className="text-xs text-rose-600 dark:text-rose-300">
                    请先点击上方第 1 步的「修复重装 CLI」恢复运行环境；系统凭据库里的登录令牌不会丢失，修复后点击「刷新」即可恢复连接。
                  </div>
                ) : (
                  <div className="text-xs text-[var(--tm-text-secondary)]">
                    点击右上角「登录我的 Google 账号」，通过 Google 官方 OAuth2 绑定你的个人 Colab 会员额度。
                  </div>
                )}
              </div>
            )}

            {/* Step 3: Default GPU & Cost Control */}
            <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-[var(--tm-text)]">3. 默认 GPU 规格与自动止损策略</div>
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--tm-text)]">
                  <input
                    type="checkbox"
                    checked={prefs.enabled}
                    disabled={savingPrefs}
                    onChange={(e) => void updatePrefs({ enabled: e.target.checked })}
                    className="h-4 w-4 accent-[var(--tm-accent)]"
                  />
                  <span>对外部 AI / MCP 暴露 Colab 节点</span>
                </label>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
                {ACCELERATOR_OPTIONS.map((opt) => {
                  const active = prefs.defaultAccelerator === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={savingPrefs}
                      onClick={() => void updatePrefs({ defaultAccelerator: opt.id })}
                      className={`rounded-md border px-2.5 py-2 text-left transition ${
                        active
                          ? 'border-[var(--tm-accent)] bg-[var(--tm-accent)]/12 text-[var(--tm-text)]'
                          : 'border-[var(--tm-border)] bg-[var(--tm-surface)] text-[var(--tm-text-secondary)] hover:bg-[var(--tm-hover)]'
                      }`}
                    >
                      <div className="font-mono text-xs font-semibold text-[var(--tm-text)]">{opt.label}</div>
                      <div className="text-[10.5px] text-[var(--tm-text-secondary)]">{opt.hint}</div>
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-5 pt-1 text-xs">
                <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--tm-text)]">
                  <input
                    type="checkbox"
                    checked={prefs.highMem}
                    disabled={savingPrefs}
                    onChange={(e) => void updatePrefs({ highMem: e.target.checked })}
                    className="h-4 w-4 accent-[var(--tm-accent)]"
                  />
                  <span>大内存机型 (<code className="font-mono">--high-mem</code>)</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-2 text-emerald-600 dark:text-emerald-400 font-medium">
                  <input
                    type="checkbox"
                    checked={prefs.autoStopAfterJob}
                    disabled={savingPrefs}
                    onChange={(e) => void updatePrefs({ autoStopAfterJob: e.target.checked })}
                    className="h-4 w-4 accent-emerald-500"
                  />
                  <span>任务结束 / 报错后自动销毁云端实例（强力推荐）</span>
                </label>
              </div>
            </div>
          </>
        ) : (
          /* Cloud Quick Run & Jobs */
          <div className="space-y-4">
            {!status?.authenticated && (
              <div className="flex items-center gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>请先切回「账号与规格」完成 Google 账号 OAuth2 登录。</span>
              </div>
            )}

            <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-4 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--tm-text)]">快速下发 Colab 云端作业</span>
                <div className="flex items-center gap-1.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => {
                      setJobKind('python');
                      setJobCmd(
                        'import torch; print("CUDA:", torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU")',
                      );
                      setJobLabel('测 PyTorch GPU');
                    }}
                    className="rounded border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2 py-0.5 text-[var(--tm-text-secondary)] hover:text-[var(--tm-text)]"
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
                    className="rounded border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2 py-0.5 text-[var(--tm-text-secondary)] hover:text-[var(--tm-text)]"
                  >
                    测 nvidia-smi
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={jobKind}
                  onChange={(e) => setJobKind(e.target.value === 'shell' ? 'shell' : 'python')}
                  className="h-8 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2 text-xs text-[var(--tm-text)] outline-none"
                >
                  <option value="python">Python (CUDA)</option>
                  <option value="shell">Linux Shell</option>
                </select>
                <select
                  value={jobAccelerator}
                  onChange={(e) => setJobAccelerator(e.target.value as ColabAccelerator | '')}
                  className="h-8 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2 font-mono text-xs text-[var(--tm-text)] outline-none"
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
                  className="h-8 min-w-[220px] flex-1 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-surface)] px-2.5 font-mono text-xs text-[var(--tm-text)] outline-none focus:border-[var(--tm-accent)]"
                />
                <button
                  type="button"
                  disabled={startingJob || !status?.authenticated || !jobCmd.trim()}
                  onClick={() => void handleRunJob()}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[var(--tm-accent)] px-3.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                >
                  {startingJob ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                  <span>云端启动</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <input
                  value={jobLabel}
                  onChange={(e) => setJobLabel(e.target.value)}
                  placeholder="可选：任务备注名称"
                  className="h-7 w-64 rounded-md border border-[var(--tm-border)] bg-[var(--tm-surface)] px-2 text-[11px] text-[var(--tm-text)] outline-none"
                />
                {defaultWorkspaceDir && (
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--tm-text-secondary)]">
                    <input
                      type="checkbox"
                      checked={syncWorkspace}
                      onChange={(e) => setSyncWorkspace(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[var(--tm-accent)]"
                    />
                    <span>同步默认本地项目目录到 /content/workspace</span>
                  </label>
                )}
              </div>

              {jobError && (
                <div className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-600 dark:text-rose-300">
                  {jobError}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
              <div className="space-y-2 lg:col-span-5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-[var(--tm-text)]">作业记录 ({jobs.length})</span>
                  <div className="flex items-center gap-1.5">
                    <div className="relative">
                      <button
                        type="button"
                        disabled={cleaningJobs}
                        onClick={(e) => {
                          e.stopPropagation();
                          setCleanupMenuOpen((v) => !v);
                        }}
                        className="inline-flex items-center gap-1 rounded border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2 py-1 text-[11px] text-[var(--tm-text-secondary)] hover:text-[var(--tm-text)]"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>清理</span>
                        <ChevronDown className="h-3 w-3" />
                      </button>
                      {cleanupMenuOpen && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="absolute right-0 top-full z-20 mt-1 w-36 rounded-md border border-[var(--tm-border-strong)] bg-[var(--tm-card)] p-1 shadow-lg"
                        >
                          <button
                            type="button"
                            onClick={() => void handleCleanup(['failed', 'killed'])}
                            className="w-full rounded px-2 py-1.5 text-left text-[11px] text-[var(--tm-text)] hover:bg-[var(--tm-hover)]"
                          >
                            清理失败/终止
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleCleanup(['completed'])}
                            className="w-full rounded px-2 py-1.5 text-left text-[11px] text-[var(--tm-text)] hover:bg-[var(--tm-hover)]"
                          >
                            清理已完成
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleCleanup(['failed', 'killed', 'completed'])}
                            className="w-full rounded px-2 py-1.5 text-left text-[11px] text-rose-600 dark:text-rose-400 hover:bg-rose-500/10"
                          >
                            清理全部已结束
                          </button>
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => void refreshJobs()}
                      className="inline-flex items-center gap-1 rounded border border-[var(--tm-border-strong)] bg-[var(--tm-card)] px-2 py-1 text-[11px] text-[var(--tm-text-secondary)] hover:text-[var(--tm-text)]"
                    >
                      <RefreshCw className={`h-3 w-3 ${loadingJobs ? 'animate-spin' : ''}`} />
                      <span>刷新</span>
                    </button>
                  </div>
                </div>

                <div className="max-h-80 space-y-1.5 overflow-y-auto pr-0.5">
                  {jobs.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-[var(--tm-border-strong)] p-6 text-center text-xs text-[var(--tm-text-secondary)]">
                      暂无 Colab 云端作业记录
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
                          className={`cursor-pointer rounded-md border p-2.5 transition ${
                            active
                              ? 'border-[var(--tm-accent)] bg-[var(--tm-accent)]/10'
                              : 'border-[var(--tm-border)] bg-[var(--tm-card)] hover:bg-[var(--tm-hover)]'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="truncate text-xs font-medium text-[var(--tm-text)]">{j.label}</div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[10.5px] text-[var(--tm-text-secondary)]">
                                <span>{j.kind.toUpperCase()}</span>
                                {j.colabAccelerator && (
                                  <span className="rounded bg-amber-500/15 px-1 text-amber-700 dark:text-amber-300">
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
                                    ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                                    : j.status === 'completed'
                                      ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-400'
                                      : 'bg-rose-500/20 text-rose-700 dark:text-rose-300'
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
                                  className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-600 dark:text-rose-300 hover:bg-rose-500/25"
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
                                  className="rounded p-0.5 text-[var(--tm-text-secondary)] hover:text-rose-500"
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
                <div className="mb-1.5 font-mono text-xs text-[var(--tm-text-secondary)]">
                  实时云端日志 {activeLogJobId ? `(${activeLogJobId})` : ''}
                </div>
                <pre
                  ref={logBoxRef}
                  className="h-80 overflow-auto rounded-lg border border-[var(--tm-border)] bg-[#0f172a] p-3 font-mono text-[11px] leading-relaxed text-slate-100 whitespace-pre-wrap"
                >
                  {logContent || (activeLogJobId ? '等待 Colab 云端实例输出...' : '点击左侧作业查看实时日志')}
                </pre>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
