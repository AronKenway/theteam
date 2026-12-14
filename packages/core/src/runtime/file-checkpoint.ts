import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RewindFileChangeSummary, RewindPreviewResult } from '@theteam/shared';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.mypy_cache',
  '.pytest_cache',
  'compute_outputs',
  'nas_downloads',
  '.myharness',
]);

const SKIP_BINARY_EXTS = new Set([
  '.mat',
  '.hdf5',
  '.h5',
  '.npz',
  '.npy',
  '.bin',
  '.dat',
  '.cas',
  '.msh',
  '.cgns',
  '.vtk',
  '.vtu',
  '.exo',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.wav',
  '.mp3',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.rar',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.pdb',
  '.lib',
  '.obj',
  '.o',
  '.pdf',
  '.pptx',
  '.docx',
  '.xlsx',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.db',
  '.sqlite',
  '.sqlite3',
]);

const MAX_SNAPSHOT_FILE_BYTES = 512 * 1024; // 512 KiB per tracked code/doc file
const MAX_TRACKED_FILES = 3000;
const MAX_SCAN_DEPTH = 10;

interface PreRunFileEntry {
  relPath: string;
  size: number;
  mtimeMs: number;
  sha256: string;
}

interface StoredCheckpointChange {
  relPath: string;
  kind: 'modified' | 'created' | 'deleted';
  beforeSha256?: string;
}

interface StoredRunCheckpoint {
  runId: string;
  taskId: string;
  workspaceId: string;
  workspaceRoot: string;
  capturedAt: string;
  finalizedAt: string;
  changes: StoredCheckpointChange[];
}

interface PendingRunSnapshot {
  runId: string;
  taskId: string;
  workspaceId: string;
  workspaceRoot: string;
  capturedAt: string;
  files: Map<string, PreRunFileEntry>;
}

/**
 * Lightweight, content-addressed pre-turn file checkpoint manager.
 * Works uniformly for BOTH Git and non-Git workspaces across Claude, Gemini, and Codex,
 * without touching `.git` history or slowing down large simulation folders.
 */
export class FileCheckpointManager {
  private readonly blobsDir: string;
  private readonly runsDir: string;
  private readonly statCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();
  private readonly pending = new Map<string, PendingRunSnapshot>();

  constructor(dataDir: string) {
    const root = path.join(dataDir, 'checkpoints');
    this.blobsDir = path.join(root, 'blobs');
    this.runsDir = path.join(root, 'runs');
  }

  private ensureDirs(): void {
    fs.mkdirSync(this.blobsDir, { recursive: true });
    fs.mkdirSync(this.runsDir, { recursive: true });
  }

  private blobPath(sha256: string): string {
    return path.join(this.blobsDir, sha256);
  }

  private runFilePath(runId: string): string {
    const safe = runId.replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(this.runsDir, `${safe}.json`);
  }

  private shouldTrackFile(fileName: string, size: number): boolean {
    if (size > MAX_SNAPSHOT_FILE_BYTES) return false;
    const ext = path.extname(fileName).toLowerCase();
    if (ext && SKIP_BINARY_EXTS.has(ext)) return false;
    return true;
  }

  private hashAndCacheFile(absPath: string, size: number, mtimeMs: number, persistBlob: boolean): string | null {
    const cached = this.statCache.get(absPath);
    if (cached && cached.size === size && Math.abs(cached.mtimeMs - mtimeMs) < 1) {
      if (persistBlob && !fs.existsSync(this.blobPath(cached.sha256))) {
        try {
          const buf = fs.readFileSync(absPath);
          fs.writeFileSync(this.blobPath(cached.sha256), buf);
        } catch {
          return null;
        }
      }
      return cached.sha256;
    }

    try {
      const buf = fs.readFileSync(absPath);
      // Skip binary files containing NUL bytes in the first 4 KiB
      const probeLen = Math.min(buf.length, 4096);
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) return null;
      }
      const sha256 = createHash('sha256').update(buf).digest('hex');
      this.statCache.set(absPath, { size, mtimeMs, sha256 });
      if (this.statCache.size > 15_000) {
        const oldest = this.statCache.keys().next().value;
        if (oldest) this.statCache.delete(oldest);
      }
      if (persistBlob) {
        const bp = this.blobPath(sha256);
        if (!fs.existsSync(bp)) {
          fs.writeFileSync(bp, buf);
        }
      }
      return sha256;
    } catch {
      return null;
    }
  }

  private scanWorkspace(workspaceRoot: string, persistBlobs: boolean): Map<string, PreRunFileEntry> {
    const files = new Map<string, PreRunFileEntry>();
    const rootAbs = path.resolve(workspaceRoot);
    if (!fs.existsSync(rootAbs)) return files;

    const walk = (dir: string, depth: number) => {
      if (depth > MAX_SCAN_DEPTH || files.size >= MAX_TRACKED_FILES) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (files.size >= MAX_TRACKED_FILES) return;
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(ent.name)) continue;
          walk(path.join(dir, ent.name), depth + 1);
          continue;
        }
        if (!ent.isFile()) continue;
        const abs = path.join(dir, ent.name);
        let st: fs.Stats;
        try {
          st = fs.statSync(abs);
        } catch {
          continue;
        }
        if (!this.shouldTrackFile(ent.name, st.size)) continue;
        const sha256 = this.hashAndCacheFile(abs, st.size, st.mtimeMs, persistBlobs);
        if (!sha256) continue;
        const relPath = path.relative(rootAbs, abs).replace(/\\/g, '/');
        if (!relPath || relPath.startsWith('..')) continue;
        files.set(relPath, { relPath, size: st.size, mtimeMs: st.mtimeMs, sha256 });
      }
    };

    walk(rootAbs, 0);
    return files;
  }

  /** Captures lightweight content-addressed pre-run snapshot right before a writable run starts. */
  captureBeforeRun(params: {
    runId: string;
    taskId: string;
    workspaceId: string;
    workspaceRoot: string;
  }): void {
    try {
      this.ensureDirs();
      const files = this.scanWorkspace(params.workspaceRoot, true);
      this.pending.set(params.runId, {
        ...params,
        workspaceRoot: path.resolve(params.workspaceRoot),
        capturedAt: new Date().toISOString(),
        files,
      });
    } catch {
      // non-fatal: never block AI execution on checkpoint scan issues
    }
  }

  /** Computes exact modified/created/deleted file deltas after a run finishes and saves compact manifest. */
  finalizeAfterRun(runId: string): StoredCheckpointChange[] {
    const snap = this.pending.get(runId);
    if (!snap) return [];
    this.pending.delete(runId);

    try {
      const afterFiles = this.scanWorkspace(snap.workspaceRoot, false);
      const changes: StoredCheckpointChange[] = [];

      for (const [relPath, before] of snap.files.entries()) {
        const after = afterFiles.get(relPath);
        if (!after) {
          changes.push({ relPath, kind: 'deleted', beforeSha256: before.sha256 });
        } else if (after.sha256 !== before.sha256) {
          changes.push({ relPath, kind: 'modified', beforeSha256: before.sha256 });
        }
      }
      for (const [relPath] of afterFiles.entries()) {
        if (!snap.files.has(relPath)) {
          changes.push({ relPath, kind: 'created' });
        }
      }

      if (changes.length === 0) return [];

      changes.sort((a, b) => a.relPath.localeCompare(b.relPath));
      this.ensureDirs();
      const record: StoredRunCheckpoint = {
        runId: snap.runId,
        taskId: snap.taskId,
        workspaceId: snap.workspaceId,
        workspaceRoot: snap.workspaceRoot,
        capturedAt: snap.capturedAt,
        finalizedAt: new Date().toISOString(),
        changes,
      };
      fs.writeFileSync(this.runFilePath(runId), JSON.stringify(record, null, 2), 'utf8');
      return changes;
    } catch {
      return [];
    }
  }

  private readRunCheckpoint(runId: string): StoredRunCheckpoint | null {
    const fp = this.runFilePath(runId);
    if (!fs.existsSync(fp)) return null;
    try {
      return JSON.parse(fs.readFileSync(fp, 'utf8')) as StoredRunCheckpoint;
    } catch {
      return null;
    }
  }

  /**
   * Computes the earliest pre-change state for every file touched across a chronological slice of runs
   * (`runIds` ordered oldest -> newest, starting at the rewound turn).
   */
  private mergeRewindChanges(runIds: string[]): Map<string, StoredCheckpointChange> {
    const earliestByPath = new Map<string, StoredCheckpointChange>();
    for (const rid of runIds) {
      const cp = this.readRunCheckpoint(rid);
      if (!cp) continue;
      for (const ch of cp.changes) {
        if (!earliestByPath.has(ch.relPath)) {
          earliestByPath.set(ch.relPath, ch);
        }
      }
    }
    return earliestByPath;
  }

  previewRewind(runIds: string[]): RewindPreviewResult {
    const merged = this.mergeRewindChanges(runIds);
    const files: RewindFileChangeSummary[] = Array.from(merged.values())
      .map((c) => ({ relPath: c.relPath, kind: c.kind }))
      .sort((a, b) => a.relPath.localeCompare(b.relPath));
    return {
      runCount: runIds.length,
      hasFileChanges: files.length > 0,
      files,
    };
  }

  revertFilesForRuns(
    runIds: string[],
    workspaceRoot: string,
  ): { revertedFiles: string[]; failedFiles: Array<{ relPath: string; error: string }> } {
    const rootAbs = path.resolve(workspaceRoot);
    const merged = this.mergeRewindChanges(runIds);
    const revertedFiles: string[] = [];
    const failedFiles: Array<{ relPath: string; error: string }> = [];

    for (const ch of merged.values()) {
      const targetAbs = path.resolve(rootAbs, ch.relPath);
      if (!targetAbs.startsWith(`${rootAbs}${path.sep}`) && targetAbs !== rootAbs) {
        failedFiles.push({ relPath: ch.relPath, error: '路径越界，已跳过' });
        continue;
      }
      try {
        if (ch.kind === 'created') {
          if (fs.existsSync(targetAbs)) {
            fs.rmSync(targetAbs, { force: true });
          }
          // Prune empty parent directories created exclusively for this file (stopping at workspace root)
          let parent = path.dirname(targetAbs);
          while (parent.startsWith(`${rootAbs}${path.sep}`) && parent !== rootAbs) {
            try {
              const rem = fs.readdirSync(parent);
              if (rem.length === 0) {
                fs.rmdirSync(parent);
                parent = path.dirname(parent);
              } else {
                break;
              }
            } catch {
              break;
            }
          }
          this.statCache.delete(targetAbs);
          revertedFiles.push(ch.relPath);
        } else if (ch.beforeSha256) {
          const bp = this.blobPath(ch.beforeSha256);
          if (!fs.existsSync(bp)) {
            failedFiles.push({ relPath: ch.relPath, error: '快照对象已过期丢失' });
            continue;
          }
          fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
          fs.copyFileSync(bp, targetAbs);
          this.statCache.delete(targetAbs);
          revertedFiles.push(ch.relPath);
        }
      } catch (err) {
        failedFiles.push({
          relPath: ch.relPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { revertedFiles, failedFiles };
  }

  deleteRunCheckpoints(runIds: string[]): void {
    for (const rid of runIds) {
      this.pending.delete(rid);
      try {
        fs.rmSync(this.runFilePath(rid), { force: true });
      } catch {
        // ignore
      }
    }
  }
}
