import React, { useMemo, useState } from 'react';
import { Check, CheckSquare, Circle, HelpCircle, Loader2, Send, Square } from 'lucide-react';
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
}

export const AskUserCard: React.FC<AskUserCardProps> = ({
  title,
  questions,
  resolution,
  allowCancel = false,
  onSubmit,
  disabled = false,
}) => {
  const [selectedByQ, setSelectedByQ] = useState<Record<number, string[]>>({});
  const [otherEnabledByQ, setOtherEnabledByQ] = useState<Record<number, boolean>>({});
  const [otherTextByQ, setOtherTextByQ] = useState<Record<number, string>>({});
  const [localResolution, setLocalResolution] = useState<InteractiveQuestionResolution | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const effectiveResolution = resolution ?? localResolution;

  const canSubmit = useMemo(() => {
    if (disabled || submitting || effectiveResolution) return false;
    return questions.every((_, idx) => {
      const sel = selectedByQ[idx] ?? [];
      const otherOn = Boolean(otherEnabledByQ[idx]);
      const otherTxt = (otherTextByQ[idx] ?? '').trim();
      return sel.length > 0 || (otherOn && otherTxt.length > 0);
    });
  }, [disabled, submitting, effectiveResolution, questions, selectedByQ, otherEnabledByQ, otherTextByQ]);

  const toggleOption = (qIdx: number, optLabel: string, isMulti: boolean) => {
    if (effectiveResolution || disabled) return;
    setSelectedByQ((prev) => {
      const cur = prev[qIdx] ?? [];
      if (isMulti) {
        const next = cur.includes(optLabel) ? cur.filter((x) => x !== optLabel) : [...cur, optLabel];
        return { ...prev, [qIdx]: next };
      }
      setOtherEnabledByQ((o) => ({ ...o, [qIdx]: false }));
      return { ...prev, [qIdx]: [optLabel] };
    });
  };

  const toggleOther = (qIdx: number, isMulti: boolean) => {
    if (effectiveResolution || disabled) return;
    setOtherEnabledByQ((prev) => {
      const nextOn = !prev[qIdx];
      if (!isMulti && nextOn) {
        setSelectedByQ((s) => ({ ...s, [qIdx]: [] }));
      }
      return { ...prev, [qIdx]: nextOn };
    });
  };

  const handleConfirm = async () => {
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
  };

  const handleCancel = async () => {
    if (!onSubmit || submitting || effectiveResolution) return;
    const res: InteractiveQuestionResolution = { cancelled: true, answers: [] };
    setSubmitting(true);
    try {
      await onSubmit(res);
      setLocalResolution(res);
    } finally {
      setSubmitting(false);
    }
  };

  if (effectiveResolution) {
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
    <div className="my-3 rounded-2xl border border-[#5CC6FC]/40 bg-[var(--bg-card)]/90 p-4 shadow-sm space-y-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
          <HelpCircle className="h-4 w-4 shrink-0 text-[#5CC6FC]" />
          <span>{title || '请你拍板选择'}</span>
        </div>
        <span className="text-[10.5px] text-[var(--text-muted)]">
          {questions.length > 1 ? `共 ${questions.length} 题` : questions[0]?.isMultiSelect ? '可多选' : '单选'}
        </span>
      </div>

      <div className="space-y-4">
        {questions.map((q, qIdx) => {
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
                          if (e.key === 'Enter' && !e.shiftKey && canSubmit) {
                            e.preventDefault();
                            void handleConfirm();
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

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {allowCancel && (
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleCancel()}
            className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
          >
            跳过 / 我自己打字
          </button>
        )}
        <button
          type="button"
          disabled={!canSubmit || !onSubmit}
          onClick={() => void handleConfirm()}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
        >
          {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
          <span>提交选择</span>
        </button>
      </div>
    </div>
  );
};
