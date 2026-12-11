import React, { useState } from 'react';
import { Cpu, Laptop, Server, X } from 'lucide-react';
import type { ApprovalDecision, ApprovalRequest } from '@theteam/shared';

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

  const payload = request.payload ?? {};
  const jobKind = String(payload.jobKind ?? 'shell').toUpperCase();
  const command = String(payload.command ?? request.summary);
  const label = String(payload.label ?? '');
  const syncWorkspace = payload.syncWorkspace !== false;
  const local = (payload.local ?? {}) as HardwareSnapshot;
  const remote = (payload.remote ?? {}) as HardwareSnapshot;
  const remoteName = remote.nodeName || '远程算力机';
  const remoteOnline = remote.online !== false;

  const resolveWith = async (choice: ApprovalDecision) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onResolve(request.approvalId, choice);
    } finally {
      setSubmitting(false);
    }
  };

  if (decision) {
    const decisionText =
      decision === 'deny'
        ? '已取消'
        : decision === 'compute-local'
          ? '已在本机后台执行（算完弹窗通知）'
          : decision === 'compute-local-run'
            ? '已在本机后台执行（算完通知 · 本轮记住）'
            : decision === 'compute-local-wake'
              ? '已在本机后台执行（算完自动唤 AI）'
              : decision === 'compute-local-wake-run'
                ? '已在本机后台执行（算完唤 AI · 本轮记住）'
                : decision === 'compute-remote-wake'
                  ? `已发往「${remoteName}」（算完自动唤 AI）`
                  : decision === 'compute-remote-wake-run'
                    ? `已发往「${remoteName}」（算完唤 AI · 本轮记住）`
                    : decision === 'compute-remote-run' || decision === 'allow-run'
                      ? `已发往「${remoteName}」（算完弹窗通知 · 本轮记住）`
                      : `已发往「${remoteName}」（算完弹窗通知）`;
    return (
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 px-3 py-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Server className="h-3.5 w-3.5 shrink-0 text-[#5CC6FC]" />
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

  return (
    <div className="rounded-xl border border-[#5CC6FC]/45 bg-gradient-to-br from-[#3186FF]/12 via-[var(--bg-card)]/90 to-[#9B72CB]/14 p-3.5 text-xs shadow-md">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-[#5CC6FC]/20 text-[#5CC6FC]">
            <Server className="h-3.5 w-3.5" />
          </div>
          <div>
            <div className="font-semibold text-[var(--text-primary)]">
              选择计算设备 · {jobKind} 任务
            </div>
            {label && (
              <div className="text-[11px] text-[var(--text-muted)]">{label}</div>
            )}
          </div>
        </div>
        {syncWorkspace && (
          <span className="rounded-full border border-[#5CC6FC]/30 bg-[#5CC6FC]/10 px-2 py-0.5 text-[10px] text-[#5CC6FC]">
            远程将自动增量同步代码
          </span>
        )}
      </div>

      {/* Command preview */}
      <pre className="mt-2.5 max-h-24 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-black/35 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
        {command}
      </pre>

      {/* Side-by-side Live Hardware Comparison */}
      <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
            <Laptop className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>本机设备</span>
          </div>
          <div className="mt-1 space-y-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
            <div>
              CPU {local.cpuCores ?? '?'}核
              {local.cpuPercent !== undefined ? ` (${local.cpuPercent}%)` : ''}
              {local.memoryTotalMB ? ` · ${formatRam(local.memoryUsedMB, local.memoryTotalMB)}` : ''}
            </div>
            {local.gpuName && (
              <div className="truncate text-[var(--text-secondary)]">
                GPU: {local.gpuName}
                {local.gpuMemFreeGB !== undefined ? ` (${local.gpuMemFreeGB}/${local.gpuMemTotalGB}G 空闲)` : ''}
              </div>
            )}
          </div>
        </div>

        <div
          className={`rounded-lg border px-2.5 py-2 ${
            remoteOnline
              ? 'border-emerald-500/35 bg-emerald-500/8'
              : 'border-rose-500/30 bg-rose-500/8'
          }`}
        >
          <div className="flex items-center justify-between gap-1.5 text-[11px] font-medium">
            <span className="flex items-center gap-1.5 text-[var(--text-primary)]">
              <Cpu className="h-3.5 w-3.5 text-emerald-400" />
              <span>{remoteName}</span>
            </span>
            <span
              className={`rounded-full px-1.5 py-0.2 text-[9.5px] ${
                remoteOnline
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'bg-rose-500/20 text-rose-300'
              }`}
            >
              {remoteOnline ? '在线' : '离线'}
            </span>
          </div>
          {remoteOnline ? (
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
          ) : (
            <div className="mt-1 text-[10.5px] text-rose-300/90">
              当前离线，可改在本机执行或先上线算力机
            </div>
          )}
        </div>
      </div>

      {/* Post-completion behavior for long-running jobs (both local & remote!) */}
      <div className="mt-2.5 flex flex-wrap items-center gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 px-2.5 py-1.5 text-[11px]">
        <span className="text-[var(--text-muted)]">超 60 秒转后台算完后：</span>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-primary)]">
          <input
            type="radio"
            name={`notify-${request.approvalId}`}
            checked={!autoWakeOnComplete}
            onChange={() => setAutoWakeOnComplete(false)}
            className="h-3 w-3 accent-[#5CC6FC]"
          />
          <span>先弹窗通知我（默认 · 不打扰对话）</span>
        </label>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
          <input
            type="radio"
            name={`notify-${request.approvalId}`}
            checked={autoWakeOnComplete}
            onChange={() => setAutoWakeOnComplete(true)}
            className="h-3 w-3 accent-[#9B72CB]"
          />
          <span>自动唤醒原对话继续分析</span>
        </label>
      </div>

      {/* Action Buttons */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-secondary)]">
          <input
            type="checkbox"
            checked={rememberForRun}
            onChange={(e) => setRememberForRun(e.target.checked)}
            className="h-3.5 w-3.5 rounded accent-[#5CC6FC]"
          />
          <span>本轮对话仅问一次（后续自动沿用，不打断思考）</span>
        </label>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={submitting || !remoteOnline}
            title={remoteOnline ? `同步代码并后台发往 ${remoteName}` : `${remoteName} 当前离线`}
            onClick={() =>
              void resolveWith(
                autoWakeOnComplete
                  ? rememberForRun
                    ? 'compute-remote-wake-run'
                    : 'compute-remote-wake'
                  : rememberForRun
                    ? 'compute-remote-run'
                    : 'compute-remote',
              )
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-[#3186FF] to-[#7C5CFF] px-3 py-1.5 font-semibold text-white shadow-sm transition hover:opacity-95 disabled:opacity-40"
          >
            <Server className="h-3.5 w-3.5" />
            <span>在「{remoteName}」后台跑</span>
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
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:opacity-45"
          >
            <Laptop className="h-3.5 w-3.5" />
            <span>在本机后台跑</span>
          </button>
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
