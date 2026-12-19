import type { ProviderId } from './types.js';

/** Default lightweight high-speed Gemini model used for Side-Ask, digests, summaries, and fallbacks. */
export const DEFAULT_LIGHTWEIGHT_GEMINI_MODEL = 'gemini-helium';

const CLAUDE_EXPLICIT_TO_ALIAS: Record<string, string> = {
  'claude-opus-5-5': 'opus',
  'claude-fable-5-2': 'fable',
  'claude-sonnet-5-5': 'sonnet',
  'claude-haiku-4-5': 'haiku',
};

const RETIRED_GEMINI_TO_CANONICAL: Record<string, string> = {
  'gemini-3.8-flash': DEFAULT_LIGHTWEIGHT_GEMINI_MODEL,
  'gemini-4-argon': DEFAULT_LIGHTWEIGHT_GEMINI_MODEL,
  'gemini-4-helium': DEFAULT_LIGHTWEIGHT_GEMINI_MODEL,
};

const KNOWN_GEMINI_BASE_MODELS = new Set([
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-helium',
  'gemini-4-hydrogen',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'gpt-oss-120b',
]);

/**
 * Single source of truth for normalizing saved/legacy model IDs across core adapters,
 * orchestrator off-thread helpers, and desktop UI model selectors.
 */
export function normalizeProviderModelId(provider: ProviderId, modelId?: string): string {
  const trimmed = (modelId ?? '').trim();
  if (!trimmed) return '';
  if (provider === 'claude-vps') {
    const alias = CLAUDE_EXPLICIT_TO_ALIAS[trimmed.toLowerCase()];
    if (alias) return alias;
  }
  if (provider === 'gemini-local') {
    const stripped = trimmed.replace(/-(low|medium|high|xhigh)$/i, '');
    const lower = stripped.toLowerCase();
    const mapped = RETIRED_GEMINI_TO_CANONICAL[lower];
    if (mapped) return mapped;
    if (KNOWN_GEMINI_BASE_MODELS.has(lower)) {
      return lower;
    }
  }
  return trimmed;
}

/**
 * Normalizes a Gemini model choice for lightweight off-thread tasks (Side-Ask, cheap summaries,
 * research organize, digests): maps empty, retired, or heavy orchestrator/gpt-oss IDs to
 * `gemini-helium`.
 */
export function normalizeGeminiLightweightModel(modelId?: string): string {
  const normalized = normalizeProviderModelId('gemini-local', modelId);
  if (!normalized) return DEFAULT_LIGHTWEIGHT_GEMINI_MODEL;
  const lower = normalized.toLowerCase();
  if (lower === 'gpt-oss-120b' || lower.startsWith('gemini-pro-orchestrator')) {
    return DEFAULT_LIGHTWEIGHT_GEMINI_MODEL;
  }
  return normalized;
}
