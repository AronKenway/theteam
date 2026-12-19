import type { ProviderId, ReasoningEffort } from '@theteam/shared';

export interface EffortMeta {
  value: ReasoningEffort;
  label: string;
  desc: string;
}

export const ALL_EFFORT_ORDER: ReasoningEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
];

export const EFFORT_META: Record<ReasoningEffort, EffortMeta> = {
  low: { value: 'low', label: 'Low', desc: '极速直答，最少推理耗费' },
  medium: { value: 'medium', label: 'Med', desc: '均衡速度与思考深度' },
  high: { value: 'high', label: 'High', desc: '深度分析，适合编码与设计' },
  xhigh: { value: 'xhigh', label: 'XHigh', desc: '高强度多步推演与排障' },
  max: { value: 'max', label: 'Max', desc: '极限思考（高难度复杂任务）' },
  ultra: { value: 'ultra', label: 'Ultra', desc: '超高预算深度推理（支持自动任务拆解，仅部分 Codex 旗舰）' },
  persistent: { value: 'persistent', label: 'Persist', desc: '持续推进长程复杂任务（GPT-6.3-Astra 专属）' },
};

export interface ModelSpec {
  id: string;
  label: string;
  group: string;
  /** Exact effort tiers supported by this model. Empty array means model-managed / fixed effort. */
  efforts: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  note?: string;
}

export const PROVIDER_MODELS: Record<ProviderId, ModelSpec[]> = {
  'claude-vps': [
    {
      id: '',
      label: '默认模型 (VPS CLI 默认)',
      group: '默认',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
      note: '沿用远端 Claude CLI 配置',
    },
    {
      id: 'opus',
      label: 'Claude Opus 5.5 (opus)',
      group: 'Claude 模型',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
      note: '旗舰推理，自动跟随最新 Opus',
    },
    {
      id: 'fable',
      label: 'Claude Fable 5.2 (fable)',
      group: 'Claude 模型',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
      note: '深度推理，自动跟随最新 Fable',
    },
    {
      id: 'sonnet',
      label: 'Claude Sonnet 5.5 (sonnet)',
      group: 'Claude 模型',
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'high',
      note: '均衡主力，自动跟随最新 Sonnet',
    },
    {
      id: 'haiku',
      label: 'Claude Haiku 4.5 (haiku)',
      group: 'Claude 模型',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      note: '快速轻量，自动跟随最新 Haiku',
    },
  ],

  'gemini-local': [
    {
      id: '',
      label: '默认模型 (Antigravity 默认)',
      group: '默认',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      note: '无 Max 档',
    },
    {
      id: 'gemini-4-carbon',
      label: 'Gemini 4 Carbon',
      group: 'Gemini 4 系列',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      note: '旗舰重推理（最高档）',
    },
    {
      id: 'gemini-4-neon',
      label: 'Gemini 4 Neon',
      group: 'Gemini 4 系列',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      note: '均衡中档主力',
    },
    {
      id: 'gemini-helium',
      label: 'Gemini Helium',
      group: 'Gemini 4 系列',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      note: '新一代轻量高速主力（省额度推荐）',
    },
    {
      id: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen',
      group: 'Gemini 4 系列',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      note: '轻量高速（旧版）',
    },
    {
      id: 'gemini-pro-orchestrator-neon',
      label: 'Orchestrator (Neon)',
      group: 'Orchestrator 编排',
      efforts: [],
      note: '内置固定推理强度',
    },
    {
      id: 'gemini-pro-orchestrator',
      label: 'Orchestrator (Carbon)',
      group: 'Orchestrator 编排',
      efforts: [],
      note: '内置固定推理强度',
    },
    {
      id: 'gemini-pro-orchestrator-argon',
      label: 'Orchestrator (Argon)',
      group: 'Orchestrator 编排',
      efforts: [],
      note: '内置固定推理强度',
    },
    {
      id: 'claude-opus-5-5',
      label: 'Claude Opus 5.5 (Antigravity 通道)',
      group: '第三方通道',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    },
    {
      id: 'claude-sonnet-5-5',
      label: 'Claude Sonnet 5.5 (Antigravity 通道)',
      group: '第三方通道',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    },
    {
      id: 'gpt-oss-120b',
      label: 'GPT-OSS 120B (Antigravity 通道)',
      group: '第三方通道',
      efforts: ['medium'],
      defaultEffort: 'medium',
      note: '仅支持 Medium',
    },
  ],

  'codex-local': [
    {
      id: '',
      label: '默认模型 (Codex config.toml)',
      group: '默认',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
      defaultEffort: 'high',
    },
    {
      id: 'gpt-6.3-astra',
      label: 'GPT-6.3-Astra',
      group: 'GPT-6.3 旗舰',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
      defaultEffort: 'high',
      note: '最新旗舰，支持 Persistent 长程推进',
    },
    {
      id: 'gpt-6.2-sol',
      label: 'GPT-6.2-Sol',
      group: 'GPT-6.2 系列',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultEffort: 'high',
      note: '高速编码主力（500K 上下文）',
    },
    {
      id: 'gpt-6.2-astra',
      label: 'GPT-6.2-Astra',
      group: 'GPT-6.2 系列',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultEffort: 'high',
    },
    {
      id: 'gpt-6.1-sol',
      label: 'GPT-6.1-Sol',
      group: 'GPT-6.1 系列',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultEffort: 'high',
    },
    {
      id: 'gpt-6.1-terra',
      label: 'GPT-6.1 Terra',
      group: 'GPT-6.1 系列',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultEffort: 'high',
    },
    {
      id: 'gpt-6-sol',
      label: 'GPT-6-Sol',
      group: 'GPT-6 系列',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultEffort: 'medium',
    },
    {
      id: 'gpt-6-astra',
      label: 'GPT-6-Astra',
      group: 'GPT-6 系列',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultEffort: 'high',
    },
    {
      id: 'gpt-6-luna',
      label: 'GPT-6-Luna',
      group: 'GPT-6 系列',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'medium',
      note: '最高至 Max（无 Ultra）',
    },
    {
      id: 'gpt-5.6-sol',
      label: 'GPT-5.6-Sol',
      group: 'GPT-5.6 系列',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultEffort: 'high',
    },
    {
      id: 'gpt-5.6-terra',
      label: 'GPT-5.6-Terra',
      group: 'GPT-5.6 系列',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultEffort: 'medium',
    },
    {
      id: 'gpt-5.6-luna',
      label: 'GPT-5.6-Luna',
      group: 'GPT-5.6 系列',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'medium',
      note: '最高至 Max（无 Ultra）',
    },
  ],
};

const CLAUDE_EXPLICIT_TO_ALIAS: Record<string, string> = {
  'claude-opus-5-5': 'opus',
  'claude-fable-5-2': 'fable',
  'claude-sonnet-5-5': 'sonnet',
  'claude-haiku-4-5': 'haiku',
};

/**
 * Normalizes legacy variant IDs saved earlier (e.g. `gemini-4-neon-high` -> `gemini-4-neon`,
 * or explicit Claude VPS IDs like `claude-opus-5-5` -> `opus`)
 * so the dropdown and per-model effort slider always stay synchronized.
 */
export function normalizeModelId(provider: ProviderId, modelId: string): string {
  const trimmed = modelId.trim();
  if (!trimmed) return '';
  if (provider === 'claude-vps') {
    const alias = CLAUDE_EXPLICIT_TO_ALIAS[trimmed.toLowerCase()];
    if (alias) return alias;
  }
  if (provider === 'gemini-local') {
    const stripped = trimmed.replace(/-(low|medium|high|xhigh)$/i, '');
    const lower = stripped.toLowerCase();
    if (lower === 'gemini-3.8-flash' || lower === 'gemini-4-argon' || lower === 'gemini-4-helium') {
      return 'gemini-helium';
    }
    if (PROVIDER_MODELS['gemini-local'].some((m) => m.id === stripped)) {
      return stripped;
    }
  }
  return trimmed;
}

export function getModelSpec(provider: ProviderId, modelId: string): ModelSpec {
  const normalized = normalizeModelId(provider, modelId);
  const list = PROVIDER_MODELS[provider];
  const exact = list.find((m) => m.id === normalized);
  if (exact) return exact;
  // Fallback for a custom user-typed model ID: inherit provider default model's effort set
  const def = list[0];
  return {
    id: normalized,
    label: normalized,
    group: '自定义',
    efforts: def.efforts,
    defaultEffort: def.defaultEffort,
  };
}

export function getSupportedEfforts(provider: ProviderId, modelId: string): ReasoningEffort[] {
  return getModelSpec(provider, modelId).efforts;
}

/**
 * Clamps any previously selected effort to the closest valid effort tier supported by the chosen model.
 * Returns `undefined` if the model uses a fixed/built-in effort (e.g. Orchestrator).
 */
export function clampEffortForModel(
  provider: ProviderId,
  modelId: string,
  effort?: ReasoningEffort,
): ReasoningEffort | undefined {
  const spec = getModelSpec(provider, modelId);
  if (spec.efforts.length === 0) return undefined;
  if (effort && spec.efforts.includes(effort)) return effort;

  if (effort) {
    const targetIdx = ALL_EFFORT_ORDER.indexOf(effort);
    if (targetIdx >= 0) {
      // Pick closest supported effort (preferring nearest lower tier when downgrading e.g. max -> xhigh/high)
      let best = spec.efforts[0];
      let bestDist = Infinity;
      for (const cand of spec.efforts) {
        const dist = Math.abs(ALL_EFFORT_ORDER.indexOf(cand) - targetIdx);
        if (dist < bestDist) {
          bestDist = dist;
          best = cand;
        }
      }
      return best;
    }
  }

  return spec.defaultEffort ?? spec.efforts[0];
}

export function formatEffortRange(efforts: ReasoningEffort[]): string {
  if (efforts.length === 0) return '固定档位';
  if (efforts.length === 1) return EFFORT_META[efforts[0]].label;
  return `${EFFORT_META[efforts[0]].label}~${EFFORT_META[efforts[efforts.length - 1]].label}`;
}

export function getGroupedModels(provider: ProviderId): Array<{ group: string; items: ModelSpec[] }> {
  const map = new Map<string, ModelSpec[]>();
  for (const item of PROVIDER_MODELS[provider]) {
    const arr = map.get(item.group) ?? [];
    arr.push(item);
    map.set(item.group, arr);
  }
  return Array.from(map.entries()).map(([group, items]) => ({ group, items }));
}

export interface ProviderContextSpec {
  windowTokens: number;
  windowLabel: string;
  /** Gentle threshold where a one-shot Fresh refresh is recommended to save cache-rebuild quota & keep focus sharp. */
  softFreshTokens: number;
}

export const PROVIDER_CONTEXT_SPECS: Record<ProviderId, ProviderContextSpec> = {
  'claude-vps': {
    windowTokens: 1_000_000,
    windowLabel: '1M',
    softFreshTokens: 280_000,
  },
  'gemini-local': {
    windowTokens: 1_000_000,
    windowLabel: '1M',
    softFreshTokens: 280_000,
  },
  'codex-local': {
    windowTokens: 256_000,
    windowLabel: '256K',
    softFreshTokens: 160_000,
  },
};

export function getProviderContextSpec(provider: ProviderId): ProviderContextSpec {
  return PROVIDER_CONTEXT_SPECS[provider] ?? PROVIDER_CONTEXT_SPECS['claude-vps'];
}

export interface ProviderModelChoice {
  model: string;
  effort?: ReasoningEffort;
}

export function sanitizeProviderModelChoice(
  pid: ProviderId,
  cfg?: Partial<ProviderModelChoice>,
  fallback?: ProviderModelChoice,
): ProviderModelChoice {
  const defaultModel = fallback?.model ?? '';
  const defaultEffort = fallback?.effort ?? 'high';
  const model = normalizeModelId(pid, cfg?.model ?? defaultModel);
  const effort = clampEffortForModel(pid, model, cfg?.effort ?? defaultEffort);
  return { model, effort };
}

/**
 * Resolves the effective per-provider model & effort configuration for a conversation:
 * 1. Explicit per-task saved override (if the user has picked/sent in this conversation).
 * 2. Otherwise, for existing historical conversations, infers each provider's most recent
 *    (model, effort) from that conversation's own runs, falling back to global defaults for
 *    providers that have not spoken in this conversation yet.
 * 3. Otherwise (brand-new empty conversation), cleanly uses global defaults.
 */
export function resolveTaskMemberConfigs(params: {
  taskId: string | null;
  globalConfigs: Record<ProviderId, ProviderModelChoice>;
  taskConfigsById: Record<string, Record<ProviderId, ProviderModelChoice>>;
  taskRuns?: Array<{
    taskId: string;
    provider: ProviderId;
    model?: string;
    effort?: ReasoningEffort;
  }>;
}): Record<ProviderId, ProviderModelChoice> {
  const { taskId, globalConfigs, taskConfigsById, taskRuns } = params;
  if (!taskId) return globalConfigs;

  const saved = taskConfigsById[taskId];
  if (saved) {
    return {
      'claude-vps': sanitizeProviderModelChoice('claude-vps', saved['claude-vps'], globalConfigs['claude-vps']),
      'gemini-local': sanitizeProviderModelChoice('gemini-local', saved['gemini-local'], globalConfigs['gemini-local']),
      'codex-local': sanitizeProviderModelChoice('codex-local', saved['codex-local'], globalConfigs['codex-local']),
    };
  }

  if (taskRuns && taskRuns.length > 0) {
    const inferred: Record<ProviderId, ProviderModelChoice> = {
      'claude-vps': globalConfigs['claude-vps'],
      'gemini-local': globalConfigs['gemini-local'],
      'codex-local': globalConfigs['codex-local'],
    };
    const seen = new Set<ProviderId>();
    for (let i = taskRuns.length - 1; i >= 0; i--) {
      const r = taskRuns[i];
      if (r.taskId !== taskId) continue;
      if (seen.has(r.provider)) continue;
      seen.add(r.provider);
      inferred[r.provider] = sanitizeProviderModelChoice(
        r.provider,
        {
          model: r.model ?? globalConfigs[r.provider].model,
          effort: r.effort ?? globalConfigs[r.provider].effort,
        },
        globalConfigs[r.provider],
      );
      if (seen.size === 3) break;
    }
    if (seen.size > 0) return inferred;
  }

  return globalConfigs;
}
