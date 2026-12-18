import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowRight, Check, CheckSquare, Circle, CornerDownLeft, HelpCircle, Loader2, Send, Square } from 'lucide-react';
import type {
  InteractiveQuestionAnswer,
  InteractiveQuestionItem,
  InteractiveQuestionResolution,
} from '@theteam/shared';

export interface ParsedAskUserPayload {
  title?: string;
  questions: InteractiveQuestionItem[];
}

const RECOMMENDED_RE = /^\s*(?:\(\s*(?:推荐|Recommended)\s*\)|（\s*推荐\s*）|\[(?:推荐|Recommended)\])\s*/i;

function splitRecommended(raw: string): { label: string; recommended: boolean } {
  const recommended = RECOMMENDED_RE.test(raw);
  const label = raw.replace(RECOMMENDED_RE, '').trim();
  return { label: label || raw.trim(), recommended };
}

export function parseAskUserJson(raw: string): ParsedAskUserPayload | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Try tolerating trailing comma before ] or }
    try {
      parsed = JSON.parse(cleaned.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  const rawQuestions = Array.isArray(obj.questions)
    ? obj.questions
    : typeof obj.question === 'string' && Array.isArray(obj.options)
      ? [obj]
      : [];
  const questions: InteractiveQuestionItem[] = [];
  for (const item of rawQuestions.slice(0, 4)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const q = String(rec.question ?? '').trim();
    const opts = Array.isArray(rec.options)
      ? rec.options
          .map((o) => String(o ?? '').trim())
          .filter((o) => Boolean(o) && !/^(其他|其它|other)$/i.test(o))
          .slice(0, 6)
      : [];
    if (!q || opts.length < 2) continue;
    questions.push({
      question: q,
      options: opts,
      isMultiSelect: Boolean(rec.isMultiSelect ?? rec.is_multi_select),
    });
  }
  if (questions.length === 0) return null;
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : undefined;
  return { title, questions };
}

const ASK_USER_FENCE_RE = /```ask-user[^\n]*\r?\n([\s\S]*?)```/gi;

/** Extracts the last valid ```ask-user JSON block from a completed assistant reply (fallback path). */
export function extractAskUserFromMarkdown(content: string): ParsedAskUserPayload | null {
  if (!content || !content.includes('```ask-user')) return null;
  let lastValid: ParsedAskUserPayload | null = null;
  ASK_USER_FENCE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ASK_USER_FENCE_RE.exec(content)) !== null) {
    const parsed = parseAskUserJson(m[1] ?? '');
    if (parsed) lastValid = parsed;
  }
  return lastValid;
}

/** Strips completed ```ask-user fenced blocks from prose so they never linger or remain re-clickable inside chat bubbles. */
export function stripAskUserBlocks(content: string): string {
  if (!content || !content.includes('```ask-user')) return content;
  return content
    .replace(ASK_USER_FENCE_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

export function formatAskUserReplyText(resolution: InteractiveQuestionResolution): string {
  const parts = resolution.answers.map((ans, idx) => {
    const picked = [...ans.selectedOptions];
    if (ans.otherText?.trim()) {
      picked.push(`其他：${ans.otherText.trim()}`);
    }
    const label = resolution.answers.length > 1 ? `${idx + 1}. ${ans.question} → ` : '';
    return `${label}${picked.join('；')}`;
  });
  return resolution.answers.length > 1
    ? `我的选择：\n${parts.join('\n')}`
    : `我选：${parts[0] || ''}`;
}

export const ASK_USER_REPLY_HEADER = '[交互选择已确认]';

export function formatSilentAskUserReplyText(resolution: InteractiveQuestionResolution): string {
  return `${ASK_USER_REPLY_HEADER}\n${formatAskUserReplyText(resolution)}`;
}

interface AskUserCardProps {
  title?: string;
  questions: InteractiveQuestionItem[];
  /** Already answered (for persisted mid-turn question cards or submitted markdown cards). */
  resolution?: InteractiveQuestionResolution;
  /** True when the model is still streaming or waiting for submit. */
  allowCancel?: boolean;
  /** Submit handler (either resolves mid-turn MCP question or sends a reply message). */
  onSubmit?: (resolution: InteractiveQuestionResolution) => Promise<void> | void;
  disabled?: boolean;
  /** 'docked' renders the Antigravity-style floating live prompt sheet above the composer with keyboard shortcuts. */
  variant?: 'inline' | 'docked';
  /** Optional asking-agent pill rendered in the docked header (e.g. avatar + "Claude · 思考中向你确认"). */
  headerMeta?: React.ReactNode;
  /** Optional queue badge when multiple models ask concurrently (e.g. "1 / 2"). */
  queueLabel?: string;
}

export const AskUserCard: React.FC<AskUserCardProps> = ({
  title,
  questions,
  resolution,
  allowCancel = false,
  onSubmit,
  disabled = false,
  variant = 'inline',
  headerMeta,
  queueLabel,
}) => {
  const [selectedByQ, setSelectedByQ] = useState<Record<number, string[]>>({});
  const [otherEnabledByQ, setOtherEnabledByQ] = useState<Record<number, boolean>>({});
  const [otherTextByQ, setOtherTextByQ] = useState<Record<number, string>>({});
  const [activeQIdx, setActiveQIdx] = useState<number>(0);
  const [localResolution, setLocalResolution] = useState<InteractiveQuestionResolution | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const effectiveResolution = resolution ?? localResolution;
  const isDocked = variant === 'docked';

  const isQuestionAnswered = useCallback(
    (idx: number, selMap = selectedByQ, otherOnMap = otherEnabledByQ, otherTxtMap = otherTextByQ) => {
      const sel = selMap[idx] ?? [];
      const otherOn = Boolean(otherOnMap[idx]);
      const otherTxt = (otherTxtMap[idx] ?? '').trim();
      return sel.length > 0 || (otherOn && otherTxt.length > 0);
    },
    [selectedByQ, otherEnabledByQ, otherTextByQ],
  );

  const canSubmit = useMemo(() => {
    if (disabled || submitting || effectiveResolution) return false;
    return questions.every((_, idx) => isQuestionAnswered(idx));
  }, [disabled, submitting, effectiveResolution, questions, isQuestionAnswered]);

  const nextUnansweredIdx = useMemo(() => {
    if (questions.length <= 1) return -1;
    const after = questions.findIndex((_, idx) => idx > activeQIdx && !isQuestionAnswered(idx));
    if (after >= 0) return after;
    return questions.findIndex((_, idx) => idx !== activeQIdx && !isQuestionAnswered(idx));
  }, [questions, activeQIdx, isQuestionAnswered]);

  const canAdvanceNext =
    isDocked &&
    !disabled &&
    !submitting &&
    !effectiveResolution &&
    questions.length > 1 &&
    !canSubmit &&
    isQuestionAnswered(activeQIdx) &&
    nextUnansweredIdx >= 0;

  const handleAdvanceNext = useCallback(() => {
    if (nextUnansweredIdx >= 0) {
      setActiveQIdx(nextUnansweredIdx);
    }
  }, [nextUnansweredIdx]);

  const toggleOption = useCallback(
    (qIdx: number, optLabel: string, isMulti: boolean) => {
      if (effectiveResolution || disabled || submitting) return;
      setActiveQIdx(qIdx);
      setSelectedByQ((prev) => {
        const cur = prev[qIdx] ?? [];
        if (isMulti) {
          const next = cur.includes(optLabel) ? cur.filter((x) => x !== optLabel) : [...cur, optLabel];
          return { ...prev, [qIdx]: next };
        }
        setOtherEnabledByQ((o) => ({ ...o, [qIdx]: false }));
        const nextMap = { ...prev, [qIdx]: [optLabel] };
        if (questions.length > 1) {
          const nextUnanswered = questions.findIndex(
            (_, idx) => idx > qIdx && !isQuestionAnswered(idx, nextMap),
          );
          const fallbackUnanswered =
            nextUnanswered >= 0
              ? nextUnanswered
              : questions.findIndex((_, idx) => idx !== qIdx && !isQuestionAnswered(idx, nextMap));
          if (fallbackUnanswered >= 0) {
            window.setTimeout(() => setActiveQIdx(fallbackUnanswered), 120);
          }
        }
        return nextMap;
      });
    },
    [effectiveResolution, disabled, submitting, questions, isQuestionAnswered],
  );

  const toggleOther = useCallback(
    (qIdx: number, isMulti: boolean) => {
      if (effectiveResolution || disabled || submitting) return;
      setActiveQIdx(qIdx);
      setOtherEnabledByQ((prev) => {
        const nextOn = !prev[qIdx];
        if (!isMulti && nextOn) {
          setSelectedByQ((s) => ({ ...s, [qIdx]: [] }));
        }
        return { ...prev, [qIdx]: nextOn };
      });
    },
    [effectiveResolution, disabled, submitting],
  );

  const handleConfirm = useCallback(async () => {
    if (!canSubmit || !onSubmit) return;
    const answers: InteractiveQuestionAnswer[] = questions.map((q, idx) => ({
      questionIndex: idx,
      question: q.question,
      selectedOptions: selectedByQ[idx] ?? [],
      otherText: otherEnabledByQ[idx] ? (otherTextByQ[idx] ?? '').trim() || undefined : undefined,
    }));
    const res: InteractiveQuestionResolution = { cancelled: false, answers };
    setSubmitting(true);
    try {
      await onSubmit(res);
      setLocalResolution(res);
    } finally {
      setSubmitting(false);
    }
  }, [canSubmit, onSubmit, questions, selectedByQ, otherEnabledByQ, otherTextByQ]);

  const handleCancel = useCallback(async () => {
    if (!onSubmit || submitting || effectiveResolution) return;
    const res: InteractiveQuestionResolution = { cancelled: true, answers: [] };
    setSubmitting(true);
    try {
      await onSubmit(res);
      setLocalResolution(res);
    } finally {
      setSubmitting(false);
    }
  }, [onSubmit, submitting, effectiveResolution]);

  // Antigravity-style keyboard shortcuts when docked above the composer:
  // 1-9 picks option on the active question (last digit opens "其他"), Enter submits, Esc skips.
  useEffect(() => {
    if (!isDocked || effectiveResolution || disabled || submitting) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);
      if (e.key === 'Escape' && allowCancel) {
        e.preventDefault();
        void handleCancel();
        return;
      }
      if (isEditable) return;
      if (e.key === 'Enter') {
        if (canSubmit) {
          e.preventDefault();
          void handleConfirm();
          return;
        }
        if (canAdvanceNext) {
          e.preventDefault();
          handleAdvanceNext();
          return;
        }
      }
      if (
        questions.length > 1 &&
        (e.key === 'Tab' ||
          e.key === 'ArrowDown' ||
          e.key === 'ArrowUp' ||
          e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight')
      ) {
        e.preventDefault();
        const delta =
          e.key === 'ArrowUp' || e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey) ? -1 : 1;
        setActiveQIdx((idx) => (idx + delta + questions.length) % questions.length);
        return;
      }
      if (/^[1-9]$/.test(e.key)) {
        const num = Number(e.key);
        const q = questions[activeQIdx] ?? questions[0];
        if (!q) return;
        const isMulti = Boolean(q.isMultiSelect);
        if (num >= 1 && num <= q.options.length) {
          e.preventDefault();
          const { label } = splitRecommended(q.options[num - 1]);
          toggleOption(activeQIdx, label, isMulti);
        } else if (num === q.options.length + 1) {
          e.preventDefault();
          toggleOther(activeQIdx, isMulti);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isDocked,
    effectiveResolution,
    disabled,
    submitting,
    allowCancel,
    canSubmit,
    canAdvanceNext,
    questions,
    activeQIdx,
    handleCancel,
    handleConfirm,
    handleAdvanceNext,
    toggleOption,
    toggleOther,
  ]);

  if (effectiveResolution) {
    // Docked floating sheet vanishes cleanly the instant the user submits or skips (1:1 Antigravity UX)
    if (isDocked) return null;
    return (
      <div className="my-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-3.5 py-2.5 text-xs">
        <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
            <Check className="h-3.5 w-3.5 text-emerald-400" />
            <span>{title || '已提交选择'}</span>
          </span>
          <span className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
            {effectiveResolution.cancelled ? '已跳过' : '已选择'}
          </span>
        </div>
        {!effectiveResolution.cancelled && effectiveResolution.answers.length > 0 && (
          <div className="mt-1.5 space-y-1 text-[11.5px] text-[var(--text-secondary)]">
            {effectiveResolution.answers.map((a, idx) => {
              const items = [...a.selectedOptions, ...(a.otherText ? [`其他：${a.otherText}`] : [])];
              return (
                <div key={idx} className="flex flex-wrap items-baseline gap-1.5">
                  {effectiveResolution.answers.length > 1 && (
                    <span className="font-mono text-[10.5px] text-[var(--text-muted)]">Q{idx + 1}.</span>
                  )}
                  <span className="text-[var(--text-muted)]">{a.question}：</span>
                  <span className="font-medium text-[var(--text-primary)]">{items.join('；')}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={
        isDocked
          ? 'mb-2.5 overflow-hidden rounded-2xl border border-[#5CC6FC]/45 bg-[var(--bg-elevated)]/96 shadow-[0_14px_40px_-14px_rgba(0,0,0,0.65)] backdrop-blur-xl'
          : 'my-3 rounded-2xl border border-[#5CC6FC]/40 bg-[var(--bg-card)]/90 p-4 shadow-sm space-y-3.5'
      }
      style={
        isDocked
          ? { boxShadow: 'var(--specular-top), 0 14px 40px -14px rgba(0,0,0,0.65)' }
          : undefined
      }
    >
      <div
        className={
          isDocked
            ? 'flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-gradient-to-r from-[#5CC6FC]/12 via-transparent to-transparent px-4 py-2.5'
            : 'flex items-center justify-between gap-2'
        }
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
          {headerMeta ? (
            headerMeta
          ) : (
            <HelpCircle className="h-4 w-4 shrink-0 text-[#5CC6FC]" />
          )}
          {title && (
            <>
              {headerMeta && <span className="text-[var(--text-muted)]">·</span>}
              <span className="truncate">{title}</span>
            </>
          )}
          {!headerMeta && !title && <span>请你拍板选择</span>}
          {queueLabel && (
            <span className="rounded-full bg-[#5CC6FC]/18 px-1.5 py-0.2 font-mono text-[10px] font-medium text-[#7AD3FF]">
              {queueLabel}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
          {isDocked && (
            <span className="hidden font-mono text-[10px] opacity-80 sm:inline">
              {questions.length > 1
                ? '1–9 直选 · ←/→ 切题 · Enter 提交 · Esc 跳过'
                : '1–9 直选 · Enter 提交 · Esc 跳过'}
            </span>
          )}
          <span>
            {questions.length > 1
              ? `${activeQIdx + 1} / ${questions.length}`
              : questions[0]?.isMultiSelect
                ? '可多选'
                : '单选'}
          </span>
        </div>
      </div>

      {/* Antigravity-style compact stepped tabs when 2-4 questions are present */}
      {isDocked && questions.length > 1 && (
        <div className="flex items-center gap-1.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/35 px-4 py-1.5">
          {questions.map((item, idx) => {
            const done = isQuestionAnswered(idx);
            const current = activeQIdx === idx;
            return (
              <button
                key={idx}
                type="button"
                onClick={() => setActiveQIdx(idx)}
                className={`inline-flex max-w-[220px] shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition ${
                  current
                    ? 'border-[#5CC6FC]/70 bg-[#5CC6FC]/16 font-medium text-[var(--text-primary)]'
                    : done
                      ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300 hover:border-emerald-400/60'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
                }`}
              >
                <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full font-mono text-[10px] font-semibold">
                  {done ? <Check className="h-3 w-3 text-emerald-400" /> : idx + 1}
                </span>
                <span className="truncate">{item.question}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className={isDocked ? 'max-h-[42vh] space-y-3 overflow-y-auto px-4 py-3' : 'space-y-4'}>
        {questions.map((q, qIdx) => {
          if (isDocked && questions.length > 1 && qIdx !== activeQIdx) return null;
          const isMulti = Boolean(q.isMultiSelect);
          const selected = selectedByQ[qIdx] ?? [];
          const otherOn = Boolean(otherEnabledByQ[qIdx]);
          return (
            <div key={qIdx} className="space-y-2">
              <div className="text-[13px] font-medium leading-snug text-[var(--text-primary)]">
                {questions.length > 1 && (
                  <span className="mr-1.5 font-mono text-xs text-[#5CC6FC]">{qIdx + 1}.</span>
                )}
                {q.question}
                {isMulti && (
                  <span className="ml-2 rounded-full bg-[#5CC6FC]/15 px-1.5 py-0.5 text-[10px] font-normal text-[#7AD3FF]">
                    可多选
                  </span>
                )}
              </div>

              <div className="space-y-1.5">
                {q.options.map((rawOpt, oIdx) => {
                  const { label, recommended } = splitRecommended(rawOpt);
                  const active = selected.includes(label);
                  return (
                    <button
                      key={oIdx}
                      type="button"
                      disabled={disabled || submitting}
                      onClick={() => toggleOption(qIdx, label, isMulti)}
                      className={`flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left text-xs transition ${
                        active
                          ? 'border-[#5CC6FC]/75 bg-[#5CC6FC]/15 text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-[var(--border-strong)] font-mono text-[10.5px] text-[var(--text-muted)]">
                        {oIdx + 1}
                      </span>
                      {isMulti ? (
                        active ? (
                          <CheckSquare className="h-3.5 w-3.5 shrink-0 text-[#5CC6FC]" />
                        ) : (
                          <Square className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        )
                      ) : active ? (
                        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-[#5CC6FC] text-slate-950">
                          <Check className="h-2.5 w-2.5 stroke-[3]" />
                        </span>
                      ) : (
                        <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      )}
                      <span className="min-w-0 flex-1 leading-relaxed">{label}</span>
                      {recommended && (
                        <span className="shrink-0 rounded-full bg-emerald-500/18 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                          推荐
                        </span>
                      )}
                    </button>
                  );
                })}

                {/* Automatic "其他" custom free-text option (1:1 Antigravity UX) */}
                <div
                  className={`rounded-xl border transition ${
                    otherOn
                      ? 'border-[#5CC6FC]/75 bg-[#5CC6FC]/10'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55 hover:border-[var(--border-strong)]'
                  }`}
                >
                  <button
                    type="button"
                    disabled={disabled || submitting}
                    onClick={() => toggleOther(qIdx, isMulti)}
                    className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-[var(--border-strong)] font-mono text-[10.5px] text-[var(--text-muted)]">
                      {q.options.length + 1}
                    </span>
                    {isMulti ? (
                      otherOn ? (
                        <CheckSquare className="h-3.5 w-3.5 shrink-0 text-[#5CC6FC]" />
                      ) : (
                        <Square className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      )
                    ) : otherOn ? (
                      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-[#5CC6FC] text-slate-950">
                        <Check className="h-2.5 w-2.5 stroke-[3]" />
                      </span>
                    ) : (
                      <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                    )}
                    <span>其他（自定义补充）</span>
                  </button>
                  {otherOn && (
                    <div className="px-3 pb-2.5">
                      <input
                        autoFocus
                        value={otherTextByQ[qIdx] ?? ''}
                        onChange={(e) => setOtherTextByQ((p) => ({ ...p, [qIdx]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key !== 'Enter' || e.shiftKey) return;
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (canSubmit) {
                            e.preventDefault();
                            void handleConfirm();
                          } else if (canAdvanceNext) {
                            e.preventDefault();
                            handleAdvanceNext();
                          }
                        }}
                        placeholder="输入你的想法或具体参数..."
                        className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[#5CC6FC]"
                      />
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <div
        className={
          isDocked
            ? 'flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 px-4 py-2.5'
            : 'flex flex-wrap items-center justify-end gap-2 pt-1'
        }
      >
        {isDocked && (
          <span className="text-[10.5px] text-[var(--text-muted)]">
            选完将在当前轮无缝继续，不产生额外用户气泡
          </span>
        )}
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {allowCancel && (
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleCancel()}
              className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
            >
              跳过
            </button>
          )}
          <button
            type="button"
            disabled={(!canSubmit && !canAdvanceNext) || !onSubmit}
            onClick={() => {
              if (canAdvanceNext) {
                handleAdvanceNext();
              } else {
                void handleConfirm();
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : canAdvanceNext ? (
              <ArrowRight className="h-3.5 w-3.5" />
            ) : isDocked ? (
              <CornerDownLeft className="h-3.5 w-3.5" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            <span>{canAdvanceNext ? '下一题' : isDocked ? '确认并继续' : '提交选择'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
