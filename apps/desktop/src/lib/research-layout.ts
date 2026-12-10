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
  /** Exact left pixel of the unified stage swimlane container */
  x: number;
  /** Exact width spanning all sub-columns belonging to this stage */
  width: number;
  /** Number of horizontal sub-columns inside this stage swimlane */
  subColCount: number;
  nodeCount: number;
  verifiedCount: number;
}

export interface FlowchartPlacedNode {
  id: string;
  /** Global sub-column index across all stages */
  col: number;
  /** Stage swimlane index */
  stageIndex: number;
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

export const FLOW_CARD_W = 228;
export const FLOW_CARD_H = 90;
export const FLOW_SUBCOL_GAP = 54;
export const FLOW_STAGE_GAP = 76;
export const FLOW_COL_GAP = FLOW_STAGE_GAP;
export const FLOW_COL_W = FLOW_CARD_W + FLOW_STAGE_GAP;
export const FLOW_ROW_GAP = 16;
export const FLOW_PAD_X = 32;
export const FLOW_PAD_TOP = 20;
export const FLOW_PAD_BOTTOM = 40;
export const DEFAULT_MAX_ROWS_PER_SUBCOL = 5;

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
 * even before AI optimization has populated `node.summary`.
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
 * Pixel-exact, multi-column stage swimlane flowchart layout for ResearchCanvas:
 * - Automatically expands each stage horizontally into multiple sub-columns based on
 *   intra-stage topological depth + balanced parallel sibling splitting (maxRowsPerSubCol),
 *   transforming tall skinny towers into balanced widescreen metro maps.
 * - Aligns child nodes horizontally with their parents across sub-columns (2-pass barycenter).
 * - Anchors edges strictly to card port pixels with obstacle-aware Bezier routing.
 * - Collapses dead-end rejected branches into compact pitfall pills on their live parent card.
 */
export function layoutResearchFlowchart(
  graph: ResearchGraph,
  options?: {
    collapseRejected?: boolean;
    expandedPitfallParents?: Set<string>;
    maxRowsPerSubCol?: number;
  },
): ResearchFlowchartLayout {
  const collapseRejected = options?.collapseRejected ?? true;
  const expandedParents = options?.expandedPitfallParents ?? new Set<string>();
  const maxRowsPerSubCol = Math.max(2, options?.maxRowsPerSubCol ?? DEFAULT_MAX_ROWS_PER_SUBCOL);

  const index = graphIndex(graph);
  const sortedStages = [...graph.stages].sort(
    (a, b) => a.orderIndex - b.orderIndex || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  // 1. Identify mainline nodes (active frontier, or latest verified/exploring leaves + ancestors)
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
        hiddenIds.add(n.id);
      }
    }
    for (const list of collapsedPitfallsByParent.values()) {
      list.sort(byCreatedThenId);
    }
  }

  const visibleNodes = graph.nodes.filter((n) => !hiddenIds.has(n.id));
  const visibleSet = new Set(visibleNodes.map((n) => n.id));
  const stageIdxMap = new Map(sortedStages.map((s, idx) => [s.id, idx]));
  const hasUnassigned = visibleNodes.some((n) => !n.stageId || !stageIdxMap.has(n.stageId));
  const totalStageBuckets = Math.max(1, sortedStages.length + (hasUnassigned ? 1 : 0));
  const unassignedStageIdx = sortedStages.length;

  const order = topologicalOrder(index).filter((id) => visibleSet.has(id));
  const stageIndexById = new Map<string, number>();
  const stageNodeLists: string[][] = Array.from({ length: totalStageBuckets }, () => []);
  for (const id of order) {
    const n = index.nodes.get(id)!;
    const sIdx = n.stageId && stageIdxMap.has(n.stageId) ? stageIdxMap.get(n.stageId)! : unassignedStageIdx;
    stageIndexById.set(id, sIdx);
    stageNodeLists[sIdx].push(id);
  }

  // 3. Expand each stage into 1..N horizontal sub-columns (by intra-stage depth + balanced sibling splits)
  const subColNodes: string[][] = [];
  const subColX: number[] = [];
  const colById = new Map<string, number>();
  const columns: FlowchartColumn[] = [];

  let cursorX = FLOW_PAD_X;
  for (let sIdx = 0; sIdx < totalStageBuckets; sIdx += 1) {
    const stage = sIdx < sortedStages.length ? sortedStages[sIdx] : null;
    const sNodes = stageNodeLists[sIdx];
    const stageLocalSet = new Set(sNodes);
    const stageStartSubCol = subColNodes.length;

    if (sNodes.length === 0) {
      subColNodes.push([]);
      subColX.push(cursorX);
    } else if (sNodes.length <= maxRowsPerSubCol) {
      // Compact stages stay in a single clean column to preserve horizontal breathing room
      const gCol = subColNodes.length;
      subColNodes.push([...sNodes]);
      subColX.push(cursorX);
      for (const nid of sNodes) colById.set(nid, gCol);
    } else {
      // Crowded stages expand horizontally into balanced sub-columns:
      // 1) Group by intra-stage topological depth so parent -> child flows left-to-right
      // 2) Coalesce adjacent sparse depths (<= maxRowsPerSubCol) to avoid wasteful 1-card columns
      // 3) Split oversized sibling buckets evenly across consecutive sub-columns
      const localDepth = new Map<string, number>();
      let maxDepth = 0;
      for (const id of sNodes) {
        const sameStageParents = (index.parents.get(id) ?? []).filter((pid) => stageLocalSet.has(pid));
        const d = sameStageParents.length
          ? Math.max(...sameStageParents.map((pid) => localDepth.get(pid) ?? 0)) + 1
          : 0;
        localDepth.set(id, d);
        if (d > maxDepth) maxDepth = d;
      }

      const depthBuckets: string[][] = Array.from({ length: maxDepth + 1 }, () => []);
      for (const id of sNodes) {
        depthBuckets[localDepth.get(id) ?? 0].push(id);
      }

      const pushSubCol = (slice: string[]) => {
        if (slice.length === 0) return;
        const gCol = subColNodes.length;
        const x = gCol === stageStartSubCol ? cursorX : subColX[gCol - 1] + FLOW_CARD_W + FLOW_SUBCOL_GAP;
        subColNodes.push(slice);
        subColX.push(x);
        for (const nid of slice) colById.set(nid, gCol);
      };

      let pendingSparse: string[] = [];
      for (const bucket of depthBuckets) {
        if (bucket.length === 0) continue;
        bucket.sort((a, b) => {
          const ma = mainlineNodeIds.has(a) ? 0 : 1;
          const mb = mainlineNodeIds.has(b) ? 0 : 1;
          if (ma !== mb) return ma - mb;
          return index.compareIds(a, b);
        });

        if (bucket.length <= maxRowsPerSubCol) {
          if (pendingSparse.length > 0 && pendingSparse.length + bucket.length <= maxRowsPerSubCol) {
            pendingSparse.push(...bucket);
          } else {
            if (pendingSparse.length > 0) pushSubCol(pendingSparse);
            pendingSparse = [...bucket];
          }
        } else {
          if (pendingSparse.length > 0) {
            pushSubCol(pendingSparse);
            pendingSparse = [];
          }
          const splits = Math.max(1, Math.ceil(bucket.length / maxRowsPerSubCol));
          const perSplit = Math.ceil(bucket.length / splits);
          for (let k = 0; k < splits; k += 1) {
            pushSubCol(bucket.slice(k * perSplit, (k + 1) * perSplit));
          }
        }
      }
      if (pendingSparse.length > 0) pushSubCol(pendingSparse);
    }

    const stageEndSubCol = subColNodes.length - 1;
    const firstX = subColX[stageStartSubCol];
    const lastX = subColX[stageEndSubCol];
    const stageNodeObjs = sNodes.map((id) => index.nodes.get(id)!);
    const padSide = 16;

    columns.push({
      col: sIdx,
      stage,
      title: stage ? stage.title : '未分阶段',
      color: stage?.color || STAGE_FALLBACK_COLORS[sIdx % STAGE_FALLBACK_COLORS.length],
      x: firstX - padSide,
      width: lastX + FLOW_CARD_W - firstX + padSide * 2,
      subColCount: stageEndSubCol - stageStartSubCol + 1,
      nodeCount: stageNodeObjs.length,
      verifiedCount: stageNodeObjs.filter((n) => n.status === 'verified').length,
    });

    cursorX = lastX + FLOW_CARD_W + FLOW_STAGE_GAP;
  }

  const totalSubCols = subColNodes.length;
  const extraHeightFor = (id: string): number => (collapsedPitfallsByParent.get(id)?.length ? 24 : 0);

  // 4. Pass 1 (Left -> Right): Barycenter vertical alignment across all global sub-columns
  const yById = new Map<string, number>();
  for (let gCol = 0; gCol < totalSubCols; gCol += 1) {
    const colIds = subColNodes[gCol];
    if (colIds.length === 0) continue;

    const desiredY = new Map<string, number>();
    for (const id of colIds) {
      const prevParents = (index.parents.get(id) ?? []).filter(
        (pid) => visibleSet.has(pid) && (colById.get(pid) ?? gCol) < gCol && yById.has(pid),
      );
      if (prevParents.length > 0) {
        const avg = prevParents.reduce((sum, pid) => sum + yById.get(pid)!, 0) / prevParents.length;
        desiredY.set(id, avg);
      }
    }

    // Topologically sort within sub-column using upstream barycenter priority so intra-column
    // parent -> child chains always flow cleanly top-to-bottom.
    const comparePriority = (a: string, b: string) => {
      const ya = desiredY.has(a) ? desiredY.get(a)! : Number.POSITIVE_INFINITY;
      const yb = desiredY.has(b) ? desiredY.get(b)! : Number.POSITIVE_INFINITY;
      if (Math.abs(ya - yb) > 0.5) return ya - yb;
      const ma = mainlineNodeIds.has(a) ? 0 : 1;
      const mb = mainlineNodeIds.has(b) ? 0 : 1;
      if (ma !== mb) return ma - mb;
      return index.compareIds(a, b);
    };
    const colSet = new Set(colIds);
    const indeg = new Map<string, number>();
    for (const id of colIds) {
      indeg.set(id, (index.parents.get(id) ?? []).filter((pid) => colSet.has(pid)).length);
    }
    const ready = colIds.filter((id) => indeg.get(id) === 0);
    const sortedCol: string[] = [];
    while (ready.length > 0) {
      ready.sort(comparePriority);
      const id = ready.shift()!;
      sortedCol.push(id);
      for (const cid of index.children.get(id) ?? []) {
        if (!colSet.has(cid)) continue;
        const nextDeg = (indeg.get(cid) ?? 1) - 1;
        indeg.set(cid, nextDeg);
        if (nextDeg === 0) ready.push(cid);
      }
    }
    if (sortedCol.length < colIds.length) {
      const placedSet = new Set(sortedCol);
      sortedCol.push(...colIds.filter((id) => !placedSet.has(id)).sort(comparePriority));
    }
    subColNodes[gCol] = sortedCol;

    // Place cleanly: if all nodes share a common parent high up, pack neatly from top so height stays compact
    let cursorY = FLOW_PAD_TOP;
    for (const id of sortedCol) {
      const target = desiredY.get(id);
      // Avoid pushing a multi-row sibling column way down the screen when its parent sits mid-column
      const placedY =
        target !== undefined && sortedCol.length <= 2 ? Math.max(cursorY, target) : cursorY;
      yById.set(id, placedY);
      cursorY = placedY + FLOW_CARD_H + FLOW_ROW_GAP + extraHeightFor(id);
    }
  }

  // 5. Pass 2 (Right -> Left): Center sparse parent columns gently against their multi-row children
  for (let gCol = totalSubCols - 2; gCol >= 0; gCol -= 1) {
    const colIds = subColNodes[gCol];
    for (let i = colIds.length - 1; i >= 0; i -= 1) {
      const id = colIds[i];
      const hasPrevParent = (index.parents.get(id) ?? []).some(
        (pid) => visibleSet.has(pid) && (colById.get(pid) ?? gCol) < gCol,
      );
      if (hasPrevParent && colIds.length > 2) continue;
      const nextChildren = (index.children.get(id) ?? []).filter(
        (cid) => visibleSet.has(cid) && (colById.get(cid) ?? gCol) > gCol && yById.has(cid),
      );
      if (nextChildren.length === 0) continue;
      const avgChildY = nextChildren.reduce((s, cid) => s + yById.get(cid)!, 0) / nextChildren.length;
      const curY = yById.get(id)!;
      if (avgChildY <= curY + 8) continue;
      const nextSiblingLimit =
        i + 1 < colIds.length
          ? yById.get(colIds[i + 1])! - (FLOW_CARD_H + FLOW_ROW_GAP + extraHeightFor(id))
          : avgChildY;
      const shiftedY = Math.min(avgChildY, nextSiblingLimit);
      if (shiftedY > curY) {
        yById.set(id, shiftedY);
      }
    }
  }

  // 6. Build placed node objects with exact pixel boxes
  const placedMap = new Map<string, FlowchartPlacedNode>();
  const placedNodes: FlowchartPlacedNode[] = [];
  for (let gCol = 0; gCol < totalSubCols; gCol += 1) {
    const x = subColX[gCol];
    for (const id of subColNodes[gCol]) {
      const placed: FlowchartPlacedNode = {
        id,
        col: gCol,
        stageIndex: stageIndexById.get(id) ?? 0,
        x,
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

  // 7. Compute pixel-exact SVG paths anchored strictly to card edges
  const mainlineEdgeKeys = new Set<string>();
  const visibleEdges = graph.edges
    .filter((e) => placedMap.has(e.fromId) && placedMap.has(e.toId))
    .sort((a, b) => index.compareIds(a.fromId, b.fromId) || index.compareIds(a.toId, b.toId));

  const sameColGutterCount = new Map<number, number>();
  let skipArcIndex = 0;

  const flowchartEdges: FlowchartEdge[] = visibleEdges.map((edge) => {
    const from = placedMap.get(edge.fromId)!;
    const to = placedMap.get(edge.toId)!;
    const key = `${edge.fromId}->${edge.toId}`;
    const isMainline = mainlineNodeIds.has(edge.fromId) && mainlineNodeIds.has(edge.toId);
    if (isMainline) mainlineEdgeKeys.add(key);

    if (from.col === to.col) {
      const colIds = subColNodes[from.col];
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

      const laneIdx = sameColGutterCount.get(from.col) ?? 0;
      sameColGutterCount.set(from.col, laneIdx + 1);
      const gutterOffset = Math.min(24, 12 + (laneIdx % 3) * 5);
      const x1 = from.x;
      const y1 = from.y + from.height * 0.62;
      const x2 = to.x - 3;
      const y2 = to.y + to.height * 0.38;
      const railX = Math.max(8, from.x - gutterOffset);
      const r = 9;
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
        const c = Math.max(22, dx * 0.46);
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

      // Multi-subcolumn skip edge: bow smoothly through a clear upper/lower corridor if blocked
      const midY = (y1 + y2) / 2;
      let minBlockY = Number.POSITIVE_INFINITY;
      let maxBlockY = Number.NEGATIVE_INFINITY;
      let blocked = false;
      for (let c = from.col + 1; c < to.col; c += 1) {
        for (const nid of subColNodes[c]) {
          const pn = placedMap.get(nid)!;
          if (pn.y < minBlockY) minBlockY = pn.y;
          if (pn.y + pn.height > maxBlockY) maxBlockY = pn.y + pn.height;
          if (midY >= pn.y - 6 && midY <= pn.y + pn.height + 6) {
            blocked = true;
          }
        }
      }
      let cpY = midY;
      if (blocked) {
        const idx = skipArcIndex;
        skipArcIndex += 1;
        const goAbove = y1 + y2 <= minBlockY + maxBlockY;
        cpY = goAbove
          ? Math.max(8, minBlockY - 18 - (idx % 3) * 8)
          : maxBlockY + 20 + (idx % 3) * 8;
      }
      return {
        key,
        from: edge.fromId,
        to: edge.toId,
        path: `M ${x1} ${y1} C ${x1 + dx * 0.28} ${cpY}, ${x2 - dx * 0.28} ${cpY}, ${x2} ${y2}`,
        fromX: x1,
        fromY: y1,
        toX: x2,
        toY: y2,
        isSameColumn: false,
        isMainline,
      };
    }

    // Backward edge (from.col > to.col, rare after manual stage reordering)
    const x1 = from.x + from.width / 2;
    const y1 = from.y;
    const x2 = to.x + to.width / 2;
    const y2 = to.y;
    const archY = Math.max(8, Math.min(y1, y2) - 34);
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

  const maxBottom = placedNodes.reduce(
    (max, n) => Math.max(max, n.y + n.height + (n.collapsedPitfalls.length ? 24 : 0)),
    FLOW_PAD_TOP + FLOW_CARD_H,
  );
  const lastCol = columns[columns.length - 1];
  const canvasWidth = Math.max(640, lastCol ? lastCol.x + lastCol.width + FLOW_PAD_X : 640);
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
