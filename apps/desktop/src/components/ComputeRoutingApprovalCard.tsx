import React, { useEffect, useState } from 'react';
import { Clock, Cloud, Cpu, Laptop, Pause, Server, ShieldCheck, Sparkles, X } from 'lucide-react';
import type { ApprovalDecision, ApprovalRequest } from '@theteam/shared';
import { daemonApi } from '../lib/api';

interface HardwareSnapshot {
  cpuCores?: number;
  cpuPercent?: number;
  memoryUsedMB?: number;
  memoryTotalMB?: number;
  gpuName?: string;
  gpuMemFreeGB?: number;
  gpuMemTotalGB?: number;
  gpuUtilPct?: number;
  nodeId?: string;
  nodeName?: string;
  online?: boolean;
  activeJobsCount?: number;
  isColab?: boolean;
  colabAccelerator?: string;
  colabHighMem?: boolean;
  colabBalanceUnits?: number;
  colabUsageRateHourly?: number;
  colabAutoStop?: boolean;
}

interface ComputeRoutingApprovalCardProps {
  request: ApprovalRequest;
  decision?: ApprovalDecision;
  onResolve: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
}

function formatRam(usedMB?: number, totalMB?: number): string {
  if (!totalMB) return '';
  const used = usedMB !== undefined ? (usedMB / 1024).toFixed(1) : '?';
  const total = (totalMB / 1024).toFixed(0);
  return `内存 ${used}/${total}G`;
}

export const ComputeRoutingApprovalCard: React.FC<ComputeRoutingApprovalCardProps> = ({
  request,
  decision,
  onResolve,
}) => {
  const [rememberForRun, setRememberForRun] = useState(true);
  const [autoWakeOnComplete, setAutoWakeOnComplete] = useState(
    () => request.payload?.defaultNotifyMode === 'wake-ai',
  );
  const [submitting, setSubmitting] = useState(false);
  const [localPaused, setLocalPaused] = useState(Boolean(request.autoResolvePaused));
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isPaused = localPaused || Boolean(request.autoResolvePaused);
  const deadlineTs = !decision && !isPaused ? request.autoResolveDeadlineTs : undefined;

  useEffect(() => {
    if (request.autoResolvePaused) {
      setLocalPaused(true);
    }
  }, [request.autoResolvePaused]);

  useEffect(() => {
    if (!deadlineTs) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [deadlineTs]);

  const remainingSec = deadlineTs ? Math.max(0, Math.ceil((deadlineTs - nowMs) / 1000)) : null;

  const payload = request.payload ?? {};
  const jobKind = String(payload.jobKind ?? 'shell').toUpperCase();
  const command = String(payload.command ?? request.summary);
  const label = String(payload.label ?? '');
  const syncWorkspace = payload.syncWorkspace !== false;
  const local = (payload.local ?? {}) as HardwareSnapshot;
  const remote = (payload.remote ?? undefined) as HardwareSnapshot | undefined;
  const hasRemote = payload.hasRemote !== false && Boolean(remote);
  const isColab = Boolean(payload.isColab || remote?.isColab || remote?.nodeId === 'colab');
  const remoteName = remote?.nodeName || (isColab ? 'Google Colab 云端 GPU' : '远程算力机');
  const remoteOnline = hasRemote && remote?.online !== false;
  const estimatedMinutes =
    typeof payload.estimatedMinutes === 'number' && Number.isFinite(payload.estimatedMinutes) && payload.estimatedMinutes > 0
      ? Math.round(payload.estimatedMinutes)
      : undefined;
  const recommendationReason =
    typeof payload.recommendationReason === 'string' && payload.recommendationReason.trim()
      ? payload.recommendationReason.trim()
      : undefined;
  const recommendedTarget: 'local' | 'remote' =
    payload.recommendedTarget === 'local' || !remoteOnline
      ? 'local'
      : 'remote';

  const resolveWith = async (choice: ApprovalDecision) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onResolve(request.approvalId, choice);
    } finally {
      setSubmitting(false);
    }
  };

  const handlePauseCountdown = async () => {
    setLocalPaused(true);
    try {
      await daemonApi.pauseApprovalAutoResolve(request.approvalId);
    } catch {
      // ignore if already resolved
    }
  };

  if (decision) {
    const decisionText =
      decision === 'deny'
        ? '已取消'
        : decision === 'compute-local'
          ? '本机后台运行'
          : decision === 'compute-local-run'
            ? '本机后台运行 · 本轮沿用'
            : decision === 'compute-local-wake'
              ? '本机后台运行 · 完成后继续对话'
              : decision === 'compute-local-wake-run'
                ? '本机后台运行 · 完成后继续 · 本轮沿用'
                : decision === 'compute-remote-wake'
                  ? `已派往「${remoteName}」· 完成后继续对话`
                  : decision === 'compute-remote-wake-run'
                    ? `已派往「${remoteName}」· 完成后继续 · 本轮沿用`
                    : decision === 'compute-remote-run' || decision === 'allow-run'
                      ? `已派往「${remoteName}」· 本轮沿用`
                      : `已派往「${remoteName}」`;
    return (
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 px-3 py-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {decision.startsWith('compute-local') ? (
              <Laptop className="h-3.5 w-3.5 shrink-0 text-[#5CC6FC]" />
            ) : isColab ? (
              <Cloud className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            ) : (
              <Server className="h-3.5 w-3.5 shrink-0 text-[#5CC6FC]" />
            )}
            <span className="shrink-0 font-semibold text-[var(--text-secondary)]">
              算力调度 · {jobKind}
            </span>
            <span
              title={command}
              className="min-w-0 truncate font-mono text-[11px] text-[var(--text-muted)]"
            >
              {label || command}
            </span>
          </div>
          <span className="shrink-0 whitespace-nowrap rounded-full border border-[var(--border-subtle)] px-2.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
            {decisionText}
          </span>
        </div>
      </div>
    );
  }

  const recommendLocal = recommendedTarget === 'local';
  const primaryBtnCls =
    'inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-[#3186FF] to-[#7C5CFF] px-3 py-1.5 font-semibold text-white shadow-sm transition hover:opacity-95 disabled:opacity-40';
  const secondaryBtnCls =
    'inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:opacity-45';

  return (
    <div className="rounded-xl border border-[#5CC6FC]/45 bg-gradient-to-br from-[#3186FF]/12 via-[var(--bg-card)]/90 to-[#9B72CB]/14 p-3.5 text-xs shadow-md">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className={`flex h-6 w-6 items-center justify-center rounded-lg ${isColab ? 'bg-amber-500/20 text-amber-400' : 'bg-[#5CC6FC]/20 text-[#5CC6FC]'}`}>
            {recommendLocal ? <Laptop className="h-3.5 w-3.5" /> : isColab ? <Cloud className="h-3.5 w-3.5" /> : <Server className="h-3.5 w-3.5" />}
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--text-primary)]">
              <span>{isColab ? `Google Colab 云端调度 · ${jobKind}` : hasRemote ? `计算设备调度 · ${jobKind}` : `长耗时本机计算 · ${jobKind}`}</span>
              {estimatedMinutes !== undefined && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/18 px-2 py-0.5 font-mono text-[10px] font-medium text-amber-300">
                  <Clock className="h-2.5 w-2.5" />
                  预计约 {estimatedMinutes} 分钟
                </span>
              )}
            </div>
            {(label || recommendationReason) && (
              <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                {[label, recommendationReason].filter(Boolean).join(' · ')}
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {isColab ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-amber-300">
              <ShieldCheck className="h-2.5 w-2.5" />
              <span>付费 GPU 需手动确认（不自动扣费）</span>
            </span>
          ) : remainingSec !== null && !isPaused ? (
            <button
              type="button"
              onClick={() => void handlePauseCountdown()}
              title="暂停 40 秒自动确认倒计时"
              className="inline-flex items-center gap-1 rounded-full border border-[#5CC6FC]/35 bg-[#5CC6FC]/12 px-2 py-0.5 text-[10px] font-medium text-[#7AD3FF] transition hover:bg-[#5CC6FC]/20"
            >
              <Pause className="h-2.5 w-2.5" />
              <span>{remainingSec}s 后自动执行 · 暂停</span>
            </button>
          ) : isPaused ? (
            <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
              已暂停自动执行
            </span>
          ) : null}
          {hasRemote && syncWorkspace && (
            <span className="rounded-full border border-[#5CC6FC]/30 bg-[#5CC6FC]/10 px-2 py-0.5 text-[10px] text-[#5CC6FC]">
              远程自动同步代码
            </span>
          )}
        </div>
      </div>

      {/* Command preview */}
      <pre className="mt-2.5 max-h-24 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-black/35 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
        {command}
      </pre>

      {/* Hardware Comparison */}
      <div className={`mt-2.5 grid grid-cols-1 gap-2 ${hasRemote ? 'sm:grid-cols-2' : ''}`}>
        <div
          className={`rounded-lg border px-2.5 py-2 ${
            recommendLocal
              ? 'border-[#5CC6FC]/50 bg-[#5CC6FC]/10'
              : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60'
          }`}
        >
          <div className="flex items-center justify-between gap-1.5 text-[11px] font-medium">
            <span className="flex items-center gap-1.5 text-[var(--text-primary)]">
              <Laptop className="h-3.5 w-3.5 text-[#5CC6FC]" />
              <span>本机设备</span>
            </span>
            {recommendLocal && (
              <span className="inline-flex items-center gap-0.5 rounded-full bg-[#3186FF]/25 px-1.5 py-0.2 text-[9.5px] font-semibold text-[#7AD3FF]">
                <Sparkles className="h-2.5 w-2.5" />
                AI 推荐
              </span>
            )}
          </div>
          <div className="mt-1 space-y-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
            <div>
              CPU {local.cpuCores ?? '?'}核
              {local.cpuPercent !== undefined ? ` (${local.cpuPercent}%)` : ''}
              {local.memoryTotalMB ? ` · ${formatRam(local.memoryUsedMB, local.memoryTotalMB)}` : ''}
            </div>
            {local.gpuName && (
              <div className="truncate text-[var(--text-primary)]">
                GPU: {local.gpuName}
                {local.gpuMemFreeGB !== undefined ? ` (${local.gpuMemFreeGB}/${local.gpuMemTotalGB}G 空闲)` : ''}
              </div>
            )}
          </div>
        </div>

        {hasRemote && remote && (
          <div
            className={`rounded-lg border px-2.5 py-2 ${
              !remoteOnline
                ? 'border-rose-500/30 bg-rose-500/8'
                : !recommendLocal
                  ? 'border-emerald-500/45 bg-emerald-500/10'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60'
            }`}
          >
            <div className="flex items-center justify-between gap-1.5 text-[11px] font-medium">
              <span className="flex items-center gap-1.5 text-[var(--text-primary)]">
                {isColab ? <Cloud className="h-3.5 w-3.5 text-amber-400" /> : <Cpu className="h-3.5 w-3.5 text-emerald-400" />}
                <span>{remoteName}</span>
              </span>
              <div className="flex items-center gap-1">
                {!recommendLocal && remoteOnline && (
                  <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/25 px-1.5 py-0.2 text-[9.5px] font-semibold text-emerald-300">
                    <Sparkles className="h-2.5 w-2.5" />
                    AI 推荐
                  </span>
                )}
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[9.5px] ${
                    remoteOnline
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'bg-rose-500/20 text-rose-300'
                  }`}
                >
                  {remoteOnline ? (isColab ? '已就绪' : '在线') : (isColab ? '未登录' : '离线')}
                </span>
              </div>
            </div>
            {remoteOnline ? (
              isColab ? (
                <div className="mt-1 space-y-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                  <div className="text-amber-300">
                    规格: {remote.colabAccelerator || 'L4'}
                    {remote.colabHighMem ? ' · High-RAM' : ''}
                    {remote.colabBalanceUnits !== undefined
                      ? ` · 余额 ${remote.colabBalanceUnits.toFixed(2)} CCU`
                      : ''}
                  </div>
                  <div className="text-[10px] text-emerald-300/90">
                    {remote.colabAutoStop !== false ? '跑完自动销毁 VM 止损' : '注意：已关闭自动销毁'}
                  </div>
                </div>
              ) : (
                <div className="mt-1 space-y-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                  <div>
                    CPU {remote.cpuCores ?? '?'}核
                    {remote.cpuPercent !== undefined ? ` (${remote.cpuPercent}%)` : ''}
                    {remote.memoryTotalMB ? ` · ${formatRam(remote.memoryUsedMB, remote.memoryTotalMB)}` : ''}
                  </div>
                  {remote.gpuName && (
                    <div className="truncate text-emerald-300/90">
                      GPU: {remote.gpuName}
                      {remote.gpuMemFreeGB !== undefined
                        ? ` (${remote.gpuMemFreeGB}/${remote.gpuMemTotalGB}G 空闲)`
                        : ''}
                    </div>
                  )}
                </div>
              )
            ) : (
              <div className="mt-1 text-[10.5px] text-rose-300/90">
                {isColab ? 'Colab 尚未登录，可先在算力设备面板登录或选本机执行' : '当前离线，已默认推荐本机执行'}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Post-completion behavior */}
      <div className="mt-2.5 flex flex-wrap items-center gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 px-2.5 py-1.5 text-[11px]">
        <span className="text-[var(--text-muted)]">后台完成后：</span>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-primary)]">
          <input
            type="radio"
            name={`notify-${request.approvalId}`}
            checked={!autoWakeOnComplete}
            onChange={() => setAutoWakeOnComplete(false)}
            className="h-3 w-3 accent-[#5CC6FC]"
          />
          <span>通知我</span>
        </label>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
          <input
            type="radio"
            name={`notify-${request.approvalId}`}
            checked={autoWakeOnComplete}
            onChange={() => setAutoWakeOnComplete(true)}
            className="h-3 w-3 accent-[#9B72CB]"
          />
          <span>自动唤醒原对话继续</span>
        </label>
      </div>

      {/* Action Buttons — recommended option first with live countdown */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        {!isColab ? (
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={rememberForRun}
              onChange={(e) => setRememberForRun(e.target.checked)}
              className="h-3.5 w-3.5 rounded accent-[#5CC6FC]"
            />
            <span>本轮后续任务沿用此选择</span>
          </label>
        ) : (
          <span className="text-[10.5px] text-amber-300/90">
            Colab 每次均需手动确认，保护个人 Compute Units 额度
          </span>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          {recommendLocal ? (
            <>
              <button
                type="button"
                disabled={submitting}
                onClick={() =>
                  void resolveWith(
                    autoWakeOnComplete
                      ? rememberForRun
                        ? 'compute-local-wake-run'
                        : 'compute-local-wake'
                      : rememberForRun
                        ? 'compute-local-run'
                        : 'compute-local',
                  )
                }
                className={primaryBtnCls}
              >
                <Laptop className="h-3.5 w-3.5" />
                <span>
                  在本机后台跑{remainingSec !== null && !isPaused ? ` (${remainingSec}s)` : ''}
                </span>
              </button>
              {hasRemote && (
                <button
                  type="button"
                  disabled={submitting || !remoteOnline}
                  onClick={() =>
                    void resolveWith(
                      autoWakeOnComplete
                        ? !isColab && rememberForRun
                          ? 'compute-remote-wake-run'
                          : 'compute-remote-wake'
                        : !isColab && rememberForRun
                          ? 'compute-remote-run'
                          : 'compute-remote',
                    )
                  }
                  className={secondaryBtnCls}
                >
                  {isColab ? <Cloud className="h-3.5 w-3.5 text-amber-400" /> : <Server className="h-3.5 w-3.5" />}
                  <span>{isColab ? `在 Colab (${remote?.colabAccelerator || 'L4'}) 跑` : `在「${remoteName}」跑`}</span>
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={submitting || !remoteOnline}
                onClick={() =>
                  void resolveWith(
                    autoWakeOnComplete
                      ? !isColab && rememberForRun
                        ? 'compute-remote-wake-run'
                        : 'compute-remote-wake'
                      : !isColab && rememberForRun
                        ? 'compute-remote-run'
                        : 'compute-remote',
                  )
                }
                className={primaryBtnCls}
              >
                {isColab ? <Cloud className="h-3.5 w-3.5" /> : <Server className="h-3.5 w-3.5" />}
                <span>
                  {isColab
                    ? `在 Colab (${remote?.colabAccelerator || 'L4'}) 运行`
                    : `在「${remoteName}」后台跑${remainingSec !== null && !isPaused ? ` (${remainingSec}s)` : ''}`}
                </span>
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() =>
                  void resolveWith(
                    autoWakeOnComplete
                      ? rememberForRun
                        ? 'compute-local-wake-run'
                        : 'compute-local-wake'
                      : rememberForRun
                        ? 'compute-local-run'
                        : 'compute-local',
                  )
                }
                className={secondaryBtnCls}
              >
                <Laptop className="h-3.5 w-3.5" />
                <span>在本机跑</span>
              </button>
            </>
          )}
          <button
            type="button"
            disabled={submitting}
            onClick={() => void resolveWith('deny')}
            className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] px-2 py-1.5 text-[var(--text-muted)] transition hover:border-rose-500/40 hover:text-rose-400 disabled:opacity-45"
          >
            <X className="h-3.5 w-3.5" />
            <span>取消</span>
          </button>
        </div>
      </div>
    </div>
  );
};
