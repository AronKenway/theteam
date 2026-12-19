import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Compass,
  GitBranch,
  Loader2,
  RefreshCw,
  Sparkles,
  Wand2,
  X,
  Zap,
} from 'lucide-react';
import type {
  ProviderId,
  ResearchGraph,
  ResearchNodeStatus,
  ResearchOrganizeMode,
  ResearchOrganizeProposal,
} from '@theteam/shared';
import { daemonApi } from '../lib/api';

interface ResearchOrganizeModalProps {
  open: boolean;
  workspaceId: string;
  workspaceName: string;
  graph: ResearchGraph;
  initialMode?: ResearchOrganizeMode;
  activeTaskId?: string | null;
  autoRunOnOpen?: boolean;
  onClose: () => void;
  onApplied: (graph: ResearchGraph) => Promise<void> | void;
}

interface ModelOption {
  id: string;
  label: string;
  provider: ProviderId;
  model?: string;
}

const MODEL_OPTIONS: ModelOption[] = [
  { id: 'gemini-helium', label: 'Gemini Helium（默认 · 新一代轻快省额度）', provider: 'gemini-local', model: 'gemini-helium' },
  { id: 'gemini-hydrogen', label: 'Gemini 4 Hydrogen（本地 · 轻量旧版）', provider: 'gemini-local', model: 'gemini-4-hydrogen' },
  { id: 'gemini-neon', label: 'Gemini 4 Neon（本地 · 均衡梳理）', provider: 'gemini-local', model: 'gemini-4-neon' },
  { id: 'gemini-carbon', label: 'Gemini 4 Carbon（本地 · 深度架构）', provider: 'gemini-local', model: 'gemini-4-carbon' },
  { id: 'claude-haiku', label: 'Claude Haiku（VPS · 轻量快速）', provider: 'claude-vps', model: 'haiku' },
  { id: 'claude-sonnet', label: 'Claude Sonnet（VPS · 深度精排）', provider: 'claude-vps', model: 'sonnet' },
  { id: 'codex-local', label: 'Codex（本地）', provider: 'codex-local' },
];

const STATUS_LABEL: Record<ResearchNodeStatus, string> = {
  exploring: '探索中',
  active: '主推进',
  verified: '已验证',
  rejected: '已淘汰',
};

const STORAGE_KEY = 'theteam_research_org_model_v2';

export const ResearchOrganizeModal: React.FC<ResearchOrganizeModalProps> = ({
  open,
  workspaceId,
  workspaceName,
  graph,
  initialMode,
  activeTaskId,
  autoRunOnOpen = false,
  onClose,
  onApplied,
}) => {
  const hasNodes = graph.nodes.length > 0;

  const getDefaultMode = (): ResearchOrganizeMode => {
    if (initialMode) {
      if (initialMode === 'simplify' && !hasNodes) return 'auto';
      return initialMode;
    }
    return hasNodes ? 'simplify' : 'auto';
  };

  const [mode, setMode] = useState<ResearchOrganizeMode>(getDefaultMode);
  const [modelOptionId, setModelOptionId] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved && MODEL_OPTIONS.some((m) => m.id === saved)) return saved;
    } catch {
      // ignore
    }
    return 'gemini-helium';
  });
  const [userHint, setUserHint] = useState('');
  const [proposing, setProposing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proposal, setProposal] = useState<ResearchOrganizeProposal | null>(null);
  const [applyStages, setApplyStages] = useState(true);
  const [selectedRefKeys, setSelectedRefKeys] = useState<Set<string>>(() => new Set());

  const wasOpenRef = useRef(false);

  const selectedModel = useMemo(
    () => MODEL_OPTIONS.find((m) => m.id === modelOptionId) ?? MODEL_OPTIONS[0],
    [modelOptionId],
  );

  const runPropose = useCallback(
    async (overrideMode?: ResearchOrganizeMode, overrideHint?: string) => {
      const targetMode = overrideMode ?? mode;
      const targetHint = overrideHint !== undefined ? overrideHint : userHint;
      setProposing(true);
      setError(null);
      try {
        const res = await daemonApi.proposeResearchOrganization(workspaceId, {
          mode: targetMode,
          taskId: targetMode === 'incremental' ? activeTaskId || undefined : undefined,
          provider: selectedModel.provider,
          model: selectedModel.model,
          userHint: targetHint.trim() || undefined,
        });
        setProposal(res.proposal);
        setSelectedRefKeys(new Set(res.proposal.nodes.map((n) => n.refKey)));
        const hasStageDelta = res.proposal.stages.some((s) => s.action !== 'keep');
        setApplyStages(targetMode === 'auto' ? true : hasStageDelta);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setProposing(false);
      }
    },
    [workspaceId, mode, activeTaskId, selectedModel, userHint],
  );

  const runProposeRef = useRef(runPropose);
  runProposeRef.current = runPropose;

  // Reset modal state ONLY when transitioning from closed -> open (never on mode/input edits!)
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;

    const nextMode: ResearchOrganizeMode = initialMode
      ? initialMode === 'simplify' && !hasNodes
        ? 'auto'
        : initialMode
      : hasNodes
        ? 'simplify'
        : 'auto';
    setMode(nextMode);
    setProposal(null);
    setError(null);
    setUserHint('');
    if (autoRunOnOpen) {
      void runProposeRef.current(nextMode, '');
    }
  }, [open, initialMode, hasNodes, autoRunOnOpen]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !proposing && !applying) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, proposing, applying, onClose]);

  if (!open) return null;

  const toggleRefKey = (refKey: string) => {
    setSelectedRefKeys((prev) => {
      const next = new Set(prev);
      if (next.has(refKey)) next.delete(refKey);
      else next.add(refKey);
      return next;
    });
  };

  const handleApply = async () => {
    if (!proposal || applying) return;
    const filteredNodes = proposal.nodes.filter((n) => selectedRefKeys.has(n.refKey));
    const hasStageChanges = applyStages && proposal.stages.some((s) => s.action !== 'keep');
    if (filteredNodes.length === 0 && !hasStageChanges) {
      onClose();
      return;
    }
    setApplying(true);
    setError(null);
    try {
      const filteredProposal: ResearchOrganizeProposal = {
        ...proposal,
        nodes: filteredNodes,
      };
      const res = await daemonApi.applyResearchOrganization(workspaceId, filteredProposal, {
        applyStages,
      });
      await onApplied(res.graph);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  const stageChangesCount = proposal ? proposal.stages.filter((s) => s.action !== 'keep').length : 0;
  const selectedCount = proposal ? proposal.nodes.filter((n) => selectedRefKeys.has(n.refKey)).length : 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-sm sm:p-5"
      onClick={() => {
        if (!proposing && !applying) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="AI 智能梳理研究脉络"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90dvh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-sidebar)] text-[var(--text-primary)] shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[#9B72CB]/40 bg-[#9B72CB]/15">
              <Sparkles className="h-4 w-4 text-[#C084FC]" />
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold">AI 智能梳理研究脉络 · {workspaceName}</h2>
              <p className="truncate text-[11px] text-[var(--text-muted)]">
                先预览对比、再确认应用；完整保留已有节点与详细卡片
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={proposing || applying}
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* 3 Mode Selector Cards */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <button
              type="button"
              disabled={!hasNodes || proposing}
              onClick={() => {
                setMode('simplify');
                setProposal(null);
              }}
              className={`rounded-xl border p-3 text-left transition disabled:cursor-not-allowed disabled:opacity-40 ${
                mode === 'simplify'
                  ? 'border-[#9B72CB]/65 bg-[#9B72CB]/16 shadow-sm'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/60 hover:border-[var(--border-strong)]'
              }`}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <Wand2 className="h-3.5 w-3.5 text-[#C084FC]" />
                <span>提炼与优化</span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                将冗长节点名提炼为简洁直观的短标题，并补齐一句话核心摘要，原有细节全保留。
              </p>
            </button>

            <button
              type="button"
              disabled={proposing}
              onClick={() => {
                setMode('auto');
                setProposal(null);
              }}
              className={`rounded-xl border p-3 text-left transition disabled:opacity-40 ${
                mode === 'auto'
                  ? 'border-sky-400/65 bg-sky-500/14 shadow-sm'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/60 hover:border-[var(--border-strong)]'
              }`}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <Compass className="h-3.5 w-3.5 text-sky-400" />
                <span>重构阶段与脉络</span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                自动分析项目对话与文档，动态划分贴合本项目的 3～6 个自然阶段并梳理完整脉络。
              </p>
            </button>

            <button
              type="button"
              disabled={proposing}
              onClick={() => {
                setMode('incremental');
                setProposal(null);
              }}
              className={`rounded-xl border p-3 text-left transition disabled:opacity-40 ${
                mode === 'incremental'
                  ? 'border-emerald-400/65 bg-emerald-500/14 shadow-sm'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/60 hover:border-[var(--border-strong)]'
              }`}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <Zap className="h-3.5 w-3.5 text-emerald-400" />
                <span>同步最新进展</span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                结合最新的 Spec / Memory 与近期对话，增量更新已有节点进度或补充新分支。
              </p>
            </button>
          </div>

          {/* Model + Optional Hint Row */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
            <label className="sm:col-span-5">
              <span className="mb-1 block text-[11px] text-[var(--text-muted)]">梳理模型</span>
              <select
                value={modelOptionId}
                disabled={proposing}
                onChange={(e) => {
                  setModelOptionId(e.target.value);
                  try {
                    localStorage.setItem(STORAGE_KEY, e.target.value);
                  } catch {
                    // ignore
                  }
                }}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              >
                {MODEL_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="sm:col-span-7">
              <span className="mb-1 block text-[11px] text-[var(--text-muted)]">补充偏好（可选）</span>
              <input
                value={userHint}
                disabled={proposing}
                onChange={(e) => setUserHint(e.target.value)}
                placeholder="例如：阶段按「现象分析 / 窗口设计 / 算法验证 / 论文成稿」来分"
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
              />
            </label>
          </div>

          {/* Error Banner */}
          {error && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
              {error}
            </div>
          )}

          {/* Loading State */}
          {proposing && (
            <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/50 py-12 text-center">
              <Loader2 className="h-6 w-6 animate-spin text-[#C084FC]" />
              <div className="text-xs font-medium text-[var(--text-primary)]">
                正在调用 {selectedModel.label.split('（')[0]} 分析项目脉络与提炼摘要…
              </div>
              <p className="text-[11px] text-[var(--text-muted)]">
                静默只读分析，不影响任何活跃对话与 Prompt 缓存，约需 8～20 秒
              </p>
            </div>
          )}

          {/* Proposal Preview Diff */}
          {!proposing && proposal && (
            <div className="space-y-4">
              {proposal.rationale && (
                <div className="rounded-xl border border-[#9B72CB]/30 bg-[#9B72CB]/10 px-3.5 py-2.5 text-xs leading-relaxed text-[#E9D5FF]">
                  <span className="mr-1.5 font-semibold text-[#C084FC]">梳理思路：</span>
                  {proposal.rationale}
                </div>
              )}

              {/* Proposed Stages Preview */}
              {proposal.stages.length > 0 && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 p-3.5">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      阶段规划（共 {proposal.stages.filter((s) => s.action !== 'remove').length} 个阶段
                      {stageChangesCount > 0 ? ` · ${stageChangesCount} 处调整` : ' · 保持不变'}）
                    </span>
                    {stageChangesCount > 0 && (
                      <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                        <input
                          type="checkbox"
                          checked={applyStages}
                          onChange={(e) => setApplyStages(e.target.checked)}
                          className="accent-[var(--accent)]"
                        />
                        <span>应用阶段调整</span>
                      </label>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {proposal.stages.map((st, idx) => {
                      const badge =
                        st.action === 'create'
                          ? 'border-emerald-400/40 bg-emerald-500/12 text-emerald-300'
                          : st.action === 'rename'
                            ? 'border-amber-400/40 bg-amber-500/12 text-amber-200'
                            : st.action === 'remove'
                              ? 'border-rose-400/40 bg-rose-500/10 text-rose-300 line-through'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-hover)] text-[var(--text-secondary)]';
                      return (
                        <span
                          key={`${st.id ?? st.title}-${idx}`}
                          className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] ${badge} ${
                            !applyStages && st.action !== 'keep' ? 'opacity-45' : ''
                          }`}
                        >
                          {st.action === 'rename' && st.previousTitle && (
                            <>
                              <span className="line-through opacity-65">{st.previousTitle}</span>
                              <ArrowRight className="h-3 w-3 shrink-0" />
                            </>
                          )}
                          <span className="font-medium">{st.title}</span>
                          {st.action === 'create' && <span className="text-[9px] opacity-80">新增</span>}
                          {st.action === 'remove' && <span className="text-[9px] opacity-80">移除</span>}
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Proposed Nodes Diff List */}
              {proposal.nodes.length === 0 ? (
                <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-300">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>当前研究树已经涵盖最新进展，本次无需增改节点。</span>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-[var(--text-primary)]">
                      节点改动预览（已选 {selectedCount} / {proposal.nodes.length}）
                    </span>
                    <div className="flex items-center gap-2 text-[11px]">
                      <button
                        type="button"
                        onClick={() => setSelectedRefKeys(new Set(proposal.nodes.map((n) => n.refKey)))}
                        className="text-[var(--accent)] hover:underline"
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedRefKeys(new Set())}
                        className="text-[var(--text-muted)] hover:underline"
                      >
                        全不选
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    {proposal.nodes.map((n) => {
                      const checked = selectedRefKeys.has(n.refKey);
                      return (
                        <label
                          key={n.refKey}
                          className={`flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 transition ${
                            checked
                              ? 'border-[var(--border-strong)] bg-[var(--bg-card)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/35 opacity-55'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleRefKey(n.refKey)}
                            className="mt-0.5 accent-[var(--accent)]"
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5 text-xs">
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  n.action === 'create'
                                    ? 'bg-emerald-500/15 text-emerald-300'
                                    : 'bg-sky-500/15 text-sky-300'
                                }`}
                              >
                                {n.action === 'create' ? '新增' : '更新'}
                              </span>
                              {n.action === 'update' && n.previousTitle && n.previousTitle !== n.title && (
                                <>
                                  <span className="max-w-[220px] truncate text-[11px] text-[var(--text-muted)] line-through">
                                    {n.previousTitle}
                                  </span>
                                  <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                                </>
                              )}
                              <span className="font-semibold text-[var(--text-primary)]">{n.title}</span>
                              {n.stageTitle && (
                                <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
                                  {n.stageTitle}
                                </span>
                              )}
                              <span className="rounded-full border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                {STATUS_LABEL[n.status]}
                              </span>
                            </div>
                            {n.summary && (
                              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                                {n.summary}
                              </p>
                            )}
                            {n.parentRefs && n.parentRefs.length > 0 && n.action === 'create' && (
                              <div className="flex items-center gap-1 text-[10px] text-[var(--text-muted)]">
                                <GitBranch className="h-3 w-3" />
                                <span>承接上游：{n.parentRefs.length} 个父节点</span>
                              </div>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-5 py-3">
          <span className="text-[11px] text-[var(--text-muted)]">
            {proposal
              ? `由 ${proposal.model || proposal.provider} 生成 · 已选 ${selectedCount} 项节点改动`
              : '点击右侧按钮生成预览方案，确认前不会修改你的研究树'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={proposing || applying}
              onClick={onClose}
              className="rounded-xl border border-[var(--border-subtle)] px-3.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
            >
              取消
            </button>
            {proposal ? (
              <>
                <button
                  type="button"
                  disabled={proposing || applying}
                  onClick={() => void runPropose()}
                  className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  重新生成
                </button>
                <button
                  type="button"
                  disabled={applying || (selectedCount === 0 && (!applyStages || stageChangesCount === 0))}
                  onClick={() => void handleApply()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-[#4285F4] to-[#9B72CB] px-4 py-1.5 text-xs font-medium text-white shadow-md transition hover:brightness-110 disabled:opacity-40"
                >
                  {applying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  <span>确认应用更改</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={proposing}
                onClick={() => void runPropose()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-[#4285F4] to-[#9B72CB] px-4 py-1.5 text-xs font-medium text-white shadow-md transition hover:brightness-110 disabled:opacity-40"
              >
                {proposing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                <span>生成预览方案</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default ResearchOrganizeModal;
