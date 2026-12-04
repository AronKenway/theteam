import React, { useEffect, useRef } from 'react';
import { Layers, Sparkles } from 'lucide-react';
import type { ContextPack, ProviderHealth, ProviderId } from '@theteam/shared';
import { getProviderContextSpec } from '../lib/modelCatalog';

interface ContextVialPopoverProps {
  open: boolean;
  onClose: () => void;
  contextPack: ContextPack | null;
  livePromptTokens?: number;
  perProviderContextTokens?: Partial<Record<ProviderId, number>>;
  activeProvider: ProviderId;
  providerHealth: ProviderHealth[];
  isBusy: boolean;
  onOpenInspector: () => void;
}

/**
 * Genuine 1D damped shallow-water wave physics glass test tube (N=28 coupled spring columns).
 * Hovering / moving the mouse across the vial injects real wave impulses that slosh across the meniscus.
 */
function ShallowWaterVial({
  fillRatio,
  isBusy,
  windowTokens,
}: {
  fillRatio: number;
  isBusy: boolean;
  windowTokens: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cols = 28;
  const heightsRef = useRef<Float32Array>(new Float32Array(cols));
  const velsRef = useRef<Float32Array>(new Float32Array(cols));

  const splashAt = (normX: number, impulse: number) => {
    const idx = Math.max(1, Math.min(cols - 2, Math.round(normX * (cols - 1))));
    velsRef.current[idx] += impulse;
    velsRef.current[idx - 1] += impulse * 0.55;
    velsRef.current[idx + 1] += impulse * 0.55;
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Gentle initial pour slosh when popover opens
    splashAt(0.35, 3.8);
    splashAt(0.7, -2.5);

    let raf = 0;
    const start = performance.now();
    const w = canvas.width;
    const h = canvas.height;
    const leftDeltas = new Float32Array(cols);
    const rightDeltas = new Float32Array(cols);

    const bubbles = Array.from({ length: 12 }, (_, i) => ({
      x: 11 + ((i * 17) % (w - 22)),
      speed: 0.24 + (i % 4) * 0.14,
      r: 1.0 + (i % 3) * 0.6,
      phase: i * 1.47,
    }));

    const clamped = Math.min(0.95, Math.max(0.1, fillRatio));
    const palette =
      clamped > 0.82
        ? { top: '#FB7185', mid: '#EA4335', bot: '#7F1D1D' }
        : clamped > 0.55
          ? { top: '#FDE047', mid: '#F59E0B', bot: '#78350F' }
          : { top: '#7CE2FF', mid: '#3186FF', bot: '#122866' };

    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      if (document.hidden) return;
      const t = (now - start) / 1000;

      // 1D coupled spring shallow-water step
      const heights = heightsRef.current;
      const vels = velsRef.current;
      const tension = 0.036;
      const damping = 0.945;
      const spread = 0.23;

      // Ambient micro-excitation (stronger while AI is streaming)
      if (Math.random() < (isBusy ? 0.28 : 0.05)) {
        const idx = 2 + Math.floor(Math.random() * (cols - 4));
        vels[idx] += (Math.random() - 0.5) * (isBusy ? 2.2 : 0.65);
      }

      for (let i = 0; i < cols; i++) {
        vels[i] = vels[i] * damping - tension * heights[i];
        heights[i] += vels[i];
      }

      for (let pass = 0; pass < 3; pass++) {
        for (let i = 0; i < cols; i++) {
          if (i > 0) {
            leftDeltas[i] = spread * (heights[i] - heights[i - 1]);
            vels[i - 1] += leftDeltas[i];
          }
          if (i < cols - 1) {
            rightDeltas[i] = spread * (heights[i] - heights[i + 1]);
            vels[i + 1] += rightDeltas[i];
          }
        }
        for (let i = 0; i < cols; i++) {
          if (i > 0) heights[i - 1] += leftDeltas[i];
          if (i < cols - 1) heights[i + 1] += rightDeltas[i];
        }
      }

      ctx.clearRect(0, 0, w, h);

      ctx.save();
      const pad = 4;
      const vw = w - pad * 2;
      const vh = h - pad * 2;
      const rad = vw / 2;
      ctx.beginPath();
      ctx.roundRect(pad, pad, vw, vh, [rad, rad, rad, rad]);
      ctx.clip();

      // Smoked obsidian vial backing
      ctx.fillStyle = 'rgba(7, 10, 20, 0.78)';
      ctx.fillRect(pad, pad, vw, vh);

      const baseWaterY = pad + vh * (1 - clamped);
      const grad = ctx.createLinearGradient(0, baseWaterY - 6, 0, pad + vh);
      grad.addColorStop(0, palette.top);
      grad.addColorStop(0.26, palette.mid);
      grad.addColorStop(1, palette.bot);

      // Liquid body
      ctx.beginPath();
      ctx.moveTo(pad, pad + vh);
      for (let i = 0; i < cols; i++) {
        const x = pad + (i / (cols - 1)) * vw;
        const y = baseWaterY + Math.max(-10, Math.min(10, heights[i])) + Math.sin(t * 1.8 + i * 0.25) * 0.6;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(pad + vw, pad + vh);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      // Meniscus luminous refraction line
      ctx.beginPath();
      for (let i = 0; i < cols; i++) {
        const x = pad + (i / (cols - 1)) * vw;
        const y = baseWaterY + Math.max(-10, Math.min(10, heights[i])) + Math.sin(t * 1.8 + i * 0.25) * 0.6;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.76)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // Rising ionized bubbles
      const liquidHeight = pad + vh - baseWaterY;
      for (const b of bubbles) {
        const progress = (t * b.speed * (isBusy ? 1.65 : 1) + b.phase) % 1;
        const by = pad + vh - progress * Math.max(12, liquidHeight - 5);
        if (by > baseWaterY + 3) {
          ctx.beginPath();
          ctx.arc(b.x + Math.sin(t * 2.2 + b.phase) * 1.6, by, b.r, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(255,255,255,${0.2 + (1 - progress) * 0.5})`;
          ctx.fill();
        }
      }

      // Left & right cylindrical glass specular sheen
      const leftSpec = ctx.createLinearGradient(pad, 0, pad + 10, 0);
      leftSpec.addColorStop(0, 'rgba(255,255,255,0.24)');
      leftSpec.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = leftSpec;
      ctx.fillRect(pad + 2, pad + 6, 9, vh - 12);

      const rightSpec = ctx.createLinearGradient(pad + vw - 6, 0, pad + vw, 0);
      rightSpec.addColorStop(0, 'rgba(255,255,255,0)');
      rightSpec.addColorStop(1, 'rgba(218,228,255,0.16)');
      ctx.fillStyle = rightSpec;
      ctx.fillRect(pad + vw - 6, pad + 10, 5, vh - 20);

      ctx.restore();

      // Outer glass rim
      ctx.beginPath();
      ctx.roundRect(pad, pad, vw, vh, [rad, rad, rad, rad]);
      ctx.strokeStyle = 'rgba(218, 228, 255, 0.32)';
      ctx.lineWidth = 1.25;
      ctx.stroke();
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [fillRatio, isBusy]);

  return (
    <div className="relative flex items-center gap-2">
      <canvas
        ref={canvasRef}
        width={46}
        height={158}
        title="划过鼠标可晃动浅水液面"
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const normX = (e.clientX - rect.left) / rect.width;
          splashAt(normX, (e.movementY || 2) * 0.22);
        }}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          splashAt((e.clientX - rect.left) / rect.width, 4.5);
        }}
        className="block cursor-pointer"
      />
      <div className="flex h-[132px] flex-col justify-between font-mono text-[10px] text-[var(--text-muted)]">
        <span>{Math.round((windowTokens * 0.75) / 1000)}k</span>
        <span>{Math.round((windowTokens * 0.5) / 1000)}k</span>
        <span>{Math.round((windowTokens * 0.25) / 1000)}k</span>
      </div>
    </div>
  );
}

export const ContextVialPopover: React.FC<ContextVialPopoverProps> = ({
  open,
  onClose,
  contextPack,
  livePromptTokens,
  perProviderContextTokens,
  activeProvider,
  providerHealth,
  isBusy,
  onOpenInspector,
}) => {
  if (!open) return null;

  const activeSpec = getProviderContextSpec(activeProvider);
  const packTokens = contextPack?.totalEstimatedTokens ?? 0;
  const totalTokens = Math.max(packTokens, livePromptTokens ?? 0);
  const pct = Math.min(100, (totalTokens / activeSpec.windowTokens) * 100);
  const items = contextPack?.items ?? [];

  const sumByKind = (kinds: string[]) =>
    items
      .filter((i) => i.enabled && kinds.includes(i.kind))
      .reduce((acc, i) => acc + i.estimatedTokens, 0);

  const specTokens = sumByKind([
    'spec',
    'memory',
    'imported-recent',
    'imported-full',
    'research-stages',
    'research-path',
    'research-pitfalls',
    'research-node',
  ]);
  const handoffTokens = sumByKind(['handoff', 'recent-turns']);
  const fileTokens = sumByKind(['file', 'file-slice', 'git-diff']);
  const sessionHistoryTokens = Math.max(0, totalTokens - (specTokens + handoffTokens + fileTokens));

  const providerLabel =
    activeProvider === 'claude-vps'
      ? 'Claude (VPS)'
      : activeProvider === 'codex-local'
        ? 'Codex CLI (Local)'
        : 'Antigravity (agy)';

  return (
    <>
      <div className="fixed inset-0 z-30" onClick={onClose} />
      <div className="prism-popover animate-prism-pop absolute bottom-14 right-0 z-40 w-[396px] overflow-hidden rounded-2xl p-4 text-xs">
        <div className="flex gap-4">
          {/* Left: Physics Glass Shallow-Water Vial */}
          <div className="flex flex-col items-center justify-between border-r border-[var(--border-subtle)] pr-4">
            <div className="flex w-full items-center justify-between font-mono text-[10px] text-[var(--text-muted)]">
              <span>{activeSpec.windowLabel}</span>
              <span className="font-semibold text-[var(--accent)]">{pct.toFixed(1)}%</span>
            </div>
            <div className="my-2">
              <ShallowWaterVial
                fillRatio={Math.max(0.14, pct / 100)}
                isBusy={isBusy}
                windowTokens={activeSpec.windowTokens}
              />
            </div>
            <span className="rounded-full border border-[var(--border-subtle)] px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
              {isBusy ? 'ACTIVE' : 'IDLE'}
            </span>
          </div>

          {/* Right: Telemetry & Breakdown */}
          <div className="min-w-0 flex-1 space-y-3">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-hover)] p-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-[var(--text-secondary)]">当前群聊主回复成员</span>
                <span className="rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-emerald-400">
                  {activeSpec.windowLabel} WINDOW
                </span>
              </div>
              <div className="mt-1 truncate font-mono text-xs font-semibold text-[var(--text-primary)]">
                {providerLabel}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-medium text-[var(--text-secondary)]">深海电离上下文切片</span>
                <span className="font-mono text-[var(--text-primary)]">
                  {(totalTokens / 1000).toFixed(1)}k / {activeSpec.windowLabel}
                </span>
              </div>
              <div className="space-y-1 text-[11px]">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                    <span className="h-2 w-2 rounded-xs bg-[#4285F4]" />
                    Spec &amp; Memory
                  </span>
                  <span className="font-mono text-[var(--text-primary)]">
                    {(specTokens / 1000).toFixed(1)}k
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                    <span className="h-2 w-2 rounded-xs bg-[#9B72CB]" />
                    Handoff &amp; 近期热记忆
                  </span>
                  <span className="font-mono text-[var(--text-primary)]">
                    {(handoffTokens / 1000).toFixed(1)}k
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                    <span className="h-2 w-2 rounded-xs bg-[#5CC6FC]" />
                    挂载文件 &amp; Diff
                  </span>
                  <span className="font-mono text-[var(--text-primary)]">
                    {(fileTokens / 1000).toFixed(1)}k
                  </span>
                </div>
                {sessionHistoryTokens > 0 && (
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                      <span className="h-2 w-2 rounded-xs bg-[#34D399]" />
                      本模型会话历史
                    </span>
                    <span className="font-mono text-[var(--text-primary)]">
                      {(sessionHistoryTokens / 1000).toFixed(1)}k
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="space-y-2 border-t border-[var(--border-subtle)] pt-2.5">
              <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                <span>三家独立窗口占用</span>
                <span className="font-mono">超建议线可轻装 Fresh</span>
              </div>
              {(
                [
                  { id: 'claude-vps', name: 'Claude Pool (VPS)', bar: 'from-[#4285F4] to-[#5CC6FC]' },
                  { id: 'gemini-local', name: 'Antigravity (agy)', bar: 'from-[#9B72CB] to-[#C084FC]' },
                  { id: 'codex-local', name: 'Codex CLI', bar: 'from-[#34A853] to-[#5CC6FC]' },
                ] as Array<{ id: ProviderId; name: string; bar: string }>
              ).map((row) => {
                const st = providerHealth.find((h) => h.provider === row.id);
                const ok = Boolean(st?.available);
                const rowSpec = getProviderContextSpec(row.id);
                const rowCtx = perProviderContextTokens?.[row.id];
                const rowPct = rowCtx ? Math.min(100, Math.round((rowCtx / rowSpec.windowTokens) * 100)) : 0;
                const overSoft = Boolean(rowCtx && (rowCtx >= rowSpec.softFreshTokens || rowPct >= 65));
                return (
                  <div key={row.id} className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                        <Sparkles className="h-3 w-3 text-[var(--accent)]" />
                        {row.name}
                      </span>
                      <span className="inline-flex items-center gap-1.5 font-mono text-[10px]">
                        {rowCtx ? (
                          <span className={overSoft ? 'text-amber-400' : 'text-[var(--text-secondary)]'}>
                            {(rowCtx / 1000).toFixed(1)}k / {rowSpec.windowLabel} ({rowPct}%)
                          </span>
                        ) : null}
                        <span className={ok ? 'text-emerald-400' : 'text-amber-400'}>
                          {ok ? 'READY' : 'OFFLINE'}
                        </span>
                      </span>
                    </div>
                    <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
                      <div
                        className={`h-full rounded-full bg-gradient-to-r ${row.bar}`}
                        style={{
                          width: ok ? `${rowCtx ? Math.max(6, rowPct) : 100}%` : '18%',
                          opacity: ok ? 1 : 0.45,
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenInspector();
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-hover)] py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-active)]"
            >
              <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
              打开完整 Context Inspector 裁剪切片
            </button>
          </div>
        </div>
      </div>
    </>
  );
};
