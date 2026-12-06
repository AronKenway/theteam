import { BLIND_PROPOSAL_PREFIX, parseDispatchMessage } from '@theteam/shared';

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
