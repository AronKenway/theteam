import React, { useState } from 'react';
import { AlertTriangle, Folder, MessageSquare, RotateCcw, Trash2, X } from 'lucide-react';
import type { TrashedTaskItem } from '@theteam/shared';

interface TrashModalProps {
  open: boolean;
  tasks: TrashedTaskItem[];
  onClose: () => void;
  onRestore: (task: TrashedTaskItem) => Promise<void>;
  onPermanentDelete: (taskId: string) => Promise<void>;
  onEmptyTrash: () => Promise<void>;
}

function formatDeletedTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const TrashModal: React.FC<TrashModalProps> = ({
  open,
  tasks,
  onClose,
  onRestore,
  onPermanentDelete,
  onEmptyTrash,
}) => {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmEmptyAll, setConfirmEmptyAll] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!open) return null;

  const handleRestore = async (task: TrashedTaskItem) => {
    setBusyId(task.id);
    try {
      await onRestore(task);
      if (confirmDeleteId === task.id) setConfirmDeleteId(null);
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDelete = async (taskId: string) => {
    setBusyId(taskId);
    try {
      await onPermanentDelete(taskId);
      setConfirmDeleteId(null);
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmEmpty = async () => {
    setBusyId('__empty__');
    try {
      await onEmptyTrash();
      setConfirmEmptyAll(false);
      setConfirmDeleteId(null);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
      <div className="prism-popover animate-prism-pop flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-sidebar)] text-[var(--text-primary)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] text-rose-400">
              <Trash2 className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2 text-sm font-semibold">
                <span>对话回收站</span>
                {tasks.length > 0 && (
                  <span className="rounded-full bg-[var(--bg-hover)] px-2 py-0.2 font-mono text-[11px] text-[var(--text-secondary)]">
                    {tasks.length}
                  </span>
                )}
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                删除的对话会暂存在这里，所有历史轮次、会话 ID 与 Spec/Handoff 文档均完好保留
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {tasks.length > 0 && !confirmEmptyAll && (
              <button
                type="button"
                disabled={busyId !== null}
                onClick={() => {
                  setConfirmDeleteId(null);
                  setConfirmEmptyAll(true);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>清空回收站</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Empty-All Double Confirmation Banner */}
        {confirmEmptyAll && tasks.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rose-500/30 bg-rose-500/12 px-5 py-2.5 text-xs text-rose-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
              <span>
                确认<strong>永久清空</strong>回收站中的全部 {tasks.length} 条对话吗？本地历史与文档将被彻底删除且无法恢复。
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={busyId !== null}
                onClick={() => setConfirmEmptyAll(false)}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busyId !== null}
                onClick={() => void handleConfirmEmpty()}
                className="rounded-lg bg-rose-600 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
              >
                {busyId === '__empty__' ? '清空中...' : '确认彻底清空'}
              </button>
            </div>
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4">
          {tasks.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
              <Trash2 className="h-8 w-8 text-[var(--text-muted)] opacity-45" />
              <div className="text-sm font-medium text-[var(--text-secondary)]">回收站空空如也</div>
              <div className="text-xs text-[var(--text-muted)]">
                以后误删任何对话，都可以随时来这里一键还原
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              {tasks.map((task) => {
                const isConfirming = confirmDeleteId === task.id;
                const isBusy = busyId === task.id;
                return (
                  <div
                    key={task.id}
                    className={`rounded-xl border p-3 transition ${
                      isConfirming
                        ? 'border-rose-500/45 bg-rose-500/8'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-card)]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                          <span className="truncate text-sm font-medium text-[var(--text-primary)]">
                            {task.title}
                          </span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                          <span className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-hover)] px-1.5 py-0.5 text-[var(--text-secondary)]">
                            <Folder className="h-3 w-3 text-[var(--accent)]" />
                            {task.workspaceName}
                          </span>
                          <span>{task.runCount} 轮记录</span>
                          {task.deletedAt && <span>删除于 {formatDeletedTime(task.deletedAt)}</span>}
                        </div>
                      </div>

                      {!isConfirming && (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busyId !== null}
                            onClick={() => void handleRestore(task)}
                            className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-1 text-xs font-medium text-emerald-300 transition hover:bg-emerald-500/20 disabled:opacity-50"
                          >
                            <RotateCcw className="h-3 w-3" />
                            <span>{isBusy ? '还原中...' : '还原'}</span>
                          </button>
                          <button
                            type="button"
                            disabled={busyId !== null}
                            onClick={() => {
                              setConfirmEmptyAll(false);
                              setConfirmDeleteId(task.id);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>彻底删除</span>
                          </button>
                        </div>
                      )}
                    </div>

                    {isConfirming && (
                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-rose-500/25 pt-2.5 text-xs">
                        <span className="inline-flex items-center gap-1.5 text-rose-200">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                          <span>确定永久删除此对话及本地 Spec/Handoff 文档吗？此操作无法撤销。</span>
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteId(null)}
                            className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleConfirmDelete(task.id)}
                            className="rounded-lg bg-rose-600 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                          >
                            {isBusy ? '删除中...' : '确认彻底删除'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
