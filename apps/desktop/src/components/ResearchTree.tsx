import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  GitBranch,
  GitMerge,
  GitPullRequest,
  Map as MapIcon,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ContextPack,
  ResearchGraph,
  ResearchNode,
  ResearchNodeStatus,
  TaskState,
} from '@theteam/shared';
import { computeContextScope, layoutResearchGraph } from '../lib/research-layout';

export const RESEARCH_STATUS_COLORS: Record<ResearchNodeStatus, string> = {
  exploring: '#FBBC04',
  active: '#4285F4',
  verified: '#34A853',
  rejected: '#666E80',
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

function NodeDot({ status }: { status: ResearchNodeStatus }) {
  return <span className="inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: RESEARCH_STATUS_COLORS[status] }} />;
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
  const roots = nodes.filter((node) => !graph.edges.some((edge) => edge.toId === node.id && ids.has(edge.fromId) && graph.nodes.find((n) => n.id === edge.fromId)?.status !== 'rejected'));
  const rows: Array<{ node: ResearchNode; depth: number; mergeParents: number; compressed: number }> = [];
  const seen = new Set<string>();
  const walk = (node: ResearchNode, depth: number) => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    rows.push({ node, depth: Math.min(depth, 4), compressed: Math.max(0, depth - 4), mergeParents: graph.edges.filter((edge) => edge.toId === node.id).length });
    for (const child of children.get(node.id) ?? []) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  for (const node of nodes) walk(node, 0);
  return rows;
}

const Rail = ({ depth, last }: { depth: number; last?: boolean }) => (
  <span className="relative mr-1 inline-flex h-5 w-6 shrink-0 items-center" aria-hidden="true">
    {depth > 0 && <span className="absolute left-1 top-0 h-1/2 w-px bg-[var(--border-strong)]" />}
    {depth > 0 && <span className="absolute left-1 top-1/2 h-px w-3 bg-[var(--border-strong)]" />}
    {!last && <span className="absolute left-1 top-1/2 h-1/2 w-px bg-[var(--border-strong)]" />}
  </span>
);

export const ResearchSidebarTree: React.FC<ResearchSidebarTreeProps> = ({ graph, tasks = [], activeNodeId = null, onOpenNode, onOpenCanvas, onCreateNode, onNodeMenu, onDisableResearch }) => {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [showRejected, setShowRejected] = useState<Record<string, boolean>>({});
  const bound = useMemo(() => new Set(tasks.filter((task) => task.nodeId).map((task) => task.nodeId!)), [tasks]);
  const groups = [...graph.stages].sort((a, b) => a.orderIndex - b.orderIndex || a.id.localeCompare(b.id));
  const unassigned = graph.nodes.filter((node) => !node.stageId);
  const renderGroup = (stageId: string | undefined, title: string) => {
    const groupNodes = graph.nodes.filter((node) => (stageId ? node.stageId === stageId : !node.stageId));
    if (!stageId && !groupNodes.length) return null;
    const active = groupNodes.filter((node) => node.status !== 'rejected');
    const rejected = groupNodes.filter((node) => node.status === 'rejected').sort(byCreated);
    const rows = buildTree({ ...graph, nodes: active }, stageId);
    const key = stageId ?? 'unassigned';
    return <section key={key} className="mb-2">
      <div className="group flex items-center gap-1 rounded-md px-1 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:bg-[var(--bg-hover)]">
        <button type="button" onClick={() => setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))} className="min-w-0 flex-1 truncate text-left">{collapsed[key] ? '▸' : '▾'} {title}</button>
        <button type="button" onClick={() => onCreateNode(stageId)} title="在此阶段新建节点" className={`rounded p-0.5 transition hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] ${groupNodes.length === 0 ? 'opacity-65 group-hover:opacity-100' : 'opacity-0 group-hover:opacity-100'}`}><Plus className="h-3 w-3" /></button>
      </div>
      {!collapsed[key] && <div className="space-y-0.5">
        {rows.length === 0 && rejected.length === 0 && (
          <button type="button" onClick={() => onCreateNode(stageId)} className="w-full rounded-md px-2 py-1 text-left text-[10px] text-[var(--text-muted)] opacity-75 transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">+ 新建节点</button>
        )}
        {rows.map(({ node, depth, compressed, mergeParents }) => <button key={node.id} type="button" onClick={() => onOpenNode(node)} onContextMenu={(event) => { event.preventDefault(); onNodeMenu?.(node, event); }} className={`group/node flex w-full items-center rounded-lg py-1 text-left text-xs transition ${activeNodeId === node.id ? 'prism-nav-active font-medium text-[var(--text-primary)]' : `hover:bg-[var(--bg-hover)] ${bound.has(node.id) ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'}`}`} style={{ paddingLeft: `${4 + depth * 14}px` }}>
          <Rail depth={depth} />
          <NodeDot status={node.status} />
          <span className={`ml-1 min-w-0 flex-1 truncate ${!bound.has(node.id) ? 'italic opacity-70' : ''} ${node.status === 'rejected' ? 'line-through' : ''}`}>{node.title}</span>
          {compressed > 0 && <span className="mr-1 text-[10px] text-[var(--text-muted)]">+{compressed}</span>}
          {mergeParents > 1 && <span title={`${mergeParents} 个父节点`} className="mr-1 inline-flex items-center gap-0.5 text-[var(--text-muted)]"><GitMerge className="h-3 w-3" />{mergeParents}</span>}
        </button>)}
        {rejected.length > 0 && <><button type="button" onClick={() => setShowRejected((prev) => ({ ...prev, [key]: !prev[key] }))} className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-[10px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]">{showRejected[key] ? '▾' : '▸'} 已淘汰 ({rejected.length})</button>{showRejected[key] && rejected.map((node) => <button key={node.id} type="button" onClick={() => onOpenNode(node)} onContextMenu={(event) => { event.preventDefault(); onNodeMenu?.(node, event); }} className={`flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition ${activeNodeId === node.id ? 'prism-nav-active text-[var(--text-primary)]' : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)]'}`}><NodeDot status="rejected" /><span className="truncate italic line-through">{node.title}</span></button>)}</>}
      </div>}
    </section>;
  };
  return <div className="flex w-full flex-col py-1">
    <div className="mb-1.5 flex items-center justify-between gap-1 px-1"><span className="truncate text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">研究阶段</span><div className="flex shrink-0 items-center gap-0.5"><button type="button" onClick={onOpenCanvas} className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"><MapIcon className="h-3 w-3 text-[var(--accent)]" />流程图</button>{onDisableResearch && <button type="button" onClick={onDisableResearch} title="退出研究模式（已建节点和数据会保留）" className="rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">退出</button>}</div></div>
    {graph.nodes.length === 0 && <p className="mb-2 rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-2 py-1.5 text-[10px] leading-relaxed text-[var(--text-muted)]">在阶段上点 + 新建第一个节点，右键节点可以分叉、淘汰、汇合</p>}
    <div className="space-y-0.5">{groups.map((stage) => renderGroup(stage.id, stage.title))}{unassigned.length > 0 && renderGroup(undefined, '未分阶段')}</div>
  </div>;
};

export const ResearchBreadcrumb: React.FC<ResearchBreadcrumbProps> = ({ graph, contextPack, node, onOpenCanvas, onFork, onVerify, onReject, onRevive, onEdit }) => {
  const summary = contextPack?.researchSummary;
  if (!node && !summary) return null;
  const status = node?.status ?? 'exploring';
  const stageTitle = summary?.stageTitle ?? graph?.stages.find((stage) => stage.id === node?.stageId)?.title ?? '未分阶段';
  return <div className="@container flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/80 px-4 py-2 text-xs backdrop-blur-md">
    <button type="button" onClick={onEdit} className="min-w-0 truncate text-left font-medium text-[var(--text-primary)] hover:text-[var(--accent)]">{stageTitle} › {summary?.nodeTitle ?? node?.title}</button>
    <span className="shrink-0 rounded-full border px-2 py-0.5" style={{ borderColor: RESEARCH_STATUS_COLORS[status], color: RESEARCH_STATUS_COLORS[status] }}>{statusLabel(status)}</span>
    <span className="hidden shrink-0 text-[var(--text-muted)] @[580px]:inline">已注入 {summary?.ancestorCount ?? 0} 个祖先 · {summary?.pitfallCount ?? 0} 条避坑</span>
    <span className="ml-auto flex shrink-0 items-center gap-1"><button type="button" onClick={onOpenCanvas} title="打开研究流程图" className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"><MapIcon className="h-3.5 w-3.5 text-[var(--accent)]" />流程图</button>{onFork && <button type="button" onClick={onFork} className="rounded px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">从此分叉</button>}{status === 'rejected' ? <button type="button" onClick={onRevive} className="rounded px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"><RotateCcw className="mr-1 inline h-3 w-3" />复活</button> : <><button type="button" onClick={onVerify} className="rounded px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">验证</button><button type="button" onClick={onReject} className="rounded px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">淘汰</button></>}</span>
  </div>;
};

export const ResearchCanvas: React.FC<ResearchCanvasProps> = ({ graph, onClose, onOpenNode, onNodeMenu, onDisableResearch }) => {
  const [selected, setSelected] = useState<string | null>(null);
  const [hideRejected, setHideRejected] = useState(false);
  const layout = useMemo(() => layoutResearchGraph(graph), [graph]);
  const scope = selected ? computeContextScope(graph, selected) : null;
  // The selected node is the end of its own injected path, so it counts as "on path" for highlighting.
  const pathIds = scope && selected ? new Set([...scope.ancestorIds, selected]) : null;
  const nodeMap = useMemo(() => new Map(graph.nodes.map((node) => [node.id, node])), [graph.nodes]);
  useEffect(() => { const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); }; window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey); }, [onClose]);
  const cellW = 236;
  const cellH = 92;
  const headerH = 40;
  const svgW = Math.max(1, layout.cols * cellW);
  const bodyH = Math.max(1, layout.rows) * cellH;
  const svgH = bodyH + headerH + 24;
  const sortedStages = useMemo(() => [...graph.stages].sort((a, b) => a.orderIndex - b.orderIndex || a.id.localeCompare(b.id)), [graph.stages]);
  const visibleEdges = layout.edges.filter((edge) => {
    if (!hideRejected) return true;
    const fromNode = nodeMap.get(edge.from);
    const toNode = nodeMap.get(edge.to);
    return fromNode?.status !== 'rejected' && toNode?.status !== 'rejected';
  });
  return <div className="absolute inset-0 z-40 flex flex-col bg-[var(--bg-canvas)]/98 backdrop-blur-md">
    <header className="flex shrink-0 items-center gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-4 py-2.5"><span className="text-sm font-semibold text-[var(--text-primary)]">研究流程图</span><span className="text-[11px] text-[var(--text-muted)]">实线 = 注入的祖先路径，灰虚线 = 注入的避坑分支</span><label className="ml-auto flex items-center gap-1.5 text-xs text-[var(--text-secondary)]"><input type="checkbox" checked={hideRejected} onChange={(event) => setHideRejected(event.target.checked)} />隐藏已淘汰</label>{onDisableResearch && <button type="button" onClick={onDisableResearch} title="关闭当前项目的研究模式（节点数据会保留，随时可重新开启）" className="rounded-md border border-[var(--border-subtle)] px-2 py-1 text-xs text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">退出研究模式</button>}<button type="button" onClick={onClose} aria-label="关闭流程图" title="收起流程图" className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"><X className="h-4 w-4" /></button></header>
    <div className="relative min-h-0 flex-1 overflow-auto"><div className="relative" style={{ minWidth: svgW, minHeight: svgH }}>
      <div className="pointer-events-none absolute inset-0 flex">{sortedStages.map((stage) => <div key={stage.id} className="h-full border-r border-[var(--border-subtle)]" style={{ width: cellW }} />)}<div className="h-full" style={{ width: cellW }} /></div>
      <div className="sticky top-0 z-20 flex border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 backdrop-blur-sm" style={{ height: headerH }}>{sortedStages.map((stage) => <div key={stage.id} className="flex items-center border-r border-[var(--border-subtle)] px-3 text-xs font-semibold text-[var(--text-secondary)]" style={{ width: cellW }}>{stage.title}</div>)}<div className="flex items-center px-3 text-xs font-semibold text-[var(--text-muted)]" style={{ width: cellW }}>未分阶段</div></div>
      <svg className="pointer-events-none absolute left-0" width={svgW} height={bodyH} viewBox={`0 0 ${layout.cols} ${Math.max(layout.rows, 1)}`} preserveAspectRatio="none" style={{ top: headerH, width: svgW, height: bodyH }}>{visibleEdges.map((edge) => { const isPath = Boolean(pathIds?.has(edge.from) && pathIds.has(edge.to)); const isPitfall = Boolean(scope?.pitfallIds.includes(edge.from) || scope?.pitfallIds.includes(edge.to)); return <path key={`${edge.from}-${edge.to}`} d={edge.path} vectorEffect="non-scaling-stroke" fill="none" stroke={isPath ? 'var(--accent)' : isPitfall ? 'var(--text-muted)' : 'var(--border-strong)'} strokeWidth={isPath ? 2.4 : 1.35} strokeDasharray={isPitfall && !isPath ? '5 4' : undefined} opacity={scope && !isPath && !isPitfall ? 0.35 : 1} />; })}</svg>
      {layout.nodes.map((placed) => { const node = nodeMap.get(placed.id)!; if (hideRejected && node.status === 'rejected') return null; const isPath = Boolean(pathIds?.has(node.id)); const isPitfall = Boolean(scope?.pitfallIds.includes(node.id)); const isSelected = selected === node.id; return <button key={node.id} type="button" onClick={() => setSelected(node.id)} onDoubleClick={() => onOpenNode(node)} onContextMenu={(event) => { event.preventDefault(); onNodeMenu?.(node, event); }} className="absolute z-10 rounded-xl border p-2.5 text-left shadow-[var(--glass-shadow)] transition hover:-translate-y-0.5" style={{ left: placed.col * cellW + placed.lane * 14 + 12, top: headerH + placed.row * cellH + 15, width: 204, minHeight: 62, borderColor: isPath ? 'var(--accent)' : RESEARCH_STATUS_COLORS[node.status], borderWidth: isSelected ? 2 : 1, opacity: scope && !isPath && !isPitfall ? 0.38 : 1, borderStyle: isPitfall && !isPath ? 'dashed' : 'solid', background: 'var(--bg-card)' }}><span className={`flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)] ${node.status === 'rejected' ? 'line-through opacity-75' : ''}`}><NodeDot status={node.status} /><span className="truncate">{node.title}</span>{graph.edges.filter((edge) => edge.toId === node.id).length > 1 && <GitMerge className="ml-auto h-3 w-3 shrink-0 text-[var(--text-muted)]" />}</span><span className="mt-1 block text-[10px] text-[var(--text-muted)]">{statusLabel(node.status)}{graph.nodeTasks[node.id]?.length ? ' · 已有对话' : ''}</span></button>; })}
    </div></div>
  </div>;
};

export const ResearchNodeMenu: React.FC<ResearchNodeMenuProps> = ({ graph, node, x, y, onClose, onOpen, onEdit, onFork, onMerge, onSetStatus, onReject, onPublish, onDelete }) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  useEffect(() => { const onPointer = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) onClose(); }; document.addEventListener('pointerdown', onPointer); return () => document.removeEventListener('pointerdown', onPointer); }, [onClose]);
  const ancestorIds = new Set(computeContextScope(graph, node.id).ancestorIds);
  const childIds = new Set(graph.edges.filter((edge) => edge.fromId === node.id).map((edge) => edge.toId));
  const mergeTargets = graph.nodes.filter((candidate) => candidate.id !== node.id && !ancestorIds.has(candidate.id) && !childIds.has(candidate.id) && candidate.status !== 'rejected');
  const action = (callback?: () => void) => { callback?.(); onClose(); };
  return <div className="fixed inset-0 z-50 pointer-events-none"><div ref={menuRef} style={{ left: Math.min(x, window.innerWidth - 250), top: Math.min(y, window.innerHeight - 420) }} className="pointer-events-auto prism-popover absolute w-60 rounded-xl p-1.5 text-xs text-[var(--text-primary)] shadow-[var(--glass-shadow)]">
    <button type="button" onClick={() => action(onOpen)} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"><GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />进入节点对话</button><button type="button" onClick={() => action(onEdit)} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"><MoreHorizontal className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />编辑节点</button><button type="button" onClick={() => action(onFork)} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"><GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />从此分叉新方案</button>
    <div className="my-1 border-t border-[var(--border-subtle)] pt-1"><button type="button" onClick={() => setMergeOpen((value) => !value)} className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"><span className="inline-flex items-center gap-2"><GitMerge className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />汇合到下游节点</span><span>›</span></button>{mergeOpen && <div className="max-h-32 overflow-y-auto rounded-md bg-[var(--bg-canvas)]/50 p-1">{mergeTargets.length ? mergeTargets.map((target) => <button key={target.id} type="button" onClick={() => action(() => onMerge?.(target.id))} className="block w-full truncate rounded px-2 py-1 text-left text-[11px] hover:bg-[var(--bg-hover)]">{target.title}</button>) : <div className="px-2 py-1 text-[10px] text-[var(--text-muted)]">暂无可汇合节点</div>}</div>}</div>
    {(['active', 'exploring', 'verified'] as ResearchNodeStatus[]).filter((status) => status !== node.status).map((status) => <button key={status} type="button" onClick={() => action(() => onSetStatus?.(status))} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"><NodeDot status={status} />标记为 {node.status === 'rejected' ? '复活 · ' : ''}{statusLabel(status)}</button>)}
    {node.status !== 'rejected' && <button type="button" onClick={() => action(onReject)} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-rose-400 transition hover:bg-[var(--bg-hover)]"><Trash2 className="h-3.5 w-3.5 shrink-0 text-rose-400" />标记淘汰（AI 起草墓碑）</button>}
    <button type="button" onClick={() => action(onPublish)} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"><GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />发布卡片给后代节点</button><button type="button" disabled={graph.edges.some((edge) => edge.fromId === node.id)} onClick={() => action(onDelete)} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-rose-400 transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40" title={graph.edges.some((edge) => edge.fromId === node.id) ? '有子节点时请先标记淘汰' : undefined}><Trash2 className="h-3.5 w-3.5 shrink-0 text-rose-400" />删除节点</button>
  </div></div>;
};

export default ResearchSidebarTree;


