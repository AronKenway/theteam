import React from 'react';
import { ChevronDown, Lock, Shield, ShieldAlert, ShieldCheck, Sparkles } from 'lucide-react';
import type { PermissionTier, ProviderHealth, ProviderId, ReasoningEffort } from '@theteam/shared';
import {
  clampEffortForModel,
  EFFORT_META,
  formatEffortRange,
  getGroupedModels,
  getSupportedEfforts,
  PROVIDER_MODELS,
} from '../lib/modelCatalog';

interface ModelPickerPopoverProps {
  open: boolean;
  onClose: () => void;
  provider: ProviderId;
  modelOverride: string;
  effort?: ReasoningEffort;
  permission: PermissionTier;
  providerHealth: ProviderHealth[];
  onSelectProvider: (p: ProviderId) => void;
  onChangeModelOverride: (m: string) => void;
  onChangeEffort: (e?: ReasoningEffort) => void;
  onChangePermission: (perm: PermissionTier) => void;
}

const PERIODIC_ELEMENTS: Array<{
  id: ProviderId;
  symbol: string;
  atomicNo: string;
  name: string;
  sub: string;
  accent: string;
}> = [
  {
    id: 'claude-vps',
    symbol: 'Cl',
    atomicNo: '01',
    name: 'Claude · VPS',
    sub: 'Opus / Sonnet / Fable',
    accent: '#E07A57',
  },
  {
    id: 'gemini-local',
    symbol: 'Ag',
    atomicNo: '02',
    name: 'Antigravity',
    sub: 'Gemini 4 / 3.8 / Orch',
    accent: '#9B72CB',
  },
  {
    id: 'codex-local',
    symbol: 'Cx',
    atomicNo: '03',
    name: 'Codex · 本地',
    sub: 'GPT-6.2 / 6.1 / 6 / 5.6',
    accent: '#5CC6FC',
  },
];

const PERM_STEPS: Array<{
  tier: PermissionTier;
  label: string;
  short: string;
  desc: string;
  icon: React.ReactNode;
}> = [
  {
    tier: 'read-only',
    label: 'Plan 只读',
    short: 'PLAN',
    desc: '禁止修改文件与执行写命令，支持多模型并发分析',
    icon: <ShieldCheck className="h-3.5 w-3.5" />,
  },
  {
    tier: 'guided',
    label: 'Guided 分级',
    short: 'GUIDED',
    desc: '自动读写工作区文件，高危/变更 Shell 命令弹窗确认',
    icon: <Shield className="h-3.5 w-3.5" />,
  },
  {
    tier: 'full-auto',
    label: 'Auto 全自动',
    short: 'AUTO',
    desc: '项目目录硬沙箱内自动放行全部工具，专注心流',
    icon: <ShieldAlert className="h-3.5 w-3.5" />,
  },
];

/**
 * Obsidian Prism 2D Flat Periodic Model Picker + Per-Model Dropdown + Effort & Permission Sliders.
 */
export const ModelPickerPopover: React.FC<ModelPickerPopoverProps> = ({
  open,
  onClose,
  provider,
  modelOverride,
  effort,
  permission,
  providerHealth,
  onSelectProvider,
  onChangeModelOverride,
  onChangeEffort,
  onChangePermission,
}) => {
  if (!open) return null;

  const activeEl = PERIODIC_ELEMENTS.find((e) => e.id === provider) ?? PERIODIC_ELEMENTS[0];
  const permIndex = PERM_STEPS.findIndex((s) => s.tier === permission);
  const supportedEfforts = getSupportedEfforts(provider, modelOverride);
  const activeEffort = clampEffortForModel(provider, modelOverride, effort);
  const isKnownModel = PROVIDER_MODELS[provider].some((m) => m.id === modelOverride);

  return (
    <>
      <div className="fixed inset-0 z-30" onClick={onClose} />
      <div className="prism-popover animate-prism-pop absolute bottom-14 left-0 z-40 w-[410px] overflow-hidden rounded-2xl p-4 text-xs">
        {/* Header */}
        <div className="mb-3 flex items-center justify-between">
          <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
            2D 周期表模型引擎
          </span>
          <span className="font-mono text-[10px] text-[var(--text-muted)]">3 CLI ADAPTERS</span>
        </div>

        {/* 2D Periodic Tiles */}
        <div className="grid grid-cols-3 gap-2">
          {PERIODIC_ELEMENTS.map((el) => {
            const active = el.id === provider;
            const avail = providerHealth.find((h) => h.provider === el.id)?.available;
            return (
              <button
                key={el.id}
                type="button"
                onClick={() => onSelectProvider(el.id)}
                className={`group relative flex flex-col rounded-xl border p-2.5 text-left transition-all ${
                  active
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] shadow-[0_0_20px_-6px_rgba(92,198,252,0.5)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-hover)] hover:border-[var(--border-strong)]'
                }`}
              >
                <div className="flex w-full items-center justify-between font-mono text-[9px] text-[var(--text-muted)]">
                  <span>{el.atomicNo}</span>
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${avail ? 'bg-emerald-400 shadow-[0_0_6px_#34d399]' : 'bg-amber-400'}`}
                  />
                </div>
                <div
                  className="mt-1 font-mono text-xl font-bold tracking-tight"
                  style={{ color: active ? el.accent : 'var(--text-primary)' }}
                >
                  {el.symbol}
                </div>
                <div className="mt-1 truncate text-[11px] font-semibold text-[var(--text-primary)]">
                  {el.name}
                </div>
                <div className="truncate text-[9px] text-[var(--text-muted)]">{el.sub}</div>
              </button>
            );
          })}
        </div>

        {/* Full Model Dropdown */}
        <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-hover)] p-2.5">
          <div className="mb-1.5 flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
            <span>全部可用模型</span>
            <span className="font-mono text-[var(--text-muted)]">{activeEl.name}</span>
          </div>
          <div className="relative">
            <select
              value={isKnownModel ? modelOverride : '__custom__'}
              onChange={(e) => {
                const val = e.target.value;
                if (val === '__custom__') return;
                onChangeModelOverride(val);
              }}
              className="w-full appearance-none rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] py-1.5 pl-2.5 pr-8 text-[11px] font-medium text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            >
              {getGroupedModels(provider).map(({ group, items }) => (
                <optgroup key={group} label={group}>
                  {items.map((m) => (
                    <option key={m.id || '__default__'} value={m.id}>
                      {m.label} · {formatEffortRange(m.efforts)}
                    </option>
                  ))}
                </optgroup>
              ))}
              {!isKnownModel && modelOverride && (
                <option value="__custom__">自定义: {modelOverride}</option>
              )}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          </div>

          {/* Model-Specific Effort Selector */}
          <div className="mt-2.5">
            <div className="mb-1 flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
              <span>该模型思考强度</span>
              <span className="font-mono text-[#C084FC]">
                {activeEffort ? EFFORT_META[activeEffort].label : '固定档位'}
              </span>
            </div>
            {supportedEfforts.length <= 1 ? (
              <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 px-2.5 py-1.5 text-[10px] text-[var(--text-muted)]">
                <Lock className="h-3 w-3" />
                <span>
                  {supportedEfforts.length === 0
                    ? '内置固定思考强度'
                    : `仅支持 ${EFFORT_META[supportedEfforts[0]].label}`}
                </span>
              </div>
            ) : (
              <div className="flex gap-1">
                {supportedEfforts.map((eff) => {
                  const selected = activeEffort === eff;
                  return (
                    <button
                      key={eff}
                      type="button"
                      onClick={() => onChangeEffort(eff)}
                      className={`flex-1 rounded-md border py-1 font-mono text-[10px] font-semibold transition ${
                        selected
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {EFFORT_META[eff].label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Obsidian Prism Starfield Permission / Autonomy Slider */}
        <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-hover)] p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] font-medium text-[var(--text-secondary)]">权限与自主等级</span>
            <span className="font-mono text-[11px] font-semibold text-[#C084FC]">
              {PERM_STEPS[permIndex]?.label}
            </span>
          </div>

          <div className="prism-star-track relative flex h-8 items-center justify-between rounded-full p-1">
            <span className="pointer-events-none absolute left-10 top-1.5 h-1 w-1 rounded-full bg-white/80" />
            <span className="pointer-events-none absolute left-28 bottom-1.5 h-0.5 w-0.5 rounded-full bg-white/70" />
            <span className="pointer-events-none absolute right-24 top-2 h-1 w-1 rounded-full bg-white/75" />

            {PERM_STEPS.map((step) => {
              const active = step.tier === permission;
              return (
                <button
                  key={step.tier}
                  type="button"
                  onClick={() => onChangePermission(step.tier)}
                  className={`relative z-10 flex flex-1 items-center justify-center gap-1 rounded-full py-1 font-mono text-[10px] font-semibold transition-all ${
                    active
                      ? 'bg-white text-[#0F172A] shadow-[0_0_12px_rgba(255,255,255,0.85)]'
                      : 'text-white/80 hover:text-white'
                  }`}
                >
                  {step.icon}
                  <span>{step.short}</span>
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-[10px] leading-relaxed text-[var(--text-muted)]">
            {PERM_STEPS[permIndex]?.desc}
          </p>
        </div>
      </div>
    </>
  );
};
