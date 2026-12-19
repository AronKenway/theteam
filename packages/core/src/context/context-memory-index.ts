import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  HANDOFF_END_MARKER,
  HANDOFF_START_MARKER,
  type ProviderId,
  type WorkspaceConfig,
} from '@theteam/shared';
import { readLabNotebook } from '../storage/lab-notebook-store.js';
import type { HarnessStore } from '../storage/workspace-store.js';

export type ProjectMemorySourceKind = 'research' | 'notebook' | 'history';

export interface VirtualizeOutputInput {
  workspaceId: string;
  taskId?: string;
  runId?: string;
  sourceTool: string;
  label?: string;
  content: string;
  thresholdChars?: number;
  provider?: ProviderId;
  daemonPort?: number;
}

export interface VirtualizeOutputResult {
  virtualized: boolean;
  outputId?: string;
  totalChars: number;
  totalLines: number;
  chunkCount: number;
  summaryText: string;
}

export interface ContextOutputSearchInput {
  workspaceId: string;
  outputId?: string;
  query?: string;
  chunkIndex?: number;
  chunkCount?: number;
  limit?: number;
}

export interface ContextOutputHit {
  outputId: string;
  sourceTool: string;
  label: string;
  chunkIndex: number;
  totalChunks: number;
  startLine: number;
  endLine: number;
  heading?: string;
  excerpt: string;
  score?: number;
}

export interface ContextOutputSearchResult {
  mode: 'chunk' | 'search' | 'recent';
  outputId?: string;
  query?: string;
  totalHits: number;
  hits: ContextOutputHit[];
  recentOutputs?: Array<{
    outputId: string;
    sourceTool: string;
    label: string;
    totalChars: number;
    totalLines: number;
    chunkCount: number;
    createdAt: string;
  }>;
  hint?: string;
}

export interface ProjectMemorySearchInput {
  workspaceId: string;
  query: string;
  sources?: ProjectMemorySourceKind[];
  statusFilter?: 'all' | 'verified' | 'rejected';
  sinceDays?: number;
  limit?: number;
  excludeRunId?: string;
  forceSync?: boolean;
}

export interface ProjectMemoryHit {
  sourceKind: ProjectMemorySourceKind;
  subKind: 'research_node' | 'lab_notebook' | 'task_handoff' | 'task_memory' | 'history_run';
  sourceId: string;
  title: string;
  status?: string;
  statusLabel?: string;
  timestamp: string;
  taskTitle?: string;
  provider?: string;
  section?: string;
  excerpt: string;
  score: number;
}

export interface ProjectMemorySearchResult {
  workspaceId: string;
  query: string;
  totalIndexedDocs: number;
  totalHits: number;
  hits: ProjectMemoryHit[];
}

const DEFAULT_VIRTUALIZE_THRESHOLD = 12_000;
const CHUNK_TARGET_CHARS = 1_600;
const CHUNK_MAX_CHARS = 2_400;
const MAX_STORED_OUTPUTS = 250;
const OUTPUT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const SYNC_DEBOUNCE_MS = 1_500;
const MAX_SEARCH_RESPONSE_CHARS = 9_500;

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;
const TOKEN_PART_RE = /[\u3400-\u4dbf\u4e00-\u9fff]+|[a-z0-9]+(?:[._\-/:][a-z0-9]+)*/gi;
const SIGNAL_LINE_CRITICAL_RE =
  /\b(error|exception|fatal|traceback|failed|failure|diverged|divergence|floating\s+point|nan\b|inf\b|out\s+of\s+memory|oom\b|cuda\s+error|segfault|segmentation\s+fault|panic|assertion\s+failed|exit\s+code\s*[:=]?\s*[1-9])\b|报错|错误|失败|异常|发散|溢出|崩溃/i;
const SIGNAL_LINE_METRIC_RE =
  /\b(warning|converged|convergence|residual|elapsed|duration|completed|finished|accuracy|loss|rmse|mae|r2|iterations?\b|solution\s+is\s+converged)\b|警告|收敛|残差|耗时|完成|超时/i;
const SECTION_HEADING_RE = /^(?:#{1,4}\s+\S|={3,}\s*\S|-{3,}\s*\S|\[[^\]]{2,60}\]\s*$)/;

function splitCamelAndSeparators(token: string): string[] {
  const out: string[] = [];
  const rawLower = token.toLowerCase();
  // Keep raw token if it's purely alphanumeric/underscore so exact identifiers match
  const cleanWhole = rawLower.replace(/[^a-z0-9_]/g, '');
  if (cleanWhole.length >= 1) {
    out.push(cleanWhole);
  }
  // Split on punctuation/underscores and camelCase boundaries
  const camelSplit = token.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const pieces = camelSplit
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((p) => p.length >= 1);
  for (const p of pieces) {
    if (p !== cleanWhole) {
      out.push(p);
    }
  }
  return out;
}

/**
 * Bilingual CJK + English + code/log tokenizer for SQLite FTS5 (`unicode61`).
 * - Contiguous CJK runs emit overlapping bigrams AND unigrams (so both 1-char and multi-char Chinese terms match).
 * - Code/identifier tokens emit both full identifier and snake_case/camelCase sub-tokens.
 */
export function tokenizeForFts(text: string): string {
  if (!text) return '';
  const normalized = text.normalize('NFKC');
  const tokens: string[] = [];
  const matches = normalized.match(TOKEN_PART_RE);
  if (!matches) return '';

  for (const raw of matches) {
    if (CJK_RUN_RE.test(raw)) {
      CJK_RUN_RE.lastIndex = 0;
      const chars = Array.from(raw);
      if (chars.length === 1) {
        tokens.push(chars[0]);
      } else {
        for (let i = 0; i < chars.length; i++) {
          tokens.push(chars[i]);
          if (i + 1 < chars.length) {
            tokens.push(chars[i] + chars[i + 1]);
          }
        }
      }
    } else {
      const parts = splitCamelAndSeparators(raw);
      for (const p of parts) {
        tokens.push(p);
      }
    }
  }
  return tokens.join(' ');
}

/**
 * Extracts precise query tokens for FTS5 MATCH:
 * - For CJK runs >= 2 chars, emits overlapping bigrams ONLY (preventing false hits from scattered single chars).
 * - For 1-char CJK runs, emits the single char.
 * - For English/code terms, emits clean lowercase sub-tokens.
 */
export function extractQueryTokens(rawQuery: string): string[] {
  const normalized = rawQuery.normalize('NFKC').trim();
  if (!normalized) return [];
  const matches = normalized.match(TOKEN_PART_RE);
  if (!matches) return [];

  const seen = new Set<string>();
  const out: string[] = [];
  const push = (t: string) => {
    const clean = t.replace(/"/g, '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };

  for (const raw of matches) {
    if (CJK_RUN_RE.test(raw)) {
      CJK_RUN_RE.lastIndex = 0;
      const chars = Array.from(raw);
      if (chars.length === 1) {
        push(chars[0]);
      } else {
        for (let i = 0; i + 1 < chars.length; i++) {
          push(chars[i] + chars[i + 1]);
        }
      }
    } else {
      const cleanWhole = raw.toLowerCase().replace(/[^a-z0-9_]/g, '');
      const parts = raw
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((p) => p.length >= 1);
      // Prefer sub-parts when separated by punctuation/camelCase, or whole identifier when single piece
      if (parts.length > 1) {
        for (const p of parts) push(p);
      } else if (cleanWhole) {
        push(cleanWhole);
      }
    }
    if (out.length >= 24) break;
  }

  return out;
}

export function buildFtsMatchClauses(rawQuery: string): {
  strict: string | null;
  relaxed: string | null;
  tokens: string[];
} {
  const tokens = extractQueryTokens(rawQuery);
  if (tokens.length === 0) {
    return { strict: null, relaxed: null, tokens: [] };
  }
  const quoted = tokens.map((t) => `"${t}"`);
  // Use up to 8 tokens for strict AND to avoid overly brittle queries on long sentences
  const strictTokens = quoted.slice(0, 8);
  const strict = strictTokens.join(' AND ');
  const relaxed = quoted.length > 1 ? quoted.join(' OR ') : null;
  return { strict, relaxed, tokens };
}

interface TextChunk {
  chunkIndex: number;
  startLine: number;
  endLine: number;
  heading: string;
  rawText: string;
}

export function chunkTextForIndex(text: string): { chunks: TextChunk[]; totalLines: number } {
  const lines = text.split(/\r?\n/);
  const chunks: TextChunk[] = [];
  let buf: string[] = [];
  let bufChars = 0;
  let chunkStartLine = 1;
  let currentHeading = '';

  const flush = (endLine: number) => {
    if (buf.length === 0) return;
    chunks.push({
      chunkIndex: chunks.length,
      startLine: chunkStartLine,
      endLine,
      heading: currentHeading,
      rawText: buf.join('\n'),
    });
    buf = [];
    bufChars = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];

    // Handle abnormally long single lines (e.g. minified JSON or single-line dumps)
    if (line.length > CHUNK_MAX_CHARS) {
      if (buf.length > 0) {
        flush(lineNo - 1);
      }
      for (let off = 0; off < line.length; off += CHUNK_TARGET_CHARS) {
        chunks.push({
          chunkIndex: chunks.length,
          startLine: lineNo,
          endLine: lineNo,
          heading: currentHeading,
          rawText: line.slice(off, off + CHUNK_TARGET_CHARS),
        });
      }
      chunkStartLine = lineNo + 1;
      continue;
    }

    const isHeading = SECTION_HEADING_RE.test(line.trim());
    if (isHeading && buf.length > 0 && bufChars >= 600) {
      flush(lineNo - 1);
      chunkStartLine = lineNo;
    }
    if (isHeading) {
      currentHeading = line.trim().slice(0, 100);
    }

    if (buf.length === 0) {
      chunkStartLine = lineNo;
    }

    const projected = bufChars + line.length + (buf.length > 0 ? 1 : 0);
    if (buf.length > 0 && (projected > CHUNK_MAX_CHARS || (bufChars >= CHUNK_TARGET_CHARS && line.trim() === ''))) {
      flush(lineNo - 1);
      chunkStartLine = lineNo;
    }

    buf.push(line);
    bufChars += line.length + 1;
  }

  flush(lines.length);

  if (chunks.length === 0) {
    chunks.push({
      chunkIndex: 0,
      startLine: 1,
      endLine: Math.max(1, lines.length),
      heading: '',
      rawText: text.slice(0, CHUNK_MAX_CHARS),
    });
  }

  return { chunks, totalLines: lines.length };
}

export function extractSignalLines(text: string, maxLines = 14): string[] {
  const lines = text.split(/\r?\n/);
  const critical: string[] = [];
  const metrics: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.length < 4) continue;
    const dedupeKey = trimmed.slice(0, 120).toLowerCase();
    if (seen.has(dedupeKey)) continue;

    if (SIGNAL_LINE_CRITICAL_RE.test(trimmed)) {
      seen.add(dedupeKey);
      critical.push(`L${i + 1}: ${trimmed.slice(0, 220)}`);
    } else if (metrics.length < maxLines && SIGNAL_LINE_METRIC_RE.test(trimmed)) {
      seen.add(dedupeKey);
      metrics.push(`L${i + 1}: ${trimmed.slice(0, 220)}`);
    }
    if (critical.length >= maxLines) break;
  }

  const combined = [...critical];
  for (const m of metrics) {
    if (combined.length >= maxLines) break;
    combined.push(m);
  }
  return combined;
}

function buildFocusedExcerpt(bodyText: string, queryTokens: string[], maxChars = 760): string {
  const trimmed = bodyText.trim();
  if (trimmed.length <= maxChars) return trimmed;

  const lower = trimmed.toLowerCase();
  let bestPos = -1;
  for (const tok of queryTokens) {
    const idx = lower.indexOf(tok.toLowerCase());
    if (idx !== -1 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx;
    }
  }

  if (bestPos === -1 || bestPos < maxChars * 0.45) {
    return `${trimmed.slice(0, maxChars).trimEnd()}…`;
  }

  const start = Math.max(0, bestPos - Math.floor(maxChars * 0.3));
  const end = Math.min(trimmed.length, start + maxChars);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < trimmed.length ? '…' : '';
  return `${prefix}${trimmed.slice(start, end).trim()}${suffix}`;
}

function sha1(text: string): string {
  return createHash('sha1').update(text, 'utf8').digest('hex');
}

function extractHandoffSection(text: string): string | null {
  const end = text.lastIndexOf(HANDOFF_END_MARKER);
  if (end === -1) return null;
  const start = text.lastIndexOf(HANDOFF_START_MARKER, end);
  if (start === -1) return null;
  const inner = text.slice(start + HANDOFF_START_MARKER.length, end).trim();
  return inner || null;
}

const RESEARCH_STATUS_LABELS: Record<string, string> = {
  verified: '✅ 已验证结论',
  rejected: '🚫 已淘汰路线（踩坑记录）',
  active: '🟢 进行中节点',
  exploring: '🔬 探索中节点',
};

const NOTEBOOK_STATUS_LABELS: Record<string, string> = {
  verified: '✅ 已验证',
  rejected: '❌ 已证伪',
  inconclusive: '⚠️ 待补测',
  exploring: '🔬 探索中',
};

function openResilientIndexDb(dbPath: string): DatabaseSync {
  const openAndInit = () => {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS indexed_outputs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        task_id TEXT,
        run_id TEXT,
        source_tool TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        total_chars INTEGER NOT NULL,
        total_lines INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_indexed_outputs_ws_created
        ON indexed_outputs (workspace_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS output_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        output_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        heading TEXT NOT NULL DEFAULT '',
        raw_text TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_output_chunks_out_idx
        ON output_chunks (output_id, chunk_index);

      CREATE VIRTUAL TABLE IF NOT EXISTS output_chunks_fts USING fts5(
        indexed_tokens,
        output_id UNINDEXED,
        workspace_id UNINDEXED,
        chunk_index UNINDEXED,
        tokenize = 'unicode61'
      );

      CREATE TABLE IF NOT EXISTS memory_docs (
        doc_key TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        sub_kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT '',
        status_label TEXT NOT NULL DEFAULT '',
        timestamp_iso TEXT NOT NULL,
        task_title TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL DEFAULT '',
        section TEXT NOT NULL DEFAULT '',
        content_hash TEXT NOT NULL,
        body_text TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memory_docs_ws_kind
        ON memory_docs (workspace_id, source_kind);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_docs_fts USING fts5(
        indexed_tokens,
        doc_key UNINDEXED,
        workspace_id UNINDEXED,
        source_kind UNINDEXED,
        tokenize = 'unicode61'
      );
    `);
    return db;
  };

  try {
    return openAndInit();
  } catch {
    // Derived search index only — recover cleanly if corrupted on disk
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
      } catch {
        // ignore cleanup failure
      }
    }
    return openAndInit();
  }
}

/**
 * Local zero-dependency SQLite FTS5 Context & Project Memory Engine.
 * - Part A: Auto-virtualizes oversized tool outputs / compute logs so raw 50KB-500KB dumps never blow up
 *   LLM context windows, while keeping 100% of lines searchable via `context_search`.
 * - Part B: Lazily indexes each project's Research Tree nodes (verified + rejected tombstones),
 *   Lab Notebook entries, and historical Conversation Handoffs / completed runs for on-demand
 *   cross-session recall via `project_memory_search` (zero permanent prompt token tax, zero extra LLM calls).
 */
export class ContextMemoryIndex {
  readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private readonly lastSyncedAt = new Map<string, number>();

  constructor(private readonly store: HarnessStore) {
    this.dbPath = path.join(store.dataDir, 'context-memory.db');
    store.onClose(() => this.close());
  }

  private getDb(): DatabaseSync {
    if (!this.db) {
      fs.mkdirSync(this.store.dataDir, { recursive: true });
      this.db = openResilientIndexDb(this.dbPath);
    }
    return this.db;
  }

  close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // ignore double close
    } finally {
      this.db = null;
    }
  }

  /** Marks a workspace's memory index dirty so the next `project_memory_search` immediately re-syncs. */
  markWorkspaceDirty(workspaceId: string): void {
    this.lastSyncedAt.delete(workspaceId);
  }

  // ---------------------------------------------------------------------------
  // Part A: Large Tool Output Virtualization & Search (`context_search`)
  // ---------------------------------------------------------------------------

  virtualizeOutput(input: VirtualizeOutputInput): VirtualizeOutputResult {
    const threshold = input.thresholdChars ?? DEFAULT_VIRTUALIZE_THRESHOLD;
    const content = input.content ?? '';
    const totalChars = content.length;

    if (totalChars <= threshold) {
      const totalLines = content ? content.split(/\r?\n/).length : 0;
      return {
        virtualized: false,
        totalChars,
        totalLines,
        chunkCount: 0,
        summaryText: content,
      };
    }

    const { chunks, totalLines } = chunkTextForIndex(content);
    const outputId = `ctx_${randomBytes(4).toString('hex')}`;
    const label = (input.label || input.sourceTool).trim().slice(0, 160);
    const now = Date.now();

    const db = this.getDb();
    const insertOut = db.prepare(`
      INSERT INTO indexed_outputs (id, workspace_id, task_id, run_id, source_tool, label, total_chars, total_lines, chunk_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertChunk = db.prepare(`
      INSERT INTO output_chunks (output_id, workspace_id, chunk_index, start_line, end_line, heading, raw_text)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = db.prepare(`
      INSERT INTO output_chunks_fts (rowid, indexed_tokens, output_id, workspace_id, chunk_index)
      VALUES (?, ?, ?, ?, ?)
    `);

    db.exec('BEGIN');
    try {
      insertOut.run(
        outputId,
        input.workspaceId,
        input.taskId ?? null,
        input.runId ?? null,
        input.sourceTool,
        label,
        totalChars,
        totalLines,
        chunks.length,
        now,
      );
      for (const ch of chunks) {
        const res = insertChunk.run(
          outputId,
          input.workspaceId,
          ch.chunkIndex,
          ch.startLine,
          ch.endLine,
          ch.heading,
          ch.rawText,
        );
        const rowId = Number(res.lastInsertRowid);
        const tokText = tokenizeForFts(`${ch.heading}\n${ch.rawText}`);
        insertFts.run(rowId, tokText, outputId, input.workspaceId, ch.chunkIndex);
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }

    this.pruneOldOutputs();

    const signals = extractSignalLines(content, 14);
    const headChars = 1_400;
    const tailChars = 2_800;
    const headPreview = content.slice(0, headChars).trimEnd();
    const tailPreview = content.slice(-tailChars).trimStart();

    const searchHint =
      input.provider === 'claude-vps'
        ? `请使用 mcp__myharness__context_search(outputId="${outputId}", query="关键词") 精准检索任意中间内容，或传 chunkIndex=0..${Math.max(0, chunks.length - 1)} 按块连续读取（无需重跑命令）。`
        : `如需检索中间完整内容，请调用 POST http://127.0.0.1:${input.daemonPort ?? 47821}/api/context/search ，JSON: {"workspaceId":"${input.workspaceId}","outputId":"${outputId}","query":"关键词"}（或传 "chunkIndex":0..${Math.max(0, chunks.length - 1)} 顺序读块，无需重跑命令）。`;

    const summaryLines: string[] = [
      `[已自动归档至本地 FTS5 索引 | outputId=${outputId} | 来源=${input.sourceTool} (${label}) | 全文 ${totalChars.toLocaleString()} 字符 / ${totalLines} 行 / ${chunks.length} 个分块]`,
      `> ${searchHint}`,
    ];

    if (signals.length > 0) {
      summaryLines.push('', '### 自动提取的关键异常 / 指标行（全量扫描）', ...signals.map((s) => `- ${s}`));
    }

    summaryLines.push(
      '',
      `### 开头预览（前 ${headChars} 字符）`,
      headPreview,
      '',
      `... [中间约 ${Math.max(0, totalChars - headChars - tailChars).toLocaleString()} 字符已全量建索引，可用 outputId="${outputId}" 随时检索] ...`,
      '',
      `### 结尾预览（后 ${tailChars} 字符）`,
      tailPreview,
    );

    return {
      virtualized: true,
      outputId,
      totalChars,
      totalLines,
      chunkCount: chunks.length,
      summaryText: summaryLines.join('\n'),
    };
  }

  private pruneOldOutputs(): void {
    const db = this.getDb();
    const cutoff = Date.now() - OUTPUT_RETENTION_MS;
    const expired = db
      .prepare('SELECT id FROM indexed_outputs WHERE created_at < ?')
      .all(cutoff) as Array<{ id: string }>;

    const overflow = db
      .prepare(
        `SELECT id FROM indexed_outputs
         ORDER BY created_at DESC
         LIMIT -1 OFFSET ?`,
      )
      .all(MAX_STORED_OUTPUTS) as Array<{ id: string }>;

    const toDelete = new Set<string>();
    for (const r of expired) toDelete.add(r.id);
    for (const r of overflow) toDelete.add(r.id);
    if (toDelete.size === 0) return;

    const delFts = db.prepare('DELETE FROM output_chunks_fts WHERE output_id = ?');
    const delChunks = db.prepare('DELETE FROM output_chunks WHERE output_id = ?');
    const delMeta = db.prepare('DELETE FROM indexed_outputs WHERE id = ?');

    db.exec('BEGIN');
    try {
      for (const id of toDelete) {
        delFts.run(id);
        delChunks.run(id);
        delMeta.run(id);
      }
      db.exec('COMMIT');
    } catch {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
  }

  listRecentOutputs(workspaceId: string, limit = 15): Array<{
    outputId: string;
    sourceTool: string;
    label: string;
    totalChars: number;
    totalLines: number;
    chunkCount: number;
    createdAt: string;
  }> {
    const db = this.getDb();
    const safeLimit = Math.min(50, Math.max(1, limit));
    const rows = db
      .prepare(
        `SELECT id, source_tool, label, total_chars, total_lines, chunk_count, created_at
         FROM indexed_outputs
         WHERE workspace_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(workspaceId, safeLimit) as Array<{
      id: string;
      source_tool: string;
      label: string;
      total_chars: number;
      total_lines: number;
      chunk_count: number;
      created_at: number;
    }>;

    return rows.map((r) => ({
      outputId: r.id,
      sourceTool: r.source_tool,
      label: r.label,
      totalChars: r.total_chars,
      totalLines: r.total_lines,
      chunkCount: r.chunk_count,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  searchOutputs(input: ContextOutputSearchInput): ContextOutputSearchResult {
    const workspaceId = input.workspaceId;
    const outputId = input.outputId?.trim() || undefined;
    const query = input.query?.trim() || undefined;
    const limit = Math.min(10, Math.max(1, Number(input.limit ?? 5)));

    // Mode 1: Direct sequential chunk read by outputId + chunkIndex
    if (outputId && typeof input.chunkIndex === 'number' && Number.isFinite(input.chunkIndex)) {
      const db = this.getDb();
      const startIdx = Math.max(0, Math.floor(input.chunkIndex));
      const count = Math.min(4, Math.max(1, Math.floor(input.chunkCount ?? 1)));
      const rows = db
        .prepare(
          `SELECT c.output_id, c.chunk_index, c.start_line, c.end_line, c.heading, c.raw_text,
                  o.source_tool, o.label, o.chunk_count
           FROM output_chunks c
           JOIN indexed_outputs o ON o.id = c.output_id
           WHERE c.workspace_id = ? AND c.output_id = ?
             AND c.chunk_index >= ? AND c.chunk_index < ?
           ORDER BY c.chunk_index ASC`,
        )
        .all(workspaceId, outputId, startIdx, startIdx + count) as Array<{
        output_id: string;
        chunk_index: number;
        start_line: number;
        end_line: number;
        heading: string;
        raw_text: string;
        source_tool: string;
        label: string;
        chunk_count: number;
      }>;

      return {
        mode: 'chunk',
        outputId,
        totalHits: rows.length,
        hits: rows.map((r) => ({
          outputId: r.output_id,
          sourceTool: r.source_tool,
          label: r.label,
          chunkIndex: r.chunk_index,
          totalChunks: r.chunk_count,
          startLine: r.start_line,
          endLine: r.end_line,
          heading: r.heading || undefined,
          excerpt: r.raw_text,
        })),
        hint:
          rows.length === 0
            ? `未找到 outputId="${outputId}" 的第 ${startIdx} 块，请确认 outputId 或 chunkIndex 范围。`
            : undefined,
      };
    }

    // Mode 2: List recent indexed outputs when neither query nor chunkIndex is provided
    if (!query) {
      const recent = this.listRecentOutputs(workspaceId, 12);
      return {
        mode: 'recent',
        outputId,
        totalHits: recent.length,
        hits: [],
        recentOutputs: recent,
        hint:
          recent.length > 0
            ? '传入 query 关键词（或 outputId + chunkIndex）即可检索上述归档输出的完整内容。'
            : '当前项目暂无自动归档的大输出记录。',
      };
    }

    // Mode 3: BM25 FTS5 keyword search (strict AND first, relaxed OR fallback)
    const { strict, relaxed, tokens } = buildFtsMatchClauses(query);
    if (!strict) {
      return {
        mode: 'search',
        outputId,
        query,
        totalHits: 0,
        hits: [],
        hint: '查询关键词为空或不包含有效字符，请传入中文词、英文关键词、报错信息或参数名。',
      };
    }

    type JoinedChunkRow = {
      id: number;
      output_id: string;
      chunk_index: number;
      start_line: number;
      end_line: number;
      heading: string;
      raw_text: string;
      source_tool: string;
      label: string;
      chunk_count: number;
      score: number;
    };

    const db = this.getDb();
    const runFtsQuery = (matchClause: string, maxRows: number): JoinedChunkRow[] => {
      if (outputId) {
        return db
          .prepare(
            `SELECT c.id, c.output_id, c.chunk_index, c.start_line, c.end_line, c.heading, c.raw_text,
                    o.source_tool, o.label, o.chunk_count,
                    bm25(output_chunks_fts) AS score
             FROM output_chunks_fts
             JOIN output_chunks c ON c.id = output_chunks_fts.rowid
             JOIN indexed_outputs o ON o.id = c.output_id
             WHERE output_chunks_fts MATCH ? AND c.workspace_id = ? AND c.output_id = ?
             ORDER BY score ASC
             LIMIT ?`,
          )
          .all(matchClause, workspaceId, outputId, maxRows) as JoinedChunkRow[];
      }
      return db
        .prepare(
          `SELECT c.id, c.output_id, c.chunk_index, c.start_line, c.end_line, c.heading, c.raw_text,
                  o.source_tool, o.label, o.chunk_count,
                  bm25(output_chunks_fts) AS score
           FROM output_chunks_fts
           JOIN output_chunks c ON c.id = output_chunks_fts.rowid
           JOIN indexed_outputs o ON o.id = c.output_id
           WHERE output_chunks_fts MATCH ? AND c.workspace_id = ?
           ORDER BY score ASC
           LIMIT ?`,
        )
        .all(matchClause, workspaceId, maxRows) as JoinedChunkRow[];
    };

    const seenRowIds = new Set<number>();
    const combined: JoinedChunkRow[] = [];
    for (const row of runFtsQuery(strict, limit)) {
      seenRowIds.add(row.id);
      combined.push(row);
    }
    if (combined.length < limit && relaxed) {
      for (const row of runFtsQuery(relaxed, limit * 2)) {
        if (seenRowIds.has(row.id)) continue;
        seenRowIds.add(row.id);
        combined.push(row);
        if (combined.length >= limit) break;
      }
    }

    let charBudget = MAX_SEARCH_RESPONSE_CHARS;
    const hits: ContextOutputHit[] = [];
    for (const r of combined) {
      if (charBudget <= 300) break;
      const excerpt =
        r.raw_text.length <= Math.min(2_200, charBudget)
          ? r.raw_text
          : buildFocusedExcerpt(r.raw_text, tokens, Math.min(1_800, charBudget));
      charBudget -= excerpt.length + 120;
      hits.push({
        outputId: r.output_id,
        sourceTool: r.source_tool,
        label: r.label,
        chunkIndex: r.chunk_index,
        totalChunks: r.chunk_count,
        startLine: r.start_line,
        endLine: r.end_line,
        heading: r.heading || undefined,
        excerpt,
        score: Number(r.score.toFixed(4)),
      });
    }

    return {
      mode: 'search',
      outputId,
      query,
      totalHits: hits.length,
      hits,
      hint:
        hits.length === 0
          ? '未命中匹配片段；可尝试更短关键词，或用 outputId + chunkIndex 按块查看。'
          : '如需查看命中点前后更多上下文，可传入对应 outputId 与 chunkIndex±1 连续读取。',
    };
  }

  // ---------------------------------------------------------------------------
  // Part B: Cross-Session Project Memory Recall (`project_memory_search`)
  // ---------------------------------------------------------------------------

  syncWorkspaceMemory(workspace: WorkspaceConfig, force = false): number {
    const db = this.getDb();
    const now = Date.now();
    const prevSync = this.lastSyncedAt.get(workspace.id) ?? 0;
    if (!force && now - prevSync < SYNC_DEBOUNCE_MS) {
      const cnt = db
        .prepare('SELECT COUNT(*) AS c FROM memory_docs WHERE workspace_id = ?')
        .get(workspace.id) as { c: number };
      return Number(cnt?.c ?? 0);
    }

    interface SourceDoc {
      docKey: string;
      sourceKind: ProjectMemorySourceKind;
      subKind: ProjectMemoryHit['subKind'];
      sourceId: string;
      title: string;
      status: string;
      statusLabel: string;
      timestampIso: string;
      taskTitle: string;
      provider: string;
      section: string;
      bodyText: string;
    }

    const docs: SourceDoc[] = [];

    // 1. Research Tree nodes (verified conclusions + rejected tombstones/pitfalls + active nodes)
    try {
      const graph = this.store.getResearchGraph(workspace.id);
      const stageMap = new Map(graph.stages.map((s) => [s.id, s.title]));
      for (const node of graph.nodes) {
        const stageTitle = node.stageId ? stageMap.get(node.stageId) ?? '' : '';
        const bodyParts: string[] = [];
        if (stageTitle) bodyParts.push(`阶段：${stageTitle}`);
        if (node.summary?.trim()) bodyParts.push(`摘要：${node.summary.trim()}`);
        if (node.publishedCardMd?.trim()) {
          bodyParts.push(`已发布结论：\n${node.publishedCardMd.trim()}`);
        }
        if (node.cardMd?.trim() && node.cardMd.trim() !== node.publishedCardMd?.trim()) {
          bodyParts.push(`工作笔记：\n${node.cardMd.trim()}`);
        }
        if (node.metrics && Object.keys(node.metrics).length > 0) {
          bodyParts.push(`关键指标：${JSON.stringify(node.metrics)}`);
        }
        if (node.status === 'rejected' || node.rejectReason?.trim()) {
          if (node.rejectReason?.trim()) bodyParts.push(`淘汰原因：${node.rejectReason.trim()}`);
          if (node.rejectEvidence?.trim()) bodyParts.push(`踩坑证据：${node.rejectEvidence.trim()}`);
          if (node.reconsiderWhen?.trim()) bodyParts.push(`重访条件：${node.reconsiderWhen.trim()}`);
        }
        const bodyText = bodyParts.join('\n').trim();
        if (!bodyText && !node.title.trim()) continue;
        docs.push({
          docKey: `research:${node.id}`,
          sourceKind: 'research',
          subKind: 'research_node',
          sourceId: node.id,
          title: node.title.trim() || '未命名研究节点',
          status: node.status,
          statusLabel: RESEARCH_STATUS_LABELS[node.status] ?? node.status,
          timestampIso: node.updatedAt || node.createdAt,
          taskTitle: '',
          provider: '',
          section: stageTitle,
          bodyText: bodyText || node.title.trim(),
        });
      }
    } catch {
      // non-fatal
    }

    // 2. Lab Notebook entries (.theteam/lab-notebook.json)
    try {
      const notebook = readLabNotebook(workspace);
      for (const entry of notebook.entries) {
        const parts: string[] = [];
        if (entry.section) parts.push(`专题：${entry.section}`);
        if (entry.date) parts.push(`日期：${entry.date}`);
        if (entry.tags.length > 0) parts.push(`标签：${entry.tags.join(', ')}`);
        if (entry.bodyMd?.trim()) parts.push(entry.bodyMd.trim());
        const bodyText = parts.join('\n').trim();
        if (!bodyText) continue;
        docs.push({
          docKey: `notebook:${entry.id}`,
          sourceKind: 'notebook',
          subKind: 'lab_notebook',
          sourceId: entry.id,
          title: entry.title.trim() || '实验记录',
          status: entry.status,
          statusLabel: NOTEBOOK_STATUS_LABELS[entry.status] ?? entry.status,
          timestampIso: entry.updatedAt || entry.createdAt || `${entry.date}T00:00:00.000Z`,
          taskTitle: entry.sourceTaskTitle ?? '',
          provider: '',
          section: entry.section,
          bodyText,
        });
      }
    } catch {
      // workspace directory might not exist or notebook not yet created
    }

    // 3. Historical Conversation Handoffs, Task Memories & Completed Runs
    try {
      const tasks = this.store.listTasks(workspace.id).filter((t) => t.status !== 'trashed');
      const seenMemoryPaths = new Set<string>();
      for (const task of tasks) {
        if (task.handoffPath && fs.existsSync(task.handoffPath)) {
          try {
            const raw = fs.readFileSync(task.handoffPath, 'utf8').trim();
            if (raw.length >= 25) {
              docs.push({
                docKey: `task_handoff:${task.id}`,
                sourceKind: 'history',
                subKind: 'task_handoff',
                sourceId: task.id,
                title: `会话交接：${task.title}`,
                status: 'handoff',
                statusLabel: '📝 历史会话交接',
                timestampIso: task.updatedAt || task.createdAt,
                taskTitle: task.title,
                provider: '',
                section: '',
                bodyText: raw.slice(0, 8_000),
              });
            }
          } catch {
            // ignore unreadable handoff file
          }
        }
        if (task.memoryPath && !seenMemoryPaths.has(task.memoryPath) && fs.existsSync(task.memoryPath)) {
          seenMemoryPaths.add(task.memoryPath);
          try {
            const raw = fs.readFileSync(task.memoryPath, 'utf8').trim();
            // Skip tiny default template placeholders
            if (raw.length >= 80 && !/^#\s*MEMORY\s*$/i.test(raw)) {
              docs.push({
                docKey: `task_memory:${workspace.id}:${sha1(task.memoryPath).slice(0, 8)}`,
                sourceKind: 'history',
                subKind: 'task_memory',
                sourceId: task.id,
                title: `项目长期备忘（memory.md）`,
                status: 'memory',
                statusLabel: '📌 项目备忘',
                timestampIso: task.updatedAt || task.createdAt,
                taskTitle: task.title,
                provider: '',
                section: '',
                bodyText: raw.slice(0, 8_000),
              });
            }
          } catch {
            // ignore unreadable memory file
          }
        }
      }

      const runs = this.store.listWorkspaceCompletedRunsForIndex(workspace.id, 250);
      for (const r of runs) {
        const handoff = extractHandoffSection(r.finalText);
        const userQ = r.userMessage.trim().slice(0, 1_000);
        const answerSnippet =
          r.finalText.length <= 4_000
            ? r.finalText.trim()
            : `${r.finalText.slice(0, 2_200).trimEnd()}\n...\n${r.finalText.slice(-1_600).trimStart()}`;
        const bodyParts: string[] = [];
        if (userQ) bodyParts.push(`用户提问：${userQ}`);
        if (handoff) bodyParts.push(`结构化交接：\n${handoff}`);
        if (answerSnippet) bodyParts.push(`模型回复：\n${answerSnippet}`);
        const bodyText = bodyParts.join('\n\n').trim();
        if (bodyText.length < 20) continue;

        docs.push({
          docKey: `run:${r.runId}`,
          sourceKind: 'history',
          subKind: 'history_run',
          sourceId: r.runId,
          title: userQ ? userQ.split(/\r?\n/)[0].slice(0, 80) : r.taskTitle,
          status: 'completed',
          statusLabel: '💬 历史对话',
          timestampIso: r.finishedAt || r.startedAt,
          taskTitle: r.taskTitle,
          provider: r.provider,
          section: '',
          bodyText,
        });
      }
    } catch {
      // non-fatal
    }

    // Incremental hash diff inside a single transaction
    const existingRows = db
      .prepare('SELECT doc_key, content_hash FROM memory_docs WHERE workspace_id = ?')
      .all(workspace.id) as Array<{ doc_key: string; content_hash: string }>;
    const existingHashMap = new Map(existingRows.map((r) => [r.doc_key, r.content_hash]));
    const nextKeys = new Set<string>();

    const upsertDoc = db.prepare(`
      INSERT OR REPLACE INTO memory_docs (
        doc_key, workspace_id, source_kind, sub_kind, source_id, title,
        status, status_label, timestamp_iso, task_title, provider, section,
        content_hash, body_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const delFtsByKey = db.prepare('DELETE FROM memory_docs_fts WHERE doc_key = ?');
    const insertFts = db.prepare(`
      INSERT INTO memory_docs_fts (indexed_tokens, doc_key, workspace_id, source_kind)
      VALUES (?, ?, ?, ?)
    `);
    const delDocByKey = db.prepare('DELETE FROM memory_docs WHERE doc_key = ?');

    let mutations = 0;
    db.exec('BEGIN');
    try {
      for (const d of docs) {
        nextKeys.add(d.docKey);
        const hash = sha1(
          `${d.title}\0${d.status}\0${d.timestampIso}\0${d.taskTitle}\0${d.section}\0${d.bodyText}`,
        );
        if (existingHashMap.get(d.docKey) === hash) {
          continue;
        }
        mutations++;
        upsertDoc.run(
          d.docKey,
          workspace.id,
          d.sourceKind,
          d.subKind,
          d.sourceId,
          d.title,
          d.status,
          d.statusLabel,
          d.timestampIso,
          d.taskTitle,
          d.provider,
          d.section,
          hash,
          d.bodyText,
        );
        delFtsByKey.run(d.docKey);
        const tokens = tokenizeForFts(
          [d.title, d.section, d.taskTitle, d.statusLabel, d.bodyText].filter(Boolean).join('\n'),
        );
        insertFts.run(tokens, d.docKey, workspace.id, d.sourceKind);
      }

      for (const oldKey of existingHashMap.keys()) {
        if (!nextKeys.has(oldKey)) {
          mutations++;
          delFtsByKey.run(oldKey);
          delDocByKey.run(oldKey);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    this.lastSyncedAt.set(workspace.id, now);
    void mutations;
    return docs.length;
  }

  searchProjectMemory(input: ProjectMemorySearchInput): ProjectMemorySearchResult {
    const ws = this.store.getWorkspace(input.workspaceId);
    if (!ws) {
      return {
        workspaceId: input.workspaceId,
        query: input.query,
        totalIndexedDocs: 0,
        totalHits: 0,
        hits: [],
      };
    }

    const totalIndexedDocs = this.syncWorkspaceMemory(ws, Boolean(input.forceSync));
    const query = input.query.trim();
    const limit = Math.min(12, Math.max(1, Number(input.limit ?? 6)));
    const { strict, relaxed, tokens } = buildFtsMatchClauses(query);
    if (!strict) {
      return {
        workspaceId: input.workspaceId,
        query,
        totalIndexedDocs,
        totalHits: 0,
        hits: [],
      };
    }

    const validSources = (input.sources ?? []).filter(
      (s): s is ProjectMemorySourceKind => s === 'research' || s === 'notebook' || s === 'history',
    );
    const sourceFilterSet = validSources.length > 0 ? new Set(validSources) : null;
    const statusFilter = input.statusFilter ?? 'all';
    const sinceIso =
      typeof input.sinceDays === 'number' && Number.isFinite(input.sinceDays) && input.sinceDays > 0
        ? new Date(Date.now() - input.sinceDays * 24 * 60 * 60 * 1000).toISOString()
        : null;

    type MemoryJoinedRow = {
      doc_key: string;
      source_kind: ProjectMemorySourceKind;
      sub_kind: ProjectMemoryHit['subKind'];
      source_id: string;
      title: string;
      status: string;
      status_label: string;
      timestamp_iso: string;
      task_title: string;
      provider: string;
      section: string;
      body_text: string;
      bm25_score: number;
    };

    const db = this.getDb();
    const runQuery = (matchClause: string, maxFetch: number): MemoryJoinedRow[] => {
      return db
        .prepare(
          `SELECT d.doc_key, d.source_kind, d.sub_kind, d.source_id, d.title,
                  d.status, d.status_label, d.timestamp_iso, d.task_title,
                  d.provider, d.section, d.body_text,
                  bm25(memory_docs_fts) AS bm25_score
           FROM memory_docs_fts
           JOIN memory_docs d ON d.doc_key = memory_docs_fts.doc_key
           WHERE memory_docs_fts MATCH ? AND d.workspace_id = ?
           ORDER BY bm25_score ASC
           LIMIT ?`,
        )
        .all(matchClause, input.workspaceId, maxFetch) as MemoryJoinedRow[];
    };

    const seenKeys = new Set<string>();
    const rawCandidates: Array<MemoryJoinedRow & { adjustedScore: number }> = [];

    const consider = (rows: MemoryJoinedRow[], relaxedPenalty: number) => {
      for (const r of rows) {
        if (seenKeys.has(r.doc_key)) continue;
        if (input.excludeRunId && r.sub_kind === 'history_run' && r.source_id === input.excludeRunId) {
          continue;
        }
        if (sourceFilterSet && !sourceFilterSet.has(r.source_kind)) continue;
        if (statusFilter === 'verified' && r.status !== 'verified') continue;
        if (statusFilter === 'rejected' && r.status !== 'rejected') continue;
        if (sinceIso && r.timestamp_iso && r.timestamp_iso < sinceIso) continue;

        seenKeys.add(r.doc_key);
        // SQLite bm25() is negative (more negative = better match).
        // Slightly prioritize curated scientific records (research tree & lab notebook) over raw chat turns.
        let boost = 1.0;
        if (r.source_kind === 'research') boost = r.status === 'rejected' ? 1.35 : 1.3;
        else if (r.source_kind === 'notebook') boost = 1.25;
        else if (r.sub_kind === 'task_handoff') boost = 1.1;

        // Ensure score stays ordered cleanly (more negative = better)
        const base = r.bm25_score < 0 ? r.bm25_score * boost : r.bm25_score / boost;
        rawCandidates.push({
          ...r,
          adjustedScore: base + relaxedPenalty,
        });
      }
    };

    consider(runQuery(strict, limit * 4), 0);
    if (rawCandidates.length < limit && relaxed) {
      consider(runQuery(relaxed, limit * 6), 0.5);
    }

    rawCandidates.sort((a, b) => a.adjustedScore - b.adjustedScore);

    let charBudget = 8_000;
    const hits: ProjectMemoryHit[] = [];
    for (const r of rawCandidates.slice(0, limit)) {
      if (charBudget <= 250) break;
      const excerpt = buildFocusedExcerpt(r.body_text, tokens, Math.min(820, charBudget));
      charBudget -= excerpt.length + 140;
      hits.push({
        sourceKind: r.source_kind,
        subKind: r.sub_kind,
        sourceId: r.source_id,
        title: r.title,
        status: r.status || undefined,
        statusLabel: r.status_label || undefined,
        timestamp: r.timestamp_iso,
        taskTitle: r.task_title || undefined,
        provider: r.provider || undefined,
        section: r.section || undefined,
        excerpt,
        score: Number(r.adjustedScore.toFixed(4)),
      });
    }

    return {
      workspaceId: input.workspaceId,
      query,
      totalIndexedDocs,
      totalHits: hits.length,
      hits,
    };
  }

  /**
   * Produces a compact (~80-token) zero-bloat hint teaching the model how to invoke
   * on-demand `context_search` and `project_memory_search` when needed.
   */
  buildPromptGuidance(params: { provider: ProviderId; daemonPort?: number; workspaceId: string }): string {
    if (params.provider === 'claude-vps') {
      return [
        '<context_memory_tools>',
        'Local SQLite FTS5 indexing is active (zero permanent context overhead):',
        '- Large shell/compute log outputs are automatically archived with an `outputId` — use `mcp__myharness__context_search(outputId, query)` or `chunkIndex` to inspect full details without re-running commands.',
        '- When the user references prior sessions, earlier experiments, parameters, or past pitfalls/conclusions outside this thread, call `mcp__myharness__project_memory_search(query)` to recall verified Research Tree cards, rejected tombstones, Lab Notebook entries, and historical Handoffs on demand.',
        '</context_memory_tools>',
      ].join('\n');
    }

    const base = `http://127.0.0.1:${params.daemonPort ?? 47821}/api/context`;
    return [
      '<context_memory_tools>',
      'Local SQLite FTS5 indexing is active (zero permanent context overhead):',
      `- When a tool or compute log returns an \`outputId\`, query its full archived content on demand via POST ${base}/search with JSON {"workspaceId":"${params.workspaceId}","outputId":"...","query":"..."} (or "chunkIndex":0) instead of re-running commands.`,
      `- When the user references prior sessions, earlier experiments, parameters, or past pitfalls/conclusions outside this thread, recall project memory on demand via POST ${base}/memory-search with JSON {"workspaceId":"${params.workspaceId}","query":"...","sources":["research","notebook","history"]} (returns verified Research Tree cards, rejected tombstones, Lab Notebook records, and historical Handoffs).`,
      '</context_memory_tools>',
    ].join('\n');
  }
}
