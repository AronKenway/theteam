import React, { useEffect, useState } from 'react';
import {
  Camera,
  Check,
  CheckCircle2,
  Circle,
  Copy,
  Eye,
  FlaskConical,
  Loader2,
  Mic,
  Play,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  MiracleDesktopWindow,
  MiracleSessionSnapshot,
  ProviderId,
} from '@theteam/shared';
import { daemonApi } from '../lib/api';

interface MiracleTimeModalProps {
  open: boolean;
  onClose: () => void;
  activeWorkspaceId: string | null;
  activeTaskId: string | null;
  activeTaskTitle?: string;
  snapshot: MiracleSessionSnapshot | null;
  onSnapshotChange: (snap: MiracleSessionSnapshot) => void;
  onArchivedToNotebook?: (title: string) => void;
}

const PROVIDER_OPTIONS: Array<{ id: ProviderId; label: string }> = [
  { id: 'gemini-local', label: '@Gemini' },
  { id: 'claude-vps', label: '@Claude' },
  { id: 'codex-local', label: '@Codex' },
];

export const MiracleTimeModal: React.FC<MiracleTimeModalProps> = ({
  open,
  onClose,
  activeWorkspaceId,
  activeTaskId,
  activeTaskTitle,
  snapshot,
  onSnapshotChange,
  onArchivedToNotebook,
}) => {
  const [title, setTitle] = useState('');
  const [defaultProvider, setDefaultProvider] = useState<ProviderId>('gemini-local');
  const [jarvisAutoListen, setJarvisAutoListen] = useState(true);
  const [draftSteps, setDraftSteps] = useState<Array<{ title: string; detail?: string }>>([]);
  const [newStepText, setNewStepText] = useState('');

  const [windows, setWindows] = useState<MiracleDesktopWindow[]>([
    { handle: 'screen', title: '主显示器全屏', processName: 'Desktop' },
  ]);
  const [selectedWindowHandle, setSelectedWindowHandle] = useState('screen');
  const [watchGoal, setWatchGoal] = useState('监测关键数值或图像位置，给出一句话调节方向指引');
  const [watchInterval, setWatchInterval] = useState(5);

  const [quickAsk, setQuickAsk] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  useEffect(() => {
    if (!open) return;
    setBanner(null);
    void daemonApi
      .getMiracleState()
      .then(({ snapshot: snap }) => {
        onSnapshotChange(snap);
        if (snap.active) {
          setTitle(snap.title);
          setDefaultProvider(snap.defaultProvider);
          setJarvisAutoListen(snap.jarvisAutoListen);
          setDraftSteps(snap.steps.map((s) => ({ title: s.title, detail: s.detail })));
          if (snap.screenWatch.windowHandle) setSelectedWindowHandle(snap.screenWatch.windowHandle);
          if (snap.screenWatch.goal) setWatchGoal(snap.screenWatch.goal);
          if (snap.screenWatch.intervalSec) setWatchInterval(snap.screenWatch.intervalSec);
        } else {
          setTitle(activeTaskTitle || '奇迹时间实验');
        }
      })
      .catch(() => {});

    void daemonApi
      .listMiracleWindows()
      .then(({ windows: wins }) => {
        if (wins.length > 0) setWindows(wins);
      })
      .catch(() => {});
  }, [open, activeTaskTitle]);

  if (!open) return null;

  const active = Boolean(snapshot?.active);
  const activeSteps = active ? snapshot?.steps ?? [] : [];
  const telemetryEndpoint = snapshot?.telemetryEndpointUrl || 'http://127.0.0.1:47821/api/miracle/telemetry';

  const pythonSnippet = `import requests
requests.post("${telemetryEndpoint}", json={
    "source": "lab-script",
    "label": "实时指标",
    "metrics": [{"k": "ΔX", "v": "+0.25mm"}, {"k": "SNR", "v": "41dB"}],
    "cue": "→ 继续慢进，接近目标峰",
    "level": "ok"
}, timeout=2)`;

  const handleExtractSop = async () => {
    setBusyAction('extract');
    setBanner(null);
    try {
      const { steps } = await daemonApi.extractMiracleSop(activeTaskId ?? undefined);
      if (steps.length === 0) {
        setBanner('当前对话暂未识别到编号步骤，你可以手动添加或在对话里让三剑客先列出实验 SOP。');
      } else if (active) {
        const { snapshot: next } = await daemonApi.updateMiracleSop({
          action: 'replace',
          steps,
        });
        onSnapshotChange(next);
        setBanner(`已从当前对话抽取 ${steps.length} 步并同步到眼镜！`);
      } else {
        setDraftSteps(steps);
        setBanner(`已抽取 ${steps.length} 条实验步骤，可微调后点「开启奇迹时刻」。`);
      }
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '提取失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddStep = async () => {
    const clean = newStepText.trim();
    if (!clean) return;
    setNewStepText('');
    if (active) {
      const { snapshot: next } = await daemonApi.updateMiracleSop({ action: 'add', title: clean });
      onSnapshotChange(next);
    } else {
      setDraftSteps((prev) => [...prev, { title: clean }]);
    }
  };

  const handleStartSession = async () => {
    setBusyAction('start');
    setBanner(null);
    try {
      const winObj = windows.find((w) => w.handle === selectedWindowHandle);
      const { snapshot: next } = await daemonApi.startMiracleSession({
        title: title.trim() || activeTaskTitle || '奇迹时间实验',
        workspaceId: activeWorkspaceId ?? undefined,
        taskId: activeTaskId ?? undefined,
        defaultProvider,
        jarvisAutoListen,
        steps: draftSteps,
        screenWatch: {
          enabled: false,
          windowHandle: selectedWindowHandle,
          windowTitle: winObj?.title || '主显示器全屏',
          goal: watchGoal,
          intervalSec: watchInterval,
        },
      });
      onSnapshotChange(next);
      setBanner('奇迹时刻已开启，SOP 与算力状态已实时推送至 RayNeo iO 眼镜！');
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '启动失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopSession = async (archiveToNotebook: boolean) => {
    setBusyAction('stop');
    setBanner(null);
    try {
      const res = await daemonApi.stopMiracleSession(archiveToNotebook);
      onSnapshotChange(res.snapshot);
      if (res.archivedEntryTitle) {
        setBanner(`已结束奇迹时刻，并自动归档至科研日记：「${res.archivedEntryTitle}」`);
        onArchivedToNotebook?.(res.archivedEntryTitle);
      } else {
        setBanner('已结束奇迹时刻。');
      }
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '结束失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleScreenWatch = async () => {
    setBusyAction('watch');
    setBanner(null);
    try {
      if (snapshot?.screenWatch.running) {
        const { snapshot: next } = await daemonApi.stopMiracleScreenWatch();
        onSnapshotChange(next);
        setBanner('已停止视觉定时盯屏。');
      } else {
        const winObj = windows.find((w) => w.handle === selectedWindowHandle);
        const { snapshot: next } = await daemonApi.startMiracleScreenWatch({
          windowHandle: selectedWindowHandle,
          windowTitle: winObj?.title || '主显示器全屏',
          goal: watchGoal.trim() || '监测画面关键指标并给出简洁调节指引',
          intervalSec: watchInterval,
        });
        onSnapshotChange(next);
        setBanner(`已开启 AI 盯屏（每 ${watchInterval}s 推送一次调节指引到眼镜左上舱）。`);
      }
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '盯屏操作失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSnapOnce = async () => {
    setBusyAction('snap');
    setBanner(null);
    try {
      const { snapshot: next } = await daemonApi.snapMiracleScreenWatch(watchGoal.trim());
      onSnapshotChange(next);
      setBanner('已截屏分析一次并推送到眼镜！');
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '截屏诊断失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestTelemetry = async () => {
    setBusyAction('telemetry');
    try {
      const { snapshot: next } = await daemonApi.pushMiracleTelemetry({
        source: 'desktop-test',
        label: '光路与位移台测试',
        metrics: [
          { k: 'ΔZ', v: '+0.35mm' },
          { k: 'C', v: '18.6pF' },
          { k: 'SNR', v: '43dB' },
        ],
        cue: '→ 慢进右旋半圈，逼近谐振峰',
        level: 'warn',
      });
      onSnapshotChange(next);
      setBanner('已向眼镜左上舱发送一条测试实时指标！');
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '推送失败');
    } finally {
      setBusyAction(null);
    }
  };

  const handleQuickAsk = async () => {
    const q = quickAsk.trim();
    if (!q) return;
    setBusyAction('ask');
    setQuickAsk('');
    try {
      const { snapshot: next } = await daemonApi.askMiracleTeam({
        question: q,
        provider: defaultProvider,
        source: 'desktop',
      });
      onSnapshotChange(next);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '发送失败');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  奇迹时间 · RayNeo iO 眼镜副驾驶控制台
                </h2>
                {active && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                    进行中
                  </span>
                )}
              </div>
              <p className="text-[11px] text-[var(--text-muted)]">
                将实验 SOP、双轨监测指引、算力战况与 40s 审批实时推送到眼镜 540×220 座舱
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {banner && (
          <div className="border-b border-[var(--border-subtle)] bg-emerald-500/10 px-5 py-2 text-xs text-emerald-200">
            {banner}
          </div>
        )}

        {/* Body 2-column grid */}
        <div className="grid flex-1 grid-cols-1 gap-4 overflow-y-auto p-5 md:grid-cols-2">
          {/* Left column: Session + SOP */}
          <div className="flex flex-col gap-4">
            {/* Session Config Card */}
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
              <div className="mb-2.5 flex items-center justify-between">
                <span className="text-xs font-semibold text-[var(--text-primary)]">1. 实验会话与声控配置</span>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {snapshot?.compute.summaryLine || '算力就绪'}
                </span>
              </div>

              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="实验名称（例如：多相机火焰光路标定）"
                className="mb-2.5 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-primary)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-emerald-500/60"
              />

              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-[var(--text-muted)]">默认答疑：</span>
                  {PROVIDER_OPTIONS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setDefaultProvider(p.id)}
                      className={`rounded-md px-2 py-1 text-[11px] font-medium transition ${
                        defaultProvider === p.id
                          ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40'
                          : 'bg-[var(--bg-hover)] text-[var(--text-secondary)]'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={jarvisAutoListen}
                    onChange={(e) => setJarvisAutoListen(e.target.checked)}
                    className="accent-emerald-500"
                  />
                  <Mic className="h-3 w-3 text-emerald-400" />
                  开启自动常驻声控
                </label>
              </div>

              <div className="flex gap-2">
                {!active ? (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleStartSession()}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-60"
                  >
                    {busyAction === 'start' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    开启奇迹时刻 · 推送到眼镜
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleStopSession(true)}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-amber-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-amber-500 disabled:opacity-60"
                    >
                      <Square className="h-3.5 w-3.5" />
                      结束并归档科研日记
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleStopSession(false)}
                      className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    >
                      仅停止
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* SOP Steps Editor */}
            <div className="flex flex-1 flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
              <div className="mb-2 flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <FlaskConical className="h-3.5 w-3.5 text-emerald-400" />
                  2. 实验步骤 SOP（显示在眼镜右上角）
                </span>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleExtractSop()}
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 px-2 py-1 text-[11px] font-medium text-emerald-300 transition hover:bg-emerald-500/25"
                >
                  {busyAction === 'extract' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Sparkles className="h-3 w-3" />
                  )}
                  从当前对话提取
                </button>
              </div>

              <div className="mb-2.5 flex gap-1.5">
                <input
                  type="text"
                  value={newStepText}
                  onChange={(e) => setNewStepText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleAddStep();
                  }}
                  placeholder="新增一步实验操作，回车添加…"
                  className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-emerald-500/60"
                />
                <button
                  type="button"
                  onClick={() => void handleAddStep()}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-hover)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-active)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                {active ? (
                  activeSteps.length === 0 ? (
                    <p className="py-4 text-center text-[11px] text-[var(--text-muted)]">
                      暂无步骤，点击上方「从当前对话提取」或手动添加
                    </p>
                  ) : (
                    activeSteps.map((st, idx) => (
                      <div
                        key={st.id}
                        className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs ${
                          idx === snapshot?.currentStepIndex
                            ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-100'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-primary)] text-[var(--text-secondary)]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            void daemonApi
                              .updateMiracleSop({ action: 'select', stepIndex: idx })
                              .then(({ snapshot: next }) => onSnapshotChange(next))
                          }
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        >
                          {st.status === 'done' ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                          ) : (
                            <Circle className="h-3.5 w-3.5 shrink-0 opacity-60" />
                          )}
                          <span className="truncate">
                            {idx + 1}. {st.title}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void daemonApi
                              .updateMiracleSop({ action: 'remove', stepId: st.id })
                              .then(({ snapshot: next }) => onSnapshotChange(next))
                          }
                          className="text-[var(--text-muted)] hover:text-rose-400"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))
                  )
                ) : draftSteps.length === 0 ? (
                  <p className="py-4 text-center text-[11px] text-[var(--text-muted)]">
                    可先点「从当前对话提取」把三剑客规划的实验方案抽成 SOP 清单
                  </p>
                ) : (
                  draftSteps.map((st, idx) => (
                    <div
                      key={`${st.title}-${idx}`}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)]"
                    >
                      <span className="truncate">
                        {idx + 1}. {st.title}
                      </span>
                      <button
                        type="button"
                        onClick={() => setDraftSteps((prev) => prev.filter((_, i) => i !== idx))}
                        className="text-[var(--text-muted)] hover:text-rose-400"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Right column: Dual-Track Monitoring + Live HUD Preview */}
          <div className="flex flex-col gap-4">
            {/* Dual-Track Monitoring */}
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
              <div className="mb-2.5 flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <Eye className="h-3.5 w-3.5 text-emerald-400" />
                  3. 双轨实时监测（眼镜左上舱）
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void daemonApi.listMiracleWindows().then(({ windows: w }) => {
                      if (w.length > 0) setWindows(w);
                    })
                  }
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <RefreshCw className="h-3 w-3" />
                  刷新窗口
                </button>
              </div>

              <div className="mb-2 flex gap-2">
                <select
                  value={selectedWindowHandle}
                  onChange={(e) => setSelectedWindowHandle(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none"
                >
                  {windows.map((w) => (
                    <option key={w.handle} value={w.handle}>
                      {w.title} {w.processName ? `[${w.processName}]` : ''}
                    </option>
                  ))}
                </select>
                <select
                  value={watchInterval}
                  onChange={(e) => setWatchInterval(Number(e.target.value))}
                  className="w-20 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-primary)] px-2 py-1.5 text-xs text-[var(--text-primary)] outline-none"
                >
                  <option value={3}>3 秒</option>
                  <option value={5}>5 秒</option>
                  <option value={8}>8 秒</option>
                  <option value={15}>15 秒</option>
                </select>
              </div>

              <input
                type="text"
                value={watchGoal}
                onChange={(e) => setWatchGoal(e.target.value)}
                placeholder="盯屏目标（例如：帮我把光斑调到十字中心且不过曝 / 盯电容值逼近 20pF）"
                className="mb-2.5 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-emerald-500/60"
              />

              <div className="mb-3 flex gap-2">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleToggleScreenWatch()}
                  className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                    snapshot?.screenWatch.running
                      ? 'bg-rose-600/90 text-white hover:bg-rose-500'
                      : 'bg-emerald-600/80 text-white hover:bg-emerald-500'
                  }`}
                >
                  <Eye className="h-3.5 w-3.5" />
                  {snapshot?.screenWatch.running ? '停止 AI 盯屏' : '开启 AI 定时盯屏'}
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleSnapOnce()}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-active)]"
                >
                  <Camera className="h-3.5 w-3.5" />
                  看一眼
                </button>
              </div>

              {/* Track 2: Universal Telemetry Bus */}
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-primary)] p-2.5">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                    零延迟指标推流总线（三剑客 Python/MATLAB 脚本直推）
                  </span>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleTestTelemetry()}
                      className="rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] text-emerald-300 hover:bg-[var(--bg-active)]"
                    >
                      模拟推流
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(pythonSnippet);
                        setCopiedSnippet(true);
                        setTimeout(() => setCopiedSnippet(false), 1800);
                      }}
                      className="inline-flex items-center gap-1 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {copiedSnippet ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                      复制代码
                    </button>
                  </div>
                </div>
                <code className="block truncate font-mono text-[10px] text-emerald-300/90">
                  POST {telemetryEndpoint}
                </code>
              </div>
            </div>

            {/* Live Glasses Preview + Quick Send */}
            <div className="flex flex-1 flex-col rounded-xl border border-emerald-500/30 bg-[#050b07] p-3.5 font-mono text-emerald-300">
              <div className="mb-2 flex items-center justify-between border-b border-emerald-500/20 pb-1.5 text-[10px] text-emerald-400/90">
                <span>{snapshot?.compute.summaryLine || '算力在线'}</span>
                <span>{snapshot?.quotas?.summaryLine || 'C:-- G:-- X:--'}</span>
              </div>

              <div className="mb-2 rounded border border-emerald-500/25 bg-emerald-950/20 p-2">
                <div className="text-[10px] text-emerald-400/75">
                  左上 · {snapshot?.telemetry?.label || '等待实时监测 / 指标推流'}
                </div>
                <div className="mt-0.5 text-xs font-semibold text-emerald-200">
                  {snapshot?.telemetry?.metrics?.length
                    ? snapshot.telemetry.metrics.map((m) => `${m.k} ${m.v}`).join(' · ')
                    : '—'}
                </div>
                <div className="mt-0.5 text-[11px] text-emerald-300">
                  {snapshot?.telemetry?.cue || '开启盯屏或让三剑客运行推流脚本即可实时显示指引'}
                </div>
              </div>

              <div className="mb-2.5 flex-1 rounded border border-emerald-500/25 bg-emerald-950/20 p-2">
                <div className="text-[10px] text-emerald-400/75">
                  左下 · {snapshot?.latestReply?.speaker || '三剑客指导'}
                </div>
                <div className="mt-0.5 line-clamp-3 text-[11px] leading-relaxed text-emerald-200">
                  {snapshot?.latestReply?.hudText || '等待语音提问或现场指引…'}
                </div>
              </div>

              <div className="flex gap-1.5 font-sans">
                <input
                  type="text"
                  value={quickAsk}
                  onChange={(e) => setQuickAsk(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleQuickAsk();
                  }}
                  placeholder="测试发一条指令给三剑客并同步上镜…"
                  className="flex-1 rounded-lg border border-emerald-500/30 bg-black/50 px-2.5 py-1.5 text-xs text-emerald-100 placeholder:text-emerald-500/50 outline-none"
                />
                <button
                  type="button"
                  disabled={busyAction !== null || !quickAsk.trim()}
                  onClick={() => void handleQuickAsk()}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/80 px-2.5 py-1.5 text-xs text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
