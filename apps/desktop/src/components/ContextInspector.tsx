import React, { useEffect, useState } from 'react';
import {
  CheckSquare,
  ExternalLink,
  Eye,
  FileCode2,
  GitCompare,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import type { ContextPack, TaskState, WorkspaceConfig } from '@theteam/shared';
import { daemonApi, openInLocalIde } from '../lib/api';

interface ContextInspectorProps {
  workspace: WorkspaceConfig;
  task: TaskState;
  contextPack: ContextPack | null;
  disabledIds: Set<string>;
  extraFiles: string[];
  includeGitDiff: boolean;
  onToggleItem: (id: string) => void;
  onAddFile: (virtPath: string) => void;
  onRemoveFile: (virtPath: string) => void;
  onToggleGitDiff: () => void;
  requireHandoff?: boolean;
  onToggleRequireHandoff?: () => void;
  researchEnabled?: boolean;
  onPromptSyncResearch?: () => void;
  onRefreshPack: () => Promise<void>;
  onRedistillHandoff: () => Promise<void>;
}

type DocTab = 'pack' | 'spec' | 'memory' | 'handoff' | 'diff';

export const ContextInspector: React.FC<ContextInspectorProps> = ({
  workspace,
  task,
  contextPack,
  disabledIds,
  extraFiles,
  includeGitDiff,
  onToggleItem,
  onAddFile,
  onRemoveFile,
  onToggleGitDiff,
  requireHandoff = true,
  onToggleRequireHandoff,
  researchEnabled = false,
  onPromptSyncResearch,
  onRefreshPack,
  onRedistillHandoff,
}) => {
  const [tab, setTab] = useState<DocTab>('pack');
  const [docs, setDocs] = useState({ spec: '', memory: '', handoff: '' });
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [diff, setDiff] = useState('');
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [fileFilter, setFileFilter] = useState('');
  const [showFilePicker, setShowFilePicker] = useState(false);
  const [showRenderedPreview, setShowRenderedPreview] = useState(false);
  const [redistilling, setRedistilling] = useState(false);
  const [syncingDoc, setSyncingDoc] = useState<'spec' | 'memory' | 'both' | null>(null);
  const [syncNotice, setSyncNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const [showResearchNudge, setShowResearchNudge] = useState(false);

  useEffect(() => {
    let active = true;
    daemonApi
      .readTaskDocs(task.id)
      .then((res) => {
        if (active) {
          setDocs(res.docs);
          setDirty(false);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [task.id, task.updatedAt]);

  // Keep spec/memory/handoff editor fresh when switching doc tabs or after live handoff.extracted refreshes contextPack
  useEffect(() => {
    if (dirty) return;
    if (tab !== 'spec' && tab !== 'memory' && tab !== 'handoff') return;
    let active = true;
    daemonApi
      .readTaskDocs(task.id)
      .then((res) => {
        if (active) {
          setDocs(res.docs);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [task.id, tab, contextPack, dirty]);

  useEffect(() => {
    if (tab === 'diff') {
      daemonApi
        .getGitDiff(workspace.id)
        .then((r) => setDiff(r.diff))
        .catch(() => setDiff(''));
    }
  }, [tab, workspace.id]);

  const openFilePicker = async () => {
    setShowFilePicker(true);
    try {
      const res = await daemonApi.listWorkspaceFiles(workspace.id);
      setWorkspaceFiles(res.files);
    } catch {
      setWorkspaceFiles([]);
    }
  };

  const handleSaveDocs = async () => {
    setSaving(true);
    try {
      await daemonApi.writeTaskDocs(task.id, docs);
      setDirty(false);
      await onRefreshPack();
    } finally {
      setSaving(false);
    }
  };

  const handleRedistill = async () => {
    setRedistilling(true);
    try {
      await onRedistillHandoff();
    } finally {
      setRedistilling(false);
    }
  };

  const handleSyncDoc = async (target: 'spec' | 'memory' | 'both') => {
    setSyncingDoc(target);
    setSyncNotice(null);
    setShowResearchNudge(false);
    try {
      const res = await daemonApi.syncTaskDoc(task.id, target);
      setDocs(res.docs);
      setDirty(false);
      await onRefreshPack();
      const updated = res.updatedTargets ?? (target === 'both' ? ['spec', 'memory'] : [target]);
      const noticeText =
        target === 'both'
          ? updated.length === 2
            ? '已一次性同步更新 spec.md 与 memory.md（静默只读，未影响活跃会话缓存），现在可以放心点 Fresh。'
            : `仅解析并更新了 ${updated[0]}.md，另一份可再点一次重试。`
          : `已根据最新 Handoff 与对话进度同步更新 ${target}.md（静默只读，未影响活跃会话缓存），可继续手动微调。`;
      setSyncNotice({
        tone: 'success',
        text: noticeText,
      });
      if (researchEnabled && onPromptSyncResearch) {
        setShowResearchNudge(true);
      }
    } catch (err) {
      setSyncNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncingDoc(null);
    }
  };

  const totalTokens = contextPack?.totalEstimatedTokens ?? 0;

  return (
    <div className="flex h-full flex-col bg-[var(--bg-sidebar)] text-[var(--text-primary)]">
      {/* Sub-navigation */}
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
        <div className="flex gap-1">
          {(
            [
              ['pack', 'Pack'],
              ['spec', 'Spec'],
              ['memory', 'Memory'],
              ['handoff', 'Handoff'],
              ['diff', 'Diff'],
            ] as Array<[DocTab, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                tab === key
                  ? 'bg-[var(--bg-active)] text-[var(--text-primary)] shadow-[var(--specular-top)] ring-1 ring-[var(--border-strong)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void openInLocalIde(workspace.rootPath)}
          title="用本机默认 IDE 打开当前项目"
          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <ExternalLink className="h-3 w-3" />
          <span>IDE</span>
        </button>
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-3.5">
        {tab === 'pack' && (
          <div className="space-y-3.5">
            {/* Token Meter */}
            <div className="prism-card rounded-xl p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-[var(--text-secondary)]">Fresh 简报包（Context Pack）</span>
                <span className="font-mono font-semibold text-[var(--accent)]">
                  ~{totalTokens.toLocaleString()} t
                </span>
              </div>
              <div
                className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]"
                title="此进度条以 32k 轻装建议值为刻度（非模型上下文上限），仅在 Fresh 重开或跨模型接力时注入"
              >
                <div
                  className="h-full rounded-full bg-gradient-to-r from-[#4285F4] via-[#9B72CB] to-[#5CC6FC] transition-all"
                  style={{ width: `${Math.min(100, Math.max(4, (totalTokens / 32000) * 100))}%` }}
                />
              </div>
              <div className="mt-1.5 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                <span>仅 Fresh / 换模型时注入 · 轻装参考 ≤ 32k</span>
                <span className="font-mono">
                  {totalTokens > 0
                    ? `占 1M 窗口 ${Math.max(0.1, (totalTokens / 1_000_000) * 100).toFixed(1)}%`
                    : '0%'}
                </span>
              </div>
              <div className="mt-2.5 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setShowRenderedPreview(true)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent)] hover:underline"
                >
                  <Eye className="h-3.5 w-3.5" />
                  预览完整注入文本
                </button>
                <button
                  type="button"
                  onClick={() => void onRefreshPack()}
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <RefreshCw className="h-3 w-3" />
                  刷新
                </button>
              </div>
              <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2.5">
                <button
                  type="button"
                  disabled={syncingDoc !== null || saving}
                  onClick={() => void handleSyncDoc('both')}
                  title="Fresh 轻装前点一下：单次静默 AI 调用同时更新 spec.md 与 memory.md（省一半额度，不写聊天记录、不破坏活跃缓存）"
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#9B72CB]/40 bg-[#9B72CB]/15 px-3 py-1.5 text-[11px] font-medium text-[#C4A6EC] transition hover:bg-[#9B72CB]/25 disabled:opacity-50"
                >
                  <Sparkles className={`h-3.5 w-3.5 ${syncingDoc === 'both' ? 'animate-pulse' : ''}`} />
                  <span>{syncingDoc === 'both' ? '正在同步 Spec + Memory...' : 'AI 一键同步 Spec + Memory'}</span>
                </button>
              </div>
            </div>

            {syncNotice && (
              <div
                className={`rounded-lg px-2.5 py-2 text-[11px] ${
                  syncNotice.tone === 'success'
                    ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    : 'border border-rose-500/30 bg-rose-500/10 text-rose-300'
                }`}
              >
                <div>{syncNotice.text}</div>
                {syncNotice.tone === 'success' && showResearchNudge && researchEnabled && onPromptSyncResearch && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 border-t border-emerald-400/20 pt-2">
                    <span className="text-[11px] text-emerald-100/90">顺便把最新进展增量同步到研究树吗？</span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setShowResearchNudge(false);
                          onPromptSyncResearch();
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-[#C084FC]/50 bg-[#9B72CB]/25 px-2 py-0.5 text-[11px] font-medium text-[#F3E8FF] transition hover:bg-[#9B72CB]/40"
                      >
                        <Sparkles className="h-3 w-3" />
                        预览增量更新
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowResearchNudge(false)}
                        className="rounded-md px-1.5 py-0.5 text-[10px] text-emerald-200/75 hover:text-emerald-100"
                      >
                        暂不
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Checklist */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between px-0.5">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  已装配上下文切片
                </span>
                <button
                  type="button"
                  onClick={() => void openFilePicker()}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                >
                  <Plus className="h-3 w-3" />
                  挂载本地文件
                </button>
              </div>

              {(contextPack?.items ?? []).map((item) => {
                const isDiff = item.id === 'git-diff';
                const checked = isDiff ? includeGitDiff : !disabledIds.has(item.id);
                const isExtraFile = item.kind === 'file';
                return (
                  <div
                    key={item.id}
                    className={`flex items-center justify-between rounded-xl border px-3 py-2 text-xs transition ${
                      checked
                        ? 'border-[var(--border-subtle)] bg-[var(--bg-card)]'
                        : 'border-transparent bg-[var(--bg-hover)] opacity-55'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => (isDiff ? onToggleGitDiff() : onToggleItem(item.id))}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      {checked ? (
                        <CheckSquare className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                      ) : (
                        <Square className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                      )}
                      <span className="truncate font-medium">{item.label}</span>
                    </button>
                    <div className="ml-2 flex shrink-0 items-center gap-1.5">
                      <span className="font-mono text-[11px] text-[var(--text-muted)]">
                        ~{item.estimatedTokens}t
                      </span>
                      {isExtraFile && item.path && (
                        <button
                          type="button"
                          onClick={() => onRemoveFile(item.path!)}
                          className="rounded p-0.5 text-[var(--text-muted)] hover:text-rose-400"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}

              {!(contextPack?.items ?? []).some((i) => i.id === 'git-diff') && (
                <button
                  type="button"
                  onClick={onToggleGitDiff}
                  className="flex w-full items-center justify-between rounded-xl border border-dashed border-[var(--border-strong)] px-3 py-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-card)]"
                >
                  <span className="inline-flex items-center gap-2">
                    <GitCompare className="h-3.5 w-3.5" />
                    {includeGitDiff ? 'Working Tree Git Diff（干净）' : 'Working Tree Git Diff（按需加载）'}
                  </span>
                  <span className="font-mono text-[10px]">{includeGitDiff ? 'ON' : 'OFF'}</span>
                </button>
              )}

              {onToggleRequireHandoff && (
                <button
                  type="button"
                  onClick={onToggleRequireHandoff}
                  title="开启后，每轮末尾自动提炼结构化交接摘要写入 handoff.md，方便切换模型或 Fresh 轻装续接"
                  className="flex w-full items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 px-3 py-2 text-xs text-[var(--text-secondary)] transition hover:border-[var(--border-strong)]"
                >
                  <span className="inline-flex items-center gap-2">
                    {requireHandoff ? (
                      <CheckSquare className="h-4 w-4 shrink-0 text-emerald-400" />
                    ) : (
                      <Square className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                    )}
                    <span>每轮自动更新交接摘要 (Handoff)</span>
                  </span>
                  <span className={`font-mono text-[10px] ${requireHandoff ? 'text-emerald-400' : 'text-[var(--text-muted)]'}`}>
                    {requireHandoff ? 'ON' : 'OFF'}
                  </span>
                </button>
              )}
            </div>

            {/* File Picker */}
            {showFilePicker && (
              <div className="prism-card rounded-xl p-3 animate-prism-pop">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold">选择本地项目文件</span>
                  <button
                    type="button"
                    onClick={() => setShowFilePicker(false)}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <input
                  value={fileFilter}
                  onChange={(e) => setFileFilter(e.target.value)}
                  placeholder="搜索路径，如 src/app.ts..."
                  className="mb-2 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
                />
                <div className="max-h-44 space-y-1 overflow-y-auto">
                  {workspaceFiles
                    .filter((f) => f.toLowerCase().includes(fileFilter.toLowerCase()))
                    .slice(0, 60)
                    .map((file) => {
                      const already = extraFiles.includes(file);
                      return (
                        <button
                          key={file}
                          type="button"
                          disabled={already}
                          onClick={() => onAddFile(file)}
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left font-mono text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35"
                        >
                          <FileCode2 className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{file}</span>
                        </button>
                      );
                    })}
                </div>
              </div>
            )}
          </div>
        )}

        {(tab === 'spec' || tab === 'memory' || tab === 'handoff') && (
          <div className="flex h-full flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                {tab === 'spec'
                  ? 'spec.md · 任务目标与边界'
                  : tab === 'memory'
                    ? 'memory.md · 项目约定与协作规范'
                    : 'handoff.md · 自动归档交接摘要'}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {(tab === 'spec' || tab === 'memory') && (
                  <>
                    <button
                      type="button"
                      disabled={syncingDoc !== null || saving}
                      onClick={() => void handleSyncDoc('both')}
                      title="单次静默 AI 调用同时更新 spec.md 与 memory.md（不写聊天记录、不破坏活跃缓存）"
                      className="inline-flex items-center gap-1 rounded-lg border border-[#9B72CB]/40 bg-[#9B72CB]/15 px-2.5 py-1 text-[11px] font-medium text-[#C4A6EC] hover:bg-[#9B72CB]/25 disabled:opacity-50"
                    >
                      <Sparkles className="h-3 w-3" />
                      {syncingDoc === 'both' ? '双文档同步中...' : '同步 Spec+Memory'}
                    </button>
                    <button
                      type="button"
                      disabled={syncingDoc !== null || saving}
                      onClick={() => void handleSyncDoc(tab)}
                      title={`仅按最新 Handoff 与近期对话静默提炼更新 ${tab}.md`}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
                    >
                      {syncingDoc === tab ? '同步中...' : '仅更新当前'}
                    </button>
                  </>
                )}
                {tab === 'handoff' && (
                  <button
                    type="button"
                    disabled={redistilling}
                    onClick={() => void handleRedistill()}
                    className="inline-flex items-center gap-1 rounded-lg border border-[#9B72CB]/40 bg-[#9B72CB]/15 px-2.5 py-1 text-[11px] font-medium text-[#C4A6EC] hover:bg-[#9B72CB]/25 disabled:opacity-50"
                  >
                    <Sparkles className="h-3 w-3" />
                    {redistilling ? '提炼中...' : 'Antigravity 重提炼'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={!dirty || saving}
                  onClick={() => void handleSaveDocs()}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-35"
                >
                  <Save className="h-3 w-3" />
                  {saving ? '保存中' : '保存'}
                </button>
              </div>
            </div>
            {syncNotice && (tab === 'spec' || tab === 'memory') && (
              <div
                className={`rounded-lg px-2.5 py-2 text-[11px] ${
                  syncNotice.tone === 'success'
                    ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    : 'border border-rose-500/30 bg-rose-500/10 text-rose-300'
                }`}
              >
                <div>{syncNotice.text}</div>
                {syncNotice.tone === 'success' && showResearchNudge && researchEnabled && onPromptSyncResearch && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 border-t border-emerald-400/20 pt-2">
                    <span className="text-[11px] text-emerald-100/90">顺便把最新进展增量同步到研究树吗？</span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setShowResearchNudge(false);
                          onPromptSyncResearch();
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-[#C084FC]/50 bg-[#9B72CB]/25 px-2 py-0.5 text-[11px] font-medium text-[#F3E8FF] transition hover:bg-[#9B72CB]/40"
                      >
                        <Sparkles className="h-3 w-3" />
                        预览增量更新
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowResearchNudge(false)}
                        className="rounded-md px-1.5 py-0.5 text-[10px] text-emerald-200/75 hover:text-emerald-100"
                      >
                        暂不
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
            <textarea
              value={docs[tab]}
              onChange={(e) => {
                setDocs((prev) => ({ ...prev, [tab]: e.target.value }));
                setDirty(true);
              }}
              className="min-h-[380px] flex-1 resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 font-mono text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
        )}

        {tab === 'diff' && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[var(--text-secondary)]">只读 Working Tree Git Diff</span>
              <button
                type="button"
                onClick={() =>
                  daemonApi
                    .getGitDiff(workspace.id)
                    .then((r) => setDiff(r.diff))
                    .catch(() => {})
                }
                className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className="h-3 w-3" />
                刷新
              </button>
            </div>
            {diff.trim() ? (
              <pre className="overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 font-mono text-[11px] leading-relaxed text-[#D8DFEC]">
                {diff.split('\n').map((line, i) => {
                  const color = line.startsWith('+')
                    ? 'text-emerald-400'
                    : line.startsWith('-')
                      ? 'text-rose-400'
                      : line.startsWith('@@')
                        ? 'text-sky-300'
                        : '';
                  return (
                    <div key={i} className={color}>
                      {line}
                    </div>
                  );
                })}
              </pre>
            ) : (
              <div className="rounded-xl border border-dashed border-[var(--border-strong)] p-8 text-center text-xs text-[var(--text-muted)]">
                当前项目无未提交 Git 变更。
              </div>
            )}
          </div>
        )}
      </div>

      {/* Rendered Context Preview Modal */}
      {showRenderedPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-6 backdrop-blur-xs">
          <div className="prism-popover animate-prism-pop flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
              <div>
                <h3 className="text-sm font-semibold">完整 Context Pack 注入预览</h3>
                <p className="font-mono text-xs text-[var(--text-secondary)]">
                  ~{totalTokens.toLocaleString()} tokens
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowRenderedPreview(false)}
                className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <pre className="flex-1 overflow-auto whitespace-pre-wrap p-5 font-mono text-xs leading-relaxed text-[var(--text-primary)]">
              {contextPack?.renderedPromptPrefix || '(当前未启用任何上下文区块)'}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
