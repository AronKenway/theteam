import { describe, expect, it } from 'vitest';
import type { ResearchGraph, ResearchNode, ResearchStage } from '@theteam/shared';
import { computeContextScope, deriveNodeSummary, layoutResearchFlowchart, layoutResearchGraph } from './research-layout';

const stages: ResearchStage[] = [
  { id: 's1', workspaceId: 'w', title: '阶段一', orderIndex: 0 },
  { id: 's2', workspaceId: 'w', title: '阶段二', orderIndex: 1 },
];

function node(id: string, createdAt: string, stageId?: string, status: ResearchNode['status'] = 'exploring'): ResearchNode {
  return {
    id,
    workspaceId: 'w',
    stageId,
    title: id,
    status,
    cardMd: '',
    publishedCardMd: '',
    cardVersion: 0,
    metrics: {},
    rejectReason: '',
    rejectEvidence: '',
    reconsiderWhen: '',
    tombstoneConfirmed: false,
    createdAt,
    updatedAt: createdAt,
  };
}

function graph(nodes: ResearchNode[], edges: Array<[string, string]> = []): ResearchGraph {
  return {
    workspaceId: 'w',
    enabled: true,
    stages,
    nodes,
    edges: edges.map(([fromId, toId]) => ({ workspaceId: 'w', fromId, toId })),
    nodeTasks: {},
  };
}

describe('research layout', () => {
  it('lays out a linear chain by stage columns and stable rows', () => {
    const result = layoutResearchGraph(graph([
      node('a', '2026-01-01T00:00:00.000Z', 's1'),
      node('b', '2026-01-01T00:00:01.000Z', 's1'),
      node('c', '2026-01-01T00:00:02.000Z', 's2'),
    ], [['a', 'b'], ['b', 'c']]));
    expect(result.cols).toBe(3);
    expect(result.nodes).toEqual([
      { id: 'a', col: 0, row: 0, lane: 0 },
      { id: 'b', col: 0, row: 1, lane: 1 },
      { id: 'c', col: 1, row: 0, lane: 0 },
    ]);
    expect(result.edges).toHaveLength(2);
  });

  it('keeps branches, merges, isolated nodes, and unassigned nodes deterministic', () => {
    const g = graph([
      node('root', '2026-01-01T00:00:00.000Z', 's1'),
      node('left', '2026-01-01T00:00:01.000Z', 's1'),
      node('right', '2026-01-01T00:00:02.000Z', 's1'),
      node('merge', '2026-01-01T00:00:03.000Z', 's2'),
      node('isolated', '2026-01-01T00:00:04.000Z'),
    ], [['root', 'left'], ['root', 'right'], ['left', 'merge'], ['right', 'merge']]);
    const first = layoutResearchGraph(g);
    expect(first.nodes.map(({ id }) => id)).toEqual(['root', 'left', 'right', 'merge', 'isolated']);
    expect(first.nodes.find(({ id }) => id === 'isolated')).toMatchObject({ col: 2, row: 0, lane: 0 });
    expect(layoutResearchGraph(g)).toEqual(first);
  });

  it('matches the backend ancestor and rejected side-branch scope for a diamond', () => {
    const g = graph([
      node('root', '2026-01-01T00:00:00.000Z', 's1'),
      node('left', '2026-01-01T00:00:01.000Z', 's1'),
      node('right', '2026-01-01T00:00:02.000Z', 's1'),
      node('leftDead', '2026-01-01T00:00:03.000Z', 's1', 'rejected'),
      node('rightDead', '2026-01-01T00:00:04.000Z', 's1', 'rejected'),
      node('merge', '2026-01-01T00:00:05.000Z', 's2'),
      node('deepDead', '2026-01-01T00:00:06.000Z', 's2', 'rejected'),
      node('unrelatedDead', '2026-01-01T00:00:07.000Z', 's1', 'rejected'),
    ], [
      ['root', 'left'], ['root', 'right'], ['left', 'leftDead'], ['right', 'rightDead'],
      ['left', 'merge'], ['right', 'merge'], ['merge', 'deepDead'],
    ]);
    expect(computeContextScope(g, 'merge')).toEqual({
      ancestorIds: ['root', 'left', 'right'],
      pitfallIds: ['deepDead', 'leftDead', 'rightDead'],
    });
    expect(computeContextScope(g, 'merge')).toEqual(computeContextScope(g, 'merge'));
  });

  it('returns an empty scope for an unknown node', () => {
    expect(computeContextScope(graph([node('a', '2026-01-01T00:00:00.000Z')]), 'missing')).toEqual({
      ancestorIds: [],
      pitfallIds: [],
    });
  });

  it('produces pixel-exact flowchart layout with barycenter alignment, mainline detection, and collapsed pitfalls', () => {
    const g = graph(
      [
        node('r1', '2026-01-01T00:00:00.000Z', 's1', 'verified'),
        node('r2', '2026-01-01T00:00:01.000Z', 's1', 'verified'),
        node('dead1', '2026-01-01T00:00:02.000Z', 's1', 'rejected'),
        node('c2', '2026-01-01T00:00:03.000Z', 's2', 'active'),
      ],
      [
        ['r1', 'dead1'],
        ['r2', 'c2'],
      ],
    );
    const collapsed = layoutResearchFlowchart(g, { collapseRejected: true });
    // Empty unassigned column is omitted when all visible nodes have stages
    expect(collapsed.columns).toHaveLength(2);
    expect(collapsed.hiddenRejectedCount).toBe(1);
    const r1Placed = collapsed.nodes.find((n) => n.id === 'r1')!;
    const r2Placed = collapsed.nodes.find((n) => n.id === 'r2')!;
    const c2Placed = collapsed.nodes.find((n) => n.id === 'c2')!;
    expect(r1Placed.collapsedPitfalls.map((p) => p.id)).toEqual(['dead1']);
    // Child c2 aligns horizontally with its parent r2 in the previous column
    expect(c2Placed.y).toBe(r2Placed.y);
    // Active frontier & its ancestors are marked as mainline
    expect(collapsed.mainlineNodeIds.has('c2')).toBe(true);
    expect(collapsed.mainlineNodeIds.has('r2')).toBe(true);
    expect(collapsed.mainlineNodeIds.has('r1')).toBe(false);
    // Edge anchors attach directly to exact card edges
    expect(collapsed.edges).toHaveLength(1);
    expect(collapsed.edges[0].fromX).toBe(r2Placed.x + r2Placed.width);
    expect(collapsed.edges[0].toX).toBe(c2Placed.x - 3);

    // Expanding parent pitfalls reveals dead1 again
    const expanded = layoutResearchFlowchart(g, {
      collapseRejected: true,
      expandedPitfallParents: new Set(['r1']),
    });
    expect(expanded.hiddenRejectedCount).toBe(0);
    expect(expanded.nodes.some((n) => n.id === 'dead1')).toBe(true);

    // deriveNodeSummary skips generic headings and extracts substantive text
    const nWithCard = { ...node('x', '2026-01-01T00:00:00.000Z', 's1'), cardMd: '## 结论\n- **SSIM** 提升至 0.66' };
    expect(deriveNodeSummary(nWithCard)).toBe('SSIM 提升至 0.66');
  });

  it('keeps compact stages single-column and expands crowded stages into balanced multi-column swimlanes', () => {
    const denseNodes: ResearchNode[] = [
      node('d0', '2026-01-01T00:00:00.000Z', 's1', 'verified'),
      node('d1', '2026-01-01T00:00:01.000Z', 's1', 'verified'),
      ...Array.from({ length: 7 }, (_, i) =>
        node(`sib-${i}`, `2026-01-01T00:00:0${i + 2}.000Z`, 's1', i === 0 ? 'active' : 'exploring'),
      ),
      node('out1', '2026-01-01T00:00:20.000Z', 's2', 'verified'),
      node('out2', '2026-01-01T00:00:21.000Z', 's2', 'verified'),
    ];
    const denseEdges: Array<[string, string]> = [
      ['d0', 'd1'],
      ...Array.from({ length: 7 }, (_, i): [string, string] => ['d1', `sib-${i}`]),
      ['sib-0', 'out1'],
      ['out1', 'out2'],
    ];
    const res = layoutResearchFlowchart(graph(denseNodes, denseEdges), { maxRowsPerSubCol: 5 });
    expect(res.columns).toHaveLength(2);
    // Stage 1 (9 nodes) coalesces sparse depths d0+d1 into 1 spine sub-col, then splits 7 siblings into 4 + 3 = 3 sub-columns
    expect(res.columns[0].subColCount).toBe(3);
    // Stage 2 (2 nodes <= 5) stays compact in 1 sub-column even with an internal edge out1 -> out2
    expect(res.columns[1].subColCount).toBe(1);
    const d0 = res.nodes.find((n) => n.id === 'd0')!;
    const d1 = res.nodes.find((n) => n.id === 'd1')!;
    const sib0 = res.nodes.find((n) => n.id === 'sib-0')!;
    const sib6 = res.nodes.find((n) => n.id === 'sib-6')!;
    const out1 = res.nodes.find((n) => n.id === 'out1')!;
    const out2 = res.nodes.find((n) => n.id === 'out2')!;
    // Coalesced spine keeps parent strictly above child
    expect(d0.col).toBe(d1.col);
    expect(d1.y).toBeGreaterThan(d0.y);
    // Oversized sibling bucket expands rightwards across 2 sub-columns
    expect(sib0.col).toBeGreaterThan(d1.col);
    expect(sib6.col).toBeGreaterThan(sib0.col);
    // Compact Stage 2 keeps parent out1 above child out2 in the same column
    expect(out1.col).toBe(out2.col);
    expect(out2.y).toBeGreaterThan(out1.y);
    // Unified stage container spans all sub-columns cleanly
    expect(res.columns[0].x).toBeLessThan(d0.x);
    expect(res.columns[0].x + res.columns[0].width).toBeGreaterThan(sib6.x + sib6.width);
  });
});

