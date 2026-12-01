import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  CloudDownload,
  Database,
  Layers,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import type { ImportVpsSessionResult, VpsClaudeSessionSummary } from '@theteam/shared';
import { daemonApi } from '../lib/api';

interface ClaudeWebImportModalProps {
  open: boolean;
  workspaceId: string | null;
  activeTaskId: string | null;
  activeTaskTitle?: string;
  onClose: () => void;
  onImported: (result: ImportVpsSessionResult) => Promise<void>;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatDateTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString([], {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function formatProjectSlug(slug: string): string {
  return slug
    .replace(/^-home-claudeweb-?/, '')
    .replace(/^-root-?/, 'root/')
    .replace(/-/g, '/') || 'Home';
}

export const ClaudeWebImportModal: React.FC<ClaudeWebImportModalProps> = ({
  open,
  workspaceId,
  activeTaskId,
  activeTaskTitle,
  onClose,
  onImported,
}) => {
  const [sessions, setSessions] = useState<VpsClaudeSessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [targetMode, setTargetMode] = useState<'current' | 'new'>('new');
  const [recentTurns, setRecentTurns] = useState<number>(8);
  const [includeVpsMemory, setIncludeVpsMemory] = useState<boolean>(true);
  const [autoDistill, setAutoDistill] = useState<boolean>(false);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await daemonApi.listVpsClaudeWebSessions(workspaceId ?? undefined);
      setSessions(res.sessions);
      if (res.sessions.length > 0 && !selectedPath) {
        setSelectedPath(res.sessions[0].remotePath);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [workspaceId, selectedPath]);

  useEffect(() => {
    if (open) {
      setTargetMode(activeTaskId ? 'current' : 'new');
      void loadSessions();
    }
  }, [open, activeTaskId, loadSessions]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.firstUserPreview.toLowerCase().includes(q) ||
        s.projectSlug.toLowerCase().includes(q),
    );
  }, [sessions, query]);

  if (!open) return null;

  const selected = sessions.find((s) => s.remotePath === selectedPath) ?? null;

  const handleImport = async () => {
    if (!workspaceId || !selected || importing) return;
    setImporting(true);
    setError(null);
    try {
      const result = await daemonApi.importVpsClaudeWebSession({
        workspaceId,
        taskId: targetMode === 'current' && activeTaskId ? activeTaskId : 'new',
        newTaskTitle: targetMode === 'new' ? selected.title : undefined,
        remotePath: selected.remotePath,
        recentTurns,
        includeVpsMemory,
        autoDistill,
      });
      await onImported(result);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
      <div className="prism-popover animate-prism-pop flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl text-[var(--text-primary)]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-6 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#E07A57]/15 text-[#E07A57] ring-1 ring-[#E07A57]/35">
              <CloudDownload className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold">从 VPS 导入 ClaudeWeb 历史会话到本地</h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                单向只读拉回 · 零上传至 VPS · 三层无损记忆 + 静态缓存前缀冻结
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void loadSessions()}
              disabled={loading}
              title="重新扫描 VPS 会话"
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] p-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Architecture Guarantee Strip */}
        <div className="grid grid-cols-3 gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-hover)]/60 px-6 py-2.5 text-[10px] text-[var(--text-secondary)]">
          <div className="flex items-center gap-1.5">
            <Database className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <span>清洗后完整底稿 100% 落盘本地</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Layers className="h-3.5 w-3.5 shrink-0 text-[#5CC6FC]" />
            <span>最近 {recentTurns} 轮原话冻结为高命中缓存前缀</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#C084FC]" />
            <span>Claude / Gemini / Codex 三模型共享</span>
          </div>
        </div>

        {/* Search + Session List */}
        <div className="flex min-h-0 flex-1 flex-col p-5">
          <div className="relative mb-3">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索会话标题、首条提问或目录..."
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] py-2 pl-9 pr-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>

          {error && (
            <div className="mb-3 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
              {error}
            </div>
          )}

          <div className="min-h-[220px] flex-1 space-y-2 overflow-y-auto pr-1">
            {loading ? (
              <div className="flex h-48 flex-col items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-5 w-5 animate-spin text-[var(--accent)]" />
                <span>正在通过 SSH 只读扫描 VPS 上的 ClaudeWeb 历史会话...</span>
              </div>
            ) : filtered.length === 0 ? (
              <div className="flex h-44 items-center justify-center rounded-xl border border-dashed border-[var(--border-strong)] text-xs text-[var(--text-muted)]">
                没有找到匹配的 ClaudeWeb 会话
              </div>
            ) : (
              filtered.map((s) => {
                const active = s.remotePath === selectedPath;
                return (
                  <button
                    key={s.remotePath}
                    type="button"
                    onClick={() => setSelectedPath(s.remotePath)}
                    className={`flex w-full flex-col gap-1 rounded-xl border px-3.5 py-2.5 text-left transition ${
                      active
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] shadow-[var(--specular-top)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-card)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        {active && <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />}
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                          {s.title}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 font-mono text-[10px] text-[var(--text-muted)]">
                        <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[var(--text-secondary)]">
                          {formatProjectSlug(s.projectSlug)}
                        </span>
                        <span>{s.turnCount} 轮</span>
                        <span>{formatBytes(s.sizeBytes)}</span>
                        <span>{formatDateTime(s.updatedAt)}</span>
                      </div>
                    </div>
                    {s.firstUserPreview && (
                      <p className="truncate text-[11px] text-[var(--text-secondary)]">
                        {s.firstUserPreview}
                      </p>
                    )}
                  </button>
                );
              })
            )}
          </div>

          {/* Import Options */}
          <div className="mt-4 space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-[var(--text-secondary)]">导入目标：</span>
                {activeTaskId && (
                  <button
                    type="button"
                    onClick={() => setTargetMode('current')}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                      targetMode === 'current'
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                    }`}
                  >
                    当前会话（{activeTaskTitle || '当前任务'}）
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setTargetMode('new')}
                  className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                    targetMode === 'new'
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                  }`}
                >
                  新建独立本地任务
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-[var(--text-secondary)]">冻结热窗口：</span>
                {[6, 8, 12].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setRecentTurns(n)}
                    className={`rounded-md border px-2 py-0.5 font-mono text-[10px] transition ${
                      recentTurns === n
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] font-semibold text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
                    }`}
                  >
                    最近 {n} 轮
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-5 pt-0.5 text-[11px] text-[var(--text-secondary)]">
              <label className="flex cursor-pointer items-center gap-1.5 hover:text-[var(--text-primary)]">
                <input
                  type="checkbox"
                  checked={includeVpsMemory}
                  onChange={(e) => setIncludeVpsMemory(e.target.checked)}
                  className="accent-[#5CC6FC]"
                />
                <span>同时导入 VPS 的 CLAUDE.md / 记忆库到本地 memory.md</span>
              </label>

              <label className="flex cursor-pointer items-center gap-1.5 hover:text-[var(--text-primary)]">
                <input
                  type="checkbox"
                  checked={autoDistill}
                  onChange={(e) => setAutoDistill(e.target.checked)}
                  className="accent-[#9B72CB]"
                />
                <span>导入后用本地 Gemini 自动提炼早期轮次到 handoff.md</span>
              </label>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-[var(--border-subtle)] px-6 py-3.5 text-xs">
          <span className="text-[11px] text-[var(--text-muted)]">
            {selected
              ? `已选：${selected.title}（${selected.turnCount} 轮，原文件 ${formatBytes(selected.sizeBytes)}）`
              : '请先选择一条历史会话'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[var(--border-subtle)] px-3.5 py-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!selected || !workspaceId || importing}
              onClick={() => void handleImport()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-1.5 font-semibold text-white hover:opacity-90 disabled:opacity-45"
            >
              {importing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>正在清洗并导入本地...</span>
                </>
              ) : (
                <>
                  <CloudDownload className="h-3.5 w-3.5" />
                  <span>一键拉回本地</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
