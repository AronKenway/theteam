import type { ResearchGraph, ResearchNode } from '@theteam/shared';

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
  // A malformed graph should still render deterministically rather than dropping nodes.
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
  // The backend applies PITFALL_FULL_LIMIT while deciding how many confirmed tombstones
  // receive their full block. The scope itself contains every side branch, including
  // one-line and budget-limited entries, so the count stays in sync with the context pack.
  void PITFALL_FULL_LIMIT;
  return { ancestorIds, pitfallIds: pathPitfalls(index, nodeId) };
}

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
    const node = index.nodes.get(id)!;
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

