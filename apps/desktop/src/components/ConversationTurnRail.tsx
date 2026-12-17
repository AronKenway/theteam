import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, ChevronUp, Loader2, Pin } from 'lucide-react';
import type { SideAskNoteRecord } from '@theteam/shared';
import {
  countUnloadedPinnedNotes,
  extractSideAskNoteSummary,
  groupNotesByRunId,
} from '../lib/sideAskNotes';
import {
  buildTurnNavItems,
  clampPopoverTop,
  readTurnBookmarks,
  writeTurnBookmarks,
  type TurnNavBubbleMeta,
  type TurnNavItem,
  type TurnNavSourceRun,
} from '../lib/turnNavigator';
import { GROUP_MEMBERS } from './MemberAvatars';

interface ConversationTurnRailProps {
  taskKey: string;
  visibleRuns: TurnNavSourceRun[];
  runBubbleMeta: TurnNavBubbleMeta[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  pinnedNotes?: SideAskNoteRecord[];
  onOpenPinnedNote?: (note: SideAskNoteRecord) => void;
  hasMoreRuns?: boolean;
  loadingMoreRuns?: boolean;
  remainingEarlierCount?: number;
  onLoadEarlierRuns?: () => void | Promise<void>;
}

function formatShortTime(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    const now = new Date();
    const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    ) {
      return hhmm;
    }
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hhmm}`;
  } catch {
    return '';
  }
}

/**
 * Codex-inspired left-edge floating tick-mark navigator for long conversations.
 * - Renders subtle horizontal ticks along the left gutter of the chat viewport (1 tick per logical turn).
 * - Hovering smoothly magnifies the hovered tick and shows a rich preview popover (user prompt + AI excerpt + bookmark toggle).
 * - Clicking any tick or its preview smoothly scrolls directly to that turn with a brief highlight pulse.
 * - Owns its own scroll-spy & hover state so scrolling or scrubbing NEVER re-renders TimelinePanel.
 */
export const ConversationTurnRail = memo(function ConversationTurnRail({
  taskKey,
  visibleRuns,
  runBubbleMeta,
  scrollContainerRef,
  pinnedNotes = [],
  onOpenPinnedNote,
  hasMoreRuns = false,
  loadingMoreRuns = false,
  remainingEarlierCount = 0,
  onLoadEarlierRuns,
}: ConversationTurnRailProps) {
  const items = useMemo(
    () => buildTurnNavItems(visibleRuns, runBubbleMeta),
    [visibleRuns, runBubbleMeta],
  );
  const notesByRunId = useMemo(() => groupNotesByRunId(pinnedNotes), [pinnedNotes]);
  const visibleRunIdSet = useMemo(
    () => new Set(visibleRuns.map((r) => r.record.id)),
    [visibleRuns],
  );
  const unloadedNotesCount = useMemo(
    () => countUnloadedPinnedNotes(pinnedNotes, visibleRunIdSet),
    [pinnedNotes, visibleRunIdSet],
  );

  const [activeRunId, setActiveRunId] = useState<string | null>(() =>
    items.length > 0 ? items[items.length - 1].runId : null,
  );
  const [hovered, setHovered] = useState<{ index: number; top: number; left: number } | null>(null);
  const [bookmarkedSet, setBookmarkedSet] = useState<Set<string>>(() => new Set(readTurnBookmarks(taskKey)));

  const railRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const flashedElRef = useRef<HTMLElement | null>(null);
  const itemsRef = useRef<TurnNavItem[]>(items);
  itemsRef.current = items;

  // Reload per-conversation bookmarks when switching tasks
  useEffect(() => {
    setBookmarkedSet(new Set(readTurnBookmarks(taskKey)));
    setHovered(null);
  }, [taskKey]);

  // Keep activeRunId valid when items change (default to latest turn)
  useEffect(() => {
    if (items.length === 0) {
      setActiveRunId(null);
      return;
    }
    setActiveRunId((prev) => (prev && items.some((it) => it.runId === prev) ? prev : items[items.length - 1].runId));
  }, [items]);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashedElRef.current?.classList.remove('prism-turn-flash');
    };
  }, []);

  // Passive RAF-throttled scroll spy tracking which turn is currently in the upper viewport
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || items.length < 2) return;

    let rafId: number | null = null;

    const computeActiveTurn = () => {
      rafId = null;
      const curItems = itemsRef.current;
      if (curItems.length === 0) return;

      const containerRect = container.getBoundingClientRect();
      // If scrolled virtually to the bottom, lock cleanly onto the final turn
      if (container.scrollHeight - container.scrollTop - container.clientHeight <= 24) {
        const lastId = curItems[curItems.length - 1].runId;
        setActiveRunId((prev) => (prev === lastId ? prev : lastId));
        return;
      }

      const pivotY = containerRect.top + Math.min(200, containerRect.height * 0.28);
      const rows = container.querySelectorAll<HTMLElement>('[data-turn-run-id]');
      const itemIdSet = new Set(curItems.map((it) => it.runId));

      let chosenId: string | null = null;
      let bestAboveDist = Infinity;
      let firstBelowId: string | null = null;
      let bestBelowDist = Infinity;

      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const rid = row.dataset.turnRunId;
        if (!rid || !itemIdSet.has(rid)) continue;
        const top = row.getBoundingClientRect().top;
        if (top <= pivotY) {
          const dist = pivotY - top;
          if (dist < bestAboveDist) {
            bestAboveDist = dist;
            chosenId = rid;
          }
        } else {
          const dist = top - pivotY;
          if (dist < bestBelowDist) {
            bestBelowDist = dist;
            firstBelowId = rid;
          }
        }
      }

      const resolved = chosenId ?? firstBelowId ?? curItems[0].runId;
      setActiveRunId((prev) => (prev === resolved ? prev : resolved));
    };

    const schedule = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(computeActiveTurn);
    };

    schedule();
    container.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      container.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [scrollContainerRef, items.length]);

  const cancelScheduledClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    cancelScheduledClose();
    closeTimerRef.current = window.setTimeout(() => {
      setHovered(null);
      closeTimerRef.current = null;
    }, 150);
  }, [cancelScheduledClose]);

  const handleTickEnter = useCallback(
    (index: number, el: HTMLButtonElement) => {
      cancelScheduledClose();
      const tickRect = el.getBoundingClientRect();
      const railRect = railRef.current?.getBoundingClientRect();
      const popoverHeight = 132;
      const top = clampPopoverTop(tickRect.top + tickRect.height / 2, popoverHeight, window.innerHeight);
      const left = Math.min(window.innerWidth - 320, (railRect?.right ?? tickRect.right) + 8);
      setHovered({ index, top, left });
    },
    [cancelScheduledClose],
  );

  const jumpToTurn = useCallback(
    (item: TurnNavItem) => {
      const container = scrollContainerRef.current;
      if (!container) return;
      const rows = container.querySelectorAll<HTMLElement>('[data-turn-run-id]');
      let target: HTMLElement | null = null;
      for (let i = 0; i < rows.length; i += 1) {
        if (rows[i].dataset.turnRunId === item.runId) {
          target = rows[i];
          break;
        }
      }
      if (!target) return;

      const containerRect = container.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const nextTop = Math.max(0, container.scrollTop + (targetRect.top - containerRect.top) - 20);
      container.scrollTo({ top: nextTop, behavior: 'smooth' });
      setActiveRunId(item.runId);

      // Gentle highlight pulse so the user's eye locks immediately onto the target turn
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
      if (flashedElRef.current) {
        flashedElRef.current.classList.remove('prism-turn-flash');
      }
      // Force reflow so rapid consecutive clicks on the same turn replay the pulse cleanly
      void target.offsetWidth;
      target.classList.add('prism-turn-flash');
      flashedElRef.current = target;
      flashTimerRef.current = window.setTimeout(() => {
        target?.classList.remove('prism-turn-flash');
        if (flashedElRef.current === target) flashedElRef.current = null;
        flashTimerRef.current = null;
      }, 1250);
    },
    [scrollContainerRef],
  );

  const toggleBookmark = useCallback(
    (runId: string) => {
      setBookmarkedSet((prev) => {
        const next = new Set(prev);
        if (next.has(runId)) {
          next.delete(runId);
        } else {
          next.add(runId);
        }
        writeTurnBookmarks(taskKey, Array.from(next));
        return next;
      });
    },
    [taskKey],
  );

  // Only show once there are at least 2 turns (or older paginated turns / pinned notes available)
  if (items.length < 2 && !hasMoreRuns && pinnedNotes.length === 0) {
    return null;
  }

  const getTurnNotes = (item: TurnNavItem): SideAskNoteRecord[] => {
    const out: SideAskNoteRecord[] = [];
    for (const rid of item.runIds) {
      const list = notesByRunId.get(rid);
      if (list) out.push(...list);
    }
    return out;
  };

  const hoveredItem = hovered !== null ? items[hovered.index] ?? null : null;
  const hoveredBookmarked = hoveredItem ? bookmarkedSet.has(hoveredItem.runId) : false;
  const hoveredNotes = hoveredItem ? getTurnNotes(hoveredItem) : [];

  return (
    <>
      <nav
        ref={railRef}
        aria-label="对话快速定位"
        onMouseEnter={cancelScheduledClose}
        onMouseLeave={scheduleClose}
        className="pointer-events-auto absolute left-1 top-1/2 z-30 flex -translate-y-1/2 flex-col items-start py-1.5 select-none lg:left-2"
      >
        {hasMoreRuns && onLoadEarlierRuns && (
          <button
            type="button"
            disabled={loadingMoreRuns}
            onClick={onLoadEarlierRuns}
            title={
              unloadedNotesCount > 0
                ? `加载更早的对话（含 ${unloadedNotesCount} 条已钉批注${remainingEarlierCount > 0 ? ` · 还有 ${remainingEarlierCount} 轮` : ''}）`
                : remainingEarlierCount > 0
                  ? `加载更早的对话（还有 ${remainingEarlierCount} 轮未加载）`
                  : '加载更早的对话'
            }
            className="relative mb-1 flex h-5 w-6 items-center justify-start pl-0.5 text-[var(--text-muted)] transition hover:text-[var(--accent)] disabled:opacity-50"
          >
            {loadingMoreRuns ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <ChevronUp className="h-3.5 w-3.5" />
            )}
            {unloadedNotesCount > 0 && !loadingMoreRuns && (
              <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-amber-400" />
            )}
          </button>
        )}

        <div className="no-scrollbar flex max-h-[62vh] flex-col items-start overflow-y-auto py-0.5">
          {items.map((item, idx) => {
            const isActive = item.runId === activeRunId;
            const isHovered = hovered?.index === idx;
            const dist = hovered !== null ? Math.abs(hovered.index - idx) : 99;
            const isBookmarked = bookmarkedSet.has(item.runId);
            const turnNotesCount = getTurnNotes(item).length;
            const hasNotes = turnNotesCount > 0;

            // Compute silky magnetic tick width & color (matches Codex left rail aesthetic)
            let widthPx = item.isSystemTurn ? 5 : 8;
            let heightPx = 2;
            if (isBookmarked || hasNotes) widthPx = Math.max(widthPx, 11);
            if (isActive) widthPx = Math.max(widthPx, 13);
            if (dist === 2) widthPx = Math.max(widthPx, 10);
            if (dist === 1) widthPx = Math.max(widthPx, 13);
            if (isHovered) {
              widthPx = 20;
              heightPx = 2.5;
            }

            let barColorClass = 'bg-[var(--text-muted)]/38';
            if (isHovered) {
              barColorClass = isBookmarked || hasNotes ? 'bg-amber-400' : 'bg-[var(--text-primary)]';
            } else if (isBookmarked) {
              barColorClass = isActive ? 'bg-amber-400' : 'bg-amber-400/80';
            } else if (hasNotes) {
              barColorClass = isActive ? 'bg-amber-400' : 'bg-amber-400/75';
            } else if (item.isRunning) {
              barColorClass = 'bg-[var(--accent)]';
            } else if (isActive) {
              barColorClass = 'bg-[var(--text-primary)]/85';
            } else if (dist === 1) {
              barColorClass = 'bg-[var(--text-secondary)]/60';
            } else if (item.isSystemTurn) {
              barColorClass = 'bg-[var(--text-muted)]/26';
            }

            return (
              <button
                key={item.runId}
                type="button"
                aria-label={`跳转到第 ${item.turnNumber} 轮：${item.title.slice(0, 40)}`}
                onMouseEnter={(e) => handleTickEnter(idx, e.currentTarget)}
                onFocus={(e) => handleTickEnter(idx, e.currentTarget)}
                onBlur={scheduleClose}
                onClick={() => jumpToTurn(item)}
                className="group/tick flex h-[11px] w-[28px] shrink-0 cursor-pointer items-center justify-start gap-1 pl-0.5 focus:outline-none"
              >
                <span
                  style={{ width: `${widthPx}px`, height: `${heightPx}px` }}
                  className={`block rounded-full transition-all duration-150 ease-out ${barColorClass} ${
                    item.isRunning ? 'animate-pulse' : ''
                  }`}
                />
                {hasNotes && (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.75)]" />
                )}
              </button>
            );
          })}
        </div>
      </nav>

      {/* Hover Preview Popover (Portal so overflow-hidden parents never clip it) */}
      {hovered && hoveredItem &&
        createPortal(
          <div
            style={{ top: hovered.top, left: hovered.left }}
            onMouseEnter={cancelScheduledClose}
            onMouseLeave={scheduleClose}
            onClick={() => jumpToTurn(hoveredItem)}
            role="button"
            tabIndex={-1}
            className="prism-popover animate-prism-pop fixed z-[65] w-[286px] max-w-[calc(100vw-48px)] cursor-pointer rounded-xl p-3 text-left transition-[top] duration-100 ease-out hover:border-[var(--accent)]/50"
          >
            {/* Header: 1-line bold user prompt + top-right bookmark toggle */}
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1 truncate text-[12.5px] font-semibold leading-snug text-[var(--text-primary)]">
                {hoveredItem.title}
              </div>
              <button
                type="button"
                title={hoveredBookmarked ? '取消书签标记' : '添加书签标记（方便在左侧刻度快速找到）'}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleBookmark(hoveredItem.runId);
                }}
                className={`-mr-1 -mt-0.5 shrink-0 rounded-md p-1 transition ${
                  hoveredBookmarked
                    ? 'text-amber-400 hover:bg-amber-400/12'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Bookmark
                  className="h-3.5 w-3.5"
                  fill={hoveredBookmarked ? 'currentColor' : 'none'}
                />
              </button>
            </div>

            {/* 2-3 line preview snippet */}
            {hoveredItem.snippet && (
              <p className="mt-1.5 line-clamp-3 text-[11.5px] leading-[1.52] text-[var(--text-muted)] break-words">
                {hoveredItem.snippet}
              </p>
            )}

            {/* Pinned Side-Ask Margin Tips Preview (click to jump + open) */}
            {hoveredNotes.length > 0 && (
              <div className="mt-2 space-y-1 rounded-lg border border-amber-500/30 bg-amber-500/8 p-1.5">
                <div className="flex items-center gap-1 text-[10px] font-semibold text-amber-400">
                  <Pin className="h-2.5 w-2.5" />
                  <span>{hoveredNotes.length} 条侧边批注（点击直达）</span>
                </div>
                {hoveredNotes.slice(0, 3).map((note) => {
                  const s = extractSideAskNoteSummary(note);
                  return (
                    <button
                      key={note.id}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        jumpToTurn(hoveredItem);
                        setHovered(null);
                        onOpenPinnedNote?.(note);
                      }}
                      className="block w-full truncate rounded px-1.5 py-0.5 text-left text-[10.5px] text-[var(--text-secondary)] transition hover:bg-amber-500/15 hover:text-[var(--text-primary)]"
                    >
                      “{s.quotePreview}”{s.answerPreview ? ` · ${s.answerPreview}` : ''}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Compact footer: turn number + model badges + timestamp */}
            <div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--border-subtle)]/70 pt-1.5 text-[10px] text-[var(--text-muted)]">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="font-mono text-[var(--text-secondary)]">
                  #{hoveredItem.turnNumber}/{items.length}
                </span>
                {hoveredItem.providers.map((pid) => {
                  const m = GROUP_MEMBERS[pid];
                  if (!m) return null;
                  return (
                    <span
                      key={pid}
                      className="inline-flex items-center gap-1 rounded px-1 py-0.2 font-mono text-[9.5px]"
                      style={{ background: m.bubbleTint, color: m.color }}
                    >
                      {m.shortName}
                    </span>
                  );
                })}
                {hoveredItem.badge && (
                  <span className="truncate rounded bg-[#9B72CB]/15 px-1 py-0.2 text-[9.5px] text-[#C5A5F5]">
                    {hoveredItem.badge}
                  </span>
                )}
              </div>
              <span className="shrink-0 font-mono">{formatShortTime(hoveredItem.startedAt)}</span>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
});
