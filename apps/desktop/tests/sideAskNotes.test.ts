import { describe, expect, it } from 'vitest';
import type { SideAskNoteRecord } from '@theteam/shared';
import {
  buildHighlightNeedles,
  countUnloadedPinnedNotes,
  extractSideAskNoteSummary,
  groupNotesByRunId,
} from '../src/lib/sideAskNotes';
import { buildInteractiveWidgetSrcDoc, clampCanvasZoom } from '../src/lib/markdownHelpers';

function makeNote(partial: Partial<SideAskNoteRecord>): SideAskNoteRecord {
  return {
    id: partial.id ?? 'note-1',
    workspaceId: partial.workspaceId ?? 'ws-1',
    taskId: partial.taskId ?? 'task-1',
    runId: partial.runId ?? 'run-1',
    selectedText: partial.selectedText ?? '扣除空气附加惯量',
    sourceProvider: partial.sourceProvider ?? 'claude-vps',
    provider: partial.provider ?? 'gemini-local',
    turns: partial.turns ?? [
      { id: 'u1', role: 'user', content: '通俗解释' },
      { id: 'a1', role: 'assistant', content: '**空气附加惯量**指结构振动时带动周围空气形成的等效惯量。', provider: 'gemini-local' },
    ],
    createdAt: partial.createdAt ?? '2026-12-17T06:00:00.000Z',
    updatedAt: partial.updatedAt ?? '2026-12-17T06:01:00.000Z',
  };
}

describe('Side-Ask pinned notes helpers (lazy loading, summary, highlight needles)', () => {
  it('extracts clean quote & answer previews and counts QA rounds', () => {
    const note = makeNote({
      turns: [
        { id: 'u1', role: 'user', content: '解释下' },
        { id: 'a1', role: 'assistant', content: '第一轮回答' },
        { id: 'u2', role: 'user', content: '继续追问' },
        { id: 'a2', role: 'assistant', content: '## 关键结论\n使用 `SVD` 去除病态分量。' },
      ],
    });
    const s = extractSideAskNoteSummary(note);
    expect(s.quotePreview).toBe('扣除空气附加惯量');
    expect(s.answerPreview).toContain('关键结论');
    expect(s.answerPreview).toContain('SVD');
    expect(s.answerPreview).not.toContain('##');
    expect(s.qaPairs).toBe(2);
  });

  it('groups notes by runId and counts strictly unloaded notes for lazy loading', () => {
    const notes = [
      makeNote({ id: 'n1', runId: 'run-old-1' }),
      makeNote({ id: 'n2', runId: 'run-old-2' }),
      makeNote({ id: 'n3', runId: 'run-vis-1' }),
      makeNote({ id: 'n4', runId: 'run-vis-1' }),
    ];
    const grouped = groupNotesByRunId(notes);
    expect(grouped.get('run-vis-1')).toHaveLength(2);
    expect(grouped.get('run-old-1')).toHaveLength(1);

    const visibleRunIds = new Set(['run-vis-1', 'run-vis-2']);
    expect(countUnloadedPinnedNotes(notes, visibleRunIds)).toBe(2);
  });

  it('builds fallback highlight needles for multi-line or long selections', () => {
    const needles = buildHighlightNeedles('第一行短\n这是第二行很长的物理公式说明用于精准匹配文本节点');
    expect(needles[0]).toContain('第一行短');
    expect(needles[1]).toBe('这是第二行很长的物理公式说明用于精准匹配文本节点');
  });
});

describe('Canvas Ctrl+Wheel zoom helpers & interactive widget zoom bridge', () => {
  it('clamps zoom scale cleanly between 25% and 400%', () => {
    expect(clampCanvasZoom(0.05)).toBe(0.25);
    expect(clampCanvasZoom(1.1234)).toBe(1.12);
    expect(clampCanvasZoom(8)).toBe(4);
    expect(clampCanvasZoom(Number.NaN)).toBe(1);
  });

  it('injects Ctrl+Wheel zoom listener and postMessage sync into interactive widget srcDoc', () => {
    const html = buildInteractiveWidgetSrcDoc('html', '<div><canvas id="c"></canvas></div>', 'wid-1', true);
    expect(html).toContain('theteam-widget-zoom');
    expect(html).toContain('theteam-widget-set-zoom');
    expect(html).toContain("addEventListener('wheel'");
  });
});
