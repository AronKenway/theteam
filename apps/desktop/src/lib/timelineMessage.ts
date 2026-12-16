import {
  BLIND_PROPOSAL_PREFIX,
  HANDOFF_END_MARKER,
  HANDOFF_START_MARKER,
  parseDispatchMessage,
} from '@theteam/shared';

export interface ParsedTimelineMessage {
  /** True when the turn is triggered automatically by a model or orchestration follow-up (renders a centered pill). */
  isSystemTurn: boolean;
  /** Banner title shown in the centered pill when `isSystemTurn` is true. */
  systemBanner: string | null;
  /** Compact collaboration pill shown next to @mentions above the user's right-side chat bubble. */
  userCollabBadge: string | null;
  /** Clean user-authored text shown in the right-side chat bubble (and used for edit/retract/branch/retry). */
  displayUserText: string;
  /** One-line preview shown below a collapsed system banner. */
  systemPreview: string | null;
  /** Full expandable body for a system banner. */
  systemBody: string | null;
  /** Expand/collapse toggle label for a system banner. */
  expandLabel: string;
  /** Parsed peer dispatch info when this turn came from `peer_dispatch`. */
  dispatchInfo: ReturnType<typeof parseDispatchMessage>;
}

const BLIND_FUSION_HEADER = `${BLIND_PROPOSAL_PREFIX} · 自动汇总融合]`;
const ROUNDTABLE_FIRST_ROUND_PREFIX = '[多模型圆桌协商 · 第 1 轮';

function stripFirstLine(msg: string): string {
  const nl = msg.indexOf('\n');
  return nl >= 0 ? msg.slice(nl + 1).trim() : '';
}

function extractBlindProposalUserPrompt(msg: string): string {
  const body = stripFirstLine(msg);
  if (!body) return msg;
  const stripped = body.replace(/\n\n（协作规则：[\s\S]*$/, '').trim();
  return stripped || body;
}

function extractRoundtableFirstRoundTopic(msg: string): string {
  const body = stripFirstLine(msg);
  if (!body) return msg;
  const stripped = body
    .replace(/^议题：\s*/, '')
    .replace(/\n\n这是第 1 轮背靠背独立提案[\s\S]*$/, '')
    .trim();
  return stripped || body;
}

/**
 * Classifies a stored `run.userMessage` so that:
 * - User-initiated collaboration turns (Blind Proposal initial prompt, Roundtable Round 1 topic)
 *   render as the user's OWN right-side chat bubble with clean text + a compact collaboration badge.
 * - Automated system/model turns (peer dispatch, peer consult, Blind Proposal Phase-2 auto-fusion,
 *   Roundtable Round 2+/synthesis, AI research card drafts) render as centered system banners.
 */
export function parseTimelineMessage(msg: string): ParsedTimelineMessage {
  const dispatchInfo = parseDispatchMessage(msg);
  if (dispatchInfo) {
    return {
      isSystemTurn: true,
      systemBanner: `模型派发 · 来自 ${dispatchInfo.fromDisplay}`,
      userCollabBadge: null,
      displayUserText: msg,
      systemPreview: dispatchInfo.instruction.replace(/\s+/g, ' ').trim() || null,
      systemBody: dispatchInfo.instruction || null,
      expandLabel: '派发指令',
      dispatchInfo,
    };
  }

  if (msg.startsWith(BLIND_FUSION_HEADER)) {
    const body = stripFirstLine(msg);
    const firstLine = body.split('\n').find((line) => line.trim())?.trim() || '';
    return {
      isSystemTurn: true,
      systemBanner: '背靠背盲出 · 自动汇总融合',
      userCollabBadge: null,
      displayUserText: msg,
      systemPreview: firstLine || body.replace(/\s+/g, ' ').trim() || null,
      systemBody: body || null,
      expandLabel: '汇总指令',
      dispatchInfo: null,
    };
  }

  if (msg.startsWith(BLIND_PROPOSAL_PREFIX)) {
    return {
      isSystemTurn: false,
      systemBanner: null,
      userCollabBadge: '背靠背盲出 · 彼此隔离',
      displayUserText: extractBlindProposalUserPrompt(msg),
      systemPreview: null,
      systemBody: null,
      expandLabel: '原始需求',
      dispatchInfo: null,
    };
  }

  if (msg.startsWith(ROUNDTABLE_FIRST_ROUND_PREFIX)) {
    return {
      isSystemTurn: false,
      systemBanner: null,
      userCollabBadge: '圆桌协商 · 第 1 轮',
      displayUserText: extractRoundtableFirstRoundTopic(msg),
      systemPreview: null,
      systemBody: null,
      expandLabel: '圆桌议题',
      dispatchInfo: null,
    };
  }

  if (msg.startsWith('[多模型圆桌协商')) {
    const header = msg.split('\n')[0].replace(/^\[|\]$/g, '');
    const body = stripFirstLine(msg);
    return {
      isSystemTurn: true,
      systemBanner: header,
      userCollabBadge: null,
      displayUserText: msg,
      systemPreview: body.replace(/\s+/g, ' ').trim() || null,
      systemBody: body || null,
      expandLabel: '圆桌议题',
      dispatchInfo: null,
    };
  }

  if (msg.startsWith('[跨模型实时协商') || msg.startsWith('[背靠背盲评求助')) {
    const header = msg.split('\n')[0].replace(/^\[|\]$/g, '');
    const body = stripFirstLine(msg);
    return {
      isSystemTurn: true,
      systemBanner: header,
      userCollabBadge: null,
      displayUserText: msg,
      systemPreview: body.replace(/\s+/g, ' ').trim() || null,
      systemBody: body || null,
      expandLabel: '协商内容',
      dispatchInfo: null,
    };
  }

  if (msg.startsWith('[研究树 · AI 起草')) {
    const header = msg.split('\n')[0].replace(/^\[|\]$/g, '');
    const body = stripFirstLine(msg);
    return {
      isSystemTurn: true,
      systemBanner: header,
      userCollabBadge: null,
      displayUserText: msg,
      systemPreview: body.replace(/\s+/g, ' ').trim() || null,
      systemBody: body || null,
      expandLabel: '起草指令',
      dispatchInfo: null,
    };
  }

  if (msg.startsWith('[交互选择已确认]')) {
    const body = stripFirstLine(msg);
    const meaningfulLines = body
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => Boolean(line) && !/^我的选择[：:]?$/.test(line));
    const preview =
      meaningfulLines
        .map((l) => l.replace(/^我选[：:]\s*/, ''))
        .join(' · ')
        .slice(0, 140) ||
      body.replace(/\s+/g, ' ').trim() ||
      null;
    return {
      isSystemTurn: true,
      systemBanner: '已确认选择',
      userCollabBadge: null,
      displayUserText: msg,
      systemPreview: preview,
      systemBody: body || null,
      expandLabel: '选择明细',
      dispatchInfo: null,
    };
  }

  if (msg.startsWith('[远程算力任务完成回报')) {
    const header = msg.split('\n')[0].replace(/^\[|\]$/g, '');
    const body = stripFirstLine(msg);
    const firstLine = body.split('\n').find((line) => line.trim())?.trim() || '';
    return {
      isSystemTurn: true,
      systemBanner: header,
      userCollabBadge: null,
      displayUserText: msg,
      systemPreview: firstLine || body.replace(/\s+/g, ' ').trim() || null,
      systemBody: body || null,
      expandLabel: '任务回报与日志',
      dispatchInfo: null,
    };
  }

  return {
    isSystemTurn: false,
    systemBanner: null,
    userCollabBadge: null,
    displayUserText: msg,
    systemPreview: null,
    systemBody: null,
    expandLabel: '内容',
    dispatchInfo: null,
  };
}

/**
 * Strips internal `<handoff_protocol>` blocks (`HANDOFF_START_MARKER` .. `HANDOFF_END_MARKER`)
 * from assistant replies before displaying or copying them, so the chat timeline only shows
 * the assistant's natural response while backend persistence (`handoff.md`) stays unaffected.
 */
export function stripHandoffForDisplay(content: string): string {
  if (!content) return '';

  let result = content;
  let strippedAny = false;
  let hasClosedHandoff = false;
  let hasOpenHandoff = false;

  while (true) {
    const startIdx = result.indexOf(HANDOFF_START_MARKER);
    if (startIdx === -1) break;
    const endIdx = result.indexOf(HANDOFF_END_MARKER, startIdx + HANDOFF_START_MARKER.length);
    if (endIdx === -1) {
      result = result.slice(0, startIdx);
      strippedAny = true;
      hasOpenHandoff = true;
      break;
    }
    const before = result.slice(0, startIdx).trimEnd();
    const after = result.slice(endIdx + HANDOFF_END_MARKER.length).trimStart();
    result = before && after ? `${before}\n\n${after}` : before || after;
    strippedAny = true;
    hasClosedHandoff = true;
  }

  // While streaming, prevent partial marker fragments (e.g. "<!-- MYHARNESS_HAND") from flashing at the tail.
  if (!hasOpenHandoff) {
    const minPrefixLen = 6; // "<!-- M"
    for (let len = HANDOFF_START_MARKER.length - 1; len >= minPrefixLen; len--) {
      if (result.endsWith(HANDOFF_START_MARKER.slice(0, len))) {
        result = result.slice(0, result.length - len);
        strippedAny = true;
        hasOpenHandoff = true;
        break;
      }
    }
  }

  if (!strippedAny) {
    return content;
  }

  // Trim trailing whitespace and any standalone horizontal rule emitted purely before the hidden handoff tail.
  result = result
    .trimEnd()
    .replace(/(?:\r?\n){2,}[ \t]*(?:---+|\*\*\*+|___+)[ \t]*$/, '')
    .trimEnd();

  if (result.trim().length > 0) {
    return result;
  }

  if (hasClosedHandoff) {
    return '> 已归档至 `handoff.md`（可在右侧上下文面板查看）';
  }
  return '> 正在归档至 `handoff.md`…';
}
