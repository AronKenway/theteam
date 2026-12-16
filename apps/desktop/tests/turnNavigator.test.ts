import { describe, expect, it } from 'vitest';
import {
  buildTurnNavItems,
  clampPopoverTop,
  stripMarkdownForPreview,
  type TurnNavBubbleMeta,
  type TurnNavSourceRun,
} from '../src/lib/turnNavigator';
import { HANDOFF_END_MARKER, HANDOFF_START_MARKER } from '@theteam/shared';

function makeRun(overrides: Partial<TurnNavSourceRun['record']> & { text?: string }): TurnNavSourceRun {
  const { text, ...rec } = overrides;
  return {
    record: {
      id: rec.id ?? 'run-1',
      provider: rec.provider ?? 'claude-vps',
      userMessage: rec.userMessage ?? '你好',
      finalText: rec.finalText ?? '',
      status: rec.status ?? 'completed',
      startedAt: rec.startedAt ?? '2026-12-16T08:00:00.000Z',
      attachments: rec.attachments,
    },
    text,
  };
}

describe('turnNavigator helpers', () => {
  it('strips handoff blocks, markdown syntax, links, and ask-user blocks from preview text', () => {
    const raw = [
      '## 结论概览',
      '按上一版的布局做 **9 英寸版**，参考 [SolidWorks 下载页](https://example.com/sw) 并运行 `run_sim.py`。',
      '',
      '```ask-user',
      '{"questions":[{"question":"选哪个","options":["A","B"]}]}',
      '```',
      '',
      `${HANDOFF_START_MARKER}\n内部交接内容不应出现\n${HANDOFF_END_MARKER}`,
    ].join('\n');

    const cleaned = stripMarkdownForPreview(raw);
    expect(cleaned).toContain('结论概览');
    expect(cleaned).toContain('按上一版的布局做 9 英寸版');
    expect(cleaned).toContain('SolidWorks 下载页');
    expect(cleaned).toContain('run_sim.py');
    expect(cleaned).not.toContain('https://example.com/sw');
    expect(cleaned).not.toContain('内部交接内容不应出现');
    expect(cleaned).not.toContain('ask-user');
  });

  it('merges consecutive multi-@ broadcast runs into a single navigable turn with all providers', () => {
    const runs: TurnNavSourceRun[] = [
      makeRun({
        id: 'r1',
        provider: 'claude-vps',
        userMessage: '接下来我要做一个 9inch 燃烧室\n需要确认加工精度',
        finalText: '按上一版的布局做 9 英寸版，下载 4 个 SolidWorks 零件文件就够了。',
      }),
      makeRun({
        id: 'r2',
        provider: 'gemini-local',
        userMessage: '接下来我要做一个 9inch 燃烧室\n需要确认加工精度',
        finalText: 'Gemini 补充建议：注意密封面粗糙度。',
      }),
      makeRun({
        id: 'r3',
        provider: 'codex-local',
        userMessage: '回复一下',
        finalText: '可以这样回复：目前主要是结构可行性模型。',
      }),
    ];
    const meta: TurnNavBubbleMeta[] = [
      { hideUserBubble: false, mentionProvidersKey: 'claude-vps,gemini-local' },
      { hideUserBubble: true, mentionProvidersKey: 'gemini-local' },
      { hideUserBubble: false, mentionProvidersKey: 'codex-local' },
    ];

    const items = buildTurnNavItems(runs, meta);
    expect(items).toHaveLength(2);
    expect(items[0].runId).toBe('r1');
    expect(items[0].runIds).toEqual(['r1', 'r2']);
    expect(items[0].turnNumber).toBe(1);
    expect(items[0].title).toBe('接下来我要做一个 9inch 燃烧室');
    expect(items[0].snippet).toContain('按上一版的布局做 9 英寸版');
    expect(items[0].providers).toEqual(['claude-vps', 'gemini-local']);

    expect(items[1].runId).toBe('r3');
    expect(items[1].turnNumber).toBe(2);
    expect(items[1].title).toBe('回复一下');
    expect(items[1].snippet).toContain('可以这样回复');
  });

  it('handles attachment-only user prompts and system turns cleanly', () => {
    const runs: TurnNavSourceRun[] = [
      makeRun({
        id: 'r-img',
        provider: 'claude-vps',
        userMessage: '',
        attachments: [{ id: 'a1', name: 'chamber.png', mimeType: 'image/png', size: 1200, isImage: true }],
        status: 'running',
      }),
      makeRun({
        id: 'r-sys',
        provider: 'claude-vps',
        userMessage: '[交互选择已确认]\n我选：今晚开跑，明早停',
        finalText: '收到，已按今晚开跑方案启动。',
      }),
    ];
    const meta: TurnNavBubbleMeta[] = [
      { hideUserBubble: false, mentionProvidersKey: 'claude-vps' },
      { hideUserBubble: false, mentionProvidersKey: 'claude-vps' },
    ];

    const items = buildTurnNavItems(runs, meta);
    expect(items).toHaveLength(2);
    expect(items[0].title).toBe('[图片] chamber.png');
    expect(items[0].snippet).toBe('正在思考与生成…');
    expect(items[0].isRunning).toBe(true);

    expect(items[1].isSystemTurn).toBe(true);
    expect(items[1].title).toBe('已确认选择');
    expect(items[1].snippet).toContain('收到，已按今晚开跑方案启动');
  });

  it('clamps floating popover vertical position inside viewport bounds', () => {
    expect(clampPopoverTop(20, 140, 800)).toBe(16);
    expect(clampPopoverTop(790, 140, 800)).toBe(800 - 140 - 16);
    expect(clampPopoverTop(400, 140, 800)).toBe(330);
  });
});
