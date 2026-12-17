import type { SideAskNoteRecord } from '@theteam/shared';

export interface SideAskNoteSummary {
  quotePreview: string;
  answerPreview: string;
  qaPairs: number;
}

function cleanSnippet(raw: string, maxLen: number): string {
  const collapsed = (raw || '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function extractSideAskNoteSummary(note: SideAskNoteRecord): SideAskNoteSummary {
  const quotePreview = cleanSnippet(note.selectedText, 48);
  const assistantTurns = note.turns.filter((t) => t.role === 'assistant' && t.content.trim());
  const latestAnswer = assistantTurns[assistantTurns.length - 1]?.content ?? '';
  const latestUser = note.turns.filter((t) => t.role === 'user' && t.content.trim()).pop()?.content ?? '';
  const answerPreview = cleanSnippet(latestAnswer || latestUser, 96);
  const qaPairs = Math.max(1, assistantTurns.length || Math.ceil(note.turns.length / 2));
  return { quotePreview, answerPreview, qaPairs };
}

export function groupNotesByRunId(notes: SideAskNoteRecord[]): Map<string, SideAskNoteRecord[]> {
  const map = new Map<string, SideAskNoteRecord[]>();
  for (const note of notes) {
    if (!note.runId) continue;
    const list = map.get(note.runId);
    if (list) list.push(note);
    else map.set(note.runId, [note]);
  }
  return map;
}

/**
 * Counts pinned notes whose anchor run is not currently loaded in `visibleRunIds`
 * (strict lazy-loading: unloaded turns never mount note DOM nodes).
 */
export function countUnloadedPinnedNotes(
  notes: SideAskNoteRecord[],
  visibleRunIds: Set<string>,
): number {
  let count = 0;
  for (const note of notes) {
    if (note.runId && !visibleRunIds.has(note.runId)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Finds candidate search phrases for matching a user selection inside rendered Markdown text nodes.
 * Falls back to the longest non-empty line/segment when the original selection crossed formatting tags.
 */
export function buildHighlightNeedles(selectedText: string): string[] {
  const raw = (selectedText || '').trim();
  if (!raw) return [];
  const needles: string[] = [];
  const collapsed = raw.replace(/\s+/g, ' ');
  if (collapsed.length >= 2) needles.push(collapsed);

  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const line of lines) {
    if (!needles.includes(line)) needles.push(line);
  }
  // If long single line crossed inline bold/code tags, also offer leading 36-char and trailing 36-char anchors
  if (collapsed.length > 28) {
    const head = collapsed.slice(0, 28).trim();
    if (head.length >= 6 && !needles.includes(head)) needles.push(head);
  }
  return needles;
}

function unwrapExistingMarks(container: HTMLElement): void {
  const marks = container.querySelectorAll('mark[data-side-ask-note-id]');
  marks.forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
    parent.normalize();
  });
}

function isInsideSkippedElement(node: Node, root: HTMLElement): boolean {
  let cur: HTMLElement | null = node.parentElement;
  while (cur && cur !== root) {
    const tag = cur.tagName;
    if (
      tag === 'PRE' ||
      tag === 'SCRIPT' ||
      tag === 'STYLE' ||
      tag === 'SVG' ||
      tag === 'BUTTON' ||
      tag === 'IFRAME' ||
      tag === 'MARK' ||
      cur.classList.contains('katex') ||
      cur.classList.contains('katex-display')
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

/**
 * Non-destructively highlights pinned side-ask quotes inside a rendered bubble DOM element
 * and wires delegated click-to-open. Returns a cleanup function that restores original text nodes.
 */
export function applyInlineNoteHighlights(
  container: HTMLElement,
  notes: SideAskNoteRecord[],
  onOpenNote: (note: SideAskNoteRecord) => void,
): () => void {
  unwrapExistingMarks(container);
  if (notes.length === 0) {
    return () => {};
  }

  const noteById = new Map<string, SideAskNoteRecord>();
  for (const note of notes) {
    noteById.set(note.id, note);
    const needles = buildHighlightNeedles(note.selectedText);
    if (needles.length === 0) continue;

    // Collect eligible text nodes inside the bubble
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let current = walker.nextNode();
    while (current) {
      if (current.nodeType === Node.TEXT_NODE && current.textContent && !isInsideSkippedElement(current, container)) {
        textNodes.push(current as Text);
      }
      current = walker.nextNode();
    }

    let highlighted = false;
    for (const needle of needles) {
      if (highlighted) break;
      for (const tn of textNodes) {
        const val = tn.nodeValue ?? '';
        const idx = val.indexOf(needle);
        if (idx === -1) continue;
        try {
          const range = document.createRange();
          range.setStart(tn, idx);
          range.setEnd(tn, idx + needle.length);
          const mark = document.createElement('mark');
          mark.className = 'prism-side-ask-mark';
          mark.setAttribute('data-side-ask-note-id', note.id);
          const summary = extractSideAskNoteSummary(note);
          mark.setAttribute('title', `📌 侧边批注（点击查看/继续追问）：${summary.answerPreview || summary.quotePreview}`);
          range.surroundContents(mark);
          highlighted = true;
          break;
        } catch {
          // If range cannot be surrounded cleanly, try next needle
        }
      }
    }
  }

  const handleClick = (e: MouseEvent) => {
    // Do not hijack text selection drags
    if (window.getSelection()?.toString().trim()) return;
    const targetEl = e.target instanceof HTMLElement ? e.target.closest('mark[data-side-ask-note-id]') : null;
    if (!targetEl) return;
    const noteId = targetEl.getAttribute('data-side-ask-note-id');
    if (!noteId) return;
    const note = noteById.get(noteId);
    if (note) {
      e.stopPropagation();
      onOpenNote(note);
    }
  };

  container.addEventListener('click', handleClick);
  return () => {
    container.removeEventListener('click', handleClick);
    unwrapExistingMarks(container);
  };
}
