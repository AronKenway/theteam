import type { GoalSession, GoalStepItem } from '@theteam/shared';

export const GOAL_COMPLETE_MARKER = '[[GOAL_COMPLETE]]';
export const GOAL_BLOCKED_MARKER = '[[GOAL_BLOCKED]]';
export const GOAL_VERIFY_NEEDS_FIX_MARKER = '[[VERIFY_NEEDS_FIX]]';
export const GOAL_STEPS_START = '<!-- GOAL_STEPS_START -->';
export const GOAL_STEPS_END = '<!-- GOAL_STEPS_END -->';

export interface ParsedGoalSignals {
  complete: boolean;
  blocked: boolean;
  hasAskUserCard: boolean;
  steps: GoalStepItem[] | null;
  summary: string;
}

export function parseGoalControlSignals(rawText: string): ParsedGoalSignals {
  const text = rawText || '';
  const hasAskUserCard = /```ask-user\b/i.test(text);
  const blocked = text.includes(GOAL_BLOCKED_MARKER) || hasAskUserCard;
  const complete = !blocked && text.includes(GOAL_COMPLETE_MARKER);

  let steps: GoalStepItem[] | null = null;
  const startIdx = text.indexOf(GOAL_STEPS_START);
  const endIdx = text.indexOf(GOAL_STEPS_END);
  if (startIdx !== -1 && endIdx > startIdx) {
    const block = text.slice(startIdx + GOAL_STEPS_START.length, endIdx);
    const parsed: GoalStepItem[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      const m = rawLine.trim().match(/^[-*]\s*\[([ xX/~!])\]\s+(.+)$/);
      if (!m) continue;
      const mark = m[1].toLowerCase();
      const title = m[2].trim().slice(0, 120);
      if (!title) continue;
      const status: GoalStepItem['status'] =
        mark === 'x'
          ? 'done'
          : mark === '/' || mark === '~'
            ? 'in_progress'
            : mark === '!'
              ? 'blocked'
              : 'pending';
      parsed.push({ title, status });
    }
    if (parsed.length > 0) {
      steps = parsed.slice(0, 12);
    }
  }

  const cleanSummary = text
    .replace(/<!--\s*MYHARNESS_HANDOFF_START\s*-->[\s\S]*?<!--\s*MYHARNESS_HANDOFF_END\s*-->/g, '')
    .replace(/<!--\s*GOAL_STEPS_START\s*-->[\s\S]*?<!--\s*GOAL_STEPS_END\s*-->/g, '')
    .replace(/```ask-user[\s\S]*?```/gi, '')
    .replace(/\[\[GOAL_(?:COMPLETE|BLOCKED)\]\]/g, '')
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' ')
    .slice(0, 180);

  return {
    complete,
    blocked,
    hasAskUserCard,
    steps,
    summary: cleanSummary,
  };
}

export function buildGoalIterationHiddenContext(
  goal: GoalSession,
  opts: {
    iteration: number;
    reason: 'start' | 'continue' | 'compute-finished' | 'user-reply' | 'verify-feedback';
    watchSummary?: string;
    peerFeedback?: string;
  },
): string {
  const stepsLines =
    goal.steps.length > 0
      ? [
          '当前已知阶段清单：',
          ...goal.steps.map((s) => {
            const box =
              s.status === 'done'
                ? '[x]'
                : s.status === 'in_progress'
                  ? '[/]'
                  : s.status === 'blocked'
                    ? '[!]'
                    : '[ ]';
            return `- ${box} ${s.title}`;
          }),
        ]
      : [];

  const reasonNote =
    opts.reason === 'compute-finished' && opts.watchSummary
      ? `后台算力任务刚刚结束，请基于以下结果继续分析、验收并推进剩余目标：\n${opts.watchSummary}`
      : opts.reason === 'verify-feedback' && opts.peerFeedback
        ? `队友只读复核发现了以下待修问题，请逐项核查修复并重新实测验证：\n${opts.peerFeedback}`
        : opts.reason === 'continue'
          ? '上一轮尚未宣布全部完成。请直接承接上轮进展继续执行剩余步骤与实测验证，不要停下来客套询问“是否继续”。'
          : opts.reason === 'user-reply'
            ? '用户已回应你的提问或给出补充决策，请直接按用户最新选择继续推进目标直到完成。'
            : '这是 Goal 长程自主模式的第 1 轮，请先规划精简步骤清单并立即动手推进。';

  return [
    `<goal_mode iteration="${opts.iteration}/${goal.maxIterations}">`,
    `【终极目标】${goal.goalText}`,
    '',
    reasonNote,
    ...(stepsLines.length > 0 ? ['', ...stepsLines] : []),
    '',
    '【Goal 模式硬执行规范】',
    '1. 持续彻底推进并做真实验证（运行代码/测试/核查数据与产物），**未真正完成并实测验证前绝不提前交差**，也不要停下来问“接下来要不要继续”。',
    '2. 每轮回复末尾（Handoff 之前）更新进度清单：',
    GOAL_STEPS_START,
    '- [x] 已完成步骤',
    '- [/] 进行中步骤',
    '- [ ] 待办步骤',
    GOAL_STEPS_END,
    `3. 当且仅当目标**全部达成且经过实测验证**时，在回复末尾独立一行输出：\`${GOAL_COMPLETE_MARKER}\``,
    `4. 若遇到必须由用户本人拍板的分岔，直接调用原生交互选择工具（如 \`ask_user_question\` / \`ask_question\` / \`request_user_input\`，禁止输出旧版 \`\`\`ask-user 代码块），拿到用户选择后直接继续推进；仅当缺少外部账号/数据/人工前置条件无法继续时，说明卡点并在末尾独立一行输出 \`${GOAL_BLOCKED_MARKER}\`，系统会干净暂停等你回复后自动续推。`,
    '5. 若通过 `compute_run` 派出了长耗时后台算力任务并转入后台，简洁汇报 `jobId` 后直接结束本轮即可——Goal 模式会以 0 Token 挂起，任务算完后自动唤醒你进入下一轮。',
    '</goal_mode>',
  ].join('\n');
}

export function buildGoalPeerVerifyPrompt(goal: GoalSession, primaryFinalText: string): string {
  const excerpt = primaryFinalText
    .replace(/<!--\s*MYHARNESS_HANDOFF_START\s*-->[\s\S]*?<!--\s*MYHARNESS_HANDOFF_END\s*-->/g, '')
    .trim()
    .slice(0, 6000);
  return [
    '你正在执行 Goal 模式的**只读最终验收复核**（严禁修改文件）。',
    `【原定目标】${goal.goalText}`,
    '',
    '【主执行模型声称已完成并提交的总结】',
    excerpt,
    '',
    '请独立核对工作区代码、产物或实测数据，判断目标是否真的完整达成、有无遗漏边界条件、单位/逻辑错误或未验证声明：',
    '- 若核查通过无实质缺陷：直接给出简短验收结论即可；',
    `- 若发现明确缺陷或未达标项：列出具体问题与文件路径，并在末尾独立一行输出 \`${GOAL_VERIFY_NEEDS_FIX_MARKER}\`（系统会自动退回主执行模型修复）。`,
  ].join('\n');
}
