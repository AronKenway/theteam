import type { AttachmentItem, ProviderId, RunRecord } from '@theteam/shared';
import { parseTimelineMessage, stripHandoffForDisplay } from './timelineMessage';

export interface TurnNavSourceRun {
  record: Pick<
    RunRecord,
    'id' | 'provider' | 'userMessage' | 'finalText' | 'status' | 'startedAt' | 'attachments'
  >;
  text?: string;
}

export interface TurnNavBubbleMeta {
  hideUserBubble: boolean;
  mentionProvidersKey: string;
}

export interface TurnNavItem {
  /** Anchor run ID (matches `data-turn-run-id` on the DOM turn row). */
  runId: string;
  /** All run IDs grouped into this logical turn (e.g., multi-@ broadcast replies). */
  runIds: string[];
  /** 1-based display index among currently loaded turns. */
  turnNumber: number;
  /** Primary bold 1-line title (user prompt first line, or system banner). */
  title: string;
  /** Secondary 2-3 line snippet (assistant reply excerpt, or user body fallback). */
  snippet: string;
  /** Providers involved in this turn. */
  providers: ProviderId[];
  /** True when this turn is an automated system/dispatch/roundtable step. */
  isSystemTurn: boolean;
  /** True if any run in this turn is currently streaming. */
  isRunning: boolean;
  /** ISO timestamp of turn start. */
  startedAt: string;
  /** Optional collaboration badge (e.g., 背靠背盲出 / 圆桌协商). */
  badge?: string;
}

const BOOKMARKS_STORAGE_KEY = 'theteam.turnBookmarks.v1';
const MAX_BOOKMARKED_TASKS = 120;

/**
 * Strips common Markdown / code / handoff syntax to yield a clean plain-text excerpt
 * suitable for the 2-3 line hover preview card.
 */
export function stripMarkdownForPreview(raw: string, maxChars = 190): string {
  if (!raw) return '';
  let text = stripHandoffForDisplay(raw);
  // Remove fenced ```ask-user / ```connector-card blocks entirely and collapse other code fences
  text = text.replace(/```(?:ask-user|connector-card)[\s\S]*?```/gi, '');
  text = text.replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_m, inner: string) => {
    const firstCodeLine = inner
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    return firstCodeLine ? ` ${firstCodeLine} ` : ' [代码] ';
  });
  // Unwrap Markdown images & links: ![alt](url) -> alt, [label](url) -> label
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt.trim() ? `[${alt.trim()}]` : '[图片]'));
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Strip inline formatting symbols (headings, blockquotes, bold/italic/code, list markers)
  text = text
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\[\[GOAL_COMPLETE\]\]|\[\[GRILL_ME_READY\]\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function summarizeAttachments(attachments?: AttachmentItem[]): string {
  if (!attachments || attachments.length === 0) return '';
  const imgs = attachments.filter((a) => a.isImage);
  const files = attachments.filter((a) => !a.isImage);
  const parts: string[] = [];
  if (imgs.length > 0) {
    parts.push(imgs.length === 1 ? `[图片] ${imgs[0].name || '截图'}` : `[${imgs.length} 张图片]`);
  }
  if (files.length > 0) {
    parts.push(files.length === 1 ? `[附件] ${files[0].name}` : `[${files.length} 个附件]`);
  }
  return parts.join(' · ');
}

function splitUserPromptLines(text: string): { firstLine: string; rest: string } {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return { firstLine: '', rest: '' };
  return {
    firstLine: lines[0],
    rest: lines.slice(1).join(' '),
  };
}

/**
 * Collapses visible timeline runs into logical navigable turns for the left-edge minimap rail.
 * Multi-@ broadcast runs (`hideUserBubble: true`) merge into the preceding logical turn.
 */
export function buildTurnNavItems(
  visibleRuns: TurnNavSourceRun[],
  runBubbleMeta: TurnNavBubbleMeta[],
): TurnNavItem[] {
  const items: TurnNavItem[] = [];

  for (let i = 0; i < visibleRuns.length; i += 1) {
    const run = visibleRuns[i];
    const meta = runBubbleMeta[i];
    const replyRaw = (run.text ?? '') || run.record.finalText || '';

    // Merge consecutive multi-@ broadcast replies into the same logical turn tick
    if (meta?.hideUserBubble && items.length > 0) {
      const prev = items[items.length - 1];
      prev.runIds.push(run.record.id);
      if (!prev.providers.includes(run.record.provider)) {
        prev.providers.push(run.record.provider);
      }
      if (run.record.status === 'running') {
        prev.isRunning = true;
      }
      // If the head run had no reply preview yet, populate it from this sibling reply
      if (!prev.snippet && replyRaw) {
        prev.snippet = stripMarkdownForPreview(replyRaw);
      }
      continue;
    }

    const parsed = parseTimelineMessage(run.record.userMessage || '');
    const replyPreview = stripMarkdownForPreview(replyRaw);

    let title = '';
    let snippet = '';

    if (parsed.isSystemTurn) {
      title = parsed.systemBanner || '系统协作步骤';
      snippet =
        replyPreview ||
        (parsed.systemPreview ? parsed.systemPreview.slice(0, 180) : '') ||
        (run.record.status === 'running' ? '执行中…' : '');
    } else {
      const { firstLine, rest } = splitUserPromptLines(parsed.displayUserText || '');
      const attSummary = summarizeAttachments(run.record.attachments);
      title = firstLine || attSummary || '(空白消息)';
      snippet =
        replyPreview ||
        (rest ? rest.slice(0, 180) : '') ||
        (firstLine && attSummary ? attSummary : '') ||
        (run.record.status === 'running' ? '正在思考与生成…' : '');
    }

    const providers: ProviderId[] = meta?.mentionProvidersKey
      ? (meta.mentionProvidersKey.split(',').filter(Boolean) as ProviderId[])
      : [run.record.provider];

    items.push({
      runId: run.record.id,
      runIds: [run.record.id],
      turnNumber: items.length + 1,
      title,
      snippet,
      providers: providers.length > 0 ? providers : [run.record.provider],
      isSystemTurn: parsed.isSystemTurn,
      isRunning: run.record.status === 'running',
      startedAt: run.record.startedAt,
      badge: parsed.userCollabBadge ?? undefined,
    });
  }

  return items;
}

export function clampPopoverTop(anchorCenterY: number, popoverHeight: number, viewportHeight: number): number {
  const margin = 16;
  const ideal = anchorCenterY - popoverHeight / 2;
  const maxTop = Math.max(margin, viewportHeight - popoverHeight - margin);
  return Math.max(margin, Math.min(maxTop, ideal));
}

export function readTurnBookmarks(taskKey: string): string[] {
  if (!taskKey) return [];
  try {
    const raw = window.localStorage.getItem(BOOKMARKS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const arr = parsed?.[taskKey];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function writeTurnBookmarks(taskKey: string, runIds: string[]): void {
  if (!taskKey) return;
  try {
    const raw = window.localStorage.getItem(BOOKMARKS_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, string[]>) : {};
    const nextMap: Record<string, string[]> = parsed && typeof parsed === 'object' ? { ...parsed } : {};
    if (runIds.length === 0) {
      delete nextMap[taskKey];
    } else {
      nextMap[taskKey] = runIds;
    }
    const keys = Object.keys(nextMap);
    if (keys.length > MAX_BOOKMARKED_TASKS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_BOOKMARKED_TASKS)) {
        delete nextMap[oldKey];
      }
    }
    window.localStorage.setItem(BOOKMARKS_STORAGE_KEY, JSON.stringify(nextMap));
  } catch {
    // ignore storage errors
  }
}
