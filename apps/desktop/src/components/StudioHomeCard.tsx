import React, { useEffect, useMemo, useState } from 'react';
import { Cpu, Flame, Layers, MessagesSquare, Sparkles } from 'lucide-react';
import type {
  ActivityHeatmapDay,
  ActivityHeatmapResponse,
  ProviderHealth,
  ProviderId,
  ProviderQuota,
} from '@theteam/shared';
import { daemonApi } from '../lib/api';
import { getProviderContextSpec } from '../lib/modelCatalog';

interface StudioHomeCardProps {
  workspaceId?: string;
  taskTitle: string;
  workspaceName: string;
  activeProvider: ProviderId;
  totalRunsCount: number;
  contextTokens: number;
  providerHealth: ProviderHealth[];
  providerQuotas?: Record<ProviderId, ProviderQuota>;
  onOpenRoundtable: () => void;
  onParallelReview: () => void;
  onOpenContext: () => void;
}

const HEATMAP_RANGE_DAYS = 84; // 12 weeks
const WEEKDAY_CN = ['一', '二', '三', '四', '五', '六', '日'];

function getTimeGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 6) return '夜深了，准备构建什么？';
  if (hour < 12) return '早上好，准备构建什么？';
  if (hour < 18) return '下午好，准备构建什么？';
  return '晚上好，准备构建什么？';
}

function parseLocalDateKey(dateKey: string): Date {
  const m = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return new Date();
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** 0 = Monday ... 6 = Sunday */
function getMondayWeekdayIndex(dateKey: string): number {
  return (parseLocalDateKey(dateKey).getDay() + 6) % 7;
}

function getHeatLevel(count: number, maxDayRuns: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0) return 0;
  const scaleMax = Math.max(maxDayRuns, 8);
  const ratio = count / scaleMax;
  if (count <= 1 || ratio <= 0.22) return 1;
  if (ratio <= 0.48) return 2;
  if (ratio <= 0.76) return 3;
  return 4;
}

function formatDayDetail(day: ActivityHeatmapDay): string {
  const wd = WEEKDAY_CN[getMondayWeekdayIndex(day.dateKey)] ?? '';
  if (day.total <= 0) {
    return `${day.dateKey} (周${wd}) · 暂无协作记录`;
  }
  const parts: string[] = [];
  if (day.claude > 0) parts.push(`Claude ${day.claude}`);
  if (day.gemini > 0) parts.push(`Gemini ${day.gemini}`);
  if (day.codex > 0) parts.push(`Codex ${day.codex}`);
  const breakdown = parts.length > 0 ? `（${parts.join(' · ')}）` : '';
  return `${day.dateKey} (周${wd}) · ${day.total} 轮${breakdown}`;
}

function formatWindowTooltip(quota?: ProviderQuota): string | undefined {
  if (!quota) return undefined;
  const parts: string[] = [];
  if (typeof quota.fiveHourRemainingPct === 'number') {
    parts.push(`5h 剩余 ${Math.round(quota.fiveHourRemainingPct)}%`);
  }
  if (typeof quota.sevenDayRemainingPct === 'number') {
    parts.push(`7d 剩余 ${Math.round(quota.sevenDayRemainingPct)}%`);
  }
  if ((quota.resetCreditsAvailable ?? 0) > 0) {
    parts.push(`可用重置卡 ×${quota.resetCreditsAvailable}`);
  }
  if (quota.source === 'estimated') {
    parts.push('估算值');
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function buildPlaceholderDays(rangeDays: number): ActivityHeatmapDay[] {
  const now = new Date();
  const out: ActivityHeatmapDay[] = [];
  for (let offset = rangeDays - 1; offset >= 0; offset -= 1) {
    const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    out.push({ dateKey: `${y}-${m}-${d}`, total: 0, claude: 0, gemini: 0, codex: 0 });
  }
  return out;
}

export const StudioHomeCard: React.FC<StudioHomeCardProps> = ({
  workspaceId,
  taskTitle,
  workspaceName,
  activeProvider,
  totalRunsCount,
  contextTokens,
  providerHealth,
  providerQuotas,
  onOpenRoundtable,
  onParallelReview,
  onOpenContext,
}) => {
  const [scope, setScope] = useState<'all' | 'workspace'>('all');
  const [heatmap, setHeatmap] = useState<ActivityHeatmapResponse | null>(null);
  const [loadingHeatmap, setLoadingHeatmap] = useState(true);
  const [heatmapError, setHeatmapError] = useState(false);
  const [hoveredDay, setHoveredDay] = useState<ActivityHeatmapDay | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoadingHeatmap(true);
    setHeatmapError(false);
    daemonApi
      .getActivityHeatmap({
        days: HEATMAP_RANGE_DAYS,
        workspaceId: scope === 'workspace' && workspaceId ? workspaceId : undefined,
      })
      .then((res) => {
        if (cancelled) return;
        setHeatmap(res.heatmap);
        setLoadingHeatmap(false);
      })
      .catch(() => {
        if (cancelled) return;
        setHeatmapError(true);
        setLoadingHeatmap(false);
      });
    return () => {
      cancelled = true;
    };
  }, [scope, workspaceId, totalRunsCount]);

  // Clear hover highlight if scope switches
  useEffect(() => {
    setHoveredDay(null);
  }, [scope, workspaceId]);

  const calendar = useMemo(() => {
    const days = heatmap?.days?.length ? heatmap.days : buildPlaceholderDays(HEATMAP_RANGE_DAYS);
    const todayKey = days[days.length - 1]?.dateKey ?? '';
    const leadingBlanks = days.length > 0 ? getMondayWeekdayIndex(days[0].dateKey) : 0;
    const padded: Array<ActivityHeatmapDay | null> = [
      ...Array.from({ length: leadingBlanks }, () => null),
      ...days,
    ];
    while (padded.length % 7 !== 0) {
      padded.push(null);
    }

    const weeks: Array<Array<ActivityHeatmapDay | null>> = [];
    const monthLabels: Array<string> = [];
    let lastMonth = -1;
    for (let i = 0; i < padded.length; i += 7) {
      const col = padded.slice(i, i + 7);
      weeks.push(col);
      const firstReal = col.find((c): c is ActivityHeatmapDay => c !== null);
      if (firstReal) {
        const mo = parseLocalDateKey(firstReal.dateKey).getMonth() + 1;
        if (mo !== lastMonth) {
          monthLabels.push(`${mo}月`);
          lastMonth = mo;
        } else {
          monthLabels.push('');
        }
      } else {
        monthLabels.push('');
      }
    }

    return { weeks, monthLabels, todayKey };
  }, [heatmap]);

  const cellColors = [
    'bg-[var(--bg-hover)]/85 border border-[var(--border-subtle)]/50',
    'bg-[#4285F4]/30 border border-[#4285F4]/25',
    'bg-[#5B7CFA]/55 border border-[#5B7CFA]/40',
    'bg-[#7C67E8]/80 border border-[#7C67E8]/55 shadow-[0_0_8px_rgba(124,103,232,0.3)]',
    'bg-[#A87CF8] border border-[#C084FC]/70 shadow-[0_0_10px_rgba(168,124,248,0.5)]',
  ];

  const poolRows: Array<{ id: ProviderId; name: string; bar: string; glyph: string }> = [
    { id: 'claude-vps', name: 'Claude Pool (VPS)', bar: 'from-[#4285F4] to-[#5CC6FC]', glyph: '✳' },
    { id: 'gemini-local', name: 'Antigravity (agy)', bar: 'from-[#9B72CB] to-[#C084FC]', glyph: '✦' },
    { id: 'codex-local', name: 'Codex CLI (Local)', bar: 'from-[#34A853] to-[#5CC6FC]', glyph: '◈' },
  ];

  const readyCount = providerHealth.filter((h) => h.available).length;
  const contextSpec = getProviderContextSpec(activeProvider);
  const maxDayRuns = heatmap?.maxDayRuns ?? 0;

  return (
    <div className="mx-auto flex w-full max-w-[760px] flex-col justify-center px-2 py-6 sm:px-0 sm:py-10 animate-prism-pop">
      {/* Greeting + Status Pill */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-[var(--text-primary)] sm:text-2xl">
            {getTimeGreeting()}
          </h2>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            当前任务：<span className="font-medium text-[var(--text-primary)]">{taskTitle}</span> · 工作区{' '}
            {workspaceName}
          </p>
        </div>
        <div className="inline-flex items-center gap-2 rounded-full border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-1 font-mono text-[10px] tracking-wider text-[var(--text-secondary)]">
          <span className="flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-full bg-[#4285F4]" />
            <span className="h-1.5 w-1.5 rounded-full bg-[#9B72CB]" />
            <span className="h-1.5 w-1.5 rounded-full bg-[#EA4335]" />
            <span className="h-1.5 w-1.5 rounded-full bg-[#FBBC04]" />
          </span>
          <span>WORKSPACE READY</span>
        </div>
      </div>

      {/* Main Smoked Obsidian Glass Studio Card */}
      <div className="prism-card overflow-hidden rounded-2xl">
        <div className="grid grid-cols-1 divide-y divide-[var(--border-subtle)] md:grid-cols-12 md:divide-x md:divide-y-0">
          {/* Left: Real Multi-Model Activity Heatmap & Context Stats */}
          <div className="flex flex-col justify-between p-4 sm:p-5 md:col-span-7">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
              <div className="flex items-center gap-2">
                <span className="font-medium text-[var(--text-secondary)]">多模型协作热图</span>
                {workspaceId && (
                  <div className="inline-flex rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-0.5 text-[10px]">
                    <button
                      type="button"
                      onClick={() => setScope('all')}
                      className={`rounded-full px-2 py-0.5 transition ${
                        scope === 'all'
                          ? 'bg-[var(--bg-active)] font-medium text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                      }`}
                    >
                      全部
                    </button>
                    <button
                      type="button"
                      onClick={() => setScope('workspace')}
                      className={`max-w-[88px] truncate rounded-full px-2 py-0.5 transition ${
                        scope === 'workspace'
                          ? 'bg-[var(--bg-active)] font-medium text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
                      }`}
                      title={`仅看 ${workspaceName}`}
                    >
                      当前项目
                    </button>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-1.5 font-mono text-[10px]">
                {heatmap && heatmap.streakDays >= 2 && (
                  <span
                    className="inline-flex items-center gap-0.5 rounded-full border border-[#9B72CB]/35 bg-[#9B72CB]/12 px-2 py-0.5 text-[#C084FC]"
                    title="连续协作天数"
                  >
                    <Flame className="h-2.5 w-2.5" />
                    {heatmap.streakDays}天
                  </span>
                )}
                <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-0.5 text-[var(--text-secondary)]">
                  {heatmap ? `今日 ${heatmap.todayRuns} · 共 ${heatmap.totalRuns} 轮` : loadingHeatmap ? '加载中…' : '—'}
                </span>
              </div>
            </div>

            {/* Real 12-Week Calendar Grid (Mon -> Sun rows, oldest -> newest week columns) */}
            <div className="select-none">
              {/* Month labels aligned with week columns */}
              <div className="mb-1 flex items-center gap-1.5">
                <div className="w-3 shrink-0" />
                <div
                  className="grid flex-1 gap-1"
                  style={{ gridTemplateColumns: `repeat(${calendar.weeks.length}, minmax(0, 1fr))` }}
                >
                  {calendar.monthLabels.map((lbl, idx) => (
                    <span
                      key={idx}
                      className="truncate font-mono text-[9px] leading-none text-[var(--text-muted)]"
                    >
                      {lbl}
                    </span>
                  ))}
                </div>
              </div>

              <div className="flex items-stretch gap-1.5">
                {/* Weekday axis (Mon / Wed / Fri / Sun) */}
                <div className="grid w-3 shrink-0 grid-rows-7 gap-1 text-center font-mono text-[9px] leading-none text-[var(--text-muted)]/80">
                  {WEEKDAY_CN.map((wd, rowIdx) => (
                    <span key={wd} className="flex items-center justify-center">
                      {rowIdx % 2 === 0 ? wd : ''}
                    </span>
                  ))}
                </div>

                {/* Week columns */}
                <div
                  className="grid flex-1 gap-1"
                  style={{ gridTemplateColumns: `repeat(${calendar.weeks.length}, minmax(0, 1fr))` }}
                  onMouseLeave={() => setHoveredDay(null)}
                >
                  {calendar.weeks.map((week, wIdx) => (
                    <div key={wIdx} className="grid grid-rows-7 gap-1">
                      {week.map((day, dIdx) => {
                        if (!day) {
                          return <div key={dIdx} className="aspect-square rounded-[3px] opacity-0" />;
                        }
                        const lvl = heatmap ? getHeatLevel(day.total, maxDayRuns) : 0;
                        const isToday = day.dateKey === calendar.todayKey;
                        const isSelected = hoveredDay?.dateKey === day.dateKey;
                        const detail = formatDayDetail(day);
                        return (
                          <button
                            key={day.dateKey}
                            type="button"
                            title={detail}
                            aria-label={detail}
                            onMouseEnter={() => setHoveredDay(day)}
                            onFocus={() => setHoveredDay(day)}
                            onClick={() =>
                              setHoveredDay((cur) => (cur?.dateKey === day.dateKey ? null : day))
                            }
                            className={`aspect-square w-full rounded-[3px] transition-all ${cellColors[lvl]} ${
                              isToday
                                ? 'ring-1 ring-[var(--accent)] ring-offset-1 ring-offset-[var(--bg-card)]'
                                : ''
                            } ${isSelected ? 'scale-110 brightness-125' : 'hover:scale-110 hover:brightness-110'}`}
                          />
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>

              {/* Live Hover Detail or Real Summary + Legend */}
              <div className="mt-2 flex min-h-[18px] flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[10px] text-[var(--text-muted)]">
                {hoveredDay ? (
                  <span className="font-mono text-[var(--text-primary)]">{formatDayDetail(hoveredDay)}</span>
                ) : heatmapError ? (
                  <span>暂无法读取历史轨迹</span>
                ) : heatmap ? (
                  <span className="font-mono">
                    近 12 周活跃 {heatmap.activeDays} 天 · ✳ {heatmap.providerTotals.claude} · ✦{' '}
                    {heatmap.providerTotals.gemini} · ◈ {heatmap.providerTotals.codex}
                  </span>
                ) : (
                  <span>正在读取本地协作记录…</span>
                )}

                {!hoveredDay && (
                  <span className="inline-flex items-center gap-1 font-mono text-[9px] text-[var(--text-muted)]">
                    <span>少</span>
                    {cellColors.map((cls, i) => (
                      <span key={i} className={`inline-block h-2 w-2 rounded-[2px] ${cls}`} />
                    ))}
                    <span>多</span>
                  </span>
                )}
              </div>
            </div>

            <div className="mt-3.5 border-t border-[var(--border-subtle)]/70 pt-3">
              <div className="flex items-baseline gap-2">
                <span className="text-base font-semibold tracking-tight text-[var(--text-primary)] sm:text-lg">
                  显式上下文已装配
                </span>
                <span className="font-mono text-xs text-[var(--accent)]">
                  ~{(contextTokens / 1000).toFixed(1)}k / {contextSpec.windowLabel}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                支持 VPS Claude 主动 `peer_consult` 跨模型求助 · 多模型背靠背圆桌辩论 · KaTeX 公式与 Artifacts 预览
              </p>
            </div>
          </div>

          {/* Right: Live 3-Provider Pool (Real Health + Real Quota) */}
          <div className="flex flex-col justify-between p-4 sm:p-5 md:col-span-5">
            <div className="mb-3 flex items-center justify-between text-[11px]">
              <span className="font-medium text-[var(--text-secondary)]">模型引擎池</span>
              <span
                className={`font-mono text-[10px] ${
                  readyCount === 3
                    ? 'text-emerald-400'
                    : readyCount > 0
                      ? 'text-amber-400'
                      : 'text-rose-400'
                }`}
              >
                {readyCount}/3 在线
              </span>
            </div>

            <div className="space-y-3.5">
              {poolRows.map((row) => {
                const st = providerHealth.find((h) => h.provider === row.id);
                const ok = Boolean(st?.available);
                const quota = providerQuotas?.[row.id];
                const rawPct =
                  ok && quota && typeof quota.remainingPct === 'number' && Number.isFinite(quota.remainingPct)
                    ? Math.max(0, Math.min(100, Math.round(quota.remainingPct)))
                    : null;
                const resetCredits = ok ? quota?.resetCreditsAvailable ?? 0 : 0;
                const subInfo = ok ? formatWindowTooltip(quota) : st?.detail || '离线或未配置';

                const statusText = !ok
                  ? '未就绪'
                  : rawPct !== null
                    ? `${rawPct}% 剩余`
                    : '在线';
                const statusColor = !ok
                  ? 'text-amber-400'
                  : rawPct === null
                    ? 'text-emerald-400'
                    : rawPct <= 15
                      ? 'text-rose-400'
                      : rawPct <= 35
                        ? 'text-amber-400'
                        : 'text-emerald-400';

                const barClass =
                  rawPct !== null && rawPct <= 15
                    ? 'from-rose-500 to-rose-400'
                    : rawPct !== null && rawPct <= 35
                      ? 'from-amber-500 to-amber-300'
                      : row.bar;

                const barWidth = !ok ? '0%' : rawPct !== null ? `${Math.max(4, rawPct)}%` : '100%';
                const barOpacity = !ok ? 0.2 : rawPct !== null ? 0.95 : 0.35;

                return (
                  <div key={row.id} className="space-y-1.5" title={subInfo}>
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--text-primary)]">
                        <span className="shrink-0 text-[var(--accent)]">{row.glyph}</span>
                        <span className="truncate">{row.name}</span>
                      </span>
                      <span className={`shrink-0 font-mono text-[10px] ${statusColor}`}>
                        {statusText}
                        {resetCredits > 0 && (
                          <span className="ml-1 rounded bg-emerald-500/15 px-1 text-[9px] text-emerald-300">
                            +{resetCredits}
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
                      <div
                        className={`h-full rounded-full bg-gradient-to-r transition-all duration-500 ${barClass}`}
                        style={{ width: barWidth, opacity: barOpacity }}
                      />
                    </div>
                    {subInfo && (
                      <div className="truncate font-mono text-[9px] text-[var(--text-muted)]">
                        {subInfo}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="mt-4 flex items-center justify-between border-t border-[var(--border-subtle)] pt-3 text-[11px]">
              <span className="font-mono text-[var(--text-muted)]">
                上下文 {(contextTokens / 1000).toFixed(1)}K/{contextSpec.windowLabel}
              </span>
              <button
                type="button"
                onClick={onOpenContext}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-strong)] bg-[var(--bg-hover)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--bg-active)]"
              >
                <Sparkles className="h-3 w-3" />
                检视
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Quick Action Pills */}
      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        <button
          type="button"
          onClick={onOpenRoundtable}
          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-card)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] hover:bg-[var(--bg-elevated)]"
        >
          <MessagesSquare className="h-3.5 w-3.5 text-[#9B72CB]" />
          发起多模型圆桌协商
        </button>
        <button
          type="button"
          onClick={onParallelReview}
          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <Cpu className="h-3.5 w-3.5 text-[#5CC6FC]" />
          并行 Diff Review（Codex + Antigravity）
        </button>
        <button
          type="button"
          onClick={onOpenContext}
          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <Layers className="h-3.5 w-3.5 text-[#4285F4]" />
          编辑 Spec &amp; Memory
        </button>
      </div>
    </div>
  );
};
