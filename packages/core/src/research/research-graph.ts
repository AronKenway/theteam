import { createHash } from 'node:crypto';
import type { ResearchEdge, ResearchNode, ResearchNodeStatus, ResearchStage } from '@theteam/shared';

/**
 * Pure, deterministic helpers for the research DAG.
 *
 * Every renderer here must be byte-stable for identical graph state: no relative times,
 * no volatile counters, all lists sorted by stable keys. Any non-determinism silently
 * destroys provider prompt-cache hits for everything after it.
 */

/** Universal starter stages (freely editable or replaced dynamically by AI Auto-Organize). */
export const DEFAULT_RESEARCH_STAGES = ['问题与调研', '方案设计', '核心实现', '验证与结论'];

export const RESEARCH_STAGE_PALETTE = ['#38BDF8', '#A78BFA', '#34D399', '#FBBF24', '#F472B6', '#60A5FA'];

export const PITFALL_FULL_LIMIT = 5;
export const PITFALL_TOKEN_BUDGET = 800;
export const PITFALL_ONE_LINE_LIMIT = 15;

export const STATUS_LABEL: Record<ResearchNodeStatus, string> = {
  exploring: '探索中',
  active: '主推进',
  verified: '已验证',
  rejected: '已淘汰',
};

export function byCreatedThenId(a: { createdAt: string; id: string }, b: { createdAt: string; id: string }): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export interface GraphIndex {
  nodes: Map<string, ResearchNode>;
  parents: Map<string, string[]>;
  children: Map<string, string[]>;
}

export function indexGraph(nodes: ResearchNode[], edges: ResearchEdge[]): GraphIndex {
  const map = new Map(nodes.map((n) => [n.id, n]));
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    parents.set(n.id, []);
    children.set(n.id, []);
  }
  for (const e of edges) {
    if (!map.has(e.fromId) || !map.has(e.toId)) continue;
    children.get(e.fromId)!.push(e.toId);
    parents.get(e.toId)!.push(e.fromId);
  }
  const cmp = (a: string, b: string) => byCreatedThenId(map.get(a)!, map.get(b)!);
  for (const list of parents.values()) list.sort(cmp);
  for (const list of children.values()) list.sort(cmp);
  return { nodes: map, parents, children };
}

/** True if adding from -> to would create a cycle (or is a self-loop). */
export function wouldCreateCycle(edges: ResearchEdge[], fromId: string, toId: string): boolean {
  if (fromId === toId) return true;
  const out = new Map<string, string[]>();
  for (const e of edges) {
    if (!out.has(e.fromId)) out.set(e.fromId, []);
    out.get(e.fromId)!.push(e.toId);
  }
  // Cycle iff `fromId` is reachable from `toId`.
  const stack = [toId];
  const seen = new Set<string>();
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === fromId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of out.get(cur) ?? []) stack.push(next);
  }
  return false;
}

/**
 * All ancestors of `nodeId` (union over every parent for merge nodes, deduplicated),
 * returned in a stable topological order: root first, ties broken by (createdAt, id).
 */
export function ancestorsTopo(index: GraphIndex, nodeId: string): ResearchNode[] {
  const anc = new Set<string>();
  const stack = [...(index.parents.get(nodeId) ?? [])];
  while (stack.length) {
    const cur = stack.pop()!;
    if (anc.has(cur)) continue;
    anc.add(cur);
    stack.push(...(index.parents.get(cur) ?? []));
  }
  // Kahn's algorithm restricted to the ancestor subgraph, with a deterministic ready queue.
  const indeg = new Map<string, number>();
  for (const id of anc) {
    indeg.set(id, (index.parents.get(id) ?? []).filter((p) => anc.has(p)).length);
  }
  const ready = [...anc].filter((id) => indeg.get(id) === 0);
  const out: ResearchNode[] = [];
  const cmp = (a: string, b: string) => byCreatedThenId(index.nodes.get(a)!, index.nodes.get(b)!);
  while (ready.length) {
    ready.sort(cmp);
    const id = ready.shift()!;
    out.push(index.nodes.get(id)!);
    for (const c of index.children.get(id) ?? []) {
      if (!anc.has(c)) continue;
      const d = indeg.get(c)! - 1;
      indeg.set(c, d);
      if (d === 0) ready.push(c);
    }
  }
  return out;
}

/**
 * Pitfall scope (agreed in the roundtable): for every node on the current path
 * (ancestors + current), its rejected children that are NOT themselves on the path —
 * i.e. the branches that forked off the road we walked and died.
 * Sorted by distance from the current node (nearest first), then (createdAt, id).
 */
export function pathPitfalls(index: GraphIndex, nodeId: string): Array<{ node: ResearchNode; distance: number }> {
  // BFS upwards to get distance of each path node from current node
  const dist = new Map<string, number>([[nodeId, 0]]);
  const queue = [nodeId];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const p of index.parents.get(cur) ?? []) {
      if (!dist.has(p)) {
        dist.set(p, dist.get(cur)! + 1);
        queue.push(p);
      }
    }
  }
  const found = new Map<string, number>();
  for (const [pathId, d] of dist) {
    for (const c of index.children.get(pathId) ?? []) {
      if (dist.has(c)) continue;
      const child = index.nodes.get(c)!;
      if (child.status !== 'rejected') continue;
      // distance of a pitfall = distance of the fork point + 1
      const cd = d + 1;
      if (!found.has(c) || found.get(c)! > cd) found.set(c, cd);
    }
  }
  return [...found.entries()]
    .map(([id, distance]) => ({ node: index.nodes.get(id)!, distance }))
    .sort((a, b) => a.distance - b.distance || byCreatedThenId(a.node, b.node));
}

export function renderMetrics(metrics: Record<string, string | number | boolean>): string {
  const keys = Object.keys(metrics).sort();
  if (keys.length === 0) return '';
  return keys.map((k) => `${k}=${String(metrics[k])}`).join(' · ');
}

function stageTitle(stages: Map<string, ResearchStage>, node: ResearchNode): string {
  return node.stageId ? stages.get(node.stageId)?.title ?? '' : '';
}

export function renderStagesBlock(stages: ResearchStage[]): string {
  const sorted = [...stages].sort((a, b) => a.orderIndex - b.orderIndex || (a.id < b.id ? -1 : 1));
  if (sorted.length === 0) return '';
  return [
    '# 研究主干阶段',
    '本项目以研究进度树（DAG）组织：节点是一个探索方向/方案，可分叉、汇合、验证或淘汰。你当前所在节点及其祖先路径见下方。',
    '',
    sorted.map((s, i) => `${i + 1}. ${s.title}`).join('\n'),
  ].join('\n');
}

export function renderPathBlock(ancestors: ResearchNode[], stages: ResearchStage[]): string {
  if (ancestors.length === 0) return '';
  const stageMap = new Map(stages.map((s) => [s.id, s]));
  const parts = ['# 当前研究路径 · 祖先节点已发布结论（根 → 父，拓扑序）'];
  for (const n of ancestors) {
    const st = stageTitle(stageMap, n);
    const head = `## ${st ? `[${st}] ` : ''}${n.title} · ${STATUS_LABEL[n.status]}`;
    const card = n.publishedCardMd.trim() || '（尚未发布结论）';
    const metrics = renderMetrics(n.metrics);
    parts.push([head, card, metrics ? `指标：${metrics}` : ''].filter(Boolean).join('\n'));
  }
  return parts.join('\n\n');
}

export const PITFALL_HEADER =
  '# 避坑区 · 已被证伪的分支\n以下方案已被证伪；除非出现其〈重新考虑条件〉，否则不要再提议这些方向。';

function oneLinePitfall(n: ResearchNode, stageMap: Map<string, ResearchStage>): string {
  const st = stageTitle(stageMap, n);
  const prefix = `- ${st ? `[${st}] ` : ''}${n.title}`;
  if (!n.tombstoneConfirmed) return `${prefix} · 已淘汰（原因待确认）`;
  const reason = n.rejectReason.replace(/\s+/g, ' ').trim().slice(0, 80);
  const metrics = renderMetrics(n.metrics);
  return `${prefix} · 已淘汰：${reason || '（未填写原因）'}${metrics ? ` · ${metrics}` : ''}`;
}

function fullPitfall(n: ResearchNode, stageMap: Map<string, ResearchStage>): string {
  const st = stageTitle(stageMap, n);
  const lines = [`## ${st ? `[${st}] ` : ''}${n.title}`];
  lines.push(`- 淘汰原因：${n.rejectReason.trim() || '（未填写）'}`);
  if (n.rejectEvidence.trim()) lines.push(`- 关键证据：${n.rejectEvidence.trim()}`);
  const metrics = renderMetrics(n.metrics);
  if (metrics) lines.push(`- 指标：${metrics}`);
  lines.push(`- 重新考虑条件：${n.reconsiderWhen.trim() || '（未填写；视为在当前前提下不可行）'}`);
  return lines.join('\n');
}

export function renderPitfallsBlock(
  pitfalls: Array<{ node: ResearchNode; distance: number }>,
  stages: ResearchStage[],
  estimate: (s: string) => number,
): string {
  if (pitfalls.length === 0) return '';
  const stageMap = new Map(stages.map((s) => [s.id, s]));
  const fullParts: string[] = [];
  const lineParts: string[] = [];
  let budget = PITFALL_TOKEN_BUDGET;
  let omitted = 0;
  for (const { node } of pitfalls) {
    if (node.tombstoneConfirmed && fullParts.length < PITFALL_FULL_LIMIT) {
      const full = fullPitfall(node, stageMap);
      const cost = estimate(full);
      if (cost <= budget) {
        fullParts.push(full);
        budget -= cost;
        continue;
      }
    }
    if (lineParts.length < PITFALL_ONE_LINE_LIMIT) {
      lineParts.push(oneLinePitfall(node, stageMap));
    } else {
      omitted++;
    }
  }
  const out = [PITFALL_HEADER];
  if (fullParts.length) out.push(fullParts.join('\n\n'));
  if (lineParts.length) out.push(`## 其他已淘汰分支（简要）\n${lineParts.join('\n')}`);
  if (omitted > 0) out.push(`（另有 ${omitted} 条更远的已淘汰分支未列出）`);
  return out.join('\n\n');
}

export function renderNodeBlock(node: ResearchNode, stages: ResearchStage[]): string {
  const stageMap = new Map(stages.map((s) => [s.id, s]));
  const st = stageTitle(stageMap, node);
  const lines = [`# 当前节点：${st ? `[${st}] ` : ''}${node.title} · ${STATUS_LABEL[node.status]}`];
  lines.push(node.cardMd.trim() || '（本节点结论卡片尚为空，可在推进过程中逐步沉淀）');
  const metrics = renderMetrics(node.metrics);
  if (metrics) lines.push(`指标：${metrics}`);
  if (node.status === 'rejected') {
    lines.push(`注意：本节点已被淘汰。原因：${node.rejectReason.trim() || '（待确认）'}`);
  }
  return lines.join('\n');
}

export function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}
