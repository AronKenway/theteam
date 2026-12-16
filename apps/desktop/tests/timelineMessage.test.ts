import { describe, expect, it } from 'vitest';
import {
  BLIND_PROPOSAL_PREFIX,
  HANDOFF_END_MARKER,
  HANDOFF_START_MARKER,
  formatDispatchMessage,
} from '@theteam/shared';
import { parseTimelineMessage, stripHandoffForDisplay } from '../src/lib/timelineMessage';

describe('parseTimelineMessage', () => {
  it('renders Blind Proposal initial prompt as a real right-side user bubble with clean text', () => {
    const wrapped = [
      `${BLIND_PROPOSAL_PREFIX} · 独立视角]`,
      '帮我设计一套 Claude Desktop 暖纸感编辑风格的 UI 主题体系',
      '',
      '（协作规则：当前为「背靠背盲出方案」，其他模型正在彼此隔离的条件下同步独立作答。请你完全从第一性原理出发，仅基于上述用户原话与客观项目背景，给出清晰可执行的独立方案、核心权衡与容易忽略的盲区；不需要输出 Handoff 标记。）',
    ].join('\n');

    const parsed = parseTimelineMessage(wrapped);
    expect(parsed.isSystemTurn).toBe(false);
    expect(parsed.systemBanner).toBeNull();
    expect(parsed.userCollabBadge).toBe('背靠背盲出 · 彼此隔离');
    expect(parsed.displayUserText).toBe('帮我设计一套 Claude Desktop 暖纸感编辑风格的 UI 主题体系');
  });

  it('keeps Blind Proposal Phase-2 auto-fusion as a centered system banner', () => {
    const fusion = [
      `${BLIND_PROPOSAL_PREFIX} · 自动汇总融合]`,
      '原始需求：帮我设计 UI 主题体系',
      '',
      '以下是各位协作者在彼此完全隔离下独立给出的方案：',
    ].join('\n');

    const parsed = parseTimelineMessage(fusion);
    expect(parsed.isSystemTurn).toBe(true);
    expect(parsed.systemBanner).toBe('背靠背盲出 · 自动汇总融合');
    expect(parsed.userCollabBadge).toBeNull();
    expect(parsed.systemPreview).toContain('原始需求：帮我设计 UI 主题体系');
  });

  it('renders Roundtable Round 1 as a real user bubble with clean topic and keeps Round 2+ as system banners', () => {
    const round1 = [
      '[多模型圆桌协商 · 第 1 轮 · 背靠背独立提案]',
      '议题：我们该如何拆分前后端模块？',
      '',
      '这是第 1 轮背靠背独立提案，你尚未看到其他模型的意见。请基于项目上下文给出：',
      '1. 你的核心方案与关键设计理由；',
    ].join('\n');

    const parsed1 = parseTimelineMessage(round1);
    expect(parsed1.isSystemTurn).toBe(false);
    expect(parsed1.systemBanner).toBeNull();
    expect(parsed1.userCollabBadge).toBe('圆桌协商 · 第 1 轮');
    expect(parsed1.displayUserText).toBe('我们该如何拆分前后端模块？');

    const round2 = [
      '[多模型圆桌协商 · 第 2 轮 · 交叉质询与辩论]',
      '原始议题：我们该如何拆分前后端模块？',
      '',
      '下面是上一轮各参与模型的完整观点：',
    ].join('\n');

    const parsed2 = parseTimelineMessage(round2);
    expect(parsed2.isSystemTurn).toBe(true);
    expect(parsed2.systemBanner).toBe('多模型圆桌协商 · 第 2 轮 · 交叉质询与辩论');
  });

  it('keeps peer dispatch and peer consult as centered system banners', () => {
    const dispatched = formatDispatchMessage('Claude', '检查一下构建脚本');
    const parsedDispatch = parseTimelineMessage(dispatched);
    expect(parsedDispatch.isSystemTurn).toBe(true);
    expect(parsedDispatch.systemBanner).toBe('模型派发 · 来自 Claude');

    const blindPeer = '[背靠背盲评求助 · 来自 Claude 的无偏见第二视角请求]\n请审阅架构风险';
    const parsedPeer = parseTimelineMessage(blindPeer);
    expect(parsedPeer.isSystemTurn).toBe(true);
    expect(parsedPeer.systemBanner).toBe('背靠背盲评求助 · 来自 Claude 的无偏见第二视角请求');
  });

  it('renders silent ask-user fallback replies as quiet system pills instead of loud user bubbles', () => {
    const msg = '[交互选择已确认]\n我选：B91 抛光不锈钢 + B92 机加工不锈钢';
    const parsed = parseTimelineMessage(msg);
    expect(parsed.isSystemTurn).toBe(true);
    expect(parsed.systemBanner).toBe('已确认选择');
    expect(parsed.systemPreview).toBe('B91 抛光不锈钢 + B92 机加工不锈钢');

    // Multi-question replies must skip the dummy "我的选择：" header line in preview
    const multiMsg = '[交互选择已确认]\n我的选择：\n1. 图案数算法 → 改用交叉口径\n2. 二维交叉工况 → 不补';
    const parsedMulti = parseTimelineMessage(multiMsg);
    expect(parsedMulti.isSystemTurn).toBe(true);
    expect(parsedMulti.systemPreview).toContain('改用交叉口径');
    expect(parsedMulti.systemPreview).not.toBe('我的选择：');
  });

  it('leaves normal user messages untouched', () => {
    const parsed = parseTimelineMessage('检查一下你的状态和订阅');
    expect(parsed.isSystemTurn).toBe(false);
    expect(parsed.systemBanner).toBeNull();
    expect(parsed.userCollabBadge).toBeNull();
    expect(parsed.displayUserText).toBe('检查一下你的状态和订阅');
  });
});

describe('stripHandoffForDisplay', () => {
  it('returns plain replies byte-identical when no handoff markers are present', () => {
    const reply = '已经帮你重新提交了任务。\n\n---\n\n下一步等待进程池起来。';
    expect(stripHandoffForDisplay(reply)).toBe(reply);
  });

  it('hides completed handoff block and dangling trailing separator', () => {
    const raw = [
      '已经帮你重新提交了第 1 个任务 `bc0a89d4b18b`。',
      '',
      '---',
      '',
      HANDOFF_START_MARKER,
      '## 本轮完成',
      '- 重新提交任务',
      '## 关键改动与决策',
      '- 不超过 40 进程',
      '## 待办与风险',
      '- 观察日志',
      HANDOFF_END_MARKER,
    ].join('\n');

    expect(stripHandoffForDisplay(raw)).toBe('已经帮你重新提交了第 1 个任务 `bc0a89d4b18b`。');
  });

  it('preserves Setext headings while stripping handoff tail', () => {
    const raw = `最终结论\n---\n\n${HANDOFF_START_MARKER}\n## 本轮完成\n- ok\n${HANDOFF_END_MARKER}`;
    expect(stripHandoffForDisplay(raw)).toBe('最终结论\n---');
  });

  it('hides streaming handoff content before the closing marker arrives', () => {
    const streaming = `处理完成了。\n\n${HANDOFF_START_MARKER}\n## 本轮完成\n- 正在写交接`;
    expect(stripHandoffForDisplay(streaming)).toBe('处理完成了。');
  });

  it('prevents partial start marker fragments from flashing during streaming', () => {
    const partial = '处理完成了。\n\n<!-- MYHARNESS_HAND';
    expect(stripHandoffForDisplay(partial)).toBe('处理完成了。');
  });

  it('shows compact archive note for handoff-only redistill runs', () => {
    const onlyHandoff = `${HANDOFF_START_MARKER}\n## 本轮完成\n- 提炼完成\n${HANDOFF_END_MARKER}`;
    expect(stripHandoffForDisplay(onlyHandoff)).toBe('> 已归档至 `handoff.md`（可在右侧上下文面板查看）');

    const streamingOnlyHandoff = `${HANDOFF_START_MARKER}\n## 本轮完成\n- 提炼中`;
    expect(stripHandoffForDisplay(streamingOnlyHandoff)).toBe('> 正在归档至 `handoff.md`…');
  });
});
