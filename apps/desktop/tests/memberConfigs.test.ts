import { describe, expect, it } from 'vitest';
import type { ProviderId } from '@theteam/shared';
import {
  clampEffortForModel,
  normalizeModelId,
  PROVIDER_MODELS,
  resolveTaskMemberConfigs,
  type ProviderModelChoice,
} from '../src/lib/modelCatalog';

const GLOBAL_DEFAULTS: Record<ProviderId, ProviderModelChoice> = {
  'claude-vps': { model: 'sonnet', effort: 'medium' },
  'gemini-local': { model: 'gemini-helium', effort: 'low' },
  'codex-local': { model: 'gpt-6.2-sol', effort: 'medium' },
};

describe('Per-Conversation Model & Effort Persistence', () => {
  it('uses global defaults for a brand-new empty conversation', () => {
    const resolved = resolveTaskMemberConfigs({
      taskId: 'task-new',
      globalConfigs: GLOBAL_DEFAULTS,
      taskConfigsById: {},
      taskRuns: [],
    });
    expect(resolved['claude-vps']).toEqual({ model: 'sonnet', effort: 'medium' });
    expect(resolved['gemini-local']).toEqual({ model: 'gemini-helium', effort: 'low' });
    expect(resolved['codex-local']).toEqual({ model: 'gpt-6.2-sol', effort: 'medium' });
  });

  it('keeps heavy research conversation and lightweight chat completely isolated', () => {
    const taskConfigsById: Record<string, Record<ProviderId, ProviderModelChoice>> = {
      'task-research': {
        'claude-vps': { model: 'opus', effort: 'max' },
        'gemini-local': { model: 'gemini-4-carbon', effort: 'high' },
        'codex-local': { model: 'gpt-6.3-astra', effort: 'persistent' },
      },
      'task-light': {
        'claude-vps': { model: 'haiku', effort: 'low' },
        'gemini-local': { model: 'gemini-helium', effort: 'low' },
        'codex-local': { model: 'gpt-6.2-sol', effort: 'low' },
      },
    };

    const research = resolveTaskMemberConfigs({
      taskId: 'task-research',
      globalConfigs: GLOBAL_DEFAULTS,
      taskConfigsById,
    });
    const light = resolveTaskMemberConfigs({
      taskId: 'task-light',
      globalConfigs: GLOBAL_DEFAULTS,
      taskConfigsById,
    });

    expect(research['claude-vps']).toEqual({ model: 'opus', effort: 'max' });
    expect(research['codex-local']).toEqual({ model: 'gpt-6.3-astra', effort: 'persistent' });
    expect(light['claude-vps']).toEqual({ model: 'haiku', effort: 'low' });
    expect(light['codex-local']).toEqual({ model: 'gpt-6.2-sol', effort: 'low' });
  });

  it('infers per-provider model & effort from historical runs for existing pre-upgrade chats', () => {
    const resolved = resolveTaskMemberConfigs({
      taskId: 'task-old',
      globalConfigs: GLOBAL_DEFAULTS,
      taskConfigsById: {},
      taskRuns: [
        { taskId: 'task-old', provider: 'claude-vps', model: 'opus', effort: 'high' },
        { taskId: 'task-old', provider: 'claude-vps', model: 'sonnet', effort: 'low' },
        { taskId: 'task-other', provider: 'codex-local', model: 'gpt-6.3-astra', effort: 'persistent' },
      ],
    });

    // Uses latest run for claude-vps in task-old, ignores task-other, falls back to global for unused providers
    expect(resolved['claude-vps']).toEqual({ model: 'sonnet', effort: 'low' });
    expect(resolved['codex-local']).toEqual({ model: 'gpt-6.2-sol', effort: 'medium' });
    expect(resolved['gemini-local']).toEqual({ model: 'gemini-helium', effort: 'low' });
  });

  it('supports GPT-6.3-Astra persistent effort and safely clamps for other models', () => {
    expect(clampEffortForModel('codex-local', 'gpt-6.3-astra', 'persistent')).toBe('persistent');
    expect(clampEffortForModel('codex-local', 'gpt-6.2-sol', 'persistent')).toBe('ultra');
    expect(clampEffortForModel('claude-vps', 'opus', 'persistent')).toBe('max');
    expect(clampEffortForModel('gemini-local', 'gemini-4-neon', 'persistent')).toBe('xhigh');
    expect(clampEffortForModel('gemini-local', 'gemini-helium', 'max')).toBe('xhigh');
  });

  it('registers Gemini Helium and normalizes helium/retired aliases cleanly', () => {
    const helium = PROVIDER_MODELS['gemini-local'].find((m) => m.id === 'gemini-helium');
    expect(helium).toBeDefined();
    expect(helium?.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(normalizeModelId('gemini-local', 'gemini-helium-high')).toBe('gemini-helium');
    expect(normalizeModelId('gemini-local', 'gemini-4-helium')).toBe('gemini-helium');
    expect(normalizeModelId('gemini-local', 'gemini-4-argon')).toBe('gemini-helium');
    expect(normalizeModelId('gemini-local', 'gemini-3.8-flash')).toBe('gemini-helium');
  });
});
