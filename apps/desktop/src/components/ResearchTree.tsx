import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Edit3,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Map as MapIcon,
  Maximize2,
  MessageSquare,
  Minus,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  ContextPack,
  ResearchGraph,
  ResearchNode,
  ResearchNodeStatus,
  ResearchOrganizeMode,
  ResearchStage,
  TaskState,
} from '@theteam/shared';
import { daemonApi } from '../lib/api';
import {
  computeContextScope,
  deriveNodeSummary,
  FLOW_CARD_H,
  FLOW_CARD_W,
  layoutResearchFlowchart,
} from '../lib/research-layout';
import { useCompactViewport } from '../lib/useCompactViewport';
import { RichMarkdown } from './RichMarkdown';

export const RESEARCH_STATUS_COLORS: Record<ResearchNodeStatus, string> = {
  exploring: '#FBBF24',
  active: '#38BDF8',
  verified: '#34D399',
  rejected: '#6B7280',
};

const RESEARCH_STATUS_BG: Record<ResearchNodeStatus, string> = {
  exploring: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
  active: 'border-sky-400/40 bg-sky-400/15 text-sky-300',
  verified: 'border-emerald-400/35 bg-emerald-400/12 text-emerald-300',
  rejected: 'border-zinc-500/35 bg-zinc-500/12 text-zinc-400',
};

export interface ResearchSidebarTreeProps {
  graph: ResearchGraph;
  tasks?: TaskState[];
  activeNodeId?: string | null;
  onOpenNode: (node: ResearchNode) => void;
  onOpenCanvas: () => void;
  onCreateNode: (stageId?: string) => void;
  onEditNode?: (node: ResearchNode) => void;
  onNodeMenu?: (node: ResearchNode, event: React.MouseEvent) => void;
  onDisableResearch?: () => void;
  onOpenOrganize?: (mode?: ResearchOrganizeMode) => void;
}

export interface ResearchBreadcrumbProps {
  graph?: ResearchGraph | null;
  contextPack?: ContextPack | null;
  node?: ResearchNode | null;
  onOpenCanvas?: () => void;
  onFork?: () => void;
  onVerify?: () => void;
  onReject?: () => void;
  onRevive?: () => void;
  onEdit?: () => void;
}

export interface ResearchCanvasProps {
  graph: ResearchGraph;
  onClose: () => void;
  onOpenNode: (node: ResearchNode) => void;
  onNodeMenu?: (node: ResearchNode, event: React.MouseEvent) => void;
  onDisableResearch?: () => void;
  onCreateNode?: (stageId?: string) => void;
  onEditNode?: (node: ResearchNode) => void;
  onForkNode?: (node: ResearchNode) => void;
  onSetNodeStatus?: (node: ResearchNode, status: ResearchNodeStatus) => void;
  onRejectNode?: (node: ResearchNode) => void;
  onPublishNode?: (node: ResearchNode) => void;
  onOpenOrganize?: (mode?: ResearchOrganizeMode) => void;
  onGraphChanged?: () => Promise<void> | void;
}

export interface ResearchNodeMenuProps {
  graph: ResearchGraph;
  node: ResearchNode;
  x: number;
  y: number;
  onClose: () => void;
  onOpen: () => void;
  onEdit?: () => void;
  onFork?: () => void;
  onMerge?: (targetId: string) => void;
  onSetStatus?: (status: ResearchNodeStatus) => void;
  onReject?: () => void;
  onPublish?: () => void;
  onDelete?: () => void;
}

function byCreated(a: ResearchNode, b: ResearchNode) {
  return a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? -1 : 1) : a.id.localeCompare(b.id);
}

function statusLabel(status: ResearchNodeStatus) {
  return { exploring: '探索中', active: '主推进', verified: '已验证', rejected: '已淘汰' }[status];
}

function NodeDot({ status, pulse }: { status: ResearchNodeStatus; pulse?: boolean }) {
  return (
    <span className="relative inline-flex h-2.5 w-2.5 shrink-0 items-center justify-center">
      {pulse && (
        <span
          className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-55"
          style={{ background: RESEARCH_STATUS_COLORS[status] }}
        />
      )}
      <span
        className="relative inline-block h-2 w-2 rounded-full"
        style={{ background: RESEARCH_STATUS_COLORS[status] }}
      />
    </span>
  );
}

function buildTree(graph: ResearchGraph, stageId?: string) {
  const nodes = graph.nodes.filter((n) => (stageId ? n.stageId === stageId : !n.stageId)).sort(byCreated);
  const ids = new Set(nodes.map((n) => n.id));
  const children = new Map<string, ResearchNode[]>();
  for (const node of nodes) children.set(node.id, []);
  for (const edge of graph.edges) {
    if (!ids.has(edge.fromId) || !ids.has(edge.toId)) continue;
    children.get(edge.fromId)?.push(graph.nodes.find((n) => n.id === edge.toId)!);
  }
  for (const list of children.values()) list.sort(byCreated);
  const roots = nodes.filter(
    (node) =>
      !graph.edges.some(
        (edge) =>
          edge.toId === node.id &&
          ids.has(edge.fromId) &&
          graph.nodes.find((n) => n.id === edge.fromId)?.status !== 'rejected',
      ),
  );
  const rows: Array<{ node: ResearchNode; depth: number; mergeParents: number; compressed: number }> = [];
  const seen = new Set<string>();
  const walk = (node: ResearchNode, depth: number) => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    rows.push({
      node,
      depth: Math.min(depth, 4),
      compressed: Math.max(0, depth - 4),
      mergeParents: graph.edges.filter((edge) => edge.toId === node.id).length,
    });
    for (const child of children.get(node.id) ?? []) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  for (const node of nodes) walk(node, 0);
  return rows;
}

const Rail = ({ depth, last }: { depth: number; last?: boolean }) => (
  <span className="relative mr-1 inline-flex h-5 w-4 shrink-0 items-center" aria-hidden="true">
    {depth > 0 && <span className="absolute left-1 top-0 h-1/2 w-px bg-[var(--border-strong)]" />}
    {depth > 0 && <span className="absolute left-1 top-1/2 h-px w-2.5 bg-[var(--border-strong)]" />}
    {!last && <span className="absolute left-1 top-1/2 h-1/2 w-px bg-[var(--border-strong)]" />}
  </span>
);

export const ResearchSidebarTree: React.FC<ResearchSidebarTreeProps> = ({
  graph,
  tasks = [],
  activeNodeId = null,
  onOpenNode,
  onOpenCanvas,
  onCreateNode,
  onNodeMenu,
  onDisableResearch,
  onOpenOrganize,
}) => {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [showRejected, setShowRejected] = useState<Record<string, boolean>>({});
  const bound = useMemo(() => new Set(tasks.filter((task) => task.nodeId).map((task) => task.nodeId!)), [tasks]);
  const groups = useMemo(
    () => [...graph.stages].sort((a, b) => a.orderIndex - b.orderIndex || a.id.localeCompare(b.id)),
    [graph.stages],
  );
  const unassigned = graph.nodes.filter((node) => !node.stageId);

  const renderGroup = (stage: ResearchStage | undefined, title: string) => {
    const stageId = stage?.id;
    const groupNodes = graph.nodes.filter((node) => (stageId ? node.stageId === stageId : !node.stageId));
    if (!stageId && !groupNodes.length) return null;
    const active = groupNodes.filter((node) => node.status !== 'rejected');
    const verifiedCount = active.filter((n) => n.status === 'verified').length;
    const rejected = groupNodes.filter((node) => node.status === 'rejected').sort(byCreated);
    const rows = buildTree({ ...graph, nodes: active }, stageId);
    const key = stageId ?? 'unassigned';
    return (
      <section key={key} className="mb-2">
        <div className="group flex items-center gap-1 rounded-md px-1 py-1 text-[10px] font-semibold tracking-wide text-[var(--text-muted)] hover:bg-[var(--bg-hover)]">
          <button
            type="button"
            onClick={() => setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))}
            className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-left"
          >
            <span className="text-[9px]">{collapsed[key] ? '▸' : '▾'}</span>
            {stage?.color && (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: stage.color }} />
            )}
            <span className="truncate text-[var(--text-secondary)]">{title}</span>
            {active.length > 0 && (
              <span className="ml-auto shrink-0 font-mono text-[9px] font-normal text-[var(--text-muted)]">
                {verifiedCount}/{active.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => onCreateNode(stageId)}
            title="在此阶段新建节点"
            className={`rounded p-0.5 transition hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] ${
              groupNodes.length === 0 ? 'opacity-65 group-hover:opacity-100' : 'opacity-0 group-hover:opacity-100'
            }`}
          >
            <Plus className="h-3 w-3" />
          </button>
        </div>
        {!collapsed[key] && (
          <div className="space-y-0.5">
            {rows.length === 0 && rejected.length === 0 && (
              <button
                type="button"
                onClick={() => onCreateNode(stageId)}
                className="w-full rounded-md px-2 py-1 text-left text-[10px] text-[var(--text-muted)] opacity-75 transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                + 新建节点
              </button>
            )}
            {rows.map(({ node, depth, compressed, mergeParents }) => {
              const tip = deriveNodeSummary(node);
              return (
                <button
                  key={node.id}
                  type="button"
                  title={tip ? `${node.title}\n${tip}` : node.title}
                  onClick={() => onOpenNode(node)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    onNodeMenu?.(node, event);
                  }}
                  className={`group/node flex w-full items-center rounded-lg py-1 pr-1.5 text-left text-xs transition ${
                    activeNodeId === node.id
                      ? 'prism-nav-active font-medium text-[var(--text-primary)]'
                      : `hover:bg-[var(--bg-hover)] ${bound.has(node.id) ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'}`
                  }`}
                  style={{ paddingLeft: `${4 + depth * 12}px` }}
                >
                  <Rail depth={depth} />
                  <NodeDot status={node.status} pulse={node.status === 'active'} />
                  <span
                    className={`ml-1.5 min-w-0 flex-1 truncate ${!bound.has(node.id) ? 'opacity-85' : ''}`}
                  >
                    {node.title}
                  </span>
                  {compressed > 0 && (
                    <span className="mr-1 text-[10px] text-[var(--text-muted)]">+{compressed}</span>
                  )}
                  {mergeParents > 1 && (
                    <span
                      title={`${mergeParents} 个父节点`}
                      className="mr-0.5 inline-flex items-center gap-0.5 text-[10px] text-[var(--text-muted)]"
                    >
                      <GitMerge className="h-3 w-3" />
                    </span>
                  )}
                </button>
              );
            })}
            {rejected.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => setShowRejected((prev) => ({ ...prev, [key]: !prev[key] }))}
                  className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-[10px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  {showRejected[key] ? '▾' : '▸'} 避坑 / 已淘汰 ({rejected.length})
                </button>
                {showRejected[key] &&
                  rejected.map((node) => (
                    <button
                      key={node.id}
                      type="button"
                      title={deriveNodeSummary(node) || node.title}
                      onClick={() => onOpenNode(node)}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        onNodeMenu?.(node, event);
                      }}
                      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition ${
                        activeNodeId === node.id
                          ? 'prism-nav-active text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <NodeDot status="rejected" />
                      <span className="truncate italic line-through">{node.title}</span>
                    </button>
                  ))}
              </>
            )}
          </div>
        )}
      </section>
    );
  };

  return (
    <div className="flex w-full flex-col py-1">
      <div className="mb-1.5 flex items-center justify-between gap-1 px-1">
        <span className="truncate text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          研究脉络
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          {onOpenOrganize && (
            <button
              type="button"
              onClick={() => onOpenOrganize(graph.nodes.length > 0 ? 'simplify' : 'auto')}
              title="AI 自动分阶段、梳理脉络与提炼摘要"
              className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-[#C4A6EC] transition hover:bg-[#9B72CB]/15"
            >
              <Sparkles className="h-3 w-3" />
              AI梳理
            </button>
          )}
          <button
            type="button"
            onClick={onOpenCanvas}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <MapIcon className="h-3 w-3 text-[var(--accent)]" />
            脉络图
          </button>
          {onDisableResearch && (
            <button
              type="button"
              onClick={onDisableResearch}
              title="退出研究模式（已建节点和数据会保留）"
              className="rounded-md px-1 py-0.5 text-[10px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              退出
            </button>
          )}
        </div>
      </div>

      {graph.nodes.length === 0 && (
        <div className="mb-2 space-y-1.5 rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 p-2.5 text-[10px] leading-relaxed text-[var(--text-muted)]">
          <p>自动分析项目对话与文档，动态划分阶段并生成清晰脉络：</p>
          {onOpenOrganize && (
            <button
              type="button"
              onClick={() => onOpenOrganize('auto')}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#9B72CB]/40 bg-[#9B72CB]/15 px-2 py-1.5 text-[11px] font-medium text-[#D8B4FE] transition hover:bg-[#9B72CB]/25"
            >
              <Sparkles className="h-3 w-3" />
              AI 自动分阶段并建树
            </button>
          )}
        </div>
      )}

      <div className="space-y-0.5">
        {groups.map((stage) => renderGroup(stage, stage.title))}
        {unassigned.length > 0 && renderGroup(undefined, '未分阶段')}
      </div>
    </div>
  );
};

export const ResearchBreadcrumb: React.FC<ResearchBreadcrumbProps> = ({
  graph,
  contextPack,
  node,
  onOpenCanvas,
  onFork,
  onVerify,
  onReject,
  onRevive,
  onEdit,
}) => {
  const summary = contextPack?.researchSummary;
  if (!node && !summary) return null;
  const status = node?.status ?? 'exploring';
  const stageTitle =
    summary?.stageTitle ?? graph?.stages.find((stage) => stage.id === node?.stageId)?.title ?? '未分阶段';
  return (
    <div className="@container flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/80 px-4 py-2 text-xs backdrop-blur-md">
      <button
        type="button"
        onClick={onEdit}
        className="min-w-0 truncate text-left font-medium text-[var(--text-primary)] hover:text-[var(--accent)]"
        title={node?.summary || undefined}
      >
        {stageTitle} › {summary?.nodeTitle ?? node?.title}
      </button>
      <span
        className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${RESEARCH_STATUS_BG[status]}`}
      >
        {statusLabel(status)}
      </span>
      <span className="hidden shrink-0 text-[var(--text-muted)] @[580px]:inline">
        已注入 {summary?.ancestorCount ?? 0} 个祖先 · {summary?.pitfallCount ?? 0} 条避坑
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={onOpenCanvas}
          title="打开研究脉络图"
          className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <MapIcon className="h-3.5 w-3.5 text-[var(--accent)]" />
          脉络图
        </button>
        {onFork && (
          <button
            type="button"
            onClick={onFork}
            className="rounded px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            从此分叉
          </button>
        )}
        {status === 'rejected' ? (
          <button
            type="button"
            onClick={onRevive}
            className="rounded px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <RotateCcw className="mr-1 inline h-3 w-3" />
            复活
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={onVerify}
              className="rounded px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              验证
            </button>
            <button
              type="button"
              onClick={onReject}
              className="rounded px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              淘汰
            </button>
          </>
        )}
      </span>
    </div>
  );
};

export const ResearchCanvas: React.FC<ResearchCanvasProps> = ({
  graph,
  onClose,
  onOpenNode,
  onNodeMenu,
  onDisableResearch,
  onCreateNode,
  onEditNode,
  onForkNode,
  onSetNodeStatus,
  onRejectNode,
  onPublishNode,
  onOpenOrganize,
  onGraphChanged,
}) => {
  const { isCompact } = useCompactViewport();
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapseRejected, setCollapseRejected] = useState(true);
  const [expandedPitfallParents, setExpandedPitfallParents] = useState<Set<string>>(() => new Set());
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const [isPanning, setIsPanning] = useState(false);

  // Inline stage management state
  const [addingStage, setAddingStage] = useState(false);
  const [newStageTitle, setNewStageTitle] = useState('');
  const [editingStageId, setEditingStageId] = useState<string | null>(null);
  const [editingStageTitle, setEditingStageTitle] = useState('');
  const [stageBusy, setStageBusy] = useState(false);

  const layout = useMemo(
    () =>
      layoutResearchFlowchart(graph, {
        collapseRejected,
        expandedPitfallParents,
      }),
    [graph, collapseRejected, expandedPitfallParents],
  );

  const nodeMap = useMemo(() => new Map(graph.nodes.map((node) => [node.id, node])), [graph.nodes]);
  const stageMap = useMemo(() => new Map(graph.stages.map((s) => [s.id, s])), [graph.stages]);
  const selectedNode = selectedId ? nodeMap.get(selectedId) ?? null : null;

  const scope = useMemo(
    () => (selectedId && nodeMap.has(selectedId) ? computeContextScope(graph, selectedId) : null),
    [graph, selectedId, nodeMap],
  );
  const pathIds = useMemo(
    () => (scope && selectedId ? new Set([...scope.ancestorIds, selectedId]) : null),
    [scope, selectedId],
  );
  const pitfallSet = useMemo(() => new Set(scope?.pitfallIds ?? []), [scope]);

  const stats = useMemo(() => {
    let active = 0;
    let verified = 0;
    let exploring = 0;
    let rejected = 0;
    for (const n of graph.nodes) {
      if (n.status === 'active') active += 1;
      else if (n.status === 'verified') verified += 1;
      else if (n.status === 'exploring') exploring += 1;
      else if (n.status === 'rejected') rejected += 1;
    }
    return { active, verified, exploring, rejected };
  }, [graph.nodes]);

  const fitToView = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const vw = Math.max(320, vp.clientWidth - (selectedNode && !isCompact ? 380 : 24));
    const vh = Math.max(240, vp.clientHeight - 64);
    const scaleX = vw / Math.max(layout.canvasWidth, 1);
    const scaleY = vh / Math.max(layout.canvasHeight + 48, 1);
    const nextZoom = Math.max(0.55, Math.min(1.05, Math.min(scaleX, scaleY)));
    const scaledW = layout.canvasWidth * nextZoom;
    const scaledH = (layout.canvasHeight + 48) * nextZoom;
    const offsetX = scaledW < vw ? Math.round((vw - scaledW) / 2) : 14;
    const offsetY = scaledH < vh ? Math.round((vh - scaledH) / 2) : 10;
    setZoom(Number(nextZoom.toFixed(2)));
    setPan({ x: offsetX, y: offsetY });
  }, [layout.canvasWidth, layout.canvasHeight, selectedNode, isCompact]);

  // Auto-fit nicely on initial mount
  const didAutoFitRef = useRef(false);
  useEffect(() => {
    if (didAutoFitRef.current) return;
    didAutoFitRef.current = true;
    requestAnimationFrame(() => fitToView());
  }, [fitToView]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (editingStageId) {
        setEditingStageId(null);
        return;
      }
      if (addingStage) {
        setAddingStage(false);
        return;
      }
      if (selectedId) {
        setSelectedId(null);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, selectedId, editingStageId, addingStage]);

  const handleToggleExpandPitfalls = (parentId: string) => {
    setExpandedPitfallParents((prev) => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };

  // Stage CRUD handlers
  const handleCreateStage = async () => {
    const title = newStageTitle.trim();
    if (!title || stageBusy) return;
    setStageBusy(true);
    try {
      await daemonApi.createResearchStage(graph.workspaceId, title);
      setNewStageTitle('');
      setAddingStage(false);
      await onGraphChanged?.();
    } finally {
      setStageBusy(false);
    }
  };

  const handleRenameStage = async (stageId: string) => {
    const title = editingStageTitle.trim();
    setEditingStageId(null);
    if (!title || stageBusy) return;
    const cur = stageMap.get(stageId);
    if (cur && cur.title === title) return;
    setStageBusy(true);
    try {
      await daemonApi.updateResearchStage(stageId, { title });
      await onGraphChanged?.();
    } finally {
      setStageBusy(false);
    }
  };

  const handleMoveStage = async (stageId: string, dir: -1 | 1) => {
    if (stageBusy) return;
    const sorted = [...graph.stages].sort((a, b) => a.orderIndex - b.orderIndex || a.id.localeCompare(b.id));
    const idx = sorted.findIndex((s) => s.id === stageId);
    const nextIdx = idx + dir;
    if (idx < 0 || nextIdx < 0 || nextIdx >= sorted.length) return;
    const ids = sorted.map((s) => s.id);
    [ids[idx], ids[nextIdx]] = [ids[nextIdx], ids[idx]];
    setStageBusy(true);
    try {
      await daemonApi.reorderResearchStages(graph.workspaceId, ids);
      await onGraphChanged?.();
    } finally {
      setStageBusy(false);
    }
  };

  const handleDeleteStage = async (stage: ResearchStage, count: number) => {
    if (stageBusy) return;
    if (count > 0 && !window.confirm(`删除阶段「${stage.title}」？其中的 ${count} 个节点不会被删除，会移到「未分阶段」。`)) {
      return;
    }
    setStageBusy(true);
    try {
      await daemonApi.deleteResearchStage(stage.id);
      await onGraphChanged?.();
    } finally {
      setStageBusy(false);
    }
  };

  // Panning on empty canvas surface
  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, input, textarea, select, [data-card-interactive="true"]')) return;
    dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
    setIsPanning(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    setPan({ x: dragRef.current.origX + dx, y: dragRef.current.origY + dy });
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const moved = Math.hypot(e.clientX - dragRef.current.startX, e.clientY - dragRef.current.startY);
    dragRef.current = null;
    setIsPanning(false);
    if (moved < 4) {
      setSelectedId(null);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const delta = e.deltaY > 0 ? -0.08 : 0.08;
      setZoom((z) => Number(Math.max(0.4, Math.min(1.5, z + delta)).toFixed(2)));
    } else {
      setPan((p) => ({ x: p.x - e.deltaX * 0.85, y: p.y - e.deltaY * 0.85 }));
    }
  };

  const headerH = 44;

  // Connected nodes for the right-side quick-inspect drawer
  const selectedParents = useMemo(() => {
    if (!selectedNode) return [];
    return graph.edges
      .filter((e) => e.toId === selectedNode.id)
      .map((e) => nodeMap.get(e.fromId))
      .filter((n): n is ResearchNode => Boolean(n));
  }, [graph.edges, selectedNode, nodeMap]);

  const selectedChildren = useMemo(() => {
    if (!selectedNode) return [];
    return graph.edges
      .filter((e) => e.fromId === selectedNode.id)
      .map((e) => nodeMap.get(e.toId))
      .filter((n): n is ResearchNode => Boolean(n));
  }, [graph.edges, selectedNode, nodeMap]);

  return (
    <div className="absolute inset-0 z-40 flex flex-col bg-[var(--bg-canvas)]/98 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] backdrop-blur-md">
      {/* Top Toolbar */}
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 px-3.5 py-2.5 sm:px-4">
        <div className="flex items-center gap-2">
          <MapIcon className="h-4 w-4 text-[var(--accent)]" />
          <span className="text-sm font-semibold text-[var(--text-primary)]">研究脉络图</span>
        </div>

        {/* Live Progress Counters */}
        <div className="hidden items-center gap-1.5 text-[11px] lg:flex">
          {stats.active > 0 && (
            <span className="rounded-full border border-sky-400/35 bg-sky-400/12 px-2 py-0.5 font-mono text-sky-300">
              主推进 {stats.active}
            </span>
          )}
          <span className="rounded-full border border-emerald-400/30 bg-emerald-400/10 px-2 py-0.5 font-mono text-emerald-300">
            已验证 {stats.verified}
          </span>
          <span className="rounded-full border border-amber-400/30 bg-amber-400/10 px-2 py-0.5 font-mono text-amber-300">
            探索中 {stats.exploring}
          </span>
          {stats.rejected > 0 && (
            <span className="rounded-full border border-zinc-500/30 bg-zinc-500/10 px-2 py-0.5 font-mono text-zinc-400">
              避坑 {stats.rejected}
            </span>
          )}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {/* AI Organize CTA */}
          {onOpenOrganize && (
            <button
              type="button"
              onClick={() => onOpenOrganize(graph.nodes.length > 0 ? 'simplify' : 'auto')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#9B72CB]/45 bg-gradient-to-r from-[#4285F4]/18 via-[#7C67E8]/20 to-[#9B72CB]/22 px-2.5 py-1.5 text-xs font-medium text-[#E2CEFF] shadow-sm transition hover:border-[#C084FC]/70 hover:brightness-110"
            >
              <Sparkles className="h-3.5 w-3.5 text-[#C084FC]" />
              <span>{graph.nodes.length > 0 ? 'AI 智能梳理' : 'AI 自动分阶段建树'}</span>
            </button>
          )}

          {/* Add Stage Inline Control */}
          {addingStage ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleCreateStage();
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent)]/50 bg-[var(--bg-card)] px-2 py-0.5"
            >
              <input
                autoFocus
                value={newStageTitle}
                onChange={(e) => setNewStageTitle(e.target.value)}
                placeholder="新阶段名（3-6字）"
                className="w-28 bg-transparent text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
              />
              <button
                type="submit"
                disabled={stageBusy || !newStageTitle.trim()}
                className="rounded p-0.5 text-emerald-400 hover:bg-emerald-500/15 disabled:opacity-40"
                title="保存新阶段"
              >
                <Check className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setAddingStage(false);
                  setNewStageTitle('');
                }}
                className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => setAddingStage(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 px-2 py-1.5 text-xs text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新阶段</span>
            </button>
          )}

          {/* Collapse Dead-End Rejected Branches Toggle */}
          {stats.rejected > 0 && (
            <label
              className="inline-flex cursor-pointer select-none items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)]/60 px-2 py-1.5 text-xs text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
              title="将已淘汰的死胡同分支收起到父节点旁的「避坑」胶囊中，保持主线清晰"
            >
              <input
                type="checkbox"
                checked={collapseRejected}
                onChange={(event) => {
                  setCollapseRejected(event.target.checked);
                  setExpandedPitfallParents(new Set());
                }}
                className="accent-[var(--accent)]"
              />
              <span>折叠避坑{layout.hiddenRejectedCount > 0 ? ` (${layout.hiddenRejectedCount})` : ''}</span>
            </label>
          )}

          {/* Zoom Controls */}
          <div className="hidden items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-0.5 sm:inline-flex">
            <button
              type="button"
              onClick={() => setZoom((z) => Number(Math.max(0.4, z - 0.12).toFixed(2)))}
              title="缩小"
              className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Minus className="h-3 w-3" />
            </button>
            <span className="w-10 text-center font-mono text-[10px] text-[var(--text-secondary)]">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setZoom((z) => Number(Math.min(1.5, z + 0.12).toFixed(2)))}
              title="放大"
              className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={fitToView}
              title="自适应全屏居中"
              className="ml-0.5 rounded px-1.5 py-1 text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Maximize2 className="h-3 w-3" />
            </button>
          </div>

          {onDisableResearch && (
            <button
              type="button"
              onClick={onDisableResearch}
              title="关闭当前项目的研究模式（节点数据会保留，随时可重新开启）"
              className="hidden rounded-lg border border-[var(--border-subtle)] px-2 py-1.5 text-xs text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:inline-block"
            >
              退出研究模式
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭脉络图"
            title="收起脉络图 (Esc)"
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* Main Canvas + Right Quick-Inspect Drawer */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Interactive Subway-Map Viewport */}
        <div
          ref={viewportRef}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onPointerCancel={handleCanvasPointerUp}
          onWheel={handleWheel}
          className={`relative min-h-0 flex-1 overflow-hidden select-none ${
            isPanning ? 'cursor-grabbing' : 'cursor-grab'
          }`}
          style={{
            backgroundImage:
              'radial-gradient(circle at 1px 1px, color-mix(in srgb, var(--border-strong) 45%, transparent) 1px, transparent 0)',
            backgroundSize: `${Math.round(24 * zoom)}px ${Math.round(24 * zoom)}px`,
            backgroundPosition: `${pan.x}px ${pan.y}px`,
          }}
        >
          {graph.nodes.length === 0 ? (
            <div className="flex h-full w-full items-center justify-center p-6">
              <div className="prism-card max-w-md rounded-2xl p-6 text-center">
                <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl border border-[#9B72CB]/40 bg-[#9B72CB]/15">
                  <Sparkles className="h-5 w-5 text-[#C084FC]" />
                </div>
                <h3 className="text-base font-semibold text-[var(--text-primary)]">
                  还没有研究脉络节点
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                  让 AI 自动通读当前项目的对话、Spec / Memory 与实验记录本，动态划分最贴合本项目的阶段并生成清晰进度脉络图。
                </p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  {onOpenOrganize && (
                    <button
                      type="button"
                      onClick={() => onOpenOrganize('auto')}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-[#4285F4] to-[#9B72CB] px-4 py-2 text-xs font-medium text-white shadow-md transition hover:brightness-110"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      AI 自动分析分阶段并建树
                    </button>
                  )}
                  {onCreateNode && (
                    <button
                      type="button"
                      onClick={() => onCreateNode(graph.stages[0]?.id)}
                      className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-3.5 py-2 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      手动新建节点
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div
              className="origin-top-left"
              style={{
                width: layout.canvasWidth,
                height: layout.canvasHeight + headerH,
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                willChange: 'transform',
              }}
            >
              {/* Stage Swimlane Columns + Editable Headers (spanning 1..N sub-columns seamlessly) */}
              {layout.columns.map((col, idx) => {
                const isEditingThis = col.stage && editingStageId === col.stage.id;
                const stageCount = graph.stages.length;
                return (
                  <div
                    key={col.stage?.id ?? 'unassigned'}
                    className="absolute top-0 bottom-0 rounded-2xl border border-[var(--border-subtle)]/55 bg-[var(--bg-surface)]/28"
                    style={{
                      left: col.x,
                      width: col.width,
                      height: layout.canvasHeight + headerH - 12,
                    }}
                  >
                    {/* Colored Top Accent Line */}
                    <div
                      className="h-[3px] w-full rounded-t-2xl opacity-85"
                      style={{ background: col.color }}
                    />
                    {/* Column Header */}
                    <div
                      className="group/col flex items-center gap-1.5 border-b border-[var(--border-subtle)]/65 px-3"
                      style={{ height: headerH - 3 }}
                    >
                      {isEditingThis && col.stage ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleRenameStage(col.stage!.id);
                          }}
                          className="flex flex-1 items-center gap-1"
                        >
                          <input
                            autoFocus
                            value={editingStageTitle}
                            onChange={(e) => setEditingStageTitle(e.target.value)}
                            onBlur={() => void handleRenameStage(col.stage!.id)}
                            className="min-w-0 flex-1 rounded bg-[var(--bg-card)] px-1.5 py-0.5 text-xs font-semibold text-[var(--text-primary)] outline-none ring-1 ring-[var(--accent)]"
                          />
                        </form>
                      ) : (
                        <>
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ background: col.color }}
                          />
                          <span
                            onDoubleClick={() => {
                              if (!col.stage) return;
                              setEditingStageId(col.stage.id);
                              setEditingStageTitle(col.stage.title);
                            }}
                            title={col.stage ? '双击重命名阶段' : undefined}
                            className="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--text-primary)]"
                          >
                            {col.title}
                          </span>
                          <span className="shrink-0 rounded-full bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            {col.verifiedCount}/{col.nodeCount}
                          </span>

                          {/* Hover Stage Actions */}
                          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover/col:opacity-100">
                            {col.stage && idx > 0 && (
                              <button
                                type="button"
                                onClick={() => void handleMoveStage(col.stage!.id, -1)}
                                title="左移阶段"
                                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                              >
                                <ChevronLeft className="h-3 w-3" />
                              </button>
                            )}
                            {col.stage && idx < stageCount - 1 && (
                              <button
                                type="button"
                                onClick={() => void handleMoveStage(col.stage!.id, 1)}
                                title="右移阶段"
                                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                              >
                                <ChevronRight className="h-3 w-3" />
                              </button>
                            )}
                            {col.stage && (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingStageId(col.stage!.id);
                                  setEditingStageTitle(col.stage!.title);
                                }}
                                title="重命名阶段"
                                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                              >
                                <Edit3 className="h-3 w-3" />
                              </button>
                            )}
                            {onCreateNode && (
                              <button
                                type="button"
                                onClick={() => onCreateNode(col.stage?.id)}
                                title="在此阶段新建节点"
                                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                              >
                                <Plus className="h-3 w-3" />
                              </button>
                            )}
                            {col.stage && (
                              <button
                                type="button"
                                onClick={() => void handleDeleteStage(col.stage!, col.nodeCount)}
                                title="删除此阶段（节点保留）"
                                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* Pixel-Exact 1:1 SVG Edges Layer (Zero Distortion, Anchored to Card Ports) */}
              <svg
                className="pointer-events-none absolute left-0"
                width={layout.canvasWidth}
                height={layout.canvasHeight}
                style={{ top: headerH }}
              >
                <defs>
                  <marker
                    id="rt-arrow-main"
                    viewBox="0 0 10 10"
                    refX="8"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#5CC6FC" />
                  </marker>
                  <marker
                    id="rt-arrow-default"
                    viewBox="0 0 10 10"
                    refX="8"
                    refY="5"
                    markerWidth="5.5"
                    markerHeight="5.5"
                    orient="auto-start-reverse"
                  >
                    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#64748B" />
                  </marker>
                  <marker
                    id="rt-arrow-pitfall"
                    viewBox="0 0 10 10"
                    refX="8"
                    refY="5"
                    markerWidth="5.5"
                    markerHeight="5.5"
                    orient="auto-start-reverse"
                  >
                    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#6B7280" />
                  </marker>
                </defs>

                {layout.edges.map((edge) => {
                  const isFocusPath = Boolean(pathIds?.has(edge.from) && pathIds.has(edge.to));
                  const isFocusPitfall = Boolean(pitfallSet.has(edge.from) || pitfallSet.has(edge.to));
                  const isRejectedEdge =
                    nodeMap.get(edge.from)?.status === 'rejected' ||
                    nodeMap.get(edge.to)?.status === 'rejected';
                  const highlight = selectedId ? isFocusPath : edge.isMainline && !isRejectedEdge;
                  const dimmed = Boolean(selectedId && !isFocusPath && !isFocusPitfall);

                  const stroke = highlight
                    ? '#5CC6FC'
                    : isFocusPitfall || isRejectedEdge
                      ? '#6B7280'
                      : '#4B5563';
                  const markerEnd = highlight
                    ? 'url(#rt-arrow-main)'
                    : isFocusPitfall || isRejectedEdge
                      ? 'url(#rt-arrow-pitfall)'
                      : 'url(#rt-arrow-default)';

                  return (
                    <g key={edge.key} opacity={dimmed ? 0.2 : highlight ? 0.98 : 0.72}>
                      {highlight && (
                        <path
                          d={edge.path}
                          fill="none"
                          stroke="#5CC6FC"
                          strokeWidth={5.5}
                          strokeOpacity={0.16}
                          strokeLinecap="round"
                        />
                      )}
                      <path
                        d={edge.path}
                        fill="none"
                        stroke={stroke}
                        strokeWidth={highlight ? 2.2 : 1.5}
                        strokeDasharray={isFocusPitfall || isRejectedEdge ? '5 4' : undefined}
                        strokeLinecap="round"
                        markerEnd={markerEnd}
                      />
                    </g>
                  );
                })}
              </svg>

              {/* Modern Human-Readable Node Cards */}
              {layout.nodes.map((placed) => {
                const node = nodeMap.get(placed.id);
                if (!node) return null;
                const isSelected = selectedId === node.id;
                const isFocusPath = Boolean(pathIds?.has(node.id));
                const isFocusPitfall = pitfallSet.has(node.id);
                const dimmed = Boolean(selectedId && !isFocusPath && !isFocusPitfall);
                const highlightMain = !selectedId && placed.isMainline && node.status !== 'rejected';
                const summary = deriveNodeSummary(node);
                const metricPairs = Object.entries(node.metrics ?? {}).slice(0, 2);
                const hasChat = Boolean(graph.nodeTasks[node.id]?.length);
                const mergeParents = graph.edges.filter((e) => e.toId === node.id).length;
                const isExpandedPitfall = expandedPitfallParents.has(node.id);
                const totalRejectedChildren = graph.edges.filter(
                  (e) => e.fromId === node.id && nodeMap.get(e.toId)?.status === 'rejected',
                ).length;

                const statusColor = RESEARCH_STATUS_COLORS[node.status];
                return (
                  <div
                    key={node.id}
                    className="absolute"
                    style={{
                      left: placed.x,
                      top: headerH + placed.y,
                      width: FLOW_CARD_W,
                    }}
                  >
                    <button
                      type="button"
                      data-card-interactive="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedId(node.id);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        onOpenNode(node);
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        onNodeMenu?.(node, event);
                      }}
                      className={`group/card relative flex w-full flex-col justify-between overflow-hidden rounded-xl border bg-[var(--bg-card)] px-3 py-2.5 text-left transition-all hover:-translate-y-0.5 ${
                        isSelected
                          ? 'ring-2 ring-[var(--accent)] shadow-[0_0_24px_rgba(92,198,252,0.22)]'
                          : highlightMain
                            ? 'shadow-[0_6px_22px_-10px_rgba(92,198,252,0.28)]'
                            : 'shadow-[var(--glass-shadow)]'
                      }`}
                      style={{
                        height: FLOW_CARD_H,
                        borderColor:
                          isSelected || isFocusPath
                            ? '#5CC6FC'
                            : highlightMain
                              ? 'rgba(92,198,252,0.45)'
                              : 'var(--border-strong)',
                        borderStyle: node.status === 'rejected' || (isFocusPitfall && !isFocusPath) ? 'dashed' : 'solid',
                        opacity: dimmed ? 0.3 : node.status === 'rejected' ? 0.78 : 1,
                      }}
                    >
                      {/* Left Status Accent Bar */}
                      <span
                        className="absolute inset-y-0 left-0 w-[3px]"
                        style={{ background: isSelected || isFocusPath ? '#5CC6FC' : statusColor }}
                      />

                      {/* Row 1: Crisp Human Short Title */}
                      <div className="flex items-center gap-1.5 pl-0.5">
                        <NodeDot status={node.status} pulse={node.status === 'active'} />
                        <span
                          className={`min-w-0 flex-1 truncate text-[13px] font-semibold leading-tight text-[var(--text-primary)] ${
                            node.status === 'rejected' ? 'line-through opacity-75' : ''
                          }`}
                          title={node.title}
                        >
                          {node.title}
                        </span>
                        {mergeParents > 1 && (
                          <span title={`汇合自 ${mergeParents} 个上游节点`} className="shrink-0 text-[var(--text-muted)]">
                            <GitMerge className="h-3 w-3" />
                          </span>
                        )}
                        {hasChat && (
                          <span title="已有节点对话（双击进入）" className="shrink-0 text-[var(--accent)]/85">
                            <MessageSquare className="h-3 w-3" />
                          </span>
                        )}
                      </div>

                      {/* Row 2: One-line Plain-Language Summary */}
                      <p className="mt-1 line-clamp-2 pl-0.5 text-[11px] leading-[1.35] text-[var(--text-secondary)]">
                        {summary || (
                          <span className="italic text-[var(--text-muted)]">
                            {node.status === 'rejected' ? '已淘汰方向（点开查看原因）' : '点开查看详情或补充一句话结论'}
                          </span>
                        )}
                      </p>

                      {/* Row 3: Status Pill + Key Metric Chips */}
                      <div className="mt-auto flex items-center gap-1.5 pl-0.5 pt-1">
                        <span
                          className={`shrink-0 rounded-full border px-1.5 py-[1px] text-[9px] font-medium ${RESEARCH_STATUS_BG[node.status]}`}
                        >
                          {statusLabel(node.status)}
                        </span>
                        <div className="flex min-w-0 flex-1 items-center justify-end gap-1 overflow-hidden">
                          {metricPairs.map(([k, v]) => (
                            <span
                              key={k}
                              className="max-w-[96px] truncate rounded bg-[var(--bg-hover)] px-1.5 py-[1px] font-mono text-[9px] text-[var(--text-secondary)]"
                              title={`${k} = ${String(v)}`}
                            >
                              {k}={String(v)}
                            </span>
                          ))}
                        </div>
                      </div>
                    </button>

                    {/* Attached Pitfall Pill when rejected side-branches are collapsed on this parent */}
                    {collapseRejected && (placed.collapsedPitfalls.length > 0 || (isExpandedPitfall && totalRejectedChildren > 0)) && (
                      <div className="mt-1 flex justify-end">
                        <button
                          type="button"
                          data-card-interactive="true"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleExpandPitfalls(node.id);
                          }}
                          title={
                            isExpandedPitfall
                              ? '收起此节点的已淘汰避坑分支'
                              : `展开查看 ${placed.collapsedPitfalls.length} 条已淘汰避坑分支：${placed.collapsedPitfalls.map((p) => p.title).join('、')}`
                          }
                          className="inline-flex items-center gap-1 rounded-full border border-zinc-500/35 bg-[var(--bg-surface)]/95 px-2 py-0.5 text-[10px] text-zinc-400 shadow-sm transition hover:border-amber-400/50 hover:text-amber-300"
                        >
                          <AlertTriangle className="h-2.5 w-2.5 text-amber-400/80" />
                          <span>
                            {isExpandedPitfall
                              ? `收起避坑 (${totalRejectedChildren})`
                              : `避坑 ×${placed.collapsedPitfalls.length}`}
                          </span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Subtle bottom-left usage hint */}
          {graph.nodes.length > 0 && (
            <div className="pointer-events-none absolute bottom-3 left-3 hidden items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 px-3 py-1 text-[10px] text-[var(--text-muted)] backdrop-blur-sm sm:inline-flex">
              <span>单击卡片速览详情 · 双击进入对话 · 拖拽空白平移 · Ctrl+滚轮缩放</span>
            </div>
          )}
        </div>

        {/* Right Slide-Over Node Quick-Inspect Drawer */}
        {selectedNode && (
          <aside
            data-card-interactive="true"
            className={`${
              isCompact
                ? 'fixed inset-x-0 bottom-0 top-14 z-50 w-full'
                : 'relative z-30 w-[370px] shrink-0 border-l border-[var(--border-subtle)]'
            } flex min-h-0 flex-col bg-[var(--bg-sidebar)] shadow-2xl`}
          >
            {/* Drawer Header */}
            <div className="flex shrink-0 items-start justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                  <span>
                    {selectedNode.stageId ? stageMap.get(selectedNode.stageId)?.title ?? '未分阶段' : '未分阶段'}
                  </span>
                  <span>·</span>
                  <span
                    className={`rounded-full border px-1.5 py-0.5 font-medium ${RESEARCH_STATUS_BG[selectedNode.status]}`}
                  >
                    {statusLabel(selectedNode.status)}
                  </span>
                  {scope && (
                    <span className="font-mono text-[10px]">
                      祖先 {scope.ancestorIds.length} · 避坑 {scope.pitfallIds.length}
                    </span>
                  )}
                </div>
                <h3 className="mt-1 text-base font-semibold leading-snug text-[var(--text-primary)]">
                  {selectedNode.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedId(null)}
                aria-label="关闭速览抽屉"
                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Scrollable Body */}
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
              {/* One-Line Core Summary */}
              {deriveNodeSummary(selectedNode) && (
                <div className="rounded-xl border border-[var(--accent)]/25 bg-[var(--accent)]/8 px-3 py-2.5 text-xs leading-relaxed text-[var(--text-primary)]">
                  <div className="mb-0.5 text-[10px] font-medium text-[var(--accent)]">核心摘要</div>
                  {deriveNodeSummary(selectedNode)}
                </div>
              )}

              {/* Quick Status Switcher */}
              {onSetNodeStatus && (
                <div>
                  <div className="mb-1.5 text-[10px] font-medium text-[var(--text-muted)]">状态切换</div>
                  <div className="grid grid-cols-4 gap-1">
                    {(['exploring', 'active', 'verified', 'rejected'] as ResearchNodeStatus[]).map((st) => {
                      const active = selectedNode.status === st;
                      return (
                        <button
                          key={st}
                          type="button"
                          onClick={() => {
                            if (st === selectedNode.status) return;
                            if (st === 'rejected' && onRejectNode) {
                              onRejectNode(selectedNode);
                            } else {
                              onSetNodeStatus(selectedNode, st);
                            }
                          }}
                          className={`rounded-lg border px-1.5 py-1 text-[11px] font-medium transition ${
                            active
                              ? RESEARCH_STATUS_BG[st]
                              : 'border-[var(--border-subtle)] bg-[var(--bg-card)]/60 text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {statusLabel(st)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Key Quantitative Metrics */}
              {Object.keys(selectedNode.metrics ?? {}).length > 0 && (
                <div>
                  <div className="mb-1.5 text-[10px] font-medium text-[var(--text-muted)]">关键指标</div>
                  <div className="flex flex-wrap gap-1.5">
                    {Object.entries(selectedNode.metrics).map(([k, v]) => (
                      <span
                        key={k}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)]"
                      >
                        <span className="text-[var(--text-muted)]">{k}</span> = {String(v)}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* Tombstone Details (when rejected) */}
              {selectedNode.status === 'rejected' && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/8 p-3 text-xs">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="font-semibold text-rose-300">淘汰墓碑（避坑依据）</span>
                    <span className="rounded-full border border-rose-400/30 px-1.5 py-0.5 text-[10px] text-rose-300">
                      {selectedNode.tombstoneConfirmed ? '已确认' : '待确认'}
                    </span>
                  </div>
                  <div className="space-y-1.5 text-[var(--text-secondary)]">
                    <p>
                      <span className="text-[var(--text-muted)]">原因：</span>
                      {selectedNode.rejectReason || '暂未填写'}
                    </p>
                    {selectedNode.rejectEvidence && (
                      <p>
                        <span className="text-[var(--text-muted)]">证据：</span>
                        {selectedNode.rejectEvidence}
                      </p>
                    )}
                    <p>
                      <span className="text-[var(--text-muted)]">重开条件：</span>
                      {selectedNode.reconsiderWhen || '暂未填写'}
                    </p>
                  </div>
                </div>
              )}

              {/* Full Professional Markdown Conclusion Card */}
              <div>
                <div className="mb-1.5 flex items-center justify-between text-[10px] font-medium text-[var(--text-muted)]">
                  <span>专业结论详情卡片</span>
                  <span className="font-mono">
                    {selectedNode.cardVersion > 0 ? `已发布 v${selectedNode.cardVersion}` : '草稿'}
                  </span>
                </div>
                {selectedNode.cardMd.trim() || selectedNode.publishedCardMd.trim() ? (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/70 p-3 text-xs">
                    <RichMarkdown
                      content={selectedNode.cardMd.trim() || selectedNode.publishedCardMd.trim()}
                      workspaceId={graph.workspaceId}
                    />
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-3 text-xs text-[var(--text-muted)]">
                    暂无详细结论卡片，可点下方「进入节点对话」继续推进，或点「编辑」手动补充。
                  </div>
                )}
              </div>

              {/* Upstream & Downstream Links */}
              {(selectedParents.length > 0 || selectedChildren.length > 0) && (
                <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                  {selectedParents.length > 0 && (
                    <div>
                      <div className="mb-1 flex items-center gap-1 text-[10px] text-[var(--text-muted)]">
                        <ArrowLeft className="h-3 w-3" />
                        <span>上游来源 ({selectedParents.length})</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {selectedParents.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => setSelectedId(p.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                          >
                            <NodeDot status={p.status} />
                            <span className="max-w-[140px] truncate">{p.title}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {selectedChildren.length > 0 && (
                    <div>
                      <div className="mb-1 flex items-center gap-1 text-[10px] text-[var(--text-muted)]">
                        <ArrowRight className="h-3 w-3" />
                        <span>下游分支 ({selectedChildren.length})</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {selectedChildren.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => setSelectedId(c.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                          >
                            <NodeDot status={c.status} />
                            <span
                              className={`max-w-[140px] truncate ${
                                c.status === 'rejected' ? 'line-through opacity-75' : ''
                              }`}
                            >
                              {c.title}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Sticky Drawer Action Footer */}
            <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-4 py-3">
              <button
                type="button"
                onClick={() => onOpenNode(selectedNode)}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-[var(--accent-solid)] px-3 py-2 text-xs font-medium text-white transition hover:brightness-110"
              >
                <MessageSquare className="h-3.5 w-3.5" />
                进入节点对话
              </button>
              {onEditNode && (
                <button
                  type="button"
                  onClick={() => onEditNode(selectedNode)}
                  className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-2 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <Edit3 className="h-3.5 w-3.5" />
                  编辑
                </button>
              )}
              {onForkNode && (
                <button
                  type="button"
                  onClick={() => onForkNode(selectedNode)}
                  title="从此节点分叉新方案"
                  className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-2 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <GitPullRequest className="h-3.5 w-3.5" />
                  分叉
                </button>
              )}
              {onPublishNode && (
                <button
                  type="button"
                  onClick={() => onPublishNode(selectedNode)}
                  title="发布结论卡片给后代节点"
                  className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-2 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <Upload className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
};

export const ResearchNodeMenu: React.FC<ResearchNodeMenuProps> = ({
  graph,
  node,
  x,
  y,
  onClose,
  onOpen,
  onEdit,
  onFork,
  onMerge,
  onSetStatus,
  onReject,
  onPublish,
  onDelete,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [onClose]);
  const ancestorIds = new Set(computeContextScope(graph, node.id).ancestorIds);
  const childIds = new Set(graph.edges.filter((edge) => edge.fromId === node.id).map((edge) => edge.toId));
  const mergeTargets = graph.nodes.filter(
    (candidate) =>
      candidate.id !== node.id &&
      !ancestorIds.has(candidate.id) &&
      !childIds.has(candidate.id) &&
      candidate.status !== 'rejected',
  );
  const action = (callback?: () => void) => {
    callback?.();
    onClose();
  };
  return (
    <div className="fixed inset-0 z-50 pointer-events-none">
      <div
        ref={menuRef}
        style={{ left: Math.min(x, window.innerWidth - 250), top: Math.min(y, window.innerHeight - 420) }}
        className="pointer-events-auto prism-popover absolute w-60 rounded-xl p-1.5 text-xs text-[var(--text-primary)] shadow-[var(--glass-shadow)]"
      >
        <button
          type="button"
          onClick={() => action(onOpen)}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
        >
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          进入节点对话
        </button>
        <button
          type="button"
          onClick={() => action(onEdit)}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
        >
          <MoreHorizontal className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          编辑节点
        </button>
        <button
          type="button"
          onClick={() => action(onFork)}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
        >
          <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          从此分叉新方案
        </button>
        <div className="my-1 border-t border-[var(--border-subtle)] pt-1">
          <button
            type="button"
            onClick={() => setMergeOpen((value) => !value)}
            className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
          >
            <span className="inline-flex items-center gap-2">
              <GitMerge className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              汇合到下游节点
            </span>
            <span>›</span>
          </button>
          {mergeOpen && (
            <div className="max-h-32 overflow-y-auto rounded-md bg-[var(--bg-canvas)]/50 p-1">
              {mergeTargets.length ? (
                mergeTargets.map((target) => (
                  <button
                    key={target.id}
                    type="button"
                    onClick={() => action(() => onMerge?.(target.id))}
                    className="block w-full truncate rounded px-2 py-1 text-left text-[11px] hover:bg-[var(--bg-hover)]"
                  >
                    {target.title}
                  </button>
                ))
              ) : (
                <div className="px-2 py-1 text-[10px] text-[var(--text-muted)]">暂无可汇合节点</div>
              )}
            </div>
          )}
        </div>
        {(['active', 'exploring', 'verified'] as ResearchNodeStatus[])
          .filter((status) => status !== node.status)
          .map((status) => (
            <button
              key={status}
              type="button"
              onClick={() => action(() => onSetStatus?.(status))}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
            >
              <NodeDot status={status} />
              标记为 {node.status === 'rejected' ? '复活 · ' : ''}
              {statusLabel(status)}
            </button>
          ))}
        {node.status !== 'rejected' && (
          <button
            type="button"
            onClick={() => action(onReject)}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-rose-400 transition hover:bg-[var(--bg-hover)]"
          >
            <Trash2 className="h-3.5 w-3.5 shrink-0 text-rose-400" />
            标记淘汰（AI 起草墓碑）
          </button>
        )}
        <button
          type="button"
          onClick={() => action(onPublish)}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
        >
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          发布卡片给后代节点
        </button>
        <button
          type="button"
          disabled={graph.edges.some((edge) => edge.fromId === node.id)}
          onClick={() => action(onDelete)}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-rose-400 transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          title={graph.edges.some((edge) => edge.fromId === node.id) ? '有子节点时请先标记淘汰' : undefined}
        >
          <Trash2 className="h-3.5 w-3.5 shrink-0 text-rose-400" />
          删除节点
        </button>
      </div>
    </div>
  );
};

export default ResearchSidebarTree;
