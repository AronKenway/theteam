import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DailyActivityOverview,
  DailyDigestRecord,
  LabEntryStatus,
  LabNotebookDocument,
  LabNotebookEntry,
  ProviderId,
  WorkspaceConfig,
} from '@theteam/shared';
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Combine,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  FlaskConical,
  FolderInput,
  Image as ImageIcon,
  Layers,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Table2,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { daemonApi, getCachedDaemonUrl, getDaemonUrl } from '../lib/api';
import { useCompactViewport } from '../lib/useCompactViewport';
import { ImageLightbox } from './ImageLightbox';
import { RichMarkdown } from './RichMarkdown';

export interface WorkJournalModalProps {
  open: boolean;
  initialTab?: 'daily' | 'lab';
  initialWorkspaceId?: string | null;
  workspaces: WorkspaceConfig[];
  activeWorkspaceId: string | null;
  activeTaskId: string | null;
  onClose: () => void;
  onDigestChanged?: () => void;
  onJumpToTask?: (workspaceId: string, taskId: string) => void;
}

interface SummaryModelOption {
  id: string;
  label: string;
  shortLabel: string;
  provider: ProviderId;
  model?: string;
}

const SUMMARY_MODEL_OPTIONS: SummaryModelOption[] = [
  {
    id: 'gemini-helium-low',
    label: 'Gemini Helium · Low（默认 · 新一代最轻最省额度）',
    shortLabel: 'Gemini Helium',
    provider: 'gemini-local',
    model: 'gemini-helium',
  },
  {
    id: 'gemini-hydrogen-low',
    label: 'Gemini 4 Hydrogen · Low（本地 · 轻量旧版）',
    shortLabel: 'Gemini 4 Hydrogen',
    provider: 'gemini-local',
    model: 'gemini-4-hydrogen',
  },
  {
    id: 'gemini-neon-low',
    label: 'Gemini 4 Neon · Low（本地 · 均衡中档）',
    shortLabel: 'Gemini 4 Neon',
    provider: 'gemini-local',
    model: 'gemini-4-neon',
  },
  {
    id: 'gemini-carbon-low',
    label: 'Gemini 4 Carbon · Low（本地 · 旗舰精排）',
    shortLabel: 'Gemini 4 Carbon',
    provider: 'gemini-local',
    model: 'gemini-4-carbon',
  },
  {
    id: 'claude-haiku',
    label: 'Claude Haiku（VPS · 轻量快速）',
    shortLabel: 'Claude Haiku',
    provider: 'claude-vps',
    model: 'haiku',
  },
  {
    id: 'claude-sonnet',
    label: 'Claude Sonnet（VPS · 深度精排）',
    shortLabel: 'Claude Sonnet',
    provider: 'claude-vps',
    model: 'sonnet',
  },
  {
    id: 'codex-local',
    label: 'Codex（本地）',
    shortLabel: 'Codex 本地',
    provider: 'codex-local',
  },
];

const LAB_STATUS_META: Record<
  LabEntryStatus,
  { label: string; emoji: string; badgeClass: string }
> = {
  verified: {
    label: '已验证',
    emoji: '✅',
    badgeClass: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300',
  },
  exploring: {
    label: '探索中',
    emoji: '🔬',
    badgeClass: 'border-sky-500/35 bg-sky-500/12 text-sky-300',
  },
  inconclusive: {
    label: '待补测',
    emoji: '⚠️',
    badgeClass: 'border-amber-500/35 bg-amber-500/12 text-amber-300',
  },
  rejected: {
    label: '已证伪',
    emoji: '❌',
    badgeClass: 'border-rose-500/35 bg-rose-500/12 text-rose-300',
  },
};

function getLocalDateKey(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

const STORAGE_MODEL_PREF_KEY = 'theteam_journal_summary_model_v3';

export const WorkJournalModal: React.FC<WorkJournalModalProps> = ({
  open,
  initialTab = 'daily',
  initialWorkspaceId,
  workspaces,
  activeWorkspaceId,
  activeTaskId,
  onClose,
  onDigestChanged,
  onJumpToTask,
}) => {
  const [tab, setTab] = useState<'daily' | 'lab'>(initialTab);
  const [modelOptionId, setModelOptionId] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_MODEL_PREF_KEY);
      if (saved && SUMMARY_MODEL_OPTIONS.some((o) => o.id === saved)) return saved;
    } catch {
      // ignore
    }
    return 'gemini-helium-low';
  });
  const selectedModelOpt = useMemo(
    () => SUMMARY_MODEL_OPTIONS.find((o) => o.id === modelOptionId) ?? SUMMARY_MODEL_OPTIONS[0],
    [modelOptionId],
  );

  // Toast / Error banners
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const showNotice = useCallback((kind: 'info' | 'error', text: string) => {
    setNotice({ kind, text });
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), kind === 'error' ? 7000 : 4000);
  }, []);

  // ---- Tab 1: Daily Work Digest State ----
  const [digestDate, setDigestDate] = useState<string>(() => getLocalDateKey());
  const [digests, setDigests] = useState<DailyDigestRecord[]>([]);
  const [overview, setOverview] = useState<DailyActivityOverview | null>(null);
  const [selectedDigestKey, setSelectedDigestKey] = useState<string | null>(null);
  const [loadingDigests, setLoadingDigests] = useState(false);
  const [generatingDigestKind, setGeneratingDigestKind] = useState<'daily' | 'weekly' | null>(null);
  const [editingDigest, setEditingDigest] = useState(false);
  const [digestDraftTitle, setDigestDraftTitle] = useState('');
  const [digestDraftMd, setDigestDraftMd] = useState('');
  const [confirmDeleteDigestKey, setConfirmDeleteDigestKey] = useState<string | null>(null);
  const [copiedDigest, setCopiedDigest] = useState(false);

  // ---- Tab 2: Lab Notebook State ----
  const [labWsId, setLabWsId] = useState<string>(activeWorkspaceId || workspaces[0]?.id || '');
  const [notebook, setNotebook] = useState<LabNotebookDocument | null>(null);
  const [loadingLab, setLoadingLab] = useState(false);
  const [labViewMode, setLabViewMode] = useState<'section' | 'timeline'>('section');
  const [labSearch, setLabSearch] = useState('');
  const [labStatusFilter, setLabStatusFilter] = useState<LabEntryStatus | 'all'>('all');
  const [activeEntryId, setActiveEntryId] = useState<string | null>(null);
  const [selectedEntryIds, setSelectedEntryIds] = useState<string[]>([]);
  const [editingEntry, setEditingEntry] = useState(false);
  const [isCreatingEntry, setIsCreatingEntry] = useState(false);
  const [editPreviewMode, setEditPreviewMode] = useState<'split' | 'edit' | 'preview'>('split');

  // Entry editor fields
  const [draftTitle, setDraftTitle] = useState('');
  const [draftDate, setDraftDate] = useState(() => getLocalDateKey());
  const [draftSection, setDraftSection] = useState('');
  const [draftStatus, setDraftStatus] = useState<LabEntryStatus>('exploring');
  const [draftTagsText, setDraftTagsText] = useState('');
  const [draftBodyMd, setDraftBodyMd] = useState('');
  const [draftFigures, setDraftFigures] = useState<string[]>([]);
  const [savingEntry, setSavingEntry] = useState(false);

  // Popovers & dialogs inside Lab Notebook
  const [extractMenuOpen, setExtractMenuOpen] = useState(false);
  const [extractingLab, setExtractingLab] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exportingLab, setExportingLab] = useState(false);
  const [exportTitle, setExportTitle] = useState('');
  const [lightboxFigure, setLightboxFigure] = useState<{ src: string; alt: string } | null>(null);
  const [exportSectionFilter, setExportSectionFilter] = useState<string>('');
  const [polishingEntryId, setPolishingEntryId] = useState<string | null>(null);
  const [polishPromptOpen, setPolishPromptOpen] = useState(false);
  const [polishInstruction, setPolishInstruction] = useState('');

  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [mergeTitle, setMergeTitle] = useState('');
  const [mergeSection, setMergeSection] = useState('');
  const [merging, setMerging] = useState(false);

  const [batchMoveOpen, setBatchMoveOpen] = useState(false);
  const [batchMoveSection, setBatchMoveSection] = useState('');

  const [renamingSection, setRenamingSection] = useState<string | null>(null);
  const [renameSectionValue, setRenameSectionValue] = useState('');

  const [imagePickerOpen, setImagePickerOpen] = useState(false);
  const [workspaceImages, setWorkspaceImages] = useState<
    Array<{ virtualPath: string; name: string; mtimeMs: number; sizeBytes: number }>
  >([]);
  const [loadingImages, setLoadingImages] = useState(false);
  const [daemonBaseUrl, setDaemonBaseUrl] = useState<string>(() => getCachedDaemonUrl());

  const [entryCtxMenu, setEntryCtxMenu] = useState<{
    x: number;
    y: number;
    entry: LabNotebookEntry;
  } | null>(null);

  const [confirmDeleteEntryId, setConfirmDeleteEntryId] = useState<string | null>(null);
  const { isCompact } = useCompactViewport();
  const [mobileDailyPane, setMobileDailyPane] = useState<'list' | 'detail'>('list');
  const [mobileLabPane, setMobileLabPane] = useState<'list' | 'detail'>('list');

  const bodyTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setMobileDailyPane('list');
    setMobileLabPane('list');
    void getDaemonUrl().then(setDaemonBaseUrl).catch(() => {});
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const preferred = initialWorkspaceId || activeWorkspaceId;
    if (preferred && workspaces.some((w) => w.id === preferred)) {
      setLabWsId(preferred);
    } else if (!labWsId && workspaces[0]) {
      setLabWsId(workspaces[0].id);
    }
  }, [open, initialWorkspaceId, activeWorkspaceId, workspaces]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_MODEL_PREF_KEY, modelOptionId);
    } catch {
      // ignore
    }
  }, [modelOptionId]);

  // Close context menu on click / escape
  useEffect(() => {
    if (!entryCtxMenu) return;
    const close = () => setEntryCtxMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('contextmenu', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('contextmenu', close);
    };
  }, [entryCtxMenu]);

  // Load daily digests + overview
  const refreshDigests = useCallback(
    async (targetDate?: string) => {
      setLoadingDigests(true);
      try {
        const dk = targetDate ?? digestDate;
        const res = await daemonApi.listDailyDigests(dk);
        setDigests(res.digests);
        setOverview(res.todayOverview);
        setSelectedDigestKey((prev) => {
          if (prev && res.digests.some((d) => d.dateKey === prev)) return prev;
          if (res.digests.some((d) => d.dateKey === dk)) return dk;
          return res.digests[0]?.dateKey ?? null;
        });
      } catch (err) {
        showNotice('error', `加载工作总结失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setLoadingDigests(false);
      }
    },
    [digestDate, showNotice],
  );

  // Refresh overview when date changes
  useEffect(() => {
    if (!open) return;
    void refreshDigests(digestDate);
  }, [open, digestDate, refreshDigests]);

  // Load project lab notebook
  const refreshLabNotebook = useCallback(
    async (wsId: string) => {
      if (!wsId) {
        setNotebook(null);
        return;
      }
      setLoadingLab(true);
      try {
        const res = await daemonApi.getLabNotebook(wsId);
        setNotebook(res.notebook);
        setSelectedEntryIds((prev) => prev.filter((id) => res.notebook.entries.some((e) => e.id === id)));
        setActiveEntryId((prev) => {
          if (prev && res.notebook.entries.some((e) => e.id === prev)) return prev;
          return res.notebook.entries[0]?.id ?? null;
        });
      } catch (err) {
        showNotice('error', `加载实验记录本失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setLoadingLab(false);
      }
    },
    [showNotice],
  );

  useEffect(() => {
    if (!open || !labWsId) return;
    setEditingEntry(false);
    setIsCreatingEntry(false);
    setSelectedEntryIds([]);
    void refreshLabNotebook(labWsId);
  }, [open, labWsId, refreshLabNotebook]);

  const selectedDigest = useMemo(
    () => digests.find((d) => d.dateKey === selectedDigestKey) ?? null,
    [digests, selectedDigestKey],
  );

  const activeEntry = useMemo(
    () => notebook?.entries.find((e) => e.id === activeEntryId) ?? null,
    [notebook, activeEntryId],
  );

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === labWsId) ?? null,
    [workspaces, labWsId],
  );

  const filteredLabEntries = useMemo(() => {
    if (!notebook) return [];
    const q = labSearch.trim().toLowerCase();
    return notebook.entries.filter((e) => {
      if (labStatusFilter !== 'all' && e.status !== labStatusFilter) return false;
      if (!q) return true;
      return (
        e.title.toLowerCase().includes(q) ||
        e.section.toLowerCase().includes(q) ||
        e.bodyMd.toLowerCase().includes(q) ||
        e.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [notebook, labSearch, labStatusFilter]);

  const groupedSections = useMemo(() => {
    if (!notebook) return [] as Array<{ section: string; entries: LabNotebookEntry[] }>;
    const map = new Map<string, LabNotebookEntry[]>();
    for (const e of filteredLabEntries) {
      const list = map.get(e.section) ?? [];
      list.push(e);
      map.set(e.section, list);
    }
    const order = notebook.sectionOrder.length > 0 ? notebook.sectionOrder : Array.from(map.keys());
    const seen = new Set<string>();
    const result: Array<{ section: string; entries: LabNotebookEntry[] }> = [];
    for (const sec of order) {
      const items = map.get(sec);
      if (items && items.length > 0) {
        seen.add(sec);
        result.push({ section: sec, entries: items });
      }
    }
    for (const [sec, items] of map.entries()) {
      if (!seen.has(sec) && items.length > 0) {
        result.push({ section: sec, entries: items });
      }
    }
    return result;
  }, [notebook, filteredLabEntries]);

  // ---- Handlers: Daily Digest ----

  const handleGenerateDigest = async (kind: 'daily' | 'weekly') => {
    setGeneratingDigestKind(kind);
    try {
      const res = await daemonApi.generateDailyDigest({
        dateKey: digestDate,
        kind,
        provider: selectedModelOpt.provider,
        model: selectedModelOpt.model,
      });
      setOverview(res.overview);
      setDigests((prev) => {
        const rest = prev.filter((d) => d.dateKey !== res.digest.dateKey);
        return [res.digest, ...rest].sort((a, b) => b.dateKey.localeCompare(a.dateKey));
      });
      setSelectedDigestKey(res.digest.dateKey);
      setEditingDigest(false);
      setMobileDailyPane('detail');
      onDigestChanged?.();
      showNotice(
        'info',
        `${kind === 'weekly' ? '本周工作手记' : '今日工作日记'}已写好（${selectedModelOpt.shortLabel}）`,
      );
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    } finally {
      setGeneratingDigestKind(null);
    }
  };

  const handleSaveDigestEdit = async () => {
    if (!selectedDigest) return;
    try {
      const res = await daemonApi.updateDailyDigest(selectedDigest.dateKey, {
        title: digestDraftTitle.trim() || selectedDigest.title,
        markdown: digestDraftMd,
      });
      setDigests((prev) => prev.map((d) => (d.dateKey === res.digest.dateKey ? res.digest : d)));
      setEditingDigest(false);
      showNotice('info', '工作日记已保存');
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteDigest = async (dateKey: string) => {
    try {
      await daemonApi.deleteDailyDigest(dateKey);
      setDigests((prev) => {
        const next = prev.filter((d) => d.dateKey !== dateKey);
        if (selectedDigestKey === dateKey) {
          setSelectedDigestKey(next[0]?.dateKey ?? null);
        }
        return next;
      });
      setConfirmDeleteDigestKey(null);
      onDigestChanged?.();
      showNotice('info', '已删除该篇日记');
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    }
  };

  // ---- Handlers: Lab Notebook ----

  const startCreateEntry = () => {
    setIsCreatingEntry(true);
    setEditingEntry(true);
    setDraftTitle('');
    setDraftDate(getLocalDateKey());
    setDraftSection(notebook?.sectionOrder[0] || '默认专题');
    setDraftStatus('exploring');
    setDraftTagsText('');
    setDraftBodyMd(
      '### 实验目的与参数设置\n\n- 工况 / 参数：\n\n### 核心定量结果\n\n| 参数 | 指标 A | 指标 B | 备注 |\n| --- | --- | --- | --- |\n|  |  |  |  |\n\n### 结论与分析\n\n- \n',
    );
    setDraftFigures([]);
    setEditPreviewMode(isCompact ? 'edit' : 'split');
    setMobileLabPane('detail');
  };

  const startEditEntry = (entry: LabNotebookEntry) => {
    setActiveEntryId(entry.id);
    setIsCreatingEntry(false);
    setEditingEntry(true);
    setDraftTitle(entry.title);
    setDraftDate(entry.date);
    setDraftSection(entry.section);
    setDraftStatus(entry.status);
    setDraftTagsText(entry.tags.join(', '));
    setDraftBodyMd(entry.bodyMd);
    setDraftFigures(entry.figures);
    setEditPreviewMode(isCompact ? 'edit' : 'split');
    setMobileLabPane('detail');
  };

  const handleSaveEntry = async () => {
    if (!labWsId) return;
    if (!draftTitle.trim()) {
      showNotice('error', '请填写实验记录标题');
      return;
    }
    setSavingEntry(true);
    try {
      const tags = draftTagsText
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const payload = {
        title: draftTitle.trim(),
        date: draftDate.trim() || getLocalDateKey(),
        section: draftSection.trim() || '默认专题',
        status: draftStatus,
        tags,
        bodyMd: draftBodyMd,
        figures: draftFigures,
      };
      const res = isCreatingEntry
        ? await daemonApi.createLabEntry(labWsId, payload)
        : await daemonApi.updateLabEntry(labWsId, activeEntryId!, payload);
      setNotebook(res.notebook);
      setActiveEntryId(res.entry.id);
      setEditingEntry(false);
      setIsCreatingEntry(false);
      showNotice('info', '已保存并同步至项目目录 lab-notebook.md');
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEntry(false);
    }
  };

  const handleDeleteEntry = async (entryId: string) => {
    if (!labWsId) return;
    try {
      const res = await daemonApi.deleteLabEntry(labWsId, entryId);
      setNotebook(res.notebook);
      setSelectedEntryIds((prev) => prev.filter((id) => id !== entryId));
      if (activeEntryId === entryId) {
        setActiveEntryId(res.notebook.entries[0]?.id ?? null);
        setEditingEntry(false);
      }
      setConfirmDeleteEntryId(null);
      showNotice('info', '已删除该实验记录');
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleBatchDeleteEntries = async () => {
    if (!labWsId || selectedEntryIds.length === 0) return;
    try {
      let latest = notebook;
      for (const id of selectedEntryIds) {
        const res = await daemonApi.deleteLabEntry(labWsId, id);
        latest = res.notebook;
      }
      if (latest) {
        setNotebook(latest);
        if (activeEntryId && selectedEntryIds.includes(activeEntryId)) {
          setActiveEntryId(latest.entries[0]?.id ?? null);
          setEditingEntry(false);
        }
      }
      const n = selectedEntryIds.length;
      setSelectedEntryIds([]);
      showNotice('info', `已批量删除 ${n} 条实验记录`);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleMoveEntry = async (entry: LabNotebookEntry, dir: -1 | 1) => {
    if (!labWsId || !notebook) return;
    const sameSecIds = notebook.entries
      .filter((e) => (labViewMode === 'section' ? e.section === entry.section : true))
      .map((e) => e.id);
    const localIdx = sameSecIds.indexOf(entry.id);
    const targetLocalIdx = localIdx + dir;
    if (localIdx < 0 || targetLocalIdx < 0 || targetLocalIdx >= sameSecIds.length) return;
    const swapTargetId = sameSecIds[targetLocalIdx];

    const allIds = notebook.entries.map((e) => e.id);
    const i1 = allIds.indexOf(entry.id);
    const i2 = allIds.indexOf(swapTargetId);
    if (i1 < 0 || i2 < 0) return;
    const nextIds = [...allIds];
    nextIds[i1] = swapTargetId;
    nextIds[i2] = entry.id;

    try {
      const res = await daemonApi.reorderLabNotebook(labWsId, { orderedIds: nextIds });
      setNotebook(res.notebook);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleMoveSection = async (sec: string, dir: -1 | 1) => {
    if (!labWsId || !notebook) return;
    const order = [...notebook.sectionOrder];
    const idx = order.indexOf(sec);
    const nextIdx = idx + dir;
    if (idx < 0 || nextIdx < 0 || nextIdx >= order.length) return;
    [order[idx], order[nextIdx]] = [order[nextIdx], order[idx]];
    try {
      const res = await daemonApi.reorderLabNotebook(labWsId, { sectionOrder: order });
      setNotebook(res.notebook);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCommitRenameSection = async () => {
    if (!labWsId || !renamingSection) return;
    const nextName = renameSectionValue.trim();
    if (!nextName || nextName === renamingSection) {
      setRenamingSection(null);
      return;
    }
    try {
      const res = await daemonApi.renameLabSection(labWsId, renamingSection, nextName);
      setNotebook(res.notebook);
      setRenamingSection(null);
      showNotice('info', `专题已重命名为「${nextName}」`);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleMoveEntriesToSection = async (ids: string[], targetSection: string) => {
    const clean = targetSection.trim();
    if (!labWsId || !clean || ids.length === 0) return;
    const updates: Record<string, string> = {};
    for (const id of ids) updates[id] = clean;
    try {
      const res = await daemonApi.reorderLabNotebook(labWsId, { entrySectionUpdates: updates });
      setNotebook(res.notebook);
      setBatchMoveOpen(false);
      setBatchMoveSection('');
      showNotice('info', `已将 ${ids.length} 条记录归入专题「${clean}」`);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenMergeDialog = () => {
    if (!notebook || selectedEntryIds.length < 2) return;
    const chosen = notebook.entries.filter((e) => selectedEntryIds.includes(e.id));
    setMergeTitle(`${chosen[0]?.title || '实验'} 等 ${chosen.length} 项综合分析`);
    setMergeSection(chosen[0]?.section || '默认专题');
    setMergeDialogOpen(true);
  };

  const handleConfirmMerge = async () => {
    if (!labWsId || selectedEntryIds.length < 2) return;
    setMerging(true);
    try {
      const res = await daemonApi.mergeLabEntries(labWsId, {
        entryIds: selectedEntryIds,
        title: mergeTitle.trim() || undefined,
        section: mergeSection.trim() || undefined,
      });
      setNotebook(res.notebook);
      setActiveEntryId(res.merged.id);
      setSelectedEntryIds([]);
      setMergeDialogOpen(false);
      showNotice('info', '已合并为综合分析卡片！可点右上角「AI 精排」自动整合对比表格');
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    } finally {
      setMerging(false);
    }
  };

  const handleExtractLab = async (opts: { days?: number; taskId?: string }) => {
    if (!labWsId) return;
    setExtractMenuOpen(false);
    setExtractingLab(true);
    try {
      const res = await daemonApi.extractLabEntries(labWsId, {
        dateKey: getLocalDateKey(),
        days: opts.days,
        taskId: opts.taskId,
        provider: selectedModelOpt.provider,
        model: selectedModelOpt.model,
      });
      setNotebook(res.notebook);
      if (res.added[0]) {
        setActiveEntryId(res.added[0].id);
        setEditingEntry(false);
      }
      showNotice(
        'info',
        `已自动提炼并排版 ${res.added.length} 条实验记录（${selectedModelOpt.shortLabel}），已写入项目 lab-notebook.md`,
      );
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    } finally {
      setExtractingLab(false);
    }
  };

  const handlePolishEntry = async (entryId: string, instruction?: string) => {
    if (!labWsId) return;
    setPolishingEntryId(entryId);
    setPolishPromptOpen(false);
    try {
      const res = await daemonApi.polishLabEntry(labWsId, entryId, {
        instruction: instruction?.trim() || undefined,
        provider: selectedModelOpt.provider,
        model: selectedModelOpt.model,
      });
      setNotebook(res.notebook);
      setActiveEntryId(res.entry.id);
      if (editingEntry && activeEntryId === entryId) {
        setDraftBodyMd(res.entry.bodyMd);
      }
      setPolishInstruction('');
      showNotice('info', `AI 精排完成（${selectedModelOpt.shortLabel}），所有原始数据与图表已完整保留`);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    } finally {
      setPolishingEntryId(null);
    }
  };

  const handleExportLab = async (
    format: 'html' | 'markdown',
    scope: 'all' | 'selected' | 'section' | 'single',
  ) => {
    if (!labWsId) return;
    setExportingLab(true);
    setExportMenuOpen(false);
    try {
      const payload: {
        format: 'html' | 'markdown';
        entryIds?: string[];
        sections?: string[];
        title?: string;
      } = {
        format,
        title: exportTitle.trim() || undefined,
      };
      if (scope === 'selected' && selectedEntryIds.length > 0) {
        payload.entryIds = selectedEntryIds;
      } else if (scope === 'single' && activeEntryId) {
        payload.entryIds = [activeEntryId];
      } else if (scope === 'section' && exportSectionFilter) {
        payload.sections = [exportSectionFilter];
      }
      const res = await daemonApi.exportLabNotebook(labWsId, payload);
      triggerFileDownload(res.exported.filename, res.exported.content, res.exported.mimeType);
      showNotice(
        'info',
        `已导出 ${res.exported.filename}（共 ${res.exported.entryCount} 条记录${format === 'html' ? '，图表已内嵌，打开后可一键打印 PDF' : ''}）`,
      );
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : String(err));
    } finally {
      setExportingLab(false);
    }
  };

  const handleOpenImagePicker = async () => {
    if (!labWsId) return;
    const next = !imagePickerOpen;
    setImagePickerOpen(next);
    if (next) {
      setLoadingImages(true);
      try {
        const res = await daemonApi.listLabNotebookImages(labWsId);
        setWorkspaceImages(res.images);
      } catch {
        setWorkspaceImages([]);
      } finally {
        setLoadingImages(false);
      }
    }
  };

  const insertTextAtCursor = (snippet: string) => {
    const el = bodyTextareaRef.current;
    if (!el) {
      setDraftBodyMd((prev) => `${prev}\n${snippet}`);
      return;
    }
    const start = el.selectionStart ?? draftBodyMd.length;
    const end = el.selectionEnd ?? draftBodyMd.length;
    const next = draftBodyMd.slice(0, start) + snippet + draftBodyMd.slice(end);
    setDraftBodyMd(next);
    window.requestAnimationFrame(() => {
      el.focus();
      const pos = start + snippet.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const handleInsertWorkspaceImage = (virtualPath: string, name: string) => {
    const caption = name.replace(/\.[^.]+$/, '');
    insertTextAtCursor(`\n![${caption}](${virtualPath})\n`);
    setDraftFigures((prev) => (prev.includes(virtualPath) ? prev : [...prev, virtualPath]));
    setImagePickerOpen(false);
  };

  const toggleSelectEntry = (id: string) => {
    setSelectedEntryIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-[max(0.5rem,env(safe-area-inset-top))] backdrop-blur-sm sm:px-5"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`relative flex w-full max-w-[1220px] flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-popover)] text-[var(--text-primary)] shadow-2xl ${
          isCompact ? 'h-[92dvh] max-h-[92dvh]' : 'h-[88dvh]'
        }`}
      >
        {/* Top Header */}
        <div
          className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/80 ${
            isCompact ? 'px-3 py-2' : 'px-4 py-3'
          }`}
        >
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1">
              <button
                type="button"
                onClick={() => {
                  setTab('daily');
                  setMobileDailyPane('list');
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition sm:px-3 ${
                  tab === 'daily'
                    ? 'bg-[var(--accent-solid)] text-white shadow-sm'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <CalendarDays className="h-3.5 w-3.5" />
                <span>今日工作日记</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab('lab');
                  setMobileLabPane('list');
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition sm:px-3 ${
                  tab === 'lab'
                    ? 'bg-[var(--accent-solid)] text-white shadow-sm'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <FlaskConical className="h-3.5 w-3.5" />
                <span>科研实验记录本</span>
                {notebook && notebook.entries.length > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.2 font-mono text-[10px] ${
                      tab === 'lab' ? 'bg-white/20 text-white' : 'bg-[var(--bg-active)] text-[var(--text-muted)]'
                    }`}
                  >
                    {notebook.entries.length}
                  </span>
                )}
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2">
            {(!isCompact || (tab === 'daily' ? mobileDailyPane === 'list' : mobileLabPane === 'list')) && (
              <label className="flex max-w-[66vw] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] text-[var(--text-secondary)] sm:max-w-none sm:px-2.5">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span className="hidden sm:inline">整理模型</span>
                <select
                  value={modelOptionId}
                  onChange={(e) => setModelOptionId(e.target.value)}
                  className="min-w-0 truncate bg-transparent text-[11px] font-medium text-[var(--text-primary)] outline-none"
                >
                  {SUMMARY_MODEL_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id} className="bg-[#141923] text-slate-100">
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <button
              type="button"
              onClick={onClose}
              title="关闭"
              className="rounded-lg p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Inline Notice Banner */}
        {notice && (
          <div
            className={`flex items-center justify-between gap-2 border-b px-4 py-2 text-xs ${
              notice.kind === 'error'
                ? 'border-rose-500/30 bg-rose-500/12 text-rose-200'
                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
            }`}
          >
            <span>{notice.text}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="rounded p-0.5 opacity-70 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* ==================== TAB 1: DAILY WORK DIGEST ==================== */}
        {tab === 'daily' ? (
          <div className={`flex min-h-0 flex-1 overflow-hidden ${isCompact ? 'flex-col' : 'flex-row'}`}>
            {/* Left Sidebar: Date Picker + Activity Snapshot + History */}
            {(!isCompact || mobileDailyPane === 'list' || !selectedDigest) && (
            <aside
              className={
                isCompact
                  ? 'flex min-h-0 w-full flex-1 flex-col overflow-y-auto overscroll-contain bg-[var(--bg-sidebar)]/50'
                  : 'flex w-72 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/50'
              }
            >
              <div className="space-y-3 border-b border-[var(--border-subtle)] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-[var(--text-secondary)]">复盘日期</span>
                  <input
                    type="date"
                    value={digestDate}
                    max={getLocalDateKey()}
                    onChange={(e) => e.target.value && setDigestDate(e.target.value)}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>

                {/* Activity Snapshot */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-2.5 text-[11px]">
                  <div className="flex items-center justify-between text-[var(--text-muted)]">
                    <span>当日工作轨迹</span>
                    <button
                      type="button"
                      onClick={() => void refreshDigests(digestDate)}
                      className="rounded p-0.5 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      title="刷新统计"
                    >
                      <RefreshCw className={`h-3 w-3 ${loadingDigests ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                  <div className="mt-2 grid grid-cols-3 gap-1.5 text-center">
                    <div className="rounded-lg bg-[var(--bg-hover)]/60 py-1.5">
                      <div className="font-mono text-sm font-semibold text-[var(--text-primary)]">
                        {overview?.runsCount ?? 0}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">完成轮次</div>
                    </div>
                    <div className="rounded-lg bg-[var(--bg-hover)]/60 py-1.5">
                      <div className="font-mono text-sm font-semibold text-[var(--text-primary)]">
                        {overview?.computeCount ?? 0}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">算力任务</div>
                    </div>
                    <div className="rounded-lg bg-[var(--bg-hover)]/60 py-1.5">
                      <div className="font-mono text-sm font-semibold text-[var(--text-primary)]">
                        {overview?.artifactCount ?? 0}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">新产物</div>
                    </div>
                  </div>
                  {overview && overview.workspacesActive.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {overview.workspacesActive.map((ws) => (
                        <span
                          key={ws.workspaceId}
                          className="rounded-md bg-[var(--bg-active)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                        >
                          {ws.name} · {ws.runCount}轮
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {/* Generate Buttons */}
                <div className="grid grid-cols-1 gap-1.5">
                  <button
                    type="button"
                    disabled={generatingDigestKind !== null}
                    onClick={() => void handleGenerateDigest('daily')}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3 py-2 text-xs font-medium text-white shadow-sm transition hover:opacity-90 disabled:opacity-50"
                  >
                    {generatingDigestKind === 'daily' ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>正在用 {selectedModelOpt.shortLabel} 写日记...</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>
                          {digests.some((d) => d.dateKey === digestDate) ? '重写今天的日记' : '写今天的日记'}
                        </span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={generatingDigestKind !== null}
                    onClick={() => void handleGenerateDigest('weekly')}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-hover)]/70 px-3 py-1.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-50"
                  >
                    {generatingDigestKind === 'weekly' ? (
                      <>
                        <Loader2 className="h-3 w-3 animate-spin" />
                        <span>正在整理近 7 日手记...</span>
                      </>
                    ) : (
                      <>
                        <BookOpen className="h-3 w-3 text-[var(--accent)]" />
                        <span>写一篇近 7 日手记</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Saved History List */}
              <div className={isCompact ? 'p-2.5 pb-5' : 'min-h-0 flex-1 overflow-y-auto p-2.5'}>
                <div className="mb-1.5 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  历史工作日记（{digests.length}）{isCompact && digests.length > 0 ? ' · 点选阅读' : ''}
                </div>
                {digests.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-4 text-center text-[11px] text-[var(--text-muted)]">
                    还没有记过日记。
                    <br />
                    随时点上方按钮写一篇，每晚 21:00 后三剑客也会轻声提醒你记一笔。
                  </div>
                ) : (
                  <div className="space-y-1">
                    {digests.map((d) => {
                      const active = d.dateKey === selectedDigestKey;
                      const displayDate = d.dateKey.replace(/^week:/, '');
                      return (
                        <button
                          key={d.dateKey}
                          type="button"
                          onClick={() => {
                            setSelectedDigestKey(d.dateKey);
                            setEditingDigest(false);
                            setConfirmDeleteDigestKey(null);
                            if (isCompact) setMobileDailyPane('detail');
                          }}
                          className={`flex w-full flex-col gap-1 rounded-xl border px-2.5 py-2 text-left transition ${
                            active
                              ? 'border-[var(--accent)]/60 bg-[var(--accent-soft)]'
                              : 'border-transparent hover:bg-[var(--bg-hover)]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                              {displayDate}
                            </span>
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.2 text-[9.5px] font-medium ${
                                d.kind === 'weekly'
                                  ? 'bg-violet-500/20 text-violet-300'
                                  : 'bg-sky-500/18 text-sky-300'
                              }`}
                            >
                              {d.kind === 'weekly' ? '周手记' : '日记'}
                            </span>
                          </div>
                          <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                            <span>
                              {d.stats.workspaceCount} 项目 · {d.stats.runCount} 轮
                            </span>
                            <span className="truncate font-mono">{d.model || d.provider}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </aside>
            )}

            {/* Right Pane: Digest Reader / Editor */}
            {(!isCompact || (mobileDailyPane === 'detail' && Boolean(selectedDigest))) && (
            <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]/40">
              {selectedDigest ? (
                <>
                  <div
                    className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] ${
                      isCompact ? 'px-3 py-2' : 'px-5 py-3'
                    }`}
                  >
                    {isCompact ? (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingDigest(false);
                          setMobileDailyPane('list');
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)]"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                        <span>返回列表</span>
                      </button>
                    ) : (
                      <div className="min-w-0">
                        <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                          {selectedDigest.title}
                        </h3>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                          <span>
                            {selectedDigest.stats.workspaceCount} 个项目 · {selectedDigest.stats.taskCount} 个对话 ·{' '}
                            {selectedDigest.stats.runCount} 轮协作
                          </span>
                          {selectedDigest.stats.computeJobCount > 0 && (
                            <span>· {selectedDigest.stats.computeJobCount} 个算力任务</span>
                          )}
                          <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.2 font-mono text-[10px]">
                            {selectedDigest.model || selectedDigest.provider}
                          </span>
                        </div>
                      </div>
                    )}

                    <div className="flex items-center gap-1.5 text-xs">
                      {editingDigest ? (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleSaveDigestEdit()}
                            className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1.5 text-xs font-medium text-white hover:opacity-90"
                          >
                            <Check className="h-3.5 w-3.5" />
                            <span>保存</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingDigest(false)}
                            className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setDigestDraftTitle(selectedDigest.title);
                              setDigestDraftMd(selectedDigest.markdown);
                              setEditingDigest(true);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <Pencil className="h-3 w-3" />
                            <span>编辑</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard.writeText(
                                `# ${selectedDigest.title}\n\n${selectedDigest.markdown}`,
                              );
                              setCopiedDigest(true);
                              setTimeout(() => setCopiedDigest(false), 1800);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            {copiedDigest ? (
                              <Check className="h-3 w-3 text-emerald-400" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                            <span>{copiedDigest ? '已复制' : '复制'}</span>
                          </button>
                          {confirmDeleteDigestKey === selectedDigest.dateKey ? (
                            <button
                              type="button"
                              onClick={() => void handleDeleteDigest(selectedDigest.dateKey)}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/50 bg-rose-500/20 px-2.5 py-1.5 text-[11px] font-medium text-rose-200 hover:bg-rose-500/30"
                            >
                              确认删除
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteDigestKey(selectedDigest.dateKey)}
                              className="rounded-lg border border-[var(--border-subtle)] p-1.5 text-[var(--text-muted)] hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300"
                              title="删除此篇日记"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  <div className={`min-h-0 flex-1 overflow-y-auto overscroll-contain ${isCompact ? 'p-3.5' : 'p-5'}`}>
                    {editingDigest ? (
                      <div className="flex h-full flex-col gap-3">
                        <input
                          value={digestDraftTitle}
                          onChange={(e) => setDigestDraftTitle(e.target.value)}
                          placeholder="日记标题"
                          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 text-sm font-medium outline-none focus:border-[var(--accent)]"
                        />
                        <textarea
                          value={digestDraftMd}
                          onChange={(e) => setDigestDraftMd(e.target.value)}
                          className="min-h-[300px] flex-1 resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] p-3.5 font-mono text-xs leading-relaxed outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                    ) : (
                      <div className="mx-auto max-w-2xl space-y-3">
                        {isCompact && (
                          <div className="space-y-1 px-1">
                            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                              {selectedDigest.title}
                            </h3>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                              <span>
                                {selectedDigest.stats.workspaceCount} 个项目 · {selectedDigest.stats.taskCount} 个对话 ·{' '}
                                {selectedDigest.stats.runCount} 轮协作
                              </span>
                              {selectedDigest.stats.computeJobCount > 0 && (
                                <span>· {selectedDigest.stats.computeJobCount} 算力任务</span>
                              )}
                              <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.2 font-mono text-[10px]">
                                {selectedDigest.model || selectedDigest.provider}
                              </span>
                            </div>
                          </div>
                        )}
                        <div
                          className={`rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-popover)]/60 text-[14px] leading-7 ${
                            isCompact ? 'px-4 py-4' : 'px-7 py-6'
                          }`}
                        >
                          <RichMarkdown content={selectedDigest.markdown} />
                        </div>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-hover)] text-[var(--accent)]">
                    <CalendarDays className="h-6 w-6" />
                  </div>
                  <div className="max-w-md space-y-1.5">
                    <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                      {digestDate} 还没有工作日记
                    </h3>
                    <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                      默认使用本地 <span className="font-medium text-[var(--text-primary)]">Gemini Helium (Low)</span>{' '}
                      用轻松自然的第一人称日记帮你简短回顾今天真正推进的事，不写长篇 AI 汇报（详细公式和数据表留给「科研实验记录本」）。每晚 21:00 后三剑客也会轻声提醒你记一笔。
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={generatingDigestKind !== null}
                    onClick={() => void handleGenerateDigest('daily')}
                    className="mt-1 inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-medium text-white shadow-sm hover:opacity-90 disabled:opacity-50"
                  >
                    {generatingDigestKind === 'daily' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    <span>写 {digestDate} 的工作日记</span>
                  </button>
                </div>
              )}
            </section>
            )}
          </div>
        ) : (
          /* ==================== TAB 2: PROJECT-LOCAL LAB NOTEBOOK ==================== */
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Top Toolbar (hidden on mobile detail view to maximize reading space) */}
            {(!isCompact || mobileLabPane === 'list') && (
            <div
              className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/40 ${
                isCompact ? 'px-3 py-2' : 'px-4 py-2.5'
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={labWsId}
                  onChange={(e) => setLabWsId(e.target.value)}
                  className="max-w-[220px] rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                >
                  {workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id} className="bg-[#141923] text-slate-100">
                      📁 {ws.name}
                    </option>
                  ))}
                </select>
                {activeWorkspace && (
                  <span
                    title={`实验记录随项目存储于 ${activeWorkspace.rootPath}/.theteam/lab-notebook.json，并自动同步可读 Markdown 至 ${activeWorkspace.rootPath}/lab-notebook.md`}
                    className="hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-2 py-1 font-mono text-[10px] text-[var(--text-muted)] lg:inline-flex"
                  >
                    <FileText className="h-3 w-3 text-emerald-400" />
                    <span>随项目存储 · lab-notebook.md</span>
                  </span>
                )}

                <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setLabViewMode('section')}
                    className={`rounded-md px-2 py-1 transition ${
                      labViewMode === 'section'
                        ? 'bg-[var(--bg-active)] font-medium text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    按专题排版
                  </button>
                  <button
                    type="button"
                    onClick={() => setLabViewMode('timeline')}
                    className={`rounded-md px-2 py-1 transition ${
                      labViewMode === 'timeline'
                        ? 'bg-[var(--bg-active)] font-medium text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    时间线
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {/* AI Auto-Extract Popover */}
                <div className="relative">
                  <button
                    type="button"
                    disabled={!labWsId || extractingLab}
                    onClick={() => {
                      setExtractMenuOpen((v) => !v);
                      setExportMenuOpen(false);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white shadow-sm transition hover:opacity-90 disabled:opacity-50"
                  >
                    {extractingLab ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    <span>{extractingLab ? 'AI 提炼排版中...' : 'AI 自动提炼记录'}</span>
                    <ChevronDown className="h-3 w-3 opacity-80" />
                  </button>

                  {extractMenuOpen && (
                    <div className="absolute right-0 top-full z-40 mt-1.5 w-60 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-1.5 text-xs shadow-2xl">
                      <div className="px-2.5 py-1 text-[10px] text-[var(--text-muted)]">
                        用 {selectedModelOpt.shortLabel} 自动整理成科研排版
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleExtractLab({ days: 1 })}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left hover:bg-[var(--bg-hover)]"
                      >
                        <span>提炼今天本项目的实验</span>
                        <span className="text-[10px] text-[var(--text-muted)]">今日</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleExtractLab({ days: 3 })}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left hover:bg-[var(--bg-hover)]"
                      >
                        <span>提炼近 3 天本项目的实验</span>
                        <span className="text-[10px] text-[var(--text-muted)]">3 天</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleExtractLab({ days: 7 })}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left hover:bg-[var(--bg-hover)]"
                      >
                        <span>提炼近 7 天本项目的实验</span>
                        <span className="text-[10px] text-[var(--text-muted)]">1 周</span>
                      </button>
                      {activeTaskId && activeWorkspaceId === labWsId && (
                        <button
                          type="button"
                          onClick={() => void handleExtractLab({ taskId: activeTaskId })}
                          className="mt-0.5 flex w-full items-center justify-between rounded-lg border-t border-[var(--border-subtle)] px-2.5 py-2 text-left text-[var(--accent)] hover:bg-[var(--bg-hover)]"
                        >
                          <span>仅从当前正在看的对话提炼</span>
                          <span className="text-[10px]">当前对话</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  disabled={!labWsId}
                  onClick={startCreateEntry}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-hover)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--accent)] disabled:opacity-40"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>手动新建</span>
                </button>

                {/* On-Demand Export Popover */}
                <div className="relative">
                  <button
                    type="button"
                    disabled={!notebook || notebook.entries.length === 0 || exportingLab}
                    onClick={() => {
                      setExportMenuOpen((v) => !v);
                      setExtractMenuOpen(false);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/12 px-2.5 py-1.5 text-xs font-medium text-emerald-300 transition hover:bg-emerald-500/20 disabled:opacity-40"
                  >
                    {exportingLab ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Download className="h-3.5 w-3.5" />
                    )}
                    <span>一键导出</span>
                  </button>

                  {exportMenuOpen && notebook && (
                    <div className="absolute right-0 top-full z-40 mt-1.5 w-72 space-y-2.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-3 text-xs shadow-2xl">
                      <div className="font-semibold text-[var(--text-primary)]">按需导出科研汇报文档</div>
                      <input
                        value={exportTitle}
                        onChange={(e) => setExportTitle(e.target.value)}
                        placeholder={`自定义汇报标题（默认：${notebook.workspaceName} 科研实验记录本）`}
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 text-[11px] outline-none focus:border-[var(--accent)]"
                      />
                      {notebook.sectionOrder.length > 1 && (
                        <select
                          value={exportSectionFilter}
                          onChange={(e) => setExportSectionFilter(e.target.value)}
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 text-[11px] outline-none"
                        >
                          <option value="" className="bg-[#141923] text-slate-100">
                            全部专题（共 {notebook.entries.length} 条）
                          </option>
                          {notebook.sectionOrder.map((sec) => (
                            <option key={sec} value={sec} className="bg-[#141923] text-slate-100">
                              仅导出专题：{sec}
                            </option>
                          ))}
                        </select>
                      )}
                      <div className="space-y-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            void handleExportLab(
                              'html',
                              selectedEntryIds.length > 0
                                ? 'selected'
                                : exportSectionFilter
                                  ? 'section'
                                  : 'all',
                            )
                          }
                          className="flex w-full items-center justify-between rounded-lg bg-emerald-600 px-3 py-2 text-left font-medium text-white hover:bg-emerald-500"
                        >
                          <span>导出汇报 HTML（含内嵌图片 · 可打印 PDF）</span>
                          <FileCode2 className="h-3.5 w-3.5 shrink-0" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void handleExportLab(
                              'markdown',
                              selectedEntryIds.length > 0
                                ? 'selected'
                                : exportSectionFilter
                                  ? 'section'
                                  : 'all',
                            )
                          }
                          className="flex w-full items-center justify-between rounded-lg border border-[var(--border-strong)] bg-[var(--bg-hover)] px-3 py-2 text-left font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                        >
                          <span>导出纯 Markdown (.md)</span>
                          <FileText className="h-3.5 w-3.5 shrink-0" />
                        </button>
                      </div>
                      {selectedEntryIds.length > 0 && (
                        <div className="text-[10.5px] text-amber-300">
                          当前已勾选 {selectedEntryIds.length} 条记录，将仅导出勾选内容。
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
            )}

            {/* Batch Multi-Select Action Bar */}
            {selectedEntryIds.length > 0 && (!isCompact || mobileLabPane === 'list') && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--accent)]/35 bg-[var(--accent-soft)] px-4 py-2 text-xs">
                <span className="font-medium text-[var(--text-primary)]">
                  已选中 <span className="font-mono font-bold text-[var(--accent)]">{selectedEntryIds.length}</span>{' '}
                  条实验记录
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {selectedEntryIds.length >= 2 && (
                    <button
                      type="button"
                      onClick={handleOpenMergeDialog}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90"
                    >
                      <Combine className="h-3.5 w-3.5" />
                      <span>合并为一块综合分析</span>
                    </button>
                  )}

                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setBatchMoveOpen((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-popover)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:border-[var(--accent)]"
                    >
                      <FolderInput className="h-3.5 w-3.5" />
                      <span>归入同一专题</span>
                    </button>
                    {batchMoveOpen && (
                      <div className="absolute right-0 top-full z-40 mt-1 w-60 space-y-2 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-2.5 shadow-xl">
                        <input
                          list="lab-section-suggestions"
                          value={batchMoveSection}
                          onChange={(e) => setBatchMoveSection(e.target.value)}
                          placeholder="输入或选择目标专题名"
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-[11px] outline-none focus:border-[var(--accent)]"
                        />
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setBatchMoveOpen(false)}
                            className="rounded px-2 py-1 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            disabled={!batchMoveSection.trim()}
                            onClick={() => void handleMoveEntriesToSection(selectedEntryIds, batchMoveSection)}
                            className="rounded bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-40"
                          >
                            确定移动
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleExportLab('html', 'selected')}
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] text-emerald-200 hover:bg-emerald-500/25"
                  >
                    <Download className="h-3 w-3" />
                    <span>导出所选 HTML</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleBatchDeleteEntries()}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/25"
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>批量删除</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSelectedEntryIds([])}
                    className="rounded-lg px-2 py-1 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                  >
                    取消选择
                  </button>
                </div>
              </div>
            )}

            {/* Main Split Body */}
            <div className={`flex min-h-0 flex-1 overflow-hidden ${isCompact ? 'flex-col' : 'flex-row'}`}>
              {/* Left Outline: Search + Status Filter + Custom Sections & Reorderable Entries */}
              {(!isCompact || mobileLabPane === 'list') && (
              <aside
                className={
                  isCompact
                    ? 'flex min-h-0 w-full flex-1 flex-col overflow-hidden bg-[var(--bg-sidebar)]/40'
                    : 'flex w-80 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/40'
                }
              >
                <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] p-2.5">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      value={labSearch}
                      onChange={(e) => setLabSearch(e.target.value)}
                      placeholder="搜索实验标题、专题、标签、数据..."
                      className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] py-1.5 pl-8 pr-2.5 text-[11px] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {(['all', 'verified', 'exploring', 'inconclusive', 'rejected'] as const).map((st) => (
                      <button
                        key={st}
                        type="button"
                        onClick={() => setLabStatusFilter(st)}
                        className={`rounded-md px-2 py-0.5 text-[10px] transition ${
                          labStatusFilter === st
                            ? 'bg-[var(--accent-solid)] font-medium text-white'
                            : 'bg-[var(--bg-hover)]/70 text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {st === 'all' ? '全部' : `${LAB_STATUS_META[st].emoji} ${LAB_STATUS_META[st].label}`}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2.5">
                  {loadingLab ? (
                    <div className="flex items-center justify-center py-12 text-xs text-[var(--text-muted)]">
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      加载项目实验记录本...
                    </div>
                  ) : !notebook || filteredLabEntries.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-5 text-center text-[11px] text-[var(--text-muted)]">
                      {notebook && notebook.entries.length > 0
                        ? '没有符合筛选条件的实验记录。'
                        : '该项目还没有实验记录。点击上方「AI 自动提炼记录」或「手动新建」开始记录！'}
                    </div>
                  ) : labViewMode === 'section' ? (
                    <div className="space-y-3">
                      {groupedSections.map((group, secIdx) => (
                        <div key={group.section} className="space-y-1">
                          <div className="group flex items-center justify-between gap-1 rounded-lg bg-[var(--bg-hover)]/50 px-2 py-1">
                            {renamingSection === group.section ? (
                              <div className="flex flex-1 items-center gap-1">
                                <input
                                  autoFocus
                                  value={renameSectionValue}
                                  onChange={(e) => setRenameSectionValue(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') void handleCommitRenameSection();
                                    if (e.key === 'Escape') setRenamingSection(null);
                                  }}
                                  className="min-w-0 flex-1 rounded border border-[var(--accent)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px] outline-none"
                                />
                                <button
                                  type="button"
                                  onClick={() => void handleCommitRenameSection()}
                                  className="rounded bg-[var(--accent-solid)] px-1.5 py-0.5 text-[10px] text-white"
                                >
                                  好
                                </button>
                              </div>
                            ) : (
                              <>
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <Layers className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                                  <span className="truncate text-[11px] font-semibold text-[var(--text-primary)]">
                                    {group.section}
                                  </span>
                                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                    ({group.entries.length})
                                  </span>
                                </div>
                                <div className="flex items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                                  <button
                                    type="button"
                                    disabled={secIdx === 0}
                                    onClick={() => void handleMoveSection(group.section, -1)}
                                    title="专题上移"
                                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] disabled:opacity-30"
                                  >
                                    <ChevronUp className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={secIdx === groupedSections.length - 1}
                                    onClick={() => void handleMoveSection(group.section, 1)}
                                    title="专题下移"
                                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] disabled:opacity-30"
                                  >
                                    <ChevronDown className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setRenamingSection(group.section);
                                      setRenameSectionValue(group.section);
                                    }}
                                    title="重命名专题"
                                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
                                  >
                                    <Pencil className="h-3 w-3" />
                                  </button>
                                </div>
                              </>
                            )}
                          </div>

                          <div className="space-y-1 pl-1">
                            {group.entries.map((entry, idx) => {
                              const isActive = !isCreatingEntry && entry.id === activeEntryId;
                              const isChecked = selectedEntryIds.includes(entry.id);
                              const st = LAB_STATUS_META[entry.status];
                              return (
                                <div
                                  key={entry.id}
                                  onClick={() => {
                                    setActiveEntryId(entry.id);
                                    setIsCreatingEntry(false);
                                    setEditingEntry(false);
                                    setConfirmDeleteEntryId(null);
                                    if (isCompact) setMobileLabPane('detail');
                                  }}
                                  onContextMenu={(e) => {
                                    e.preventDefault();
                                    setEntryCtxMenu({ x: e.clientX, y: e.clientY, entry });
                                  }}
                                  className={`group flex cursor-pointer items-start gap-2 rounded-xl border px-2 py-2 transition ${
                                    isActive
                                      ? 'border-[var(--accent)]/60 bg-[var(--accent-soft)]'
                                      : 'border-transparent hover:bg-[var(--bg-hover)]'
                                  }`}
                                >
                                  <input
                                    type="checkbox"
                                    checked={isChecked}
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={() => toggleSelectEntry(entry.id)}
                                    className="mt-1 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                                  />
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1">
                                      <span className="text-[11px]" title={st.label}>
                                        {st.emoji}
                                      </span>
                                      <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                                        {entry.title}
                                      </span>
                                    </div>
                                    <div className="mt-0.5 flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
                                      <span className="font-mono">{entry.date}</span>
                                      {entry.figures.length > 0 && (
                                        <span className="inline-flex items-center gap-0.5">
                                          <ImageIcon className="h-2.5 w-2.5" />
                                          {entry.figures.length}
                                        </span>
                                      )}
                                      {entry.tags.slice(0, 2).map((t) => (
                                        <span key={t} className="truncate rounded bg-[var(--bg-active)] px-1">
                                          #{t}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                                    <button
                                      type="button"
                                      disabled={idx === 0}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleMoveEntry(entry, -1);
                                      }}
                                      title="上移"
                                      className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] disabled:opacity-25"
                                    >
                                      <ArrowUp className="h-3 w-3" />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={idx === group.entries.length - 1}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleMoveEntry(entry, 1);
                                      }}
                                      title="下移"
                                      className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] disabled:opacity-25"
                                    >
                                      <ArrowDown className="h-3 w-3" />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    /* Timeline View */
                    <div className="space-y-1">
                      {[...filteredLabEntries]
                        .sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt.localeCompare(a.updatedAt))
                        .map((entry) => {
                          const isActive = !isCreatingEntry && entry.id === activeEntryId;
                          const isChecked = selectedEntryIds.includes(entry.id);
                          const st = LAB_STATUS_META[entry.status];
                          return (
                            <div
                              key={entry.id}
                              onClick={() => {
                                setActiveEntryId(entry.id);
                                setIsCreatingEntry(false);
                                setEditingEntry(false);
                                setConfirmDeleteEntryId(null);
                                if (isCompact) setMobileLabPane('detail');
                              }}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                setEntryCtxMenu({ x: e.clientX, y: e.clientY, entry });
                              }}
                              className={`flex cursor-pointer items-start gap-2 rounded-xl border px-2.5 py-2 transition ${
                                isActive
                                  ? 'border-[var(--accent)]/60 bg-[var(--accent-soft)]'
                                  : 'border-transparent hover:bg-[var(--bg-hover)]'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onClick={(e) => e.stopPropagation()}
                                onChange={() => toggleSelectEntry(entry.id)}
                                className="mt-1 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1">
                                  <span className="text-[11px]">{st.emoji}</span>
                                  <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                                    {entry.title}
                                  </span>
                                </div>
                                <div className="mt-0.5 flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
                                  <span className="font-mono">{entry.date}</span>
                                  <span className="truncate rounded bg-[var(--bg-hover)] px-1.5 py-0.2">
                                    {entry.section}
                                  </span>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                    </div>
                  )}
                </div>
              </aside>
              )}

              {/* Right Pane: Entry Reader or Split Markdown Editor */}
              {(!isCompact || mobileLabPane === 'detail') && (
              <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]/35">
                {editingEntry ? (
                  /* ---- EDIT / CREATE MODE ---- */
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    <div className="shrink-0 space-y-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/30 px-3 py-2.5 sm:px-4 sm:py-3">
                      <div className="flex flex-wrap items-center gap-2">
                        {isCompact && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingEntry(false);
                              setIsCreatingEntry(false);
                              setMobileLabPane('list');
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                          >
                            <ChevronLeft className="h-3.5 w-3.5" />
                            <span>目录</span>
                          </button>
                        )}
                        <input
                          value={draftTitle}
                          onChange={(e) => setDraftTitle(e.target.value)}
                          placeholder="输入实验记录标题，例如：发射率 0.1~1.0 隐藏火焰信号占比敏感性扫描"
                          className="min-w-[180px] flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 text-sm font-medium outline-none focus:border-[var(--accent)]"
                        />
                        <button
                          type="button"
                          disabled={savingEntry}
                          onClick={() => void handleSaveEntry()}
                          className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                        >
                          {savingEntry ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Check className="h-3.5 w-3.5" />
                          )}
                          <span>保存排版</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingEntry(false);
                            setIsCreatingEntry(false);
                          }}
                          className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                        >
                          取消
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        <label className="flex items-center gap-1 text-[var(--text-muted)]">
                          <span>专题</span>
                          <input
                            list="lab-section-suggestions"
                            value={draftSection}
                            onChange={(e) => setDraftSection(e.target.value)}
                            placeholder="自定义专题名"
                            className="w-36 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                          />
                        </label>
                        <label className="flex items-center gap-1 text-[var(--text-muted)]">
                          <span>日期</span>
                          <input
                            type="date"
                            value={draftDate}
                            onChange={(e) => setDraftDate(e.target.value)}
                            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                          />
                        </label>
                        <label className="flex items-center gap-1 text-[var(--text-muted)]">
                          <span>结论状态</span>
                          <select
                            value={draftStatus}
                            onChange={(e) => setDraftStatus(e.target.value as LabEntryStatus)}
                            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none"
                          >
                            {(Object.keys(LAB_STATUS_META) as LabEntryStatus[]).map((k) => (
                              <option key={k} value={k} className="bg-[#141923] text-slate-100">
                                {LAB_STATUS_META[k].emoji} {LAB_STATUS_META[k].label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <input
                          value={draftTagsText}
                          onChange={(e) => setDraftTagsText(e.target.value)}
                          placeholder="标签（逗号分隔，如：发射率, 蒙特卡洛）"
                          className="min-w-[160px] flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                      </div>

                      {/* Formatting Toolbar */}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
                        <div className="relative flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleOpenImagePicker()}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-hover)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:border-[var(--accent)]"
                          >
                            <ImageIcon className="h-3 w-3 text-sky-400" />
                            <span>插入项目图表</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              insertTextAtCursor(
                                '\n| 工况 / 参数 | 指标 1 | 指标 2 | 误差 / 备注 |\n| --- | --- | --- | --- |\n|  |  |  |  |\n',
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <Table2 className="h-3 w-3" />
                            <span>对比表</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => insertTextAtCursor('\n$$\nF_H = A_H^\\top W A_H\n$$\n')}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 font-mono text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <span>Σ 公式块</span>
                          </button>

                          {imagePickerOpen && (
                            <div className="absolute left-0 top-full z-40 mt-1.5 max-h-72 w-96 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-2.5 shadow-2xl">
                              <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
                                <span>选择项目目录内的图表（自动引用虚拟路径）</span>
                                <button
                                  type="button"
                                  onClick={() => setImagePickerOpen(false)}
                                  className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                              {loadingImages ? (
                                <div className="flex items-center justify-center py-6 text-[11px] text-[var(--text-muted)]">
                                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                                  扫描工作区图片中...
                                </div>
                              ) : workspaceImages.length === 0 ? (
                                <div className="py-5 text-center text-[11px] text-[var(--text-muted)]">
                                  未在项目目录中扫描到 PNG / JPG / SVG 图表文件
                                </div>
                              ) : (
                                <div className="grid grid-cols-2 gap-2">
                                  {workspaceImages.map((img) => {
                                    const imgSrc = `${daemonBaseUrl}/api/workspaces/${encodeURIComponent(labWsId)}/file-raw?path=${encodeURIComponent(img.virtualPath)}`;
                                    return (
                                      <button
                                        key={img.virtualPath}
                                        type="button"
                                        onClick={() => handleInsertWorkspaceImage(img.virtualPath, img.name)}
                                        className="flex flex-col overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-left transition hover:border-[var(--accent)]"
                                      >
                                        <div className="flex h-20 w-full items-center justify-center overflow-hidden bg-black/25">
                                          <img
                                            src={imgSrc}
                                            alt={img.name}
                                            loading="lazy"
                                            className="max-h-full max-w-full object-contain"
                                          />
                                        </div>
                                        <div className="truncate px-1.5 py-1 font-mono text-[10px] text-[var(--text-secondary)]">
                                          {img.virtualPath.replace(/^\/workspace\//, '')}
                                        </div>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}
                        </div>

                        <div className="flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[10.5px]">
                          {(
                            [
                              ['edit', '仅编辑'],
                              ['split', '分屏预览'],
                              ['preview', '纯预览'],
                            ] as const
                          ).map(([mode, label]) => (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => setEditPreviewMode(mode)}
                              className={`rounded px-2 py-0.5 transition ${
                                editPreviewMode === mode
                                  ? 'bg-[var(--bg-active)] font-medium text-[var(--text-primary)]'
                                  : 'text-[var(--text-muted)]'
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>

                    {/* Editor & Live Preview Panes */}
                    <div className="flex min-h-0 flex-1 overflow-hidden">
                      {editPreviewMode !== 'preview' && (
                        <textarea
                          ref={bodyTextareaRef}
                          value={draftBodyMd}
                          onChange={(e) => setDraftBodyMd(e.target.value)}
                          placeholder="支持标准 Markdown、表格、LaTeX 公式 ($...$ / $$...$$)、以及 ![图注](/workspace/path/to/fig.png)"
                          className={`min-h-0 flex-1 resize-none bg-[var(--bg-input)]/70 p-4 font-mono text-xs leading-relaxed text-[var(--text-primary)] outline-none ${
                            editPreviewMode === 'split' ? 'border-r border-[var(--border-subtle)]' : ''
                          }`}
                        />
                      )}
                      {editPreviewMode !== 'edit' && (
                        <div className="min-h-0 flex-1 overflow-y-auto p-5">
                          <RichMarkdown content={draftBodyMd || '（暂无内容）'} workspaceId={labWsId} />
                        </div>
                      )}
                    </div>
                  </div>
                ) : activeEntry ? (
                  /* ---- READING MODE ---- */
                  <>
                    <div
                      className={`flex shrink-0 flex-wrap items-start justify-between gap-2 border-b border-[var(--border-subtle)] ${
                        isCompact ? 'items-center px-3 py-2' : 'gap-3 px-5 py-3.5'
                      }`}
                    >
                      {isCompact ? (
                        <button
                          type="button"
                          onClick={() => setMobileLabPane('list')}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)]"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" />
                          <span>实验目录</span>
                        </button>
                      ) : (
                        <div className="min-w-0 space-y-1.5">
                          <h3 className="text-base font-semibold text-[var(--text-primary)]">{activeEntry.title}</h3>
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                            <span
                              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${LAB_STATUS_META[activeEntry.status].badgeClass}`}
                            >
                              {LAB_STATUS_META[activeEntry.status].emoji}{' '}
                              {LAB_STATUS_META[activeEntry.status].label}
                            </span>
                            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                              <Layers className="h-3 w-3 text-[var(--accent)]" />
                              {activeEntry.section}
                            </span>
                            <span className="font-mono text-[11px] text-[var(--text-muted)]">{activeEntry.date}</span>
                            {activeEntry.tags.map((t) => (
                              <span
                                key={t}
                                className="rounded-md bg-[var(--bg-active)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                              >
                                #{t}
                              </span>
                            ))}
                            {activeEntry.sourceTaskId && onJumpToTask && (
                              <button
                                type="button"
                                onClick={() => {
                                  onJumpToTask(labWsId, activeEntry.sourceTaskId!);
                                  onClose();
                                }}
                                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--accent)] hover:bg-[var(--bg-hover)]"
                                title="跳回产生这条实验记录的原对话"
                              >
                                <ExternalLink className="h-3 w-3" />
                                <span>{activeEntry.sourceTaskTitle || '查看源对话'}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      <div className="relative flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => startEditEntry(activeEntry)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-hover)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                        >
                          <Pencil className="h-3 w-3" />
                          <span>编辑排版</span>
                        </button>

                        <button
                          type="button"
                          disabled={polishingEntryId === activeEntry.id}
                          onClick={() => setPolishPromptOpen((v) => !v)}
                          className="inline-flex items-center gap-1 rounded-lg border border-violet-500/40 bg-violet-500/12 px-2.5 py-1.5 text-[11px] font-medium text-violet-200 hover:bg-violet-500/22 disabled:opacity-50"
                        >
                          {polishingEntryId === activeEntry.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Wand2 className="h-3 w-3" />
                          )}
                          <span>{polishingEntryId === activeEntry.id ? '精排中...' : 'AI 精排'}</span>
                        </button>

                        {polishPromptOpen && (
                          <div className="absolute right-0 top-full z-40 mt-1.5 w-72 space-y-2 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-3 text-xs shadow-2xl">
                            <div className="font-medium text-[var(--text-primary)]">
                              用 {selectedModelOpt.shortLabel} 精排当前记录
                            </div>
                            <input
                              value={polishInstruction}
                              onChange={(e) => setPolishInstruction(e.target.value)}
                              placeholder="可选要求，如：把参数整理成对比表、适合组会展示"
                              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5 text-[11px] outline-none focus:border-[var(--accent)]"
                            />
                            <div className="flex justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => setPolishPromptOpen(false)}
                                className="rounded-lg px-2.5 py-1 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                onClick={() => void handlePolishEntry(activeEntry.id, polishInstruction)}
                                className="rounded-lg bg-violet-600 px-3 py-1 text-[11px] font-medium text-white hover:bg-violet-500"
                              >
                                开始精排
                              </button>
                            </div>
                          </div>
                        )}

                        <button
                          type="button"
                          onClick={() => void handleExportLab('html', 'single')}
                          title="仅导出当前这一条为单文件 HTML 汇报"
                          className="rounded-lg border border-[var(--border-subtle)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <Download className="h-3.5 w-3.5" />
                        </button>

                        {confirmDeleteEntryId === activeEntry.id ? (
                          <button
                            type="button"
                            onClick={() => void handleDeleteEntry(activeEntry.id)}
                            className="rounded-lg border border-rose-500/50 bg-rose-500/20 px-2.5 py-1.5 text-[11px] font-medium text-rose-200 hover:bg-rose-500/30"
                          >
                            确认删除
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteEntryId(activeEntry.id)}
                            title="删除此实验记录"
                            className="rounded-lg border border-[var(--border-subtle)] p-1.5 text-[var(--text-muted)] hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className={`min-h-0 flex-1 overflow-y-auto overscroll-contain ${isCompact ? 'p-3.5' : 'p-6'}`}>
                      <div className="mx-auto max-w-3xl space-y-4 sm:space-y-5">
                        {isCompact && (
                          <div className="space-y-2 px-0.5">
                            <h3 className="text-base font-semibold leading-snug text-[var(--text-primary)]">
                              {activeEntry.title}
                            </h3>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                              <span
                                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${LAB_STATUS_META[activeEntry.status].badgeClass}`}
                              >
                                {LAB_STATUS_META[activeEntry.status].emoji}{' '}
                                {LAB_STATUS_META[activeEntry.status].label}
                              </span>
                              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                                <Layers className="h-3 w-3 text-[var(--accent)]" />
                                {activeEntry.section}
                              </span>
                              <span className="font-mono text-[11px] text-[var(--text-muted)]">{activeEntry.date}</span>
                              {activeEntry.tags.map((t) => (
                                <span
                                  key={t}
                                  className="rounded-md bg-[var(--bg-active)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                                >
                                  #{t}
                                </span>
                              ))}
                              {activeEntry.sourceTaskId && onJumpToTask && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    onJumpToTask(labWsId, activeEntry.sourceTaskId!);
                                    onClose();
                                  }}
                                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--accent)] hover:bg-[var(--bg-hover)]"
                                >
                                  <ExternalLink className="h-3 w-3" />
                                  <span>{activeEntry.sourceTaskTitle || '查看源对话'}</span>
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                        <div
                          className={`rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-popover)]/60 ${
                            isCompact ? 'p-4' : 'p-6'
                          }`}
                        >
                          <RichMarkdown content={activeEntry.bodyMd} workspaceId={labWsId} />
                        </div>

                        {/* Extra attached figures that weren't already embedded inline in bodyMd */}
                        {(() => {
                          const extraFigs = activeEntry.figures.filter((f) => !activeEntry.bodyMd.includes(f));
                          if (extraFigs.length === 0) return null;
                          return (
                            <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-popover)]/50 p-4">
                              <div className="text-xs font-semibold text-[var(--text-secondary)]">关联实验图表</div>
                              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                {extraFigs.map((fig) => {
                                  const figUrl = `${daemonBaseUrl}/api/workspaces/${encodeURIComponent(labWsId)}/file-raw?path=${encodeURIComponent(fig)}`;
                                  return (
                                    <figure
                                      key={fig}
                                      className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2"
                                    >
                                      <img
                                        src={figUrl}
                                        alt={fig}
                                        onClick={() => setLightboxFigure({ src: figUrl, alt: fig })}
                                        title="点击放大查看高清原图（支持滚轮缩放与拖拽）"
                                        className="max-h-64 w-full cursor-zoom-in rounded-lg object-contain transition hover:opacity-90"
                                      />
                                      <figcaption className="mt-1.5 truncate text-center font-mono text-[10px] text-[var(--text-muted)]">
                                        {fig}
                                      </figcaption>
                                    </figure>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })()}
                        {lightboxFigure && (
                          <ImageLightbox
                            src={lightboxFigure.src}
                            alt={lightboxFigure.alt}
                            onClose={() => setLightboxFigure(null)}
                          />
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  /* ---- EMPTY STATE ---- */
                  <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
                    <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-hover)] text-emerald-400">
                      <FlaskConical className="h-6 w-6" />
                    </div>
                    <div className="max-w-md space-y-1.5">
                      <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                        {activeWorkspace?.name || '当前项目'} 的科研实验记录本
                      </h3>
                      <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                        记录跟着项目走（自动同步到项目根目录{' '}
                        <code className="rounded bg-[var(--bg-hover)] px-1 py-0.5 font-mono text-[11px]">
                          lab-notebook.md
                        </code>
                        ）。支持 AI 一键提炼实验参数/数据表/公式、把同类分析归入同一专题或合并排版、随时删改顺序，需要汇报时再一键导出带内嵌图表的 HTML / PDF。
                      </p>
                    </div>
                    <div className="mt-1 flex items-center gap-2">
                      <button
                        type="button"
                        disabled={!labWsId || extractingLab}
                        onClick={() => void handleExtractLab({ days: 3 })}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-4 py-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                      >
                        {extractingLab ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5" />
                        )}
                        <span>AI 提炼近 3 天实验记录</span>
                      </button>
                      <button
                        type="button"
                        disabled={!labWsId}
                        onClick={startCreateEntry}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-hover)] px-4 py-2 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>手动新建记录</span>
                      </button>
                    </div>
                  </div>
                )}
              </section>
              )}
            </div>
          </div>
        )}

        {/* Section Datalist for Comboboxes */}
        <datalist id="lab-section-suggestions">
          {(notebook?.sectionOrder ?? []).map((sec) => (
            <option key={sec} value={sec} />
          ))}
        </datalist>

        {/* Right-Click Context Menu for Lab Entry */}
        {entryCtxMenu && (
          <div
            style={{ left: Math.min(entryCtxMenu.x, window.innerWidth - 200), top: Math.min(entryCtxMenu.y, window.innerHeight - 240) }}
            className="fixed z-[70] w-48 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-1 text-xs shadow-2xl"
          >
            <button
              type="button"
              onClick={() => {
                startEditEntry(entryCtxMenu.entry);
                setEntryCtxMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
            >
              <Pencil className="h-3.5 w-3.5" />
              <span>编辑内容与排版</span>
            </button>
            <button
              type="button"
              onClick={() => {
                void handlePolishEntry(entryCtxMenu.entry.id);
                setEntryCtxMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
            >
              <Wand2 className="h-3.5 w-3.5 text-violet-400" />
              <span>AI 一键精排</span>
            </button>
            <button
              type="button"
              onClick={() => {
                void handleMoveEntry(entryCtxMenu.entry, -1);
                setEntryCtxMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
            >
              <ArrowUp className="h-3.5 w-3.5" />
              <span>在当前专题内上移</span>
            </button>
            <button
              type="button"
              onClick={() => {
                void handleMoveEntry(entryCtxMenu.entry, 1);
                setEntryCtxMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              <span>在当前专题内下移</span>
            </button>
            <button
              type="button"
              onClick={() => {
                void handleDeleteEntry(entryCtxMenu.entry.id);
                setEntryCtxMenu(null);
              }}
              className="mt-0.5 flex w-full items-center gap-2 rounded-lg border-t border-[var(--border-subtle)] px-2.5 py-1.5 text-left text-rose-300 hover:bg-rose-500/15"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>删除此记录</span>
            </button>
          </div>
        )}

        {/* Merge Selected Entries Dialog */}
        {mergeDialogOpen && (
          <div className="fixed inset-0 z-[65] flex items-center justify-center bg-black/55 p-4">
            <div className="w-full max-w-md space-y-3 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-4 shadow-2xl">
              <div className="flex items-center justify-between">
                <h4 className="flex items-center gap-1.5 text-sm font-semibold">
                  <Combine className="h-4 w-4 text-[var(--accent)]" />
                  <span>合并 {selectedEntryIds.length} 条实验记录</span>
                </h4>
                <button
                  type="button"
                  onClick={() => setMergeDialogOpen(false)}
                  className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                合并后所有正文、表格、公式与关联图表会整合进同一张分析卡片（随后还可以点击「AI 精排」把多组结果融合成统一对比表）。
              </p>
              <label className="block space-y-1 text-xs">
                <span className="text-[var(--text-secondary)]">合并后的标题</span>
                <input
                  value={mergeTitle}
                  onChange={(e) => setMergeTitle(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
                />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="text-[var(--text-secondary)]">归属专题</span>
                <input
                  list="lab-section-suggestions"
                  value={mergeSection}
                  onChange={(e) => setMergeSection(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-1.5 text-xs outline-none focus:border-[var(--accent)]"
                />
              </label>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setMergeDialogOpen(false)}
                  className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={merging}
                  onClick={() => void handleConfirmMerge()}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
                >
                  {merging && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>确认合并</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
