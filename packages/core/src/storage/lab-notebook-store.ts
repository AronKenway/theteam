import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  LabEntryStatus,
  LabNotebookDocument,
  LabNotebookEntry,
  LabNotebookExportResult,
  SaveLabEntryInput,
  WorkspaceConfig,
} from '@theteam/shared';
import { VirtualPathMapper } from '../bridge/virtual-fs.js';

export const DEFAULT_LAB_SECTION = '默认专题';
const NOTEBOOK_JSON_REL = path.join('.theteam', 'lab-notebook.json');
const NOTEBOOK_MD_FILENAME = 'lab-notebook.md';

const STATUS_META: Record<LabEntryStatus, { label: string; emoji: string; badgeClass: string }> = {
  verified: { label: '已验证', emoji: '✅', badgeClass: 'st-verified' },
  exploring: { label: '探索中', emoji: '🔬', badgeClass: 'st-exploring' },
  inconclusive: { label: '待补测', emoji: '⚠️', badgeClass: 'st-inconclusive' },
  rejected: { label: '已证伪', emoji: '❌', badgeClass: 'st-rejected' },
};

const EMBED_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

export function getLocalDateKey(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getNotebookJsonPath(ws: WorkspaceConfig): string {
  return path.join(ws.rootPath, NOTEBOOK_JSON_REL);
}

function getNotebookMdPath(ws: WorkspaceConfig): string {
  return path.join(ws.rootPath, NOTEBOOK_MD_FILENAME);
}

function normalizeStatus(status?: string): LabEntryStatus {
  if (status === 'verified' || status === 'exploring' || status === 'inconclusive' || status === 'rejected') {
    return status;
  }
  return 'exploring';
}

function normalizeSection(section?: string): string {
  const s = String(section ?? '').trim();
  return s ? s.slice(0, 60) : DEFAULT_LAB_SECTION;
}

function normalizeTags(tags?: string[]): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const t = String(raw ?? '').trim().slice(0, 32);
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

function normalizeFigures(figures?: string[]): string[] {
  if (!Array.isArray(figures)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of figures) {
    const f = String(raw ?? '').trim();
    if (!f || seen.has(f)) continue;
    seen.add(f);
    out.push(f);
  }
  return out;
}

function reconcileSectionOrder(entries: LabNotebookEntry[], preferredOrder?: string[]): string[] {
  const present = new Set(entries.map((e) => e.section));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of preferredOrder ?? []) {
    const s = normalizeSection(raw);
    if (present.has(s) && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  for (const e of entries) {
    if (!seen.has(e.section)) {
      seen.add(e.section);
      out.push(e.section);
    }
  }
  return out;
}

function sortEntries(entries: LabNotebookEntry[]): LabNotebookEntry[] {
  return [...entries].sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function readLabNotebook(ws: WorkspaceConfig): LabNotebookDocument {
  const jsonPath = getNotebookJsonPath(ws);
  if (!fs.existsSync(jsonPath)) {
    return {
      workspaceId: ws.id,
      workspaceName: ws.name,
      sectionOrder: [],
      entries: [],
      markdownFilePath: NOTEBOOK_MD_FILENAME,
      updatedAt: '',
    };
  }
  try {
    const rawText = fs.readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, '');
    const raw = JSON.parse(rawText) as Partial<LabNotebookDocument>;
    const rawEntries = Array.isArray(raw.entries) ? raw.entries : [];
    const entries: LabNotebookEntry[] = rawEntries.map((item, idx) => ({
      id: String(item.id || randomUUID()),
      title: String(item.title || '未命名实验记录').slice(0, 120),
      date: String(item.date || getLocalDateKey()),
      section: normalizeSection(item.section),
      status: normalizeStatus(item.status),
      tags: normalizeTags(item.tags),
      bodyMd: String(item.bodyMd ?? ''),
      figures: normalizeFigures(item.figures),
      sourceTaskId: item.sourceTaskId ? String(item.sourceTaskId) : undefined,
      sourceTaskTitle: item.sourceTaskTitle ? String(item.sourceTaskTitle) : undefined,
      sortOrder: typeof item.sortOrder === 'number' && Number.isFinite(item.sortOrder) ? item.sortOrder : idx,
      createdAt: String(item.createdAt || new Date().toISOString()),
      updatedAt: String(item.updatedAt || new Date().toISOString()),
    }));
    const sorted = sortEntries(entries);
    return {
      workspaceId: ws.id,
      workspaceName: ws.name,
      sectionOrder: reconcileSectionOrder(sorted, raw.sectionOrder),
      entries: sorted,
      markdownFilePath: NOTEBOOK_MD_FILENAME,
      updatedAt: String(raw.updatedAt || ''),
    };
  } catch (err) {
    // NEVER silently return empty entries on parse failure (next save would wipe the entire lab notebook!).
    // Preserve a timestamped backup of the corrupt file and surface a clear recovery error.
    let backupNote = '';
    try {
      if (fs.existsSync(jsonPath) && fs.statSync(jsonPath).size > 0) {
        const backupPath = `${jsonPath}.corrupt-${Date.now()}.bak`;
        fs.copyFileSync(jsonPath, backupPath);
        backupNote = `，原文件已备份至 ${path.basename(backupPath)}`;
      }
    } catch {
      // best effort backup
    }
    throw new Error(
      `实验记录本文件解析失败（已拒绝用空记录覆盖${backupNote}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function saveLabNotebook(ws: WorkspaceConfig, doc: LabNotebookDocument): LabNotebookDocument {
  const now = new Date().toISOString();
  const normalizedEntries = sortEntries(doc.entries).map((e, idx) => ({
    ...e,
    section: normalizeSection(e.section),
    status: normalizeStatus(e.status),
    tags: normalizeTags(e.tags),
    figures: normalizeFigures(e.figures),
    sortOrder: idx,
  }));
  const sectionOrder = reconcileSectionOrder(normalizedEntries, doc.sectionOrder);
  const nextDoc: LabNotebookDocument = {
    workspaceId: ws.id,
    workspaceName: ws.name,
    sectionOrder,
    entries: normalizedEntries,
    markdownFilePath: NOTEBOOK_MD_FILENAME,
    updatedAt: now,
  };

  const jsonPath = getNotebookJsonPath(ws);
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.tmp`;
  const tmpJson = `${jsonPath}.${suffix}`;
  fs.writeFileSync(tmpJson, JSON.stringify(nextDoc, null, 2), 'utf8');
  fs.renameSync(tmpJson, jsonPath);

  // Sync human-readable Markdown mirror right inside the project directory
  const mdPath = getNotebookMdPath(ws);
  const mdContent = renderLabNotebookMarkdown(ws, nextDoc);
  const tmpMd = `${mdPath}.${suffix}`;
  fs.writeFileSync(tmpMd, mdContent, 'utf8');
  fs.renameSync(tmpMd, mdPath);

  return nextDoc;
}

export function upsertLabEntry(
  ws: WorkspaceConfig,
  input: SaveLabEntryInput,
): { entry: LabNotebookEntry; notebook: LabNotebookDocument } {
  const doc = readLabNotebook(ws);
  const now = new Date().toISOString();
  const existingIdx = input.id ? doc.entries.findIndex((e) => e.id === input.id) : -1;
  const existing = existingIdx >= 0 ? doc.entries[existingIdx] : null;

  const entry: LabNotebookEntry = {
    id: existing?.id ?? input.id ?? randomUUID(),
    title: input.title.trim().slice(0, 120) || '未命名实验记录',
    date: (input.date?.trim() || existing?.date || getLocalDateKey()).slice(0, 10),
    section: normalizeSection(input.section ?? existing?.section),
    status: normalizeStatus(input.status ?? existing?.status),
    tags: normalizeTags(input.tags ?? existing?.tags),
    bodyMd: input.bodyMd ?? existing?.bodyMd ?? '',
    figures: normalizeFigures(input.figures ?? existing?.figures),
    sourceTaskId: input.sourceTaskId !== undefined ? input.sourceTaskId : existing?.sourceTaskId,
    sourceTaskTitle: input.sourceTaskTitle !== undefined ? input.sourceTaskTitle : existing?.sourceTaskTitle,
    sortOrder: existing ? existing.sortOrder : -1, // new entries land at top
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  const nextEntries = existing
    ? doc.entries.map((e) => (e.id === entry.id ? entry : e))
    : [entry, ...doc.entries];
  const nextSectionOrder = doc.sectionOrder.includes(entry.section)
    ? doc.sectionOrder
    : [entry.section, ...doc.sectionOrder];

  const saved = saveLabNotebook(ws, {
    ...doc,
    sectionOrder: nextSectionOrder,
    entries: nextEntries,
  });
  const savedEntry = saved.entries.find((e) => e.id === entry.id) ?? entry;
  return { entry: savedEntry, notebook: saved };
}

export function deleteLabEntry(
  ws: WorkspaceConfig,
  entryId: string,
): { deleted: boolean; notebook: LabNotebookDocument } {
  const doc = readLabNotebook(ws);
  const nextEntries = doc.entries.filter((e) => e.id !== entryId);
  if (nextEntries.length === doc.entries.length) {
    return { deleted: false, notebook: doc };
  }
  const saved = saveLabNotebook(ws, { ...doc, entries: nextEntries });
  return { deleted: true, notebook: saved };
}

export function reorderLabNotebook(
  ws: WorkspaceConfig,
  params: {
    orderedIds?: string[];
    sectionOrder?: string[];
    entrySectionUpdates?: Record<string, string>;
  },
): LabNotebookDocument {
  const doc = readLabNotebook(ws);
  const byId = new Map(doc.entries.map((e) => [e.id, { ...e }]));
  if (params.entrySectionUpdates) {
    for (const [id, sec] of Object.entries(params.entrySectionUpdates)) {
      const target = byId.get(id);
      if (target) {
        target.section = normalizeSection(sec);
        target.updatedAt = new Date().toISOString();
      }
    }
  }

  let ordered: LabNotebookEntry[];
  if (Array.isArray(params.orderedIds) && params.orderedIds.length > 0) {
    ordered = [];
    const seen = new Set<string>();
    for (const id of params.orderedIds) {
      const item = byId.get(id);
      if (item && !seen.has(id)) {
        seen.add(id);
        ordered.push(item);
      }
    }
    for (const item of doc.entries) {
      if (!seen.has(item.id)) {
        ordered.push(byId.get(item.id) ?? item);
      }
    }
  } else {
    ordered = doc.entries.map((e) => byId.get(e.id) ?? e);
  }

  const nextEntries = ordered.map((e, idx) => ({ ...e, sortOrder: idx }));
  return saveLabNotebook(ws, {
    ...doc,
    sectionOrder: params.sectionOrder ?? doc.sectionOrder,
    entries: nextEntries,
  });
}

export function renameLabSection(
  ws: WorkspaceConfig,
  oldName: string,
  newName: string,
): LabNotebookDocument {
  const doc = readLabNotebook(ws);
  const from = normalizeSection(oldName);
  const to = normalizeSection(newName);
  if (from === to) return doc;
  const now = new Date().toISOString();
  const nextEntries = doc.entries.map((e) =>
    e.section === from ? { ...e, section: to, updatedAt: now } : e,
  );
  const nextOrder = doc.sectionOrder.map((s) => (s === from ? to : s));
  return saveLabNotebook(ws, {
    ...doc,
    sectionOrder: nextOrder,
    entries: nextEntries,
  });
}

export function mergeLabEntries(
  ws: WorkspaceConfig,
  params: { entryIds: string[]; title?: string; section?: string },
): { merged: LabNotebookEntry; notebook: LabNotebookDocument } {
  const doc = readLabNotebook(ws);
  const idSet = new Set(params.entryIds);
  const selected = doc.entries.filter((e) => idSet.has(e.id));
  if (selected.length < 2) {
    throw new Error('请至少选择 2 条实验记录进行合并。');
  }

  const first = selected[0];
  const now = new Date().toISOString();
  const mergedSection = normalizeSection(params.section ?? first.section);
  const mergedTitle =
    params.title?.trim().slice(0, 120) ||
    `${first.title} 等 ${selected.length} 项综合分析`.slice(0, 120);

  const combinedTags = normalizeTags(selected.flatMap((e) => e.tags));
  const combinedFigures = normalizeFigures(selected.flatMap((e) => e.figures));
  const combinedBody = selected
    .map((e) => {
      const meta = STATUS_META[e.status];
      return `### ${e.title}（${e.date} · ${meta.emoji} ${meta.label}）\n\n${e.bodyMd.trim()}`;
    })
    .join('\n\n---\n\n');

  const mergedStatus: LabEntryStatus = selected.some((e) => e.status === 'verified')
    ? 'verified'
    : selected[0].status;

  const merged: LabNotebookEntry = {
    id: randomUUID(),
    title: mergedTitle,
    date: selected.map((e) => e.date).sort().pop() || getLocalDateKey(),
    section: mergedSection,
    status: mergedStatus,
    tags: combinedTags,
    bodyMd: combinedBody,
    figures: combinedFigures,
    sourceTaskId: first.sourceTaskId,
    sourceTaskTitle: first.sourceTaskTitle,
    sortOrder: first.sortOrder,
    createdAt: now,
    updatedAt: now,
  };

  const firstPos = doc.entries.findIndex((e) => idSet.has(e.id));
  const remaining = doc.entries.filter((e) => !idSet.has(e.id));
  remaining.splice(Math.max(0, firstPos), 0, merged);

  const saved = saveLabNotebook(ws, {
    ...doc,
    sectionOrder: doc.sectionOrder.includes(mergedSection)
      ? doc.sectionOrder
      : [mergedSection, ...doc.sectionOrder],
    entries: remaining.map((e, idx) => ({ ...e, sortOrder: idx })),
  });
  const savedMerged = saved.entries.find((e) => e.id === merged.id) ?? merged;
  return { merged: savedMerged, notebook: saved };
}

function selectExportEntries(
  doc: LabNotebookDocument,
  opts?: { entryIds?: string[]; sections?: string[] },
): { sections: string[]; grouped: Map<string, LabNotebookEntry[]> } {
  let list = doc.entries;
  if (opts?.entryIds && opts.entryIds.length > 0) {
    const set = new Set(opts.entryIds);
    list = list.filter((e) => set.has(e.id));
  }
  if (opts?.sections && opts.sections.length > 0) {
    const secSet = new Set(opts.sections);
    list = list.filter((e) => secSet.has(e.section));
  }

  const grouped = new Map<string, LabNotebookEntry[]>();
  for (const e of list) {
    const arr = grouped.get(e.section) ?? [];
    arr.push(e);
    grouped.set(e.section, arr);
  }
  const sections = reconcileSectionOrder(list, doc.sectionOrder);
  return { sections, grouped };
}

export function renderLabNotebookMarkdown(
  ws: WorkspaceConfig,
  doc: LabNotebookDocument,
  opts?: { entryIds?: string[]; sections?: string[]; title?: string },
): string {
  const { sections, grouped } = selectExportEntries(doc, opts);
  const reportTitle = opts?.title?.trim() || `${ws.name} — 科研实验记录本`;
  const lines: string[] = [
    `# ${reportTitle}`,
    '',
    `> 项目：\`${ws.name}\` · 共 ${Array.from(grouped.values()).reduce((s, a) => s + a.length, 0)} 条实验记录 · 更新于 ${getLocalDateKey()}`,
    '',
  ];

  if (sections.length === 0) {
    lines.push('_暂无实验记录。_', '');
    return lines.join('\n');
  }

  for (const sec of sections) {
    const items = grouped.get(sec) ?? [];
    if (items.length === 0) continue;
    lines.push(`## ${sec}`, '');
    for (const entry of items) {
      const st = STATUS_META[entry.status];
      const tagStr = entry.tags.length > 0 ? ` · 标签：${entry.tags.map((t) => `\`${t}\``).join(' ')}` : '';
      lines.push(`### ${st.emoji} ${entry.title}`);
      lines.push('');
      lines.push(`- **日期**：${entry.date} · **状态**：${st.label}${tagStr}`);
      if (entry.sourceTaskTitle) {
        lines.push(`- **关联对话**：${entry.sourceTaskTitle}`);
      }
      lines.push('');
      if (entry.bodyMd.trim()) {
        lines.push(entry.bodyMd.trim(), '');
      }
      const unembeddedFigs = entry.figures.filter((f) => !entry.bodyMd.includes(f));
      if (unembeddedFigs.length > 0) {
        for (const fig of unembeddedFigs) {
          const clean = fig.replace(/^\/workspace\//, '');
          lines.push(`![${path.basename(fig)}](${clean})`, '');
        }
      }
      lines.push('---', '');
    }
  }
  return lines.join('\n');
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function tryEmbedWorkspaceImage(mapper: VirtualPathMapper, rawSrc: string): string | null {
  const clean = rawSrc.trim().replace(/^<\s*|\s*>$/g, '');
  if (!clean || /^(https?:|data:|blob:)/i.test(clean)) return clean || null;
  let candidate = clean;
  if (/^file:\/\//i.test(candidate)) {
    candidate = decodeURIComponent(candidate.replace(/^file:\/\/\/?/i, ''));
  }
  let hostPath: string;
  try {
    if (path.isAbsolute(candidate) && !candidate.startsWith('/workspace') && !candidate.startsWith('/extra/')) {
      const virt = mapper.toVirtualPath(candidate);
      if (virt === '<outside-workspace>') return null;
      hostPath = mapper.toHostPath(virt);
    } else {
      hostPath = mapper.toHostPath(candidate);
    }
  } catch {
    return null;
  }
  try {
    if (!fs.existsSync(hostPath) || !fs.statSync(hostPath).isFile()) return null;
    const st = fs.statSync(hostPath);
    if (st.size > 12 * 1024 * 1024) return null;
    const ext = path.extname(hostPath).toLowerCase();
    const mime = EMBED_IMAGE_MIME[ext];
    if (!mime) return null;
    const b64 = fs.readFileSync(hostPath).toString('base64');
    return `data:${mime};base64,${b64}`;
  } catch {
    return null;
  }
}

/**
 * Lightweight deterministic Markdown -> HTML renderer for standalone self-contained research reports.
 * Preserves KaTeX math delimiters ($...$, $$...$$, \(...\), \[...\]) for KaTeX auto-render.
 */
function renderMarkdownBodyToHtml(md: string, mapper: VirtualPathMapper): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;

  const renderInline = (text: string): string => {
    // Protect math & inline code spans first
    const tokens: string[] = [];
    const hold = (html: string) => {
      const idx = tokens.length;
      tokens.push(html);
      return `\u0000TOK${idx}\u0000`;
    };

    let s = text
      .replace(/`([^`]+)`/g, (_m, code) => hold(`<code>${escapeHtml(code)}</code>`))
      .replace(/\$\$([\s\S]+?)\$\$/g, (m) => hold(`<span class="math-tex">${escapeHtml(m)}</span>`))
      .replace(/\\\[([\s\S]+?)\\\]/g, (m) => hold(`<span class="math-tex">${escapeHtml(m)}</span>`))
      .replace(/\\\((.+?)\\\)/g, (m) => hold(`<span class="math-tex">${escapeHtml(m)}</span>`))
      .replace(/\$([^$\n]+?)\$/g, (m) => hold(`<span class="math-tex">${escapeHtml(m)}</span>`))
      .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt, src) => {
        const embedded = tryEmbedWorkspaceImage(mapper, src);
        if (embedded) {
          return hold(
            `<figure class="report-fig"><img src="${embedded}" alt="${escapeHtml(alt)}" /><figcaption>${escapeHtml(alt || path.basename(src))}</figcaption></figure>`,
          );
        }
        return hold(`<span class="missing-img">[图片未找到: ${escapeHtml(src)}]</span>`);
      })
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, (_m, label, url) =>
        hold(`<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>`),
      );

    s = escapeHtml(s);
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    return s.replace(/\u0000TOK(\d+)\u0000/g, (_m, idx) => tokens[Number(idx)] ?? '');
  };

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (/^\s*```/.test(line)) {
      const lang = line.trim().slice(3).trim();
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      i += 1;
      out.push(`<pre><code class="lang-${escapeHtml(lang || 'text')}">${escapeHtml(buf.join('\n'))}</code></pre>`);
      continue;
    }

    // Display math block $$...$$
    if (/^\s*\$\$\s*$/.test(line)) {
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*\$\$\s*$/.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      i += 1;
      out.push(`<div class="math-block">$$\n${escapeHtml(buf.join('\n'))}\n$$</div>`);
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (row: string) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = parseRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        bodyRows.push(parseRow(lines[i]));
        i += 1;
      }
      out.push(
        `<div class="tbl-wrap"><table><thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead><tbody>${bodyRows
          .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`,
      );
      continue;
    }

    // Headings
    const hm = line.match(/^(#{1,4})\s+(.+)$/);
    if (hm) {
      const level = Math.min(5, hm[1].length + 2);
      out.push(`<h${level}>${renderInline(hm[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push('<hr />');
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${buf.map((l) => renderInline(l)).join('<br />')}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i += 1;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Paragraph
    const pBuf: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^\s*(```|\$\$|#{1,4}\s|>\s?|[-*+]\s|\d+\.\s|[-*_]{3,})/.test(lines[i])
    ) {
      pBuf.push(lines[i]);
      i += 1;
    }
    out.push(`<p>${pBuf.map((l) => renderInline(l)).join('<br />')}</p>`);
  }

  return out.join('\n');
}

export function exportLabNotebook(
  ws: WorkspaceConfig,
  format: 'markdown' | 'html',
  opts?: { entryIds?: string[]; sections?: string[]; title?: string },
): LabNotebookExportResult {
  const doc = readLabNotebook(ws);
  const safeSlug = ws.name.replace(/[^\w\-\u4e00-\u9fa5]/g, '_').slice(0, 40) || 'lab-notebook';
  const dateTag = getLocalDateKey();
  const { sections, grouped } = selectExportEntries(doc, opts);
  const entryCount = Array.from(grouped.values()).reduce((sum, arr) => sum + arr.length, 0);

  if (format === 'markdown') {
    return {
      filename: `${safeSlug}-lab-report-${dateTag}.md`,
      mimeType: 'text/markdown;charset=utf-8',
      content: renderLabNotebookMarkdown(ws, doc, opts),
      entryCount,
    };
  }

  const mapper = new VirtualPathMapper(ws.rootPath, ws.extraRootPaths);
  const reportTitle = opts?.title?.trim() || `${ws.name} · 科研实验汇报`;

  const tocHtml = sections
    .map((sec, idx) => {
      const items = grouped.get(sec) ?? [];
      return `<li><a href="#sec-${idx}">${escapeHtml(sec)} <span>(${items.length})</span></a></li>`;
    })
    .join('\n');

  const sectionsHtml = sections
    .map((sec, idx) => {
      const items = grouped.get(sec) ?? [];
      const cardsHtml = items
        .map((entry) => {
          const st = STATUS_META[entry.status];
          const bodyHtml = renderMarkdownBodyToHtml(entry.bodyMd, mapper);
          const unembeddedFigs = entry.figures.filter((f) => !entry.bodyMd.includes(f));
          const figsHtml = unembeddedFigs
            .map((fig) => {
              const embedded = tryEmbedWorkspaceImage(mapper, fig);
              if (!embedded) return '';
              return `<figure class="report-fig"><img src="${embedded}" alt="${escapeHtml(path.basename(fig))}" /><figcaption>${escapeHtml(fig)}</figcaption></figure>`;
            })
            .filter(Boolean)
            .join('\n');
          const tagsHtml = entry.tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('');
          return `<article class="entry-card">
  <header class="entry-head">
    <div class="entry-title-row">
      <span class="status-pill ${st.badgeClass}">${st.emoji} ${st.label}</span>
      <h3>${escapeHtml(entry.title)}</h3>
    </div>
    <div class="entry-meta">
      <span>📅 ${escapeHtml(entry.date)}</span>
      ${entry.sourceTaskTitle ? `<span>💬 ${escapeHtml(entry.sourceTaskTitle)}</span>` : ''}
      ${tagsHtml}
    </div>
  </header>
  <div class="entry-body">
    ${bodyHtml}
    ${figsHtml}
  </div>
</article>`;
        })
        .join('\n');
      return `<section id="sec-${idx}" class="chapter">
  <h2 class="chapter-title">${escapeHtml(sec)}</h2>
  ${cardsHtml}
</section>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(reportTitle)}</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.21/dist/katex.min.css" />
<style>
  :root { --bg:#f8fafc; --card:#ffffff; --text:#0f172a; --muted:#475569; --border:#e2e8f0; --accent:#2563eb; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; background:var(--bg); color:var(--text); line-height:1.68; }
  .layout { display:flex; max-width:1180px; margin:0 auto; gap:28px; padding:28px 24px 64px; }
  aside.toc { width:240px; flex-shrink:0; position:sticky; top:24px; align-self:flex-start; background:var(--card); border:1px solid var(--border); border-radius:14px; padding:16px; }
  aside.toc h4 { margin:0 0 10px; font-size:12px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); }
  aside.toc ul { list-style:none; padding:0; margin:0; display:flex; flex-direction:column; gap:6px; }
  aside.toc a { display:flex; justify-content:space-between; color:var(--text); text-decoration:none; font-size:13px; padding:4px 8px; border-radius:8px; }
  aside.toc a:hover { background:#eff6ff; color:var(--accent); }
  aside.toc a span { color:var(--muted); font-size:11px; }
  main { flex:1; min-width:0; }
  .hero { display:flex; justify-content:space-between; align-items:flex-start; gap:16px; background:var(--card); border:1px solid var(--border); border-radius:16px; padding:24px 28px; margin-bottom:24px; }
  .hero h1 { margin:0 0 6px; font-size:24px; }
  .hero .sub { font-size:13px; color:var(--muted); }
  .print-btn { border:none; background:var(--accent); color:#fff; padding:9px 16px; border-radius:10px; font-size:13px; font-weight:600; cursor:pointer; white-space:nowrap; }
  .print-btn:hover { opacity:.9; }
  .chapter { margin-bottom:28px; }
  .chapter-title { font-size:18px; border-left:4px solid var(--accent); padding-left:12px; margin:0 0 14px; }
  .entry-card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:20px 24px; margin-bottom:16px; break-inside:avoid; }
  .entry-head { border-bottom:1px solid var(--border); padding-bottom:12px; margin-bottom:14px; }
  .entry-title-row { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
  .entry-title-row h3 { margin:0; font-size:16px; }
  .entry-meta { display:flex; flex-wrap:wrap; gap:10px; align-items:center; margin-top:8px; font-size:12px; color:var(--muted); }
  .status-pill { font-size:11px; font-weight:600; padding:2px 9px; border-radius:999px; }
  .st-verified { background:#dcfce7; color:#166534; }
  .st-exploring { background:#dbeafe; color:#1d4ed8; }
  .st-inconclusive { background:#fef3c7; color:#92400e; }
  .st-rejected { background:#ffe4e6; color:#be123c; }
  .tag { background:#f1f5f9; color:#334155; padding:1px 8px; border-radius:999px; font-size:11px; }
  .entry-body h3, .entry-body h4, .entry-body h5 { margin:14px 0 8px; }
  .entry-body p { margin:8px 0; }
  .entry-body ul, .entry-body ol { margin:8px 0; padding-left:22px; }
  .entry-body blockquote { margin:10px 0; padding:8px 14px; border-left:3px solid #94a3b8; background:#f8fafc; color:#334155; border-radius:0 8px 8px 0; }
  .entry-body pre { background:#0f172a; color:#e2e8f0; padding:12px 14px; border-radius:10px; overflow-x:auto; font-size:12.5px; }
  .entry-body code { background:#f1f5f9; padding:1px 5px; border-radius:4px; font-size:0.9em; }
  .entry-body pre code { background:none; padding:0; }
  .tbl-wrap { overflow-x:auto; margin:12px 0; }
  table { border-collapse:collapse; width:100%; font-size:13px; }
  th, td { border:1px solid var(--border); padding:7px 10px; text-align:left; }
  th { background:#f1f5f9; font-weight:600; }
  .report-fig { margin:14px 0; text-align:center; }
  .report-fig img { max-width:100%; max-height:540px; border-radius:10px; border:1px solid var(--border); }
  .report-fig figcaption { font-size:12px; color:var(--muted); margin-top:6px; }
  .math-block { overflow-x:auto; padding:8px 0; text-align:center; }
  @media (max-width: 860px) { .layout { flex-direction:column; } aside.toc { position:static; width:100%; } }
  @media print {
    body { background:#fff; }
    aside.toc, .print-btn { display:none !important; }
    .layout { padding:0; max-width:none; }
    .hero, .entry-card { border:1px solid #cbd5e1; box-shadow:none; }
  }
</style>
</head>
<body>
<div class="layout">
  <aside class="toc">
    <h4>汇报目录</h4>
    <ul>${tocHtml}</ul>
  </aside>
  <main>
    <div class="hero">
      <div>
        <h1>${escapeHtml(reportTitle)}</h1>
        <div class="sub">项目：${escapeHtml(ws.name)} · 共 ${entryCount} 条实验记录 · 导出日期 ${escapeHtml(dateTag)} · Generated by 奇迹小组 The Team</div>
      </div>
      <button class="print-btn" onclick="window.print()">打印 / 导出 PDF</button>
    </div>
    ${sectionsHtml || '<p>暂无实验记录。</p>'}
  </main>
</div>
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.21/dist/katex.min.js"></script>
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.21/dist/contrib/auto-render.min.js"
  onload="if(window.renderMathInElement){renderMathInElement(document.body,{delimiters:[{left:'$$',right:'$$',display:true},{left:'\\[',right:'\\]',display:true},{left:'$',right:'$',display:false},{left:'\\(',right:'\\)',display:false}],throwOnError:false});}"></script>
</body>
</html>`;

  return {
    filename: `${safeSlug}-lab-report-${dateTag}.html`,
    mimeType: 'text/html;charset=utf-8',
    content: html,
    entryCount,
  };
}

const IMAGE_SCAN_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  '.theteam',
  '.myharness',
  'dist',
  'target',
  'build',
  '__pycache__',
  '.venv',
  'venv',
]);

export interface WorkspaceImageCandidate {
  virtualPath: string;
  name: string;
  mtimeMs: number;
  sizeBytes: number;
}

/**
 * Scans primary and extra workspace roots (up to depth 6) for image files
 * and returns them sorted by most recently modified first.
 */
export function listWorkspaceImageFiles(ws: WorkspaceConfig, limit = 160): WorkspaceImageCandidate[] {
  const results: WorkspaceImageCandidate[] = [];
  let mapper: VirtualPathMapper;
  try {
    mapper = new VirtualPathMapper(ws.rootPath, ws.extraRootPaths);
  } catch {
    return results;
  }

  const walk = (dir: string, depth: number) => {
    if (depth > 6 || results.length >= limit * 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of entries) {
      if (results.length >= limit * 4) break;
      const full = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        if (IMAGE_SCAN_IGNORE_DIRS.has(dirent.name) || dirent.name.startsWith('.')) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!dirent.isFile()) continue;
      const ext = path.extname(dirent.name).toLowerCase();
      if (!EMBED_IMAGE_MIME[ext]) continue;
      try {
        const st = fs.statSync(full);
        const vp = mapper.toVirtualPath(full);
        if (!vp || vp === '<outside-workspace>') continue;
        results.push({
          virtualPath: vp,
          name: dirent.name,
          mtimeMs: st.mtimeMs,
          sizeBytes: st.size,
        });
      } catch {
        // skip unreadable
      }
    }
  };

  if (fs.existsSync(ws.rootPath)) {
    walk(ws.rootPath, 0);
  }
  for (const mount of mapper.extraMounts) {
    if (fs.existsSync(mount.hostRoot)) {
      walk(mount.hostRoot, 0);
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, limit);
}

const IMAGE_PATH_MENTION_RE =
  /(?:\/workspace\/|\/extra\/|[A-Za-z]:[\\/])?[^\s`"'()（）\[\]{}<>|*?：:；;，,。！!？?]+?\.(?:png|jpg|jpeg|webp|gif|svg)(?=$|[\s`"'()（）\[\]{}<>,，。；;：:！!？?])/gi;

const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)\r\n]+)\)/g;

export interface WorkspaceImageResolver {
  allImages: WorkspaceImageCandidate[];
  resolve: (candidate: string) => string | null;
  extractFromText: (text: string) => string[];
}

/**
 * Builds a sandboxed image path resolver for a workspace that maps `/workspace/...`,
 * `/extra/...`, relative paths (`output/fig.png`), host paths inside the workspace,
 * and bare filenames (`fig8B_signal_sources_v1.png`) to verified virtual paths.
 */
export function buildWorkspaceImageResolver(
  ws: WorkspaceConfig,
  extraHostOrVirtualPaths: string[] = [],
): WorkspaceImageResolver {
  let mapper: VirtualPathMapper | null = null;
  try {
    mapper = new VirtualPathMapper(ws.rootPath, ws.extraRootPaths);
  } catch {
    mapper = null;
  }

  const allImages = listWorkspaceImageFiles(ws, 240);
  const byLowerBasename = new Map<string, string>();
  const byLowerSuffix: Array<{ suffix: string; virtualPath: string }> = [];

  const registerVirtual = (vp: string) => {
    const clean = vp.replace(/\\/g, '/');
    const base = path.posix.basename(clean).toLowerCase();
    if (!byLowerBasename.has(base)) {
      byLowerBasename.set(base, clean);
    }
    byLowerSuffix.push({ suffix: clean.toLowerCase(), virtualPath: clean });
  };

  // Prioritize explicit artifact paths first, then scanned files (newest first)
  if (mapper) {
    for (const raw of extraHostOrVirtualPaths) {
      const trimmed = String(raw ?? '').trim();
      if (!trimmed) continue;
      try {
        const hostPath =
          path.isAbsolute(trimmed) && !trimmed.startsWith('/workspace') && !trimmed.startsWith('/extra/')
            ? trimmed
            : mapper.toHostPath(trimmed);
        if (!fs.existsSync(hostPath) || !fs.statSync(hostPath).isFile()) continue;
        const ext = path.extname(hostPath).toLowerCase();
        if (!EMBED_IMAGE_MIME[ext]) continue;
        const vp = mapper.toVirtualPath(hostPath);
        if (vp && vp !== '<outside-workspace>') {
          registerVirtual(vp);
        }
      } catch {
        // outside workspace or invalid
      }
    }
  }

  for (const img of allImages) {
    registerVirtual(img.virtualPath);
  }

  const resolve = (candidate: string): string | null => {
    if (!mapper) return null;
    let raw = String(candidate ?? '').trim().replace(/^<|>$/g, '');
    if (!raw || /^(?:https?:|data:|blob:)/i.test(raw)) return null;
    // Strip optional Markdown link title: `/workspace/a.png "title"`
    raw = raw.replace(/\s+["'][^"']*["']\s*$/, '').trim();
    if (!raw) return null;

    const ext = path.extname(raw).toLowerCase();
    if (!EMBED_IMAGE_MIME[ext]) return null;

    // 1. Direct host path inside workspace
    if (/^[A-Za-z]:[\\/]/.test(raw) || (path.isAbsolute(raw) && !raw.startsWith('/workspace') && !raw.startsWith('/extra/'))) {
      try {
        const vp = mapper.toVirtualPath(raw);
        if (vp && vp !== '<outside-workspace>') {
          const host = mapper.toHostPath(vp);
          if (fs.existsSync(host) && fs.statSync(host).isFile()) return vp;
        }
      } catch {
        return null;
      }
      return null;
    }

    // 2. Virtual or workspace-relative path (e.g. /workspace/output/fig.png or output/fig.png)
    const posix = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    try {
      const host = mapper.toHostPath(posix);
      if (fs.existsSync(host) && fs.statSync(host).isFile()) {
        const vp = mapper.toVirtualPath(host);
        if (vp && vp !== '<outside-workspace>') return vp;
      }
    } catch {
      // fall through to suffix / basename lookup
    }

    // 3. Suffix match (e.g. `sharescan_B_20261208/fig8B_signal_sources_v1.png`)
    const lowerNeedle = `/${posix.replace(/^\/+/, '').toLowerCase()}`;
    const suffixMatch = byLowerSuffix.find((item) => item.suffix.endsWith(lowerNeedle));
    if (suffixMatch) return suffixMatch.virtualPath;

    // 4. Bare filename match (e.g. `fig8B_signal_sources_v1.png`)
    const base = path.posix.basename(posix).toLowerCase();
    const baseMatch = byLowerBasename.get(base);
    if (baseMatch) return baseMatch;

    return null;
  };

  const extractFromText = (text: string): string[] => {
    if (!text) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (raw: string) => {
      const resolved = resolve(raw);
      if (resolved && !seen.has(resolved)) {
        seen.add(resolved);
        out.push(resolved);
      }
    };

    for (const m of text.matchAll(MARKDOWN_IMAGE_RE)) {
      push(m[2]);
    }
    for (const m of text.matchAll(IMAGE_PATH_MENTION_RE)) {
      push(m[0]);
    }
    return out;
  };

  return { allImages, resolve, extractFromText };
}

/**
 * Canonicalizes all inline Markdown image links and `figures` entries to verified
 * `/workspace/...` or `/extra/...` paths, and automatically embeds any verified
 * `figures` not yet shown inside `bodyMd`.
 */
export function normalizeLabEntryFigures(
  bodyMd: string,
  figures: string[],
  resolver: WorkspaceImageResolver,
): { bodyMd: string; figures: string[] } {
  const verifiedSet = new Set<string>();
  const orderedFigures: string[] = [];
  const addFig = (vp: string) => {
    if (!verifiedSet.has(vp)) {
      verifiedSet.add(vp);
      orderedFigures.push(vp);
    }
  };

  // 1. Canonicalize inline Markdown image references inside bodyMd
  const embeddedInBody = new Set<string>();
  let nextBody = bodyMd.replace(MARKDOWN_IMAGE_RE, (full, alt: string, rawSrc: string) => {
    const resolved = resolver.resolve(rawSrc);
    if (!resolved) return full;
    addFig(resolved);
    embeddedInBody.add(resolved);
    return `![${alt || path.posix.basename(resolved, path.posix.extname(resolved))}](${resolved})`;
  });

  // 2. Also detect any bare/relative image paths explicitly mentioned in figures[]
  for (const raw of figures) {
    const resolved = resolver.resolve(raw);
    if (resolved) addFig(resolved);
  }

  // 3. Also auto-promote verified image paths mentioned in backticks or plain text in bodyMd
  //    if they aren't embedded as Markdown images yet (e.g. "见 `output/fig8.png`")
  for (const vp of resolver.extractFromText(nextBody)) {
    addFig(vp);
  }

  // 4. Embed any verified figure that is in orderedFigures but not yet rendered via ![...](...) in bodyMd
  const missingFromBody = orderedFigures.filter((vp) => !embeddedInBody.has(vp));
  if (missingFromBody.length > 0) {
    const figLines = missingFromBody.map((vp) => {
      const caption = path.posix.basename(vp, path.posix.extname(vp)).replace(/[_-]+/g, ' ');
      return `![${caption}](${vp})`;
    });
    const suffix = `\n\n### 关键实验图表\n\n${figLines.join('\n\n')}`;
    nextBody = `${nextBody.trimEnd()}${suffix}`;
  }

  return { bodyMd: nextBody, figures: orderedFigures };
}
