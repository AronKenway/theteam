import React from 'react';
import { Cpu, Layers, MessagesSquare, Sparkles } from 'lucide-react';
import type { ProviderHealth, ProviderId } from '@theteam/shared';

interface StudioHomeCardProps {
  taskTitle: string;
  workspaceName: string;
  totalRunsCount: number;
  contextTokens: number;
  providerHealth: ProviderHealth[];
  onOpenRoundtable: () => void;
  onParallelReview: () => void;
  onOpenContext: () => void;
}

function getTimeGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 6) return '夜深了，准备构建什么？';
  if (hour < 12) return '早上好，准备构建什么？';
  if (hour < 18) return '下午好，准备构建什么？';
  return '晚上好，准备构建什么？';
}

export const StudioHomeCard: React.FC<StudioHomeCardProps> = ({
  taskTitle,
  workspaceName,
  totalRunsCount,
  contextTokens,
  providerHealth,
  onOpenRoundtable,
  onParallelReview,
  onOpenContext,
}) => {
  // 5x16 Obsidian Prism style luminous cobalt/iris heatmap cells
  const cells = Array.from({ length: 80 }, (_, idx) => {
    const seed = (idx * 37 + totalRunsCount * 13 + 7) % 11;
    const level = seed > 8 ? 3 : seed > 5 ? 2 : seed > 2 ? 1 : 0;
    return level;
  });

  const cellColors = [
    'bg-[var(--bg-hover)]',
    'bg-[#4285F4]/30',
    'bg-[#7C67E8]/60 shadow-[0_0_8px_rgba(124,103,232,0.35)]',
    'bg-[#9B72CB] shadow-[0_0_10px_rgba(155,114,203,0.55)]',
  ];

  const poolRows: Array<{ id: ProviderId; name: string; bar: string; glyph: string }> = [
    { id: 'claude-vps', name: 'Claude Pool (VPS)', bar: 'from-[#4285F4] to-[#5CC6FC]', glyph: '✳' },
    { id: 'gemini-local', name: 'Antigravity (agy)', bar: 'from-[#9B72CB] to-[#C084FC]', glyph: '✦' },
    { id: 'codex-local', name: 'Codex CLI (Local)', bar: 'from-[#34A853] to-[#5CC6FC]', glyph: '◈' },
  ];

  const readyCount = providerHealth.filter((h) => h.available).length;

  return (
    <div className="mx-auto flex w-full max-w-[740px] flex-col justify-center py-10 animate-prism-pop">
      {/* Greeting + Status Pill */}
      <div className="mb-4 flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
            {getTimeGreeting()}
          </h2>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            当前任务：<span className="font-medium text-[var(--text-primary)]">{taskTitle}</span> · 工作区 {workspaceName}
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
          {/* Left: Activity Matrix & Context Stats */}
          <div className="flex flex-col justify-between p-5 md:col-span-7">
            <div className="mb-3 flex items-center justify-between text-[11px]">
              <span className="font-medium text-[var(--text-secondary)]">多模型协作轨迹</span>
              <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                {readyCount}/3 在线
              </span>
            </div>

            <div className="grid grid-cols-16 gap-1.5">
              {cells.map((lvl, i) => (
                <div key={i} className={`aspect-square rounded-[3px] transition-all ${cellColors[lvl]}`} />
              ))}
            </div>

            <div className="mt-4">
              <div className="flex items-baseline gap-2">
                <span className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">
                  显式上下文已装配
                </span>
                <span className="font-mono text-xs text-[var(--accent)]">
                  ~{(contextTokens / 1000).toFixed(1)}k / 512k
                </span>
              </div>
              <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                支持 VPS Claude 主动 `peer_consult` 跨模型求助 · 多模型背靠背圆桌辩论 · KaTeX 公式与 Artifacts 预览
              </p>
            </div>
          </div>

          {/* Right: Live 3-Provider Pool */}
          <div className="flex flex-col justify-between p-5 md:col-span-5">
            <div className="mb-3 flex items-center justify-between text-[11px]">
              <span className="font-medium text-[var(--text-secondary)]">模型引擎池</span>
              <span className="font-mono text-[10px] text-emerald-400">实时健康</span>
            </div>

            <div className="space-y-3.5">
              {poolRows.map((row) => {
                const st = providerHealth.find((h) => h.provider === row.id);
                const ok = Boolean(st?.available);
                return (
                  <div key={row.id} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                        <span className="text-[var(--accent)]">{row.glyph}</span>
                        {row.name}
                      </span>
                      <span className={`font-mono text-[10px] ${ok ? 'text-emerald-400' : 'text-amber-400'}`}>
                        {ok ? '100% READY' : 'CHECK'}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
                      <div
                        className={`h-full rounded-full bg-gradient-to-r ${row.bar}`}
                        style={{ width: ok ? '100%' : '20%', opacity: ok ? 0.95 : 0.45 }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="mt-4 flex items-center justify-between border-t border-[var(--border-subtle)] pt-3 text-[11px]">
              <span className="font-mono text-[var(--text-muted)]">
                上下文 {(contextTokens / 1000).toFixed(1)}K/512K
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
