import React from 'react';
import { MessageSquareText, Pin, X } from 'lucide-react';
import type { SideAskNoteRecord } from '@theteam/shared';
import { extractSideAskNoteSummary } from '../lib/sideAskNotes';
import { GROUP_MEMBERS } from './MemberAvatars';

interface SideAskMarginTipsProps {
  notes: SideAskNoteRecord[];
  /** When true (wide chat pane with >= 220px right gutter), floats Google-Docs-style comment cards on the right margin. */
  floatingRightGutter: boolean;
  onOpenNote: (note: SideAskNoteRecord) => void;
  onDeleteNote: (noteId: string) => void;
}

/**
 * Renders pinned Side-Ask Tips anchored to a single visible AI response bubble:
 * - Wide viewport (no right-pane squeeze): floats cleanly in the right gutter beside the bubble.
 * - Narrow viewport / right Artifacts pane open: folds gracefully into compact inline pills inside the bubble footer.
 */
export const SideAskMarginTips: React.FC<SideAskMarginTipsProps> = ({
  notes,
  floatingRightGutter,
  onOpenNote,
  onDeleteNote,
}) => {
  if (notes.length === 0) return null;

  if (floatingRightGutter) {
    return (
      <div
        aria-label="原文侧边批注"
        className="pointer-events-auto sticky top-3 mt-6 flex w-[214px] shrink-0 flex-col gap-2 self-start"
      >
        {notes.map((note) => {
          const { quotePreview, answerPreview, qaPairs } = extractSideAskNoteSummary(note);
          const responder = GROUP_MEMBERS[note.provider];
          return (
            <div
              key={note.id}
              onClick={() => onOpenNote(note)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onOpenNote(note);
                }
              }}
              title="点击展开批注并继续追问"
              className="group/tip relative cursor-pointer rounded-xl border border-amber-500/30 bg-[var(--bg-card)]/92 p-2.5 text-left shadow-sm backdrop-blur-md transition hover:-translate-y-0.5 hover:border-amber-400/65 hover:shadow-md"
            >
              {/* Subtle connector dot pointing back to the bubble */}
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -left-[7px] top-3 h-2 w-2 rounded-full border border-amber-400/70 bg-[var(--bg-canvas)] transition group-hover/tip:bg-amber-400"
              />
              <div className="flex items-start justify-between gap-1.5">
                <div className="flex min-w-0 items-center gap-1 text-[10px] font-semibold text-amber-400">
                  <Pin className="h-2.5 w-2.5 shrink-0" />
                  <span className="truncate">“{quotePreview}”</span>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteNote(note.id);
                  }}
                  title="取消钉选并删除这条批注"
                  className="-mr-1 -mt-0.5 shrink-0 rounded p-0.5 text-[var(--text-muted)] opacity-0 transition hover:bg-rose-500/15 hover:text-rose-400 group-hover/tip:opacity-100"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
              {answerPreview && (
                <p className="mt-1 line-clamp-3 text-[11px] leading-[1.48] text-[var(--text-secondary)] break-words">
                  {answerPreview}
                </p>
              )}
              <div className="mt-1.5 flex items-center justify-between gap-1.5 text-[9.5px] text-[var(--text-muted)]">
                <span style={responder ? { color: responder.color } : undefined} className="font-mono font-medium">
                  {responder?.shortName ?? note.provider}
                </span>
                <span className="inline-flex items-center gap-0.5 font-mono">
                  <MessageSquareText className="h-2.5 w-2.5" />
                  {qaPairs} 轮
                </span>
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  // Compact inline pills when chat column has no wide right gutter (narrow window or right Artifacts panel open)
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)]/70 pt-2">
      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-400/90">
        <Pin className="h-3 w-3" />
        <span>批注 Tips</span>
      </span>
      {notes.map((note) => {
        const { quotePreview, answerPreview, qaPairs } = extractSideAskNoteSummary(note);
        return (
          <div
            key={note.id}
            onClick={() => onOpenNote(note)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenNote(note);
              }
            }}
            title={answerPreview ? `点击查看/追问：${answerPreview}` : '点击展开侧边批注'}
            className="group/chip inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] text-[var(--text-primary)] transition hover:border-amber-400/70 hover:bg-amber-500/16"
          >
            <span className="max-w-[160px] truncate font-medium text-amber-300">“{quotePreview}”</span>
            {answerPreview && (
              <span className="hidden max-w-[200px] truncate text-[10.5px] text-[var(--text-secondary)] sm:inline">
                · {answerPreview}
              </span>
            )}
            <span className="shrink-0 rounded bg-[var(--bg-card)]/80 px-1 font-mono text-[9.5px] text-[var(--text-muted)]">
              {qaPairs}轮
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onDeleteNote(note.id);
              }}
              title="删除此批注"
              className="rounded p-0.5 text-[var(--text-muted)] opacity-60 transition hover:bg-rose-500/20 hover:text-rose-400 hover:opacity-100"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
