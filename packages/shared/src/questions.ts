import type { InteractiveQuestionItem } from './types.js';

const OTHER_OPTION_RE = /^(其他|其它|other)$/i;

export interface NormalizeInteractiveQuestionsOptions {
  maxQuestions?: number;
  maxOptions?: number;
}

/**
 * Normalizes raw interactive question payloads from MCP (`ask_user_question`),
 * Gemini HTTP question bridge, or Codex (`requestUserInput` / `agentMessage.questions`)
 * into a consistent deduplicated list without redundant "Other / 其他" options.
 */
export function normalizeInteractiveQuestions(
  rawList: unknown,
  opts: NormalizeInteractiveQuestionsOptions = {},
): InteractiveQuestionItem[] {
  const maxQuestions = Math.max(1, opts.maxQuestions ?? 4);
  const maxOptions = Math.max(2, opts.maxOptions ?? 6);
  const list = Array.isArray(rawList) ? rawList : [];
  const questions: InteractiveQuestionItem[] = [];

  for (const rawItem of list) {
    if (questions.length >= maxQuestions) break;
    if (!rawItem || typeof rawItem !== 'object') continue;
    const rec = rawItem as Record<string, unknown>;
    const q = String(rec.question ?? rec.title ?? '').trim();
    if (!q) continue;

    const rawOpts = Array.isArray(rec.options) ? rec.options : [];
    const seen = new Set<string>();
    const options: string[] = [];
    for (const rawOpt of rawOpts) {
      if (options.length >= maxOptions) break;
      let text = '';
      if (typeof rawOpt === 'string') {
        const s = rawOpt.trim();
        if (!s || OTHER_OPTION_RE.test(s)) continue;
        text = s;
      } else if (rawOpt && typeof rawOpt === 'object') {
        const obj = rawOpt as Record<string, unknown>;
        const label = String(obj.label ?? obj.text ?? obj.title ?? '').trim();
        if (!label || OTHER_OPTION_RE.test(label)) continue;
        const desc = String(obj.description ?? '').trim();
        text = desc && !label.includes(desc) ? `${label} — ${desc}` : label;
      }
      if (!text) continue;
      const dedupKey = text.toLowerCase();
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      options.push(text);
    }

    if (options.length < 2) continue;
    questions.push({
      question: q,
      options,
      isMultiSelect: Boolean(rec.isMultiSelect ?? rec.multiSelect ?? rec.is_multi_select),
    });
  }

  return questions;
}
