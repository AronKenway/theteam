import type { ResearchGraph, ResearchNode, ResearchStage } from '@theteam/shared';

export interface LaidOutNode {
  id: string;
  col: number;
  row: number;
  lane: number;
}

export interface LaidOutEdge {
  from: string;
  to: string;
  path: string;
}

export interface ResearchLayout {
  nodes: LaidOutNode[];
  edges: LaidOutEdge[];
  cols: number;
  rows: number;
}

export interface ContextScope {
  ancestorIds: string[];
  pitfallIds: string[];
}

export interface FlowchartColumn {
  col: number;
  stage: ResearchStage | null;
  title: string;
  color: string;
  x: number;
  width: number;
  nodeCount: number;
  verifiedCount: number;
}

export interface FlowchartPlacedNode {
  id: string;
  col: number;
  x: number;
  y: number;
  width: number;
  height: number;
  isMainline: boolean;
  collapsedPitfalls: ResearchNode[];
}

export interface FlowchartEdge {
  key: string;
  from: string;
  to: string;
  path: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  isSameColumn: boolean;
  isMainline: boolean;
}

export interface ResearchFlowchartLayout {
  columns: FlowchartColumn[];
  nodes: FlowchartPlacedNode[];
  edges: FlowchartEdge[];
  mainlineNodeIds: Set<string>;
  mainlineEdgeKeys: Set<string>;
  hiddenRejectedCount: number;
  canvasWidth: number;
  canvasHeight: number;
}

export const FLOW_CARD_W = 244;
export const FLOW_CARD_H = 98;
export const FLOW_COL_GAP = 84;
export const FLOW_COL_W = FLOW_CARD_W + FLOW_COL_GAP;
export const FLOW_ROW_GAP = 22;
export const FLOW_PAD_X = 32;
export const FLOW_PAD_TOP = 24;
export const FLOW_PAD_BOTTOM = 44;

const STAGE_FALLBACK_COLORS = ['#38BDF8', '#A78BFA', '#34D399', '#FBBF24', '#F472B6', '#60A5FA'];
const PITFALL_FULL_LIMIT = 5;

function byCreatedThenId(a: Pick<ResearchNode, 'createdAt' | 'id'>, b: Pick<ResearchNode, 'createdAt' | 'id'>): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function graphIndex(graph: ResearchGraph) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const node of graph.nodes) {
    parents.set(node.id, []);
    children.set(node.id, []);
  }
  for (const edge of graph.edges) {
    if (!nodes.has(edge.fromId) || !nodes.has(edge.toId)) continue;
    children.get(edge.fromId)!.push(edge.toId);
    parents.get(edge.toId)!.push(edge.fromId);
  }
  const compareIds = (a: string, b: string) => byCreatedThenId(nodes.get(a)!, nodes.get(b)!);
  for (const list of parents.values()) list.sort(compareIds);
  for (const list of children.values()) list.sort(compareIds);
  return { nodes, parents, children, compareIds };
}

function topologicalOrder(index: ReturnType<typeof graphIndex>): string[] {
  const indegree = new Map<string, number>();
  for (const [id, parents] of index.parents) indegree.set(id, parents.length);
  const ready = [...indegree].filter(([, degree]) => degree === 0).map(([id]) => id);
  const order: string[] = [];
  while (ready.length) {
    ready.sort(index.compareIds);
    const id = ready.shift()!;
    order.push(id);
    for (const child of index.children.get(id) ?? []) {
      const degree = indegree.get(child)! - 1;
      indegree.set(child, degree);
      if (degree === 0) ready.push(child);
    }
  }
  if (order.length < index.nodes.size) {
    const seen = new Set(order);
    order.push(...[...index.nodes.keys()].filter((id) => !seen.has(id)).sort(index.compareIds));
  }
  return order;
}

/** Return the stable ancestor path used by the research context builder. */
function ancestorsTopo(index: ReturnType<typeof graphIndex>, nodeId: string): ResearchNode[] {
  if (!index.nodes.has(nodeId)) return [];
  const ancestorIds = new Set<string>();
  const stack = [...(index.parents.get(nodeId) ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (ancestorIds.has(id)) continue;
    ancestorIds.add(id);
    stack.push(...(index.parents.get(id) ?? []));
  }
  const indegree = new Map<string, number>();
  for (const id of ancestorIds) {
    indegree.set(id, (index.parents.get(id) ?? []).filter((parent) => ancestorIds.has(parent)).length);
  }
  const ready = [...ancestorIds].filter((id) => indegree.get(id) === 0);
  const result: ResearchNode[] = [];
  while (ready.length) {
    ready.sort(index.compareIds);
    const id = ready.shift()!;
    result.push(index.nodes.get(id)!);
    for (const child of index.children.get(id) ?? []) {
      if (!ancestorIds.has(child)) continue;
      const degree = indegree.get(child)! - 1;
      indegree.set(child, degree);
      if (degree === 0) ready.push(child);
    }
  }
  return result;
}

/** Compute the rejected side branches attached to the current path. */
function pathPitfalls(index: ReturnType<typeof graphIndex>, nodeId: string): string[] {
  if (!index.nodes.has(nodeId)) return [];
  const distances = new Map<string, number>([[nodeId, 0]]);
  const queue = [nodeId];
  while (queue.length) {
    const current = queue.shift()!;
    for (const parent of index.parents.get(current) ?? []) {
      if (!distances.has(parent)) {
        distances.set(parent, distances.get(current)! + 1);
        queue.push(parent);
      }
    }
  }
  const found = new Map<string, number>();
  for (const [pathId, distance] of distances) {
    for (const childId of index.children.get(pathId) ?? []) {
      if (distances.has(childId)) continue;
      const child = index.nodes.get(childId)!;
      if (child.status !== 'rejected') continue;
      const childDistance = distance + 1;
      if (!found.has(childId) || found.get(childId)! > childDistance) found.set(childId, childDistance);
    }
  }
  return [...found.entries()]
    .sort((a, b) => a[1] - b[1] || byCreatedThenId(index.nodes.get(a[0])!, index.nodes.get(b[0])!))
    .map(([id]) => id);
}

export function computeContextScope(graph: ResearchGraph, nodeId: string): ContextScope {
  const index = graphIndex(graph);
  const ancestorIds = ancestorsTopo(index, nodeId).map((node) => node.id);
  void PITFALL_FULL_LIMIT;
  return { ancestorIds, pitfallIds: pathPitfalls(index, nodeId) };
}

/**
 * Extracts a clean one-line plain-language takeaway for a research node card
 * even before AI simplification has populated `node.summary`.
 */
export function deriveNodeSummary(node: ResearchNode): string {
  const explicit = node.summary?.trim();
  if (explicit) return explicit;
  if (node.status === 'rejected' && node.rejectReason?.trim()) {
    return node.rejectReason.replace(/\s+/g, ' ').trim().slice(0, 46);
  }
  const card = (node.publishedCardMd || node.cardMd || '').trim();
  if (card) {
    for (const rawLine of card.split(/\r?\n/)) {
      const cleaned = rawLine
        .replace(/^#+\s*/, '')
        .replace(/^>\s*/, '')
        .replace(/^[-*•]\s*/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleaned || cleaned.startsWith('原详细名称：')) continue;
      if (/^(结论|核心结论|总结|摘要|概述|说明|背景|进展|结果)[:：]?$/.test(cleaned)) continue;
      return cleaned.slice(0, 48);
    }
  }
  return '';
}

/** Legacy normalized grid layout kept for backwards compatibility and unit tests. */
export function layoutResearchGraph(graph: ResearchGraph): ResearchLayout {
  const index = graphIndex(graph);
  const stages = [...graph.stages].sort((a, b) => a.orderIndex - b.orderIndex || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const stageColumns = new Map(stages.map((stage, column) => [stage.id, column]));
  const unassignedColumn = stages.length;
  const order = topologicalOrder(index);
  const colById = new Map<string, number>();
  for (const id of order) colById.set(id, stageColumns.get(index.nodes.get(id)!.stageId ?? '') ?? unassignedColumn);

  const rowsByColumn = new Map<number, number>();
  const layouts = new Map<string, LaidOutNode>();
  for (const id of order) {
    const col = colById.get(id)!;
    const row = rowsByColumn.get(col) ?? 0;
    rowsByColumn.set(col, row + 1);
    const sameStageParents = (index.parents.get(id) ?? []).filter((parent) => colById.get(parent) === col);
    const lane = sameStageParents.length ? Math.max(...sameStageParents.map((parent) => layouts.get(parent)?.lane ?? 0)) + 1 : 0;
    layouts.set(id, { id, col, row, lane });
  }

  const nodes = order.map((id) => layouts.get(id)!);
  const edges = graph.edges
    .filter((edge) => layouts.has(edge.fromId) && layouts.has(edge.toId))
    .sort((a, b) => index.compareIds(a.fromId, b.fromId) || index.compareIds(a.toId, b.toId))
    .map((edge) => {
      const from = layouts.get(edge.fromId)!;
      const to = layouts.get(edge.toId)!;
      const fromX = from.col + (from.col === to.col ? 0.5 : 1);
      const fromY = from.row + (from.col === to.col ? 1 : 0.5);
      const toX = to.col + (from.col === to.col ? 0.5 + to.lane * 0.1 : 0);
      const toY = to.row + 0.5;
      const path = from.col === to.col
        ? `M ${fromX} ${fromY} C ${fromX} ${fromY + 0.3}, ${toX} ${toY - 0.3}, ${toX} ${toY}`
        : `M ${fromX} ${fromY} C ${fromX + 0.35} ${fromY}, ${toX - 0.35} ${toY}, ${toX} ${toY}`;
      return { from: edge.fromId, to: edge.toId, path };
    });
  const rows = Math.max(0, ...[...rowsByColumn.values()]);
  return { nodes, edges, cols: stages.length + 1, rows };
}

/**
 * Pixel-exact, barycenter-aligned subway-map flowchart layout for ResearchCanvas:
 * - Aligns child nodes horizontally with their parents across stage columns (2-pass Sugiyama barycenter).
 * - Anchors edges strictly to card port pixels (never floating in column gaps).
 * - Routes same-column non-adjacent edges cleanly along the left gutter rail (never cuts through cards).
 * - Supports collapsing dead-end rejected branches into compact pitfall pills on their parent card.
 * - Auto-highlights the mainline progress frontier from roots to active / verified tips.
 */
export function layoutResearchFlowchart(
  graph: ResearchGraph,
  options?: {
    collapseRejected?: boolean;
    expandedPitfallParents?: Set<string>;
  },
): ResearchFlowchartLayout {
  const collapseRejected = options?.collapseRejected ?? true;
  const expandedParents = options?.expandedPitfallParents ?? new Set<string>();
  const index = graphIndex(graph);
  const sortedStages = [...graph.stages].sort(
    (a, b) => a.orderIndex - b.orderIndex || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  // 1. Identify mainline nodes (active frontier, or latest verified/exploring leaves + all their ancestors)
  const mainlineNodeIds = new Set<string>();
  const activeFrontiers = graph.nodes.filter((n) => n.status === 'active');
  const fallbackFrontiers =
    activeFrontiers.length > 0
      ? activeFrontiers
      : graph.nodes
          .filter((n) => {
            if (n.status === 'rejected') return false;
            const liveChildren = (index.children.get(n.id) ?? []).filter(
              (cid) => index.nodes.get(cid)?.status !== 'rejected',
            );
            return liveChildren.length === 0;
          })
          .sort((a, b) => (a.status === 'verified' ? -1 : 1) - (b.status === 'verified' ? -1 : 1) || byCreatedThenId(b, a))
          .slice(0, 3);

  for (const frontier of fallbackFrontiers) {
    mainlineNodeIds.add(frontier.id);
    for (const anc of ancestorsTopo(index, frontier.id)) {
      if (anc.status !== 'rejected') mainlineNodeIds.add(anc.id);
    }
  }

  // 2. Collapse dead-end rejected side-branches into compact pills on their live parent
  const hasLiveDescendant = (id: string, visited = new Set<string>()): boolean => {
    if (visited.has(id)) return false;
    visited.add(id);
    for (const cid of index.children.get(id) ?? []) {
      const child = index.nodes.get(cid);
      if (!child) continue;
      if (child.status !== 'rejected') return true;
      if (hasLiveDescendant(cid, visited)) return true;
    }
    return false;
  };

  const hiddenIds = new Set<string>();
  const collapsedPitfallsByParent = new Map<string, ResearchNode[]>();
  if (collapseRejected) {
    for (const n of graph.nodes) {
      if (n.status !== 'rejected') continue;
      if (hasLiveDescendant(n.id)) continue;
      const liveParents = (index.parents.get(n.id) ?? []).filter(
        (pid) => index.nodes.get(pid)?.status !== 'rejected',
      );
      if (liveParents.length > 0) {
        const primaryParent = liveParents[0];
        if (!expandedParents.has(primaryParent)) {
          hiddenIds.add(n.id);
          const list = collapsedPitfallsByParent.get(primaryParent) ?? [];
          list.push(n);
          collapsedPitfallsByParent.set(primaryParent, list);
        }
      } else {
        // Standalone rejected root node with no live descendants
        hiddenIds.add(n.id);
      }
    }
    for (const list of collapsedPitfallsByParent.values()) {
      list.sort(byCreatedThenId);
    }
  }

  const visibleNodes = graph.nodes.filter((n) => !hiddenIds.has(n.id));
  const visibleSet = new Set(visibleNodes.map((n) => n.id));
  const stageColMap = new Map(sortedStages.map((s, idx) => [s.id, idx]));

  const hasUnassigned = visibleNodes.some((n) => !n.stageId || !stageColMap.has(n.stageId));
  const totalCols = Math.max(1, sortedStages.length + (hasUnassigned ? 1 : 0));
  const unassignedCol = sortedStages.length;

  const colById = new Map<string, number>();
  const nodesByCol: string[][] = Array.from({ length: totalCols }, () => []);
  const order = topologicalOrder(index).filter((id) => visibleSet.has(id));
  for (const id of order) {
    const n = index.nodes.get(id)!;
    const col = n.stageId && stageColMap.has(n.stageId) ? stageColMap.get(n.stageId)! : unassignedCol;
    colById.set(id, col);
    nodesByCol[col].push(id);
  }

  // Compute intra-column topological depth so same-stage children always sit below same-stage parents
  const sameColDepth = new Map<string, number>();
  for (const id of order) {
    const col = colById.get(id)!;
    const sameParents = (index.parents.get(id) ?? []).filter((pid) => visibleSet.has(pid) && colById.get(pid) === col);
    const depth = sameParents.length ? Math.max(...sameParents.map((pid) => sameColDepth.get(pid) ?? 0)) + 1 : 0;
    sameColDepth.set(id, depth);
  }

  const extraHeightFor = (id: string): number => (collapsedPitfallsByParent.get(id)?.length ? 26 : 0);

  // 3. Pass 1 (Left -> Right): Barycenter vertical alignment to upstream parents
  const yById = new Map<string, number>();
  for (let col = 0; col < totalCols; col += 1) {
    const colIds = nodesByCol[col];
    if (colIds.length === 0) continue;

    // Sort by barycenter of placed earlier-column parents (respecting intra-column topological order)
    const desiredY = new Map<string, number>();
    for (const id of colIds) {
      const prevParents = (index.parents.get(id) ?? []).filter(
        (pid) => visibleSet.has(pid) && (colById.get(pid) ?? col) < col && yById.has(pid),
      );
      if (prevParents.length > 0) {
        const avg = prevParents.reduce((sum, pid) => sum + yById.get(pid)!, 0) / prevParents.length;
        desiredY.set(id, avg);
      }
    }

    // Propagate parent barycenter down to same-column children that lack direct cross-column parents
    for (const id of colIds) {
      if (desiredY.has(id)) continue;
      const sameParents = (index.parents.get(id) ?? []).filter(
        (pid) => visibleSet.has(pid) && colById.get(pid) === col && desiredY.has(pid),
      );
      if (sameParents.length > 0) {
        desiredY.set(id, Math.max(...sameParents.map((pid) => desiredY.get(pid)!)) + 1);
      }
    }

    // Topological sort within this column using desiredY as priority key
    const indeg = new Map<string, number>();
    const localSet = new Set(colIds);
    for (const id of colIds) {
      const deg = (index.parents.get(id) ?? []).filter((pid) => localSet.has(pid)).length;
      indeg.set(id, deg);
    }
    const ready = colIds.filter((id) => (indeg.get(id) ?? 0) === 0);
    const orderedCol: string[] = [];
    const cmpPriority = (a: string, b: string) => {
      const ya = desiredY.has(a) ? desiredY.get(a)! : Number.POSITIVE_INFINITY;
      const yb = desiredY.has(b) ? desiredY.get(b)! : Number.POSITIVE_INFINITY;
      if (Math.abs(ya - yb) > 0.5) return ya - yb;
      const ma = mainlineNodeIds.has(a) ? 0 : 1;
      const mb = mainlineNodeIds.has(b) ? 0 : 1;
      if (ma !== mb) return ma - mb;
      return index.compareIds(a, b);
    };
    while (ready.length > 0) {
      ready.sort(cmpPriority);
      const id = ready.shift()!;
      orderedCol.push(id);
      for (const cid of index.children.get(id) ?? []) {
        if (!localSet.has(cid)) continue;
        const nextDeg = (indeg.get(cid) ?? 1) - 1;
        indeg.set(cid, nextDeg);
        if (nextDeg === 0) ready.push(cid);
      }
    }
    if (orderedCol.length < colIds.length) {
      const seen = new Set(orderedCol);
      for (const id of colIds) {
        if (!seen.has(id)) orderedCol.push(id);
      }
    }
    nodesByCol[col] = orderedCol;

    let cursorY = FLOW_PAD_TOP;
    for (const id of orderedCol) {
      const target = desiredY.get(id);
      const placedY = target !== undefined ? Math.max(cursorY, target) : cursorY;
      yById.set(id, placedY);
      cursorY = placedY + FLOW_CARD_H + FLOW_ROW_GAP + extraHeightFor(id);
    }
  }

  // 4. Pass 2 (Right -> Left): Gently pull root/parent cards down toward their downstream children if space allows
  for (let col = totalCols - 2; col >= 0; col -= 1) {
    const colIds = nodesByCol[col];
    for (let i = colIds.length - 1; i >= 0; i -= 1) {
      const id = colIds[i];
      const hasPrevParent = (index.parents.get(id) ?? []).some(
        (pid) => visibleSet.has(pid) && (colById.get(pid) ?? col) < col,
      );
      if (hasPrevParent) continue;
      const nextChildren = (index.children.get(id) ?? []).filter(
        (cid) => visibleSet.has(cid) && (colById.get(cid) ?? col) > col && yById.has(cid),
      );
      if (nextChildren.length === 0) continue;
      const avgChildY = nextChildren.reduce((s, cid) => s + yById.get(cid)!, 0) / nextChildren.length;
      const curY = yById.get(id)!;
      if (avgChildY <= curY + 8) continue;
      const nextSiblingY =
        i + 1 < colIds.length
          ? yById.get(colIds[i + 1])! - (FLOW_CARD_H + FLOW_ROW_GAP + extraHeightFor(id))
          : avgChildY;
      const shiftedY = Math.min(avgChildY, nextSiblingY);
      if (shiftedY > curY) {
        yById.set(id, shiftedY);
      }
    }
  }

  // 5. Build placed node objects with exact pixel boxes
  const placedMap = new Map<string, FlowchartPlacedNode>();
  const placedNodes: FlowchartPlacedNode[] = [];
  for (let col = 0; col < totalCols; col += 1) {
    for (const id of nodesByCol[col]) {
      const placed: FlowchartPlacedNode = {
        id,
        col,
        x: FLOW_PAD_X + col * FLOW_COL_W,
        y: yById.get(id) ?? FLOW_PAD_TOP,
        width: FLOW_CARD_W,
        height: FLOW_CARD_H,
        isMainline: mainlineNodeIds.has(id),
        collapsedPitfalls: collapsedPitfallsByParent.get(id) ?? [],
      };
      placedMap.set(id, placed);
      placedNodes.push(placed);
    }
  }

  // 6. Compute pixel-exact SVG paths anchored strictly to card edges (zero floating / zero card slicing)
  const mainlineEdgeKeys = new Set<string>();
  const visibleEdges = graph.edges
    .filter((e) => placedMap.has(e.fromId) && placedMap.has(e.toId))
    .sort((a, b) => index.compareIds(a.fromId, b.fromId) || index.compareIds(a.toId, b.toId));

  // Track left-gutter lane index per column for same-column skip edges so parallel arcs never overlap
  const sameColGutterCount = new Map<number, number>();

  const flowchartEdges: FlowchartEdge[] = visibleEdges.map((edge) => {
    const from = placedMap.get(edge.fromId)!;
    const to = placedMap.get(edge.toId)!;
    const key = `${edge.fromId}->${edge.toId}`;
    const isMainline = mainlineNodeIds.has(edge.fromId) && mainlineNodeIds.has(edge.toId);
    if (isMainline) mainlineEdgeKeys.add(key);

    if (from.col === to.col) {
      const colIds = nodesByCol[from.col];
      const fromIdx = colIds.indexOf(from.id);
      const toIdx = colIds.indexOf(to.id);
      const adjacentDown = toIdx === fromIdx + 1 && to.y > from.y;

      if (adjacentDown) {
        const x1 = from.x + from.width / 2;
        const y1 = from.y + from.height;
        const x2 = to.x + to.width / 2;
        const y2 = to.y - 3;
        const midY = (y1 + y2) / 2;
        return {
          key,
          from: edge.fromId,
          to: edge.toId,
          path: `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`,
          fromX: x1,
          fromY: y1,
          toX: x2,
          toY: y2,
          isSameColumn: true,
          isMainline,
        };
      }

      // Non-adjacent same-column edge: route cleanly down the left corridor outside all cards
      const laneIdx = sameColGutterCount.get(from.col) ?? 0;
      sameColGutterCount.set(from.col, laneIdx + 1);
      const gutterOffset = Math.min(26, 14 + (laneIdx % 3) * 6);
      const x1 = from.x;
      const y1 = from.y + from.height * 0.62;
      const x2 = to.x - 3;
      const y2 = to.y + to.height * 0.38;
      const railX = Math.max(8, from.x - gutterOffset);
      const r = 10;
      const dir = y2 >= y1 ? 1 : -1;
      const path =
        Math.abs(y2 - y1) > r * 2.5
          ? `M ${x1} ${y1} L ${railX + r} ${y1} Q ${railX} ${y1} ${railX} ${y1 + dir * r} L ${railX} ${y2 - dir * r} Q ${railX} ${y2} ${railX + r} ${y2} L ${x2} ${y2}`
          : `M ${x1} ${y1} C ${railX} ${y1}, ${railX} ${y2}, ${x2} ${y2}`;

      return {
        key,
        from: edge.fromId,
        to: edge.toId,
        path,
        fromX: x1,
        fromY: y1,
        toX: x2,
        toY: y2,
        isSameColumn: true,
        isMainline,
      };
    }

    if (from.col < to.col) {
      const x1 = from.x + from.width;
      const y1 = from.y + from.height / 2;
      const x2 = to.x - 3;
      const y2 = to.y + to.height / 2;
      const dx = x2 - x1;

      if (to.col - from.col === 1) {
        const c = Math.max(28, dx * 0.48);
        return {
          key,
          from: edge.fromId,
          to: edge.toId,
          path: `M ${x1} ${y1} C ${x1 + c} ${y1}, ${x2 - c} ${y2}, ${x2} ${y2}`,
          fromX: x1,
          fromY: y1,
          toX: x2,
          toY: y2,
          isSameColumn: false,
          isMainline,
        };
      }

      // Multi-column skip edge: check if any intermediate card blocks the straight midpoint
      const midY = (y1 + y2) / 2;
      let blocked = false;
      for (let c = from.col + 1; c < to.col; c += 1) {
        for (const nid of nodesByCol[c]) {
          const pn = placedMap.get(nid)!;
          if (midY >= pn.y - 8 && midY <= pn.y + pn.height + 8) {
            blocked = true;
            break;
          }
        }
        if (blocked) break;
      }
      const bendOffset = blocked ? (y1 <= y2 ? -54 : 54) : 0;
      const cpY = midY + bendOffset;
      return {
        key,
        from: edge.fromId,
        to: edge.toId,
        path: `M ${x1} ${y1} C ${x1 + dx * 0.32} ${cpY}, ${x2 - dx * 0.32} ${cpY}, ${x2} ${y2}`,
        fromX: x1,
        fromY: y1,
        toX: x2,
        toY: y2,
        isSameColumn: false,
        isMainline,
      };
    }

    // Backward edge (from.col > to.col, e.g. after manual stage reordering)
    const x1 = from.x + from.width / 2;
    const y1 = from.y;
    const x2 = to.x + to.width / 2;
    const y2 = to.y;
    const archY = Math.max(8, Math.min(y1, y2) - 36);
    return {
      key,
      from: edge.fromId,
      to: edge.toId,
      path: `M ${x1} ${y1} C ${x1} ${archY}, ${x2} ${archY}, ${x2} ${y2 - 3}`,
      fromX: x1,
      fromY: y1,
      toX: x2,
      toY: y2 - 3,
      isSameColumn: false,
      isMainline,
    };
  });

  // 7. Build column metadata & compute tight canvas bounds
  const columns: FlowchartColumn[] = [];
  for (let col = 0; col < totalCols; col += 1) {
    const stage = col < sortedStages.length ? sortedStages[col] : null;
    const colNodeObjs = nodesByCol[col].map((id) => index.nodes.get(id)!);
    columns.push({
      col,
      stage,
      title: stage ? stage.title : '未分阶段',
      color: stage?.color || STAGE_FALLBACK_COLORS[col % STAGE_FALLBACK_COLORS.length],
      x: FLOW_PAD_X + col * FLOW_COL_W - FLOW_COL_GAP / 2,
      width: FLOW_COL_W,
      nodeCount: colNodeObjs.length,
      verifiedCount: colNodeObjs.filter((n) => n.status === 'verified').length,
    });
  }

  const maxBottom = placedNodes.reduce(
    (max, n) => Math.max(max, n.y + n.height + (n.collapsedPitfalls.length ? 26 : 0)),
    FLOW_PAD_TOP + FLOW_CARD_H,
  );
  const canvasWidth = Math.max(640, FLOW_PAD_X * 2 + totalCols * FLOW_COL_W - FLOW_COL_GAP);
  const canvasHeight = Math.max(360, maxBottom + FLOW_PAD_BOTTOM);

  return {
    columns,
    nodes: placedNodes,
    edges: flowchartEdges,
    mainlineNodeIds,
    mainlineEdgeKeys,
    hiddenRejectedCount: hiddenIds.size,
    canvasWidth,
    canvasHeight,
  };
}
