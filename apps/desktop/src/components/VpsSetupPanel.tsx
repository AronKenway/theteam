import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Globe,
  KeyRound,
  Loader2,
  RefreshCw,
  Stethoscope,
  Wrench,
} from 'lucide-react';
import type { VpsInspectionResult, VpsProfile, VpsProvisionProgress } from '@theteam/shared';
import { daemonApi } from '../lib/api';

interface VpsSetupPanelProps {
  profile: VpsProfile;
  onRefreshProfiles: () => Promise<void>;
  onOpenVpsBrowser: (profile: VpsProfile) => Promise<void>;
  onStartClaudeLogin: (profile: VpsProfile) => Promise<void>;
}

export const VpsSetupPanel: React.FC<VpsSetupPanelProps> = ({
  profile,
  onRefreshProfiles,
  onOpenVpsBrowser,
  onStartClaudeLogin,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [inspection, setInspection] = useState<VpsInspectionResult | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);

  const [installBase, setInstallBase] = useState(true);
  const [installBrowser, setInstallBrowser] = useState(true);
  const [provisioning, setProvisioning] = useState(false);
  const [progress, setProgress] = useState<VpsProvisionProgress | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const pollRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
    };
  }, []);

  const runInspect = async () => {
    setExpanded(true);
    setInspecting(true);
    setInspectError(null);
    try {
      const res = await daemonApi.inspectVpsProfile(profile.id);
      setInspection(res.inspection);
    } catch (err) {
      setInspectError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspecting(false);
    }
  };

  const handleStartProvision = async () => {
    if (provisioning) return;
    setProvisioning(true);
    setInspectError(null);
    try {
      const res = await daemonApi.startVpsProvision(profile.id, {
        installBase,
        installBrowser,
        runAsUser: inspection?.recommendedRunAsUser || profile.runAsUser || undefined,
      });
      setProgress(res.progress);
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
      pollRef.current = window.setInterval(() => {
        void daemonApi
          .getVpsProvisionProgress(res.progress.jobId)
          .then(async (p) => {
            setProgress(p.progress);
            if (p.progress.status !== 'running') {
              if (pollRef.current !== null) {
                window.clearInterval(pollRef.current);
                pollRef.current = null;
              }
              setProvisioning(false);
              await onRefreshProfiles();
              if (p.progress.status === 'completed') {
                await runInspect();
              }
            }
          })
          .catch(() => {});
      }, 1400);
    } catch (err) {
      setProvisioning(false);
      setInspectError(err instanceof Error ? err.message : String(err));
    }
  };

  const baseAllReady =
    inspection &&
    inspection.checks.runAsUserExists &&
    inspection.checks.python3.ok &&
    inspection.checks.allowTcpForwarding.ok &&
    inspection.checks.swap.ok &&
    inspection.checks.claudeCli.ok;

  const browserAllReady = Boolean(inspection?.checks.browser.ok);

  return (
    <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2.5">
      {/* Quick Action Bar */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => {
            if (!expanded && !inspection) {
              void runInspect();
            } else {
              setExpanded((v) => !v);
            }
          }}
          className="inline-flex items-center gap-1 rounded-lg border border-sky-500/35 bg-sky-500/10 px-2.5 py-1 text-[11px] font-medium text-sky-300 transition hover:bg-sky-500/20"
        >
          {inspecting ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Stethoscope className="h-3 w-3" />
          )}
          {inspecting ? '体检中...' : '环境体检 / 一键初始化'}
          {expanded ? <ChevronDown className="h-3 w-3 opacity-70" /> : <ChevronRight className="h-3 w-3 opacity-70" />}
        </button>

        <button
          type="button"
          onClick={() => void onStartClaudeLogin(profile)}
          title="在 VPS 上发起 Claude OAuth 登录，并自动在内置 VPS 浏览器中走纯净 IP 完成授权"
          className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-300 transition hover:bg-amber-500/20"
        >
          <KeyRound className="h-3 w-3" />
          一键登录 Claude
        </button>

        <button
          type="button"
          onClick={() => void onOpenVpsBrowser(profile)}
          title="在浮窗中打开此 VPS 的内置 Chrome/Chromium 浏览器（仅人类使用，关闭即释放内存）"
          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
        >
          <Globe className="h-3 w-3 text-[var(--accent)]" />
          打开 VPS 浏览器
        </button>
      </div>

      {/* Expandable Smart Inspection & Idempotent Provisioning Drawer */}
      {expanded && (
        <div className="mt-2.5 space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/65 p-3 text-[11px]">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--text-primary)]">VPS 环境体检（只读扫描 · 缺啥补啥）</span>
            <button
              type="button"
              disabled={inspecting}
              onClick={() => void runInspect()}
              className="inline-flex items-center gap-1 text-[10px] text-[var(--accent)] hover:underline disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${inspecting ? 'animate-spin' : ''}`} />
              重新体检
            </button>
          </div>

          {inspectError && (
            <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-2 text-rose-300">
              {inspectError}
            </div>
          )}

          {inspection && (
            <div className="space-y-2.5">
              {/* System Overview */}
              <div className="flex flex-wrap items-center gap-2 text-[10px] text-[var(--text-secondary)]">
                <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 font-mono">
                  {inspection.osName} ({inspection.arch})
                </span>
                <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 font-mono">
                  内存 {inspection.memTotalMb}MB · Swap {inspection.swapTotalMb}MB
                </span>
                <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 font-mono">
                  推荐运行用户: {inspection.recommendedRunAsUser}
                </span>
              </div>

              {!inspection.supported && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-amber-300">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>当前系统不在自动初始化支持列表（Ubuntu / Debian x86_64 & ARM64），请手动安装官方 Claude CLI 后直接连接。</span>
                </div>
              )}

              {inspection.existingClaudeUsers.length > 0 && (
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/8 px-2.5 py-1.5 text-emerald-300">
                  已发现现有 Claude 环境：
                  {inspection.existingClaudeUsers.map((u) => (
                    <span key={u.username} className="ml-1.5 font-mono">
                      {u.username} ({u.claudeVersion || 'claude'} · {u.loggedIn ? '已登录' : '未登录'})
                    </span>
                  ))}
                  ——将直接复用，绝不重复安装。
                </div>
              )}

              {/* Checklist Grid */}
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                <CheckRow
                  ok={inspection.checks.runAsUserExists}
                  label={`独立用户 (${inspection.recommendedRunAsUser})`}
                  detail={inspection.checks.runAsUserExists ? '已存在，直接复用' : '将自动创建普通用户'}
                />
                <CheckRow
                  ok={inspection.checks.claudeCli.ok}
                  label="官方 Claude Code CLI"
                  detail={
                    inspection.checks.claudeCli.ok
                      ? `${inspection.checks.claudeCli.version || '已安装'} · ${inspection.checks.claudeCli.loggedIn ? '已登录' : '待登录'}`
                      : '未安装，一键补齐'
                  }
                />
                <CheckRow
                  ok={inspection.checks.python3.ok}
                  label="Python3（隧道桥接）"
                  detail={inspection.checks.python3.ok ? inspection.checks.python3.path || '已就绪' : '待安装'}
                />
                <CheckRow
                  ok={inspection.checks.allowTcpForwarding.ok}
                  label="SSH 端口转发"
                  detail={inspection.checks.allowTcpForwarding.detail}
                />
                <CheckRow
                  ok={inspection.checks.swap.ok}
                  label="Swap 内存保护"
                  detail={
                    inspection.checks.swap.needed
                      ? '内存 ≤4G 且无 Swap，建议自动补 2G'
                      : `已就绪 (${inspection.checks.swap.totalMb}MB)`
                  }
                />
                <CheckRow
                  ok={inspection.checks.browser.ok}
                  label="内置 VPS 浏览器组件"
                  detail={
                    inspection.checks.browser.ok
                      ? 'Xtigervnc + openbox + 浏览器 + 中文字体已就绪'
                      : `缺失：${inspection.checks.browser.missingItems.join('、')}`
                  }
                />
              </div>

              {/* Provision Options & Trigger */}
              {inspection.supported && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={installBase}
                        onChange={(e) => setInstallBase(e.target.checked)}
                        className="accent-[var(--accent)]"
                      />
                      <span>补齐基础环境{baseAllReady ? '（已全就绪）' : ''}</span>
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={installBrowser}
                        onChange={(e) => setInstallBrowser(e.target.checked)}
                        className="accent-[var(--accent)]"
                      />
                      <span>补齐内置浏览器组件{browserAllReady ? '（已全就绪）' : ''}</span>
                    </label>
                  </div>

                  <button
                    type="button"
                    disabled={
                      provisioning ||
                      (!installBase && !installBrowser) ||
                      (Boolean(baseAllReady) && (!installBrowser || browserAllReady))
                    }
                    onClick={() => void handleStartProvision()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1 font-medium text-white transition hover:opacity-90 disabled:opacity-45"
                  >
                    {provisioning ? <Loader2 className="h-3 w-3 animate-spin" /> : <Wrench className="h-3 w-3" />}
                    {provisioning
                      ? '正在初始化...'
                      : Boolean(baseAllReady) && (!installBrowser || browserAllReady)
                        ? '全部已就绪'
                        : '一键补齐缺失项'}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Live Step-by-Step Provision Progress */}
          {progress && (
            <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-2.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[var(--text-primary)]">{progress.currentStep}</span>
                <button
                  type="button"
                  onClick={() => setShowLogs((v) => !v)}
                  className="text-[10px] text-[var(--accent)] hover:underline"
                >
                  {showLogs ? '隐藏日志' : `查看日志 (${progress.logs.length})`}
                </button>
              </div>
              <div className="space-y-1">
                {progress.steps.map((s) => (
                  <div key={s.id} className="flex items-center justify-between gap-2 text-[10px]">
                    <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
                      {s.status === 'running' ? (
                        <Loader2 className="h-3 w-3 animate-spin text-sky-400" />
                      ) : s.status === 'done' || s.status === 'skipped' ? (
                        <CheckCircle2 className="h-3 w-3 text-emerald-400" />
                      ) : s.status === 'error' ? (
                        <AlertTriangle className="h-3 w-3 text-rose-400" />
                      ) : (
                        <span className="h-2 w-2 rounded-full bg-[var(--border-strong)]" />
                      )}
                      <span>{s.label}</span>
                    </span>
                    <span className="truncate font-mono text-[var(--text-muted)]">
                      {s.status === 'skipped' ? `已跳过 · ${s.detail || ''}` : s.detail || s.status}
                    </span>
                  </div>
                ))}
              </div>
              {progress.error && (
                <div className="rounded-md border border-rose-500/35 bg-rose-500/10 px-2 py-1.5 text-[10px] text-rose-300">
                  {progress.error}
                </div>
              )}
              {showLogs && progress.logs.length > 0 && (
                <pre className="max-h-40 overflow-auto rounded-md bg-[var(--bg-code)] p-2 font-mono text-[10px] text-[#CBD5E1]">
                  {progress.logs.join('\n')}
                </pre>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

const CheckRow: React.FC<{ ok: boolean; label: string; detail: string }> = ({ ok, label, detail }) => (
  <div className="flex items-start gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)]/80 px-2.5 py-1.5">
    {ok ? (
      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
    ) : (
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
    )}
    <div className="min-w-0">
      <div className="font-medium text-[var(--text-primary)]">{label}</div>
      <div className="truncate text-[10px] text-[var(--text-muted)]" title={detail}>
        {detail}
      </div>
    </div>
  </div>
);
