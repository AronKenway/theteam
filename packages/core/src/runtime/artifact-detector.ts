import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ArtifactItem, ArtifactKind } from '@theteam/shared';
import { VirtualPathMapper } from '../bridge/virtual-fs.js';

const EXT_MAP: Record<string, { kind: ArtifactKind; mimeType: string }> = {
  '.html': { kind: 'html', mimeType: 'text/html' },
  '.htm': { kind: 'html', mimeType: 'text/html' },
  '.pdf': { kind: 'pdf', mimeType: 'application/pdf' },
  '.pptx': {
    kind: 'pptx',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  },
  '.docx': {
    kind: 'docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  },
  '.doc': {
    kind: 'docx',
    mimeType: 'application/msword',
  },
  '.xlsx': {
    kind: 'xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  },
  '.xls': {
    kind: 'xlsx',
    mimeType: 'application/vnd.ms-excel',
  },
  '.mp4': { kind: 'video', mimeType: 'video/mp4' },
  '.webm': { kind: 'video', mimeType: 'video/webm' },
  '.mov': { kind: 'video', mimeType: 'video/quicktime' },
  '.png': { kind: 'image', mimeType: 'image/png' },
  '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' },
  '.webp': { kind: 'image', mimeType: 'image/webp' },
  '.gif': { kind: 'image', mimeType: 'image/gif' },
  '.svg': { kind: 'image', mimeType: 'image/svg+xml' },
  '.md': { kind: 'markdown', mimeType: 'text/markdown' },
};

const EXT_PATTERN = 'html|htm|pdf|pptx|docx|doc|xlsx|xls|mp4|webm|mov|png|jpg|jpeg|webp|gif|svg|md';

/**
 * Matches paths wrapped in backticks, quotes, or Markdown link parens (allows spaces & Unicode/Chinese).
 */
const DELIMITED_PATH_RE = new RegExp(
  `[\`"'(（]\\s*((?:\\/workspace\\/|[A-Za-z]:[\\\\/])?[^\\r\\n\`"'()（）<>|*?]+?\\.(?:${EXT_PATTERN}))\\s*[\`"')）]`,
  'gi',
);

/**
 * Matches bare inline paths (supports Unicode/Chinese characters, hyphens, dots, slashes).
 */
const BARE_PATH_RE = new RegExp(
  `(?:\\/workspace\\/|[A-Za-z]:[\\\\/])?[^\\s\`"'()（）\\[\\]{}<>|*?：:；;，,。！!？?]+\\.(?:${EXT_PATTERN})(?=$|[\\s\`"'()（）\\[\\]{}<>,，。；;：:！!？?])`,
  'gi',
);

/**
 * Common static instruction / repo metadata markdown files that models frequently mention
 * in passing. Only surface them automatically if they were actually modified during the run.
 */
const STATIC_META_FILENAMES = new Set([
  'agents.md',
  'claude.md',
  'gemini.md',
  'readme.md',
  'changelog.md',
  'contributing.md',
  'license.md',
  'security.md',
  'spec.md',
  'memory.md',
  'handoff.md',
]);

const IGNORED_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  'dist',
  'dist-server',
  'build',
  'target',
  'out',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.cache',
  '.theteam',
  '.myharness',
]);

export function normalizeArtifactPathKey(localPath: string): string {
  const resolved = path.resolve(localPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isOfficeTempFile(filePath: string): boolean {
  const base = path.basename(filePath);
  return base.startsWith('~$') || base.startsWith('.~');
}

function isStaticMetaDoc(filePath: string): boolean {
  return STATIC_META_FILENAMES.has(path.basename(filePath).toLowerCase());
}

export function detectArtifactFromPath(
  hostPath: string,
  runId: string,
  workspaceId: string,
): ArtifactItem | null {
  if (isOfficeTempFile(hostPath)) return null;
  const ext = path.extname(hostPath).toLowerCase();
  const info = EXT_MAP[ext];
  if (!info || !fs.existsSync(hostPath)) return null;
  try {
    if (!fs.statSync(hostPath).isFile()) return null;
  } catch {
    return null;
  }
  return {
    id: randomUUID(),
    runId,
    workspaceId,
    kind: info.kind,
    title: path.basename(hostPath),
    localPath: path.resolve(hostPath),
    mimeType: info.mimeType,
    createdAt: new Date().toISOString(),
  };
}

export interface ScanArtifactsOptions {
  /** Timestamp (ms) when the run started; used to filter untouched static meta docs & find newly created files. */
  runStartedAtMs?: number;
  /** Also scan workspace directory for files created/modified during this run (catches script-generated .docx/.pptx/etc). */
  includeModifiedWorkspaceFiles?: boolean;
}

function extractCandidateRefs(text: string): string[] {
  const refs: string[] = [];
  for (const m of text.matchAll(DELIMITED_PATH_RE)) {
    if (m[1]) refs.push(m[1].trim());
  }
  for (const m of text.matchAll(BARE_PATH_RE)) {
    if (m[0]) refs.push(m[0].trim());
  }
  return refs;
}

export function scanWorkspaceModifiedArtifacts(
  workspaceRoot: string,
  runId: string,
  workspaceId: string,
  sinceMs: number,
  options?: { maxDepth?: number; maxEntries?: number },
): ArtifactItem[] {
  const maxDepth = options?.maxDepth ?? 5;
  const maxEntries = options?.maxEntries ?? 4000;
  const results: Array<{ item: ArtifactItem; mtimeMs: number }> = [];
  let visited = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || visited >= maxEntries) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visited >= maxEntries) break;
      visited += 1;
      const name = entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(name) || (name.startsWith('.') && name !== '.')) continue;
        walk(path.join(dir, name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (name.startsWith('~$') || name.startsWith('.~')) continue;

      const ext = path.extname(name).toLowerCase();
      if (!EXT_MAP[ext]) continue;

      const fullPath = path.join(dir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < sinceMs) continue;
        const item = detectArtifactFromPath(fullPath, runId, workspaceId);
        if (item) {
          results.push({ item, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // ignore unreadable/transient files
      }
    }
  };

  walk(path.resolve(workspaceRoot), 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.map((r) => r.item);
}

export function scanTextForArtifacts(
  text: string,
  workspaceRoot: string,
  runId: string,
  workspaceId: string,
  options?: ScanArtifactsOptions,
): ArtifactItem[] {
  const mapper = new VirtualPathMapper(workspaceRoot);
  const seen = new Set<string>();
  const artifacts: ArtifactItem[] = [];
  const modifiedCutoff = options?.runStartedAtMs ? options.runStartedAtMs - 2000 : undefined;

  const tryAdd = (hostPath: string, fromWorkspaceScan: boolean) => {
    const key = normalizeArtifactPathKey(hostPath);
    if (seen.has(key)) return;
    const item = detectArtifactFromPath(hostPath, runId, workspaceId);
    if (!item) return;

    // Avoid surfacing static meta docs like AGENTS.md / README.md just because the model mentioned them
    if (!fromWorkspaceScan && modifiedCutoff !== undefined && isStaticMetaDoc(hostPath)) {
      try {
        const stat = fs.statSync(hostPath);
        if (stat.mtimeMs < modifiedCutoff) return;
      } catch {
        return;
      }
    }

    seen.add(key);
    artifacts.push(item);
  };

  // 1) First collect real files created/modified in the workspace during this run
  if (options?.includeModifiedWorkspaceFiles && modifiedCutoff !== undefined) {
    const modified = scanWorkspaceModifiedArtifacts(workspaceRoot, runId, workspaceId, modifiedCutoff);
    for (const item of modified) {
      tryAdd(item.localPath, true);
    }
  }

  // 2) Then collect valid artifact paths explicitly referenced in the model's final reply
  const candidates = extractCandidateRefs(text);
  for (const raw of candidates) {
    const trimmed = raw.replace(/^file:\/\//i, '').trim();
    if (!trimmed) continue;
    try {
      let hostPath: string;
      if (path.isAbsolute(trimmed) && !trimmed.startsWith('/workspace')) {
        hostPath = path.resolve(trimmed);
      } else {
        hostPath = mapper.toHostPath(trimmed);
      }
      tryAdd(hostPath, false);
    } catch {
      // ignore out-of-sandbox or invalid refs
    }
  }

  return artifacts;
}
