import React, { useState } from 'react';
import { Check, ChevronDown, Download, Gauge, Loader2, Lock, RefreshCw, RotateCcw, Sparkles, Ticket } from 'lucide-react';
import type {
  ConsumeResetCreditOutcome,
  LocalCliInstallResult,
  LocalCliInstallTarget,
  ProviderHealth,
  ProviderId,
  ProviderQuota,
  QuotaResetCredit,
  ReasoningEffort,
  UserProfile,
} from '@theteam/shared';
import {
  clampEffortForModel,
  EFFORT_META,
  formatEffortRange,
  getGroupedModels,
  getModelSpec,
  getSupportedEfforts,
  PROVIDER_MODELS,
} from '../lib/modelCatalog';

export interface MemberConfig {
  model: string;
  effort?: ReasoningEffort;
}

export const GROUP_MEMBERS: Record<
  ProviderId,
  {
    name: string;
    shortName: string;
    role: string;
    color: string;
    ringColor: string;
    bubbleTint: string;
    bubbleBorder: string;
    defaultLabel: string;
  }
> = {
  'claude-vps': {
    name: 'Claude',
    shortName: 'Claude',
    role: 'VPS · 深度架构与编码',
    color: '#E07A57',
    ringColor: '#E07A57',
    bubbleTint: 'rgba(224, 122, 87, 0.085)',
    bubbleBorder: 'rgba(224, 122, 87, 0.24)',
    defaultLabel: '默认 (CLI Default)',
  },
  'gemini-local': {
    name: 'Gemini / Antigravity',
    shortName: 'Gemini',
    role: '本地 · 全局视野与审阅',
    color: '#9B72CB',
    ringColor: '#9B72CB',
    bubbleTint: 'rgba(155, 114, 203, 0.09)',
    bubbleBorder: 'rgba(155, 114, 203, 0.26)',
    defaultLabel: '默认 (Antigravity)',
  },
  'codex-local': {
    name: 'Codex',
    shortName: 'Codex',
    role: '本地 · 重构与边界验证',
    color: '#38BDF8',
    ringColor: '#38BDF8',
    bubbleTint: 'rgba(56, 189, 248, 0.08)',
    bubbleBorder: 'rgba(56, 189, 248, 0.24)',
    defaultLabel: '默认 (Codex)',
  },
};

export const USER_AVATAR_PRESETS: Array<{ id: string; label: string; gradient: string }> = [
  { id: 'prism-blue', label: '棱镜蓝紫', gradient: 'linear-gradient(135deg, #3186FF 0%, #4F46E5 55%, #7C3AED 100%)' },
  { id: 'aurora-cyan', label: '极光青蓝', gradient: 'linear-gradient(135deg, #06B6D4 0%, #3B82F6 100%)' },
  { id: 'emerald', label: '翡翠森林', gradient: 'linear-gradient(135deg, #10B981 0%, #059669 100%)' },
  { id: 'sunset', label: '落日赤橙', gradient: 'linear-gradient(135deg, #F97316 0%, #E11D48 100%)' },
  { id: 'amber-gold', label: '流光琥珀', gradient: 'linear-gradient(135deg, #F59E0B 0%, #EA580C 100%)' },
  { id: 'obsidian', label: '曜石极简', gradient: 'linear-gradient(135deg, #334155 0%, #0F172A 100%)' },
];

export const AgentAvatar: React.FC<{
  who: ProviderId | 'user';
  size?: number;
  className?: string;
  userProfile?: UserProfile | null;
}> = ({ who, size = 34, className = '', userProfile }) => {
  if (who === 'user') {
    if (userProfile?.avatarDataUrl) {
      return (
        <div
          style={{ width: size, height: size }}
          className={`flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--bg-card)] shadow-[0_2px_10px_rgba(49,134,255,0.28)] ring-1 ring-white/25 ${className}`}
        >
          <img
            src={userProfile.avatarDataUrl}
            alt={userProfile.displayName || 'User'}
            className="h-full w-full object-cover"
          />
        </div>
      );
    }
    const preset =
      USER_AVATAR_PRESETS.find((p) => p.id === userProfile?.avatarPreset) ?? USER_AVATAR_PRESETS[0];
    const badgeText =
      userProfile?.avatarEmoji?.trim() ||
      (userProfile?.displayName?.trim() ? userProfile.displayName.trim().slice(0, 1).toUpperCase() : '');
    return (
      <div
        style={{ width: size, height: size, background: preset.gradient }}
        className={`flex shrink-0 items-center justify-center rounded-full text-white shadow-[0_2px_10px_rgba(49,134,255,0.32)] ring-1 ring-white/20 ${className}`}
      >
        {badgeText ? (
          <span
            style={{ fontSize: Math.max(11, Math.round(size * 0.45)), lineHeight: 1 }}
            className="font-semibold select-none"
          >
            {badgeText}
          </span>
        ) : (
          <svg width={size * 0.56} height={size * 0.56} viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="8.5" r="4" fill="currentColor" opacity="0.95" />
            <path
              d="M4.5 19.5c1.3-3.5 4.2-5 7.5-5s6.2 1.5 7.5 5"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
            />
          </svg>
        )}
      </div>
    );
  }

  if (who === 'claude-vps') {
    return (
      <div
        style={{ width: size, height: size }}
        className={`flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#2B1A15] to-[#4A251A] ring-1 ring-[#E07A57]/45 ${className}`}
      >
        <svg width={size * 0.6} height={size * 0.6} viewBox="0 0 24 24" fill="none">
          <path
            d="M12 2.5v19M2.5 12h19M5.3 5.3l13.4 13.4M18.7 5.3L5.3 18.7"
            stroke="#F29E7E"
            strokeWidth="2.3"
            strokeLinecap="round"
          />
          <circle cx="12" cy="12" r="2.6" fill="#E07A57" />
        </svg>
      </div>
    );
  }

  if (who === 'gemini-local') {
    return (
      <div
        style={{ width: size, height: size }}
        className={`flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#191630] to-[#2E1E4A] ring-1 ring-[#9B72CB]/50 ${className}`}
      >
        <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 24 24" fill="none">
          <path
            d="M12 2.2C13.4 8.2 15.8 10.6 21.8 12C15.8 13.4 13.4 15.8 12 21.8C10.6 15.8 8.2 13.4 2.2 12C8.2 10.6 10.6 8.2 12 2.2Z"
            fill="url(#mh-gem-av)"
          />
          <defs>
            <linearGradient id="mh-gem-av" x1="2" y1="2" x2="22" y2="22">
              <stop stopColor="#5CC6FC" />
              <stop offset="0.55" stopColor="#9B72CB" />
              <stop offset="1" stopColor="#E879F9" />
            </linearGradient>
          </defs>
        </svg>
      </div>
    );
  }

  // codex-local (Iconic OpenAI / GPT blossom knot logo)
  return (
    <div
      style={{ width: size, height: size }}
      className={`flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#0B2220] via-[#0F2F2D] to-[#102A3A] ring-1 ring-[#10A37F]/55 ${className}`}
    >
      <svg width={size * 0.64} height={size * 0.64} viewBox="0 0 24 24" fill="url(#mh-gpt-av)">
        <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
        <defs>
          <linearGradient id="mh-gpt-av" x1="2" y1="2" x2="22" y2="22">
            <stop stopColor="#34D399" />
            <stop offset="0.55" stopColor="#2DD4BF" />
            <stop offset="1" stopColor="#38BDF8" />
          </linearGradient>
        </defs>
      </svg>
    </div>
  );
};

function formatResetEta(unixSec?: number): string {
  if (!unixSec) return '';
  const diffMs = unixSec * 1000 - Date.now();
  if (diffMs <= 0) return '即将重置';
  const mins = Math.round(diffMs / 60000);
  if (mins < 60) return `${mins}m 后重置`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m 后重置`;
}

function formatExpiryDate(unixSec?: number): string {
  if (!unixSec) return '';
  const d = new Date(unixSec * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `有效期至 ${y}/${m}/${day}`;
}

function formatResetCreditTitle(credit?: QuotaResetCredit): string {
  if (!credit?.title) return '全额额度重置卡 (5h + 7d)';
  if (/full reset.*weekly.*5\s*hr/i.test(credit.title)) {
    return '全额重置卡（5h + 7d 周额度）';
  }
  return credit.title;
}

function formatConsumeOutcome(outcome: ConsumeResetCreditOutcome): { tone: 'success' | 'warn'; text: string } {
  switch (outcome) {
    case 'reset':
      return { tone: 'success', text: '已使用重置卡，5h 与 7d 额度已清零恢复！' };
    case 'nothingToReset':
      return { tone: 'warn', text: '当前额度尚未消耗，无需重置（未扣除重置卡）' };
    case 'noCredit':
      return { tone: 'warn', text: '当前账户没有可用的额度重置卡' };
    case 'alreadyRedeemed':
      return { tone: 'warn', text: '该额度重置卡此前已被使用' };
    default:
      return { tone: 'warn', text: `重置结果：${outcome}` };
  }
}

function getQuotaRingColor(pct: number, brandColor: string): string {
  if (pct <= 20) return '#EA4335';
  if (pct <= 45) return '#FBBC04';
  return brandColor;
}

interface HeaderQuotaAvatarBarProps {
  activeProvider: ProviderId;
  providerHealth: ProviderHealth[];
  providerQuotas: Record<ProviderId, ProviderQuota>;
  memberConfigs: Record<ProviderId, MemberConfig>;
  onSelectActiveProvider: (p: ProviderId) => void;
  onUpdateMemberConfig: (p: ProviderId, patch: Partial<MemberConfig>) => void;
  onRefreshQuotas?: (force?: boolean) => Promise<void>;
  onConsumeResetCredit?: (
    provider: ProviderId,
    creditId?: string,
  ) => Promise<{ outcome: ConsumeResetCreditOutcome; quota: ProviderQuota | null }>;
  onInstallOrUpdateCli?: (target: LocalCliInstallTarget) => Promise<LocalCliInstallResult>;
  /** Responsive density controlled by parent header width so pills never clip on narrow/zoomed windows. */
  density?: 'full' | 'tight' | 'icons';
}

const ORDERED_PROVIDERS: ProviderId[] = ['claude-vps', 'gemini-local', 'codex-local'];

/**
 * Top header group-member bar: each AI model displays its avatar encircled by a live
 * remaining-quota progress ring. Clicking any avatar opens its Model Dropdown &
 * model-accurate Reasoning Effort selector.
 */
export const HeaderQuotaAvatarBar: React.FC<HeaderQuotaAvatarBarProps> = ({
  activeProvider,
  providerHealth,
  providerQuotas,
  memberConfigs,
  onSelectActiveProvider,
  onUpdateMemberConfig,
  onRefreshQuotas,
  onConsumeResetCredit,
  onInstallOrUpdateCli,
  density = 'full',
}) => {
  const [openPopover, setOpenPopover] = useState<ProviderId | null>(null);
  const [customMode, setCustomMode] = useState<Partial<Record<ProviderId, boolean>>>({});
  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const [confirmCreditId, setConfirmCreditId] = useState<string | null>(null);
  const [consumingCredit, setConsumingCredit] = useState(false);
  const [creditFeedback, setCreditFeedback] = useState<
    Partial<Record<ProviderId, { tone: 'success' | 'warn' | 'error'; text: string }>>
  >({});
  const [updatingCliTarget, setUpdatingCliTarget] = useState<LocalCliInstallTarget | null>(null);
  const [cliFeedback, setCliFeedback] = useState<
    Partial<Record<ProviderId, { ok: boolean; text: string }>>
  >({});

  const handleInstallOrUpdateCli = async (pid: ProviderId, target: LocalCliInstallTarget) => {
    if (!onInstallOrUpdateCli || updatingCliTarget) return;
    setUpdatingCliTarget(target);
    setCliFeedback((prev) => ({ ...prev, [pid]: undefined }));
    try {
      const res = await onInstallOrUpdateCli(target);
      setCliFeedback((prev) => ({ ...prev, [pid]: { ok: res.ok, text: res.message } }));
    } catch (err) {
      setCliFeedback((prev) => ({
        ...prev,
        [pid]: { ok: false, text: err instanceof Error ? err.message : '安装/更新失败' },
      }));
    } finally {
      setUpdatingCliTarget(null);
    }
  };

  const closePopover = () => {
    setOpenPopover(null);
    setConfirmCreditId(null);
  };

  const handleManualRefresh = async () => {
    if (!onRefreshQuotas || refreshingQuota) return;
    setRefreshingQuota(true);
    try {
      await onRefreshQuotas(true);
    } finally {
      setRefreshingQuota(false);
    }
  };

  const handleConfirmUseCredit = async (pid: ProviderId, creditId?: string) => {
    if (!onConsumeResetCredit || consumingCredit) return;
    setConsumingCredit(true);
    setCreditFeedback((prev) => ({ ...prev, [pid]: undefined }));
    try {
      const res = await onConsumeResetCredit(pid, creditId);
      const formatted = formatConsumeOutcome(res.outcome);
      setCreditFeedback((prev) => ({ ...prev, [pid]: formatted }));
      setConfirmCreditId(null);
    } catch (err) {
      setCreditFeedback((prev) => ({
        ...prev,
        [pid]: {
          tone: 'error',
          text: err instanceof Error ? `使用失败：${err.message}` : '使用重置卡失败',
        },
      }));
    } finally {
      setConsumingCredit(false);
    }
  };

  return (
    <div
      className={`relative flex shrink-0 items-center ${
        density === 'full' ? 'gap-2.5' : 'gap-1.5'
      }`}
    >
      {ORDERED_PROVIDERS.map((pid) => {
        const meta = GROUP_MEMBERS[pid];
        const health = providerHealth.find((h) => h.provider === pid);
        const quota = providerQuotas[pid];
        const cfg = memberConfigs[pid];
        const spec = getModelSpec(pid, cfg.model);
        const supportedEfforts = getSupportedEfforts(pid, cfg.model);
        const activeEffort = clampEffortForModel(pid, cfg.model, cfg.effort);
        const isKnownModel = PROVIDER_MODELS[pid].some((m) => m.id === cfg.model);
        const showCustomInput = Boolean(customMode[pid] || (cfg.model && !isKnownModel));

        const hasLiveQuota = quota?.source === 'live' && typeof quota.remainingPct === 'number';
        const pct = hasLiveQuota ? Math.max(0, Math.min(100, quota.remainingPct!)) : null;
        const ringColor = pct !== null ? getQuotaRingColor(pct, meta.ringColor) : meta.ringColor;
        const availableCredits = (quota?.resetCredits ?? []).filter((c) => c.status === 'available');
        const resetCreditCount =
          typeof quota?.resetCreditsAvailable === 'number'
            ? quota.resetCreditsAvailable
            : availableCredits.length;
        const isSelected = activeProvider === pid;
        const isOpen = openPopover === pid;

        const r = 17;
        const circ = 2 * Math.PI * r;
        const dashOffset = pct !== null ? circ - (circ * pct) / 100 : circ * 0.25;

        return (
          <div key={pid} className="relative">
            <button
              type="button"
              onClick={() => {
                const nextOpen = openPopover === pid ? null : pid;
                setOpenPopover(nextOpen);
                setConfirmCreditId(null);
                if (nextOpen === 'codex-local' && quota?.resetCreditsAvailable === undefined && onRefreshQuotas) {
                  void onRefreshQuotas(false);
                }
              }}
              title={
                pct !== null
                  ? `${meta.name} · 实时剩余额度 ${pct}%${resetCreditCount > 0 ? ` · 含 ${resetCreditCount} 张额度重置卡` : ''} · 点击配置模型与思考强度`
                  : `${meta.name} · 暂未上报额度 · 点击配置模型与思考强度`
              }
              className={`group flex items-center rounded-full border py-0.5 transition-all ${
                density === 'icons'
                  ? 'gap-0 px-0.5'
                  : density === 'tight'
                    ? 'gap-1.5 pl-1 pr-2'
                    : 'gap-2 pl-1 pr-2.5'
              } ${
                isOpen || isSelected
                  ? 'border-[var(--border-strong)] bg-[var(--bg-active)] shadow-[var(--specular-top)]'
                  : 'border-transparent hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              {/* Avatar encircled by Quota Ring */}
              <div className="relative flex h-9 w-9 items-center justify-center">
                <svg className="absolute inset-0 h-9 w-9 -rotate-90" viewBox="0 0 40 40">
                  <circle
                    cx="20"
                    cy="20"
                    r={r}
                    fill="none"
                    stroke="var(--border-strong)"
                    strokeWidth="2.4"
                    opacity="0.55"
                  />
                  <circle
                    cx="20"
                    cy="20"
                    r={r}
                    fill="none"
                    stroke={ringColor}
                    strokeWidth={pct !== null ? '2.5' : '2'}
                    strokeLinecap="round"
                    strokeDasharray={pct !== null ? circ : '4 4'}
                    strokeDashoffset={pct !== null ? dashOffset : 0}
                    opacity={pct !== null ? 1 : 0.45}
                    style={{
                      transition: 'stroke-dashoffset 0.5s cubic-bezier(0.16,1,0.3,1)',
                      filter: pct !== null ? `drop-shadow(0 0 4px ${ringColor}88)` : undefined,
                    }}
                  />
                </svg>
                <AgentAvatar who={pid} size={27} />
                <span
                  className={`absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full border-2 border-[var(--bg-canvas)] ${
                    health?.available ? 'bg-emerald-400' : 'bg-amber-400'
                  }`}
                />
              </div>

              {/* Compact Label + % + Clamped Effort */}
              {density !== 'icons' && (
                <div className="text-left leading-tight">
                  <div className="flex items-center gap-1 text-[11px] font-semibold text-[var(--text-primary)]">
                    <span>{meta.shortName}</span>
                    <span
                      className="font-mono text-[10px]"
                      style={{ color: pct !== null ? ringColor : 'var(--text-muted)' }}
                    >
                      {pct !== null ? `${pct}%` : '--'}
                    </span>
                    {resetCreditCount > 0 && (
                      <span
                        title={`可用额度重置卡 ×${resetCreditCount}`}
                        className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/15 px-1 py-[1px] font-mono text-[9px] font-semibold text-emerald-400 ring-1 ring-emerald-400/30"
                      >
                        <Ticket className="h-2.5 w-2.5" />
                        {resetCreditCount}
                      </span>
                    )}
                  </div>
                  <div
                    className={`truncate font-mono text-[9px] uppercase text-[var(--text-muted)] ${
                      density === 'tight' ? 'max-w-[76px]' : 'max-w-[110px]'
                    }`}
                  >
                    {activeEffort ? EFFORT_META[activeEffort].label : 'FIXED'}
                    {cfg.model ? ` · ${cfg.model}` : ''}
                  </div>
                </div>
              )}
            </button>

            {/* Centered Popover directly underneath this member pill */}
            {isOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={closePopover} />
                <div className="fixed inset-x-3 top-[calc(3.5rem+env(safe-area-inset-top))] z-50 w-auto sm:absolute sm:inset-x-auto sm:left-1/2 sm:top-12 sm:w-[364px] sm:-translate-x-1/2">
                  <div className="prism-popover animate-prism-pop relative rounded-2xl p-4 text-xs">
                    {/* Top center pointer caret aligned to clicked member pill */}
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute -top-[6px] left-1/2 hidden h-3 w-3 -translate-x-1/2 rotate-45 border-l border-t border-[var(--border-strong)] bg-[var(--bg-popover)] sm:block"
                    />
                    {/* Member Header */}
                    <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-3">
                      <div className="flex items-center gap-2.5">
                        <AgentAvatar who={pid} size={36} />
                        <div>
                          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                            <span>{meta.name}</span>
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                health?.available ? 'bg-emerald-400' : 'bg-amber-400'
                              }`}
                            />
                          </div>
                          <div className="text-[10px] text-[var(--text-muted)]">
                            {health?.detail || meta.role}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectActiveProvider(pid);
                          closePopover();
                        }}
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-semibold transition ${
                          isSelected
                            ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                            : 'border border-[var(--border-strong)] bg-[var(--bg-hover)] text-[var(--text-primary)] hover:border-[var(--accent)]'
                        }`}
                      >
                        {isSelected && <Check className="h-3 w-3" />}
                        {isSelected ? '当前对话中' : '@他发言'}
                      </button>
                    </div>

                    {/* 1-Click Local CLI Install / Update for Gemini (agy) & Codex */}
                    {onInstallOrUpdateCli && (pid === 'gemini-local' || pid === 'codex-local') && (() => {
                      const cliTarget: LocalCliInstallTarget = pid === 'gemini-local' ? 'agy' : 'codex';
                      const isMissing = !health?.available;
                      const busy = updatingCliTarget === cliTarget;
                      const fb = cliFeedback[pid];
                      return (
                        <div
                          className={`mt-2.5 rounded-xl border px-3 py-2 ${
                            isMissing
                              ? 'border-amber-400/45 bg-amber-500/12'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-hover)]/60'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className={`text-[10.5px] leading-snug ${
                                isMissing ? 'text-amber-200' : 'text-[var(--text-muted)]'
                              }`}
                            >
                              {isMissing
                                ? pid === 'gemini-local'
                                  ? '缺少 agy 命令行工具（桌面版不含 CLI）'
                                  : '未检测到本地 Codex CLI'
                                : pid === 'codex-local'
                                  ? '模型报错时建议升级至最新 Codex CLI'
                                  : '保持 Antigravity CLI (agy) 最新'}
                            </span>
                            <button
                              type="button"
                              disabled={Boolean(updatingCliTarget)}
                              onClick={() => void handleInstallOrUpdateCli(pid, cliTarget)}
                              className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[10.5px] font-medium transition disabled:opacity-50 ${
                                isMissing
                                  ? 'bg-amber-500 text-black hover:bg-amber-400'
                                  : 'border border-[var(--border-strong)] bg-[var(--bg-card)] text-[var(--text-primary)] hover:border-[var(--accent)]'
                              }`}
                            >
                              {busy ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Download className="h-3 w-3" />
                              )}
                              <span>
                                {busy
                                  ? isMissing
                                    ? '安装中...'
                                    : '更新中...'
                                  : isMissing
                                    ? `一键安装 ${cliTarget}`
                                    : `更新 ${cliTarget}`}
                              </span>
                            </button>
                          </div>
                          {fb && (
                            <div
                              className={`mt-1.5 text-[10px] leading-relaxed ${
                                fb.ok ? 'text-emerald-400' : 'text-rose-300'
                              }`}
                            >
                              {fb.text}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {/* Quota Details */}
                    <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-hover)] p-3">
                      <div className="mb-1.5 flex items-center justify-between text-[11px]">
                        <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
                          <Gauge className="h-3.5 w-3.5" style={{ color: ringColor }} />
                          剩余额度
                        </span>
                        <div className="flex items-center gap-1.5">
                          <span
                            className="font-mono text-[11px] font-semibold"
                            style={{ color: pct !== null ? ringColor : 'var(--text-muted)' }}
                          >
                            {pct !== null ? `${pct}% · LIVE` : '暂未上报'}
                          </span>
                          {onRefreshQuotas && (
                            <button
                              type="button"
                              onClick={() => void handleManualRefresh()}
                              disabled={refreshingQuota}
                              title="重测连接状态并刷新实时额度与重置卡"
                              className="rounded-md p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] disabled:opacity-50"
                            >
                              <RefreshCw className={`h-3 w-3 ${refreshingQuota ? 'animate-spin' : ''}`} />
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-canvas)]">
                        <div
                          className="h-full rounded-full transition-all duration-500"
                          style={{
                            width: `${pct ?? 0}%`,
                            background: ringColor,
                            opacity: pct !== null ? 1 : 0.25,
                          }}
                        />
                      </div>
                      {quota?.fiveHourRemainingPct !== undefined && (
                        <div className="mt-2 flex items-center justify-between font-mono text-[10px] text-[var(--text-muted)]">
                          <span>5h 窗口剩余 {quota.fiveHourRemainingPct}%</span>
                          <span>{formatResetEta(quota.fiveHourResetsAt)}</span>
                        </div>
                      )}
                      {quota?.sevenDayRemainingPct !== undefined && (
                        <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-[var(--text-muted)]">
                          <span>7d 周额度剩余 {quota.sevenDayRemainingPct}%</span>
                          <span>{formatResetEta(quota.sevenDayResetsAt)}</span>
                        </div>
                      )}
                      {pct === null && (
                        <div className="mt-1.5 text-[10px] text-[var(--text-muted)]">
                          {pid === 'claude-vps'
                            ? '向 @Claude 发送任意一轮对话后，将自动同步 5h / 7d 真实余量'
                            : pid === 'codex-local'
                              ? '将自动同步 Codex 实时 5h / 7d 配额与额度重置卡'
                              : 'Antigravity CLI 当前未开放配额查询接口（不影响正常使用）'}
                        </div>
                      )}

                      {/* Reset Credit Cards Section (live for Codex, extensible for other providers) */}
                      {(pid === 'codex-local' || resetCreditCount > 0) && (
                        <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2.5">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
                              <Ticket className="h-3.5 w-3.5 text-emerald-400" />
                              额度重置卡
                            </span>
                            <span
                              className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                                resetCreditCount > 0
                                  ? 'bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-400/25'
                                  : 'bg-[var(--bg-canvas)] text-[var(--text-muted)]'
                              }`}
                            >
                              {quota?.resetCreditsAvailable === undefined && availableCredits.length === 0
                                ? '读取中...'
                                : resetCreditCount > 0
                                  ? `可用 ×${resetCreditCount}`
                                  : '暂无可用'}
                            </span>
                          </div>

                          {resetCreditCount > 0 && (() => {
                            const activeCards: QuotaResetCredit[] =
                              availableCredits.length > 0
                                ? availableCredits
                                : [
                                    {
                                      id: '__auto__',
                                      resetType: 'codexRateLimits',
                                      status: 'available',
                                      title: 'Full reset (Weekly + 5 hr)',
                                    },
                                  ];
                            return (
                              <div className="mt-2 space-y-1.5">
                                {activeCards.map((card) => {
                                  const isConfirming = confirmCreditId === card.id;
                                  const expiryText = formatExpiryDate(card.expiresAt);
                                  return (
                                    <div
                                      key={card.id}
                                      className="rounded-lg border border-emerald-400/25 bg-emerald-500/[0.06] px-2.5 py-2"
                                    >
                                      <div className="flex items-center justify-between gap-2">
                                        <div className="min-w-0">
                                          <div className="truncate text-[11px] font-semibold text-[var(--text-primary)]">
                                            {formatResetCreditTitle(card)}
                                          </div>
                                          {expiryText && (
                                            <div className="mt-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                                              {expiryText}
                                            </div>
                                          )}
                                        </div>
                                        {onConsumeResetCredit && !isConfirming && (
                                          <button
                                            type="button"
                                            onClick={() => setConfirmCreditId(card.id)}
                                            disabled={consumingCredit}
                                            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500/20 px-2.5 py-1 text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-400/35 transition hover:bg-emerald-500/30 disabled:opacity-50"
                                          >
                                            <RotateCcw className="h-3 w-3" />
                                            使用重置卡
                                          </button>
                                        )}
                                      </div>

                                      {isConfirming && (
                                        <div className="mt-2 flex items-center justify-between gap-2 border-t border-emerald-400/20 pt-2">
                                          <span className="text-[10px] text-amber-300">
                                            确认立即消耗 1 张卡重置额度？
                                          </span>
                                          <div className="flex shrink-0 items-center gap-1">
                                            <button
                                              type="button"
                                              onClick={() => setConfirmCreditId(null)}
                                              disabled={consumingCredit}
                                              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                            >
                                              取消
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() =>
                                                void handleConfirmUseCredit(
                                                  pid,
                                                  card.id === '__auto__' ? undefined : card.id,
                                                )
                                              }
                                              disabled={consumingCredit}
                                              className="inline-flex items-center gap-1 rounded-md bg-emerald-500 px-2 py-0.5 text-[10px] font-semibold text-[#04130D] transition hover:bg-emerald-400 disabled:opacity-60"
                                            >
                                              {consumingCredit && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                                              确认使用
                                            </button>
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            );
                          })()}

                          {creditFeedback[pid] && (
                            <div
                              className={`mt-2 rounded-lg px-2.5 py-1.5 text-[10.5px] ${
                                creditFeedback[pid]!.tone === 'success'
                                  ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/30'
                                  : creditFeedback[pid]!.tone === 'error'
                                    ? 'bg-rose-500/15 text-rose-300 ring-1 ring-rose-400/30'
                                    : 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/30'
                              }`}
                            >
                              {creditFeedback[pid]!.text}
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                  {/* Full Model Dropdown */}
                  <div className="mt-3 space-y-2">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
                        <span>选择模型（共 {PROVIDER_MODELS[pid].length - 1} 个）</span>
                        <span className="rounded-full bg-[var(--bg-hover)] px-1.5 py-0.2 text-[9.5px] font-normal text-[var(--text-muted)]">
                          仅当前对话
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setCustomMode((prev) => ({ ...prev, [pid]: !showCustomInput }))}
                        className="font-mono text-[10px] text-[var(--accent)] hover:underline"
                      >
                        {showCustomInput ? '返回列表' : '自定义 ID'}
                      </button>
                    </div>

                    <div className="relative">
                      <select
                        value={isKnownModel ? cfg.model : '__custom__'}
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val === '__custom__') {
                            setCustomMode((prev) => ({ ...prev, [pid]: true }));
                            return;
                          }
                          setCustomMode((prev) => ({ ...prev, [pid]: false }));
                          onUpdateMemberConfig(pid, {
                            model: val,
                            effort: clampEffortForModel(pid, val, cfg.effort),
                          });
                        }}
                        className="w-full appearance-none rounded-xl border border-[var(--border-strong)] bg-[var(--bg-input)] py-2 pl-3 pr-8 text-xs font-medium text-[var(--text-primary)] outline-none transition focus:border-[var(--accent)]"
                      >
                        {getGroupedModels(pid).map(({ group, items }) => (
                          <optgroup key={group} label={group}>
                            {items.map((m) => (
                              <option key={m.id || '__default__'} value={m.id}>
                                {m.label} · {formatEffortRange(m.efforts)}
                              </option>
                            ))}
                          </optgroup>
                        ))}
                        <option value="__custom__">自定义模型 ID...</option>
                      </select>
                      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                    </div>

                    {showCustomInput && (
                      <input
                        value={cfg.model}
                        onChange={(e) => {
                          const val = e.target.value;
                          onUpdateMemberConfig(pid, {
                            model: val,
                            effort: clampEffortForModel(pid, val, cfg.effort),
                          });
                        }}
                        placeholder="输入任意自定义模型 ID（留空用 CLI 默认）"
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    )}
                  </div>

                  {/* Per-Model Accurate Reasoning Effort Selector */}
                  <div className="mt-3.5 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="inline-flex items-center gap-1 font-medium text-[var(--text-secondary)]">
                        <Sparkles className="h-3.5 w-3.5 text-[#C084FC]" />
                        思考强度（该模型支持 {formatEffortRange(supportedEfforts)}）
                      </span>
                      <span className="font-mono text-[11px] font-semibold uppercase text-[#C084FC]">
                        {activeEffort ? EFFORT_META[activeEffort].label : '固定'}
                      </span>
                    </div>

                    {supportedEfforts.length === 0 ? (
                      <div className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                        <Lock className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        <span>{spec.label} 使用模型内置固定推理强度，无需手动调档</span>
                      </div>
                    ) : supportedEfforts.length === 1 ? (
                      <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                        <span className="inline-flex items-center gap-1.5">
                          <Lock className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          该模型仅支持单一思考档位
                        </span>
                        <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)]">
                          {EFFORT_META[supportedEfforts[0]].label}
                        </span>
                      </div>
                    ) : (
                      <>
                        <div className="prism-star-track relative flex h-8 items-center justify-between gap-0.5 rounded-full p-1">
                          <span className="pointer-events-none absolute left-8 top-1.5 h-0.5 w-0.5 rounded-full bg-white/80" />
                          <span className="pointer-events-none absolute right-14 bottom-1.5 h-1 w-1 rounded-full bg-white/75" />
                          {supportedEfforts.map((eff) => {
                            const lv = EFFORT_META[eff];
                            const active = activeEffort === eff;
                            return (
                              <button
                                key={eff}
                                type="button"
                                onClick={() => onUpdateMemberConfig(pid, { effort: eff })}
                                title={lv.desc}
                                className={`relative z-10 flex-1 rounded-full py-1 font-mono text-[10px] font-semibold transition-all ${
                                  active
                                    ? 'bg-white text-[#0F172A] shadow-[0_0_12px_rgba(255,255,255,0.85)]'
                                    : 'text-white/80 hover:text-white'
                                }`}
                              >
                                {lv.label}
                              </button>
                            );
                          })}
                        </div>
                        <p className="text-[10px] text-[var(--text-muted)]">
                          {activeEffort ? EFFORT_META[activeEffort].desc : spec.note}
                        </p>
                      </>
                    )}
                  </div>
                  </div>
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
};
