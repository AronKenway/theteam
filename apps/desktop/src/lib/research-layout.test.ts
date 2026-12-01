import { describe, expect, it } from 'vitest';
import type { ResearchGraph, ResearchNode, ResearchStage } from '@theteam/shared';
import { computeContextScope, layoutResearchGraph } from './research-layout';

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
});

