import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextEngine } from '../src/context/context-engine.js';
import { ancestorsTopo, indexGraph, pathPitfalls, wouldCreateCycle } from '../src/research/research-graph.js';
import {
  parseResearchDraft,
  parseResearchOrganizeProposal,
  RESEARCH_DRAFT_END,
  RESEARCH_DRAFT_START,
  RESEARCH_ORGANIZE_END,
  RESEARCH_ORGANIZE_START,
} from '../src/runtime/orchestrator.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];
const stores: HarnessStore[] = [];

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-research-data-'));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-research-repo-'));
  tempDirs.push(dataDir, repoDir);
  const store = new HarnessStore(dataDir);
  stores.push(store);
  const engine = new ContextEngine(store);
  const ws = store.createWorkspace({ name: 'NLOS', rootPath: repoDir });
  return { store, engine, ws };
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * Graph used by most tests:
 *
 *   root(正问题) ─┬─ A (rejected)
 *                 └─ B ──┬─ B1 (rejected)
 *                        └─ B2 ─── M (merge) ── cur
 *   other ────────────────────────┘
 *   other ── X (rejected)   <- forked off a path node, must be a pitfall
 *   unrelated ── Y (rejected) <- not on path, must NOT appear
 */
function buildGraph(store: HarnessStore, wsId: string) {
  store.setResearchEnabled(wsId, true);
  const stages = store.listResearchStages(wsId);
  const root = store.createResearchNode(wsId, { title: '正问题建模', stageId: stages[1].id, status: 'active' });
  const a = store.createResearchNode(wsId, { title: '方案A·同网格正演', parentIds: [root.id] });
  const b = store.createResearchNode(wsId, { title: '方案B·异网格正演', parentIds: [root.id] });
  const b1 = store.createResearchNode(wsId, { title: 'B1·粗网格', parentIds: [b.id] });
  const b2 = store.createResearchNode(wsId, { title: 'B2·细网格', parentIds: [b.id] });
  const other = store.createResearchNode(wsId, { title: '独立标定', stageId: stages[0].id });
  const x = store.createResearchNode(wsId, { title: 'X·粗标定', parentIds: [other.id] });
  const m = store.createResearchNode(wsId, { title: '汇合·联合重建', parentIds: [b2.id, other.id] });
  const cur = store.createResearchNode(wsId, { title: 'TV 正则', parentIds: [m.id], stageId: stages[2].id });
  const unrelated = store.createResearchNode(wsId, { title: '无关方向' });
  const y = store.createResearchNode(wsId, { title: 'Y·无关淘汰', parentIds: [unrelated.id] });

  store.updateResearchNode(root.id, { cardMd: '正演采用异网格以避免反演犯罪。' });
  store.publishResearchCard(root.id);
  store.updateResearchNode(a.id, {
    status: 'rejected',
    rejectReason: '同网格正演与反演构成 inverse crime，结果虚高',
    rejectEvidence: 'PSNR 虚高 6dB',
    reconsiderWhen: '有独立实测数据时可作基线',
    tombstoneConfirmed: true,
    metrics: { psnr_gap_db: 6 },
  });
  store.updateResearchNode(b1.id, { status: 'rejected' }); // unconfirmed tombstone
  store.updateResearchNode(x.id, { status: 'rejected', rejectReason: '标定误差过大', tombstoneConfirmed: true });
  store.updateResearchNode(y.id, { status: 'rejected', rejectReason: '无关', tombstoneConfirmed: true });
  return { root, a, b, b1, b2, other, x, m, cur, unrelated, y };
}

describe('research DAG', () => {
  it('detects cycles and self loops', () => {
    const edges = [
      { workspaceId: 'w', fromId: 'a', toId: 'b' },
      { workspaceId: 'w', fromId: 'b', toId: 'c' },
    ];
    expect(wouldCreateCycle(edges, 'c', 'a')).toBe(true);
    expect(wouldCreateCycle(edges, 'a', 'a')).toBe(true);
    expect(wouldCreateCycle(edges, 'a', 'c')).toBe(false);
  });

  it('rejects cyclic edges in the store and blocks deleting nodes with children', () => {
    const { store, ws } = setup();
    const g = buildGraph(store, ws.id);
    expect(() => store.addResearchEdge(g.cur.id, g.root.id)).toThrow(/环/);
    expect(() => store.deleteResearchNode(g.root.id)).toThrow(/淘汰/);
    store.deleteResearchNode(g.y.id);
    expect(store.getResearchNode(g.y.id)).toBeNull();
  });

  it('collects merge-node ancestors as a deduplicated stable topological order', () => {
    const { store, ws } = setup();
    const g = buildGraph(store, ws.id);
    const index = indexGraph(store.listResearchNodes(ws.id), store.listResearchEdges(ws.id));
    const ancNodes = ancestorsTopo(index, g.cur.id);
    const anc = ancNodes.map((n) => n.title);
    // Same-millisecond createdAt ties fall back to (random) ids, so assert set + topological validity.
    expect([...anc].sort()).toEqual(['B2·细网格', '方案B·异网格正演', '正问题建模', '汇合·联合重建', '独立标定'].sort());
    expect(new Set(anc).size).toBe(anc.length);
    const pos = new Map(ancNodes.map((n, i) => [n.id, i]));
    for (const n of ancNodes) {
      for (const p of index.parents.get(n.id) ?? []) expect(pos.get(p)!).toBeLessThan(pos.get(n.id)!);
    }
    expect(anc[anc.length - 1]).toBe('汇合·联合重建');
    // Deterministic for identical state
    expect(ancestorsTopo(index, g.cur.id).map((n) => n.id)).toEqual(ancNodes.map((n) => n.id));
  });

  it('pitfalls = rejected children forking off the path, nearest first, excluding unrelated branches', () => {
    const { store, ws } = setup();
    const g = buildGraph(store, ws.id);
    const index = indexGraph(store.listResearchNodes(ws.id), store.listResearchEdges(ws.id));
    const titles = pathPitfalls(index, g.cur.id).map((p) => p.node.title);
    expect(titles).toContain('方案A·同网格正演');
    expect(titles).toContain('B1·粗网格');
    expect(titles).toContain('X·粗标定');
    expect(titles).not.toContain('Y·无关淘汰');
    // X forks from `other` (distance 2) so it is nearer than A (forks from root, distance 4)
    expect(titles.indexOf('X·粗标定')).toBeLessThan(titles.indexOf('方案A·同网格正演'));
  });

  it('keeps linear tasks byte-identical and never injects research layers into them', async () => {
    const { store, engine, ws } = setup();
    const task = store.createTask(ws.id, 'Linear', '# Spec\nlinear');
    const before = await engine.buildPack(ws.id, task.id);
    buildGraph(store, ws.id); // enabling research + nodes must not affect unbound tasks
    const after = await engine.buildPack(ws.id, task.id);
    expect(after.renderedPromptPrefix).toBe(before.renderedPromptPrefix);
    expect(after.items.map((i) => i.id)).toEqual(before.items.map((i) => i.id));
    expect(after.researchHash).toBeUndefined();
    expect(before.items[0].id).toBe('spec');
  });

  it('assembles node context deterministically in cache-friendly order', async () => {
    const { store, engine, ws } = setup();
    const g = buildGraph(store, ws.id);
    const task = store.createTask(ws.id, 'TV', '# Spec\nTV reg');
    store.setTaskNode(task.id, g.cur.id);

    const p1 = await engine.buildPack(ws.id, task.id);
    const p2 = await engine.buildPack(ws.id, task.id);
    expect(p1.renderedPromptPrefix).toBe(p2.renderedPromptPrefix);
    expect(p1.researchHash).toBe(p2.researchHash);

    const ids = p1.items.map((i) => i.id);
    expect(ids.slice(0, 5)).toEqual(['memory', 'research-stages', 'research-path', 'research-pitfalls', 'spec']);
    expect(ids.indexOf('research-node')).toBeLessThan(ids.indexOf('handoff'));

    const text = p1.renderedPromptPrefix;
    expect(text).toContain('正演采用异网格以避免反演犯罪。'); // published ancestor card
    expect(text).toContain('有独立实测数据时可作基线'); // reconsider condition of confirmed tombstone
    expect(text).toContain('B1·粗网格 · 已淘汰（原因待确认）'); // unconfirmed -> one-liner only
    expect(text).not.toContain('Y·无关淘汰');
    expect(p1.researchSummary).toMatchObject({ nodeTitle: 'TV 正则', ancestorCount: 5, pitfallCount: 3 });
  });

  it('only exposes published ancestor cards; unpublished edits do not bust descendant cache', async () => {
    const { store, engine, ws } = setup();
    const g = buildGraph(store, ws.id);
    const task = store.createTask(ws.id, 'TV', '');
    store.setTaskNode(task.id, g.cur.id);
    const h1 = (await engine.buildPack(ws.id, task.id)).researchHash;

    store.updateResearchNode(g.root.id, { cardMd: '正演采用异网格以避免反演犯罪。补充：网格比 1.7。' });
    expect((await engine.buildPack(ws.id, task.id)).researchHash).toBe(h1);

    store.publishResearchCard(g.root.id);
    const p = await engine.buildPack(ws.id, task.id);
    expect(p.researchHash).not.toBe(h1);
    expect(p.renderedPromptPrefix).toContain('网格比 1.7');
  });

  it('unbinds node when a task moves to another workspace and resets hashes', () => {
    const { store, ws } = setup();
    const g = buildGraph(store, ws.id);
    const task = store.createTask(ws.id, 'TV', '');
    store.setTaskNode(task.id, g.cur.id);
    store.setTaskContextHash(task.id, 'codex-local', 'abc');
    const otherRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-research-other-'));
    tempDirs.push(otherRepo);
    const ws2 = store.createWorkspace({ name: 'Other', rootPath: otherRepo });
    const moved = store.moveTaskToWorkspace(task.id, ws2.id)!;
    expect(moved.nodeId).toBeUndefined();
    expect(store.getTaskContextHashes(task.id)).toEqual({});
  });

  it('renders <context_update> only in resume modes', async () => {
    const { store, engine, ws } = setup();
    const g = buildGraph(store, ws.id);
    const task = store.createTask(ws.id, 'TV', '');
    store.setTaskNode(task.id, g.cur.id);
    const pack = await engine.buildPack(ws.id, task.id);
    const req = {
      runId: 'r',
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'codex-local' as const,
      permission: 'guided' as const,
      sessionStrategy: 'resume' as const,
      userMessage: '继续',
      contextPack: pack,
      requireStructuredHandoff: false,
    };
    const delta = engine.renderDispatchPrompt(req, { resumeMode: 'same-model-delta', contextUpdate: pack.researchRendered });
    expect(delta).toContain('<context_update>');
    expect(delta).not.toContain('<myharness_context>');
    const full = engine.renderDispatchPrompt(req, { resumeMode: 'full', contextUpdate: pack.researchRendered });
    expect(full).not.toContain('<context_update>');
  });

  it('parses AI drafts from the last marker pair', () => {
    const text = `${RESEARCH_DRAFT_START}\n{"reason":"示例"}\n${RESEARCH_DRAFT_END}\n回答：\n${RESEARCH_DRAFT_START}\n\`\`\`json\n{"reason":"真实原因","reconsiderWhen":"噪声<1%","metrics":{"rmse":0.03,"可选指标名":"值"}}\n\`\`\`\n${RESEARCH_DRAFT_END}`;
    const parsed = parseResearchDraft(text)!;
    expect(parsed.reason).toBe('真实原因');
    expect(parsed.reconsiderWhen).toBe('噪声<1%');
    expect(parsed.metrics).toEqual({ rmse: 0.03 });
    expect(parseResearchDraft('nothing')).toBeNull();
  });

  it('parses and transactionally applies AI organize proposals without losing existing cardMd or creating cycles', () => {
    const { store, ws } = setup();
    store.setResearchEnabled(ws.id, true);
    const initialStages = store.listResearchStages(ws.id);
    const oldNode = store.createResearchNode(ws.id, {
      title: '旧数据资产 forward_data.mat (AMN1 追数值、AMN2 反演对照)',
      stageId: initialStages[0].id,
      status: 'verified',
      cardMd: '保留原始参数：网格 20x20，含壁面反射。',
    });

    const graphBefore = store.getResearchGraph(ws.id);
    const rawAi = [
      '说明文字',
      RESEARCH_ORGANIZE_START,
      JSON.stringify({
        rationale: '按光学诊断实际脉络重分阶段并精简人话标题',
        stages: [
          { id: initialStages[0].id, title: '实验基线', orderIndex: 0, action: 'rename' },
          { title: '窗口设计', orderIndex: 1, action: 'create' },
        ],
        nodes: [
          {
            id: oldNode.id,
            refKey: oldNode.id,
            action: 'update',
            title: '旧版仿真基线',
            summary: '20x20 网格含壁面反射基准数据',
            stageTitle: '实验基线',
            status: 'verified',
          },
          {
            refKey: 'n-win',
            action: 'create',
            title: '居中窗口选型',
            summary: '对比 60x90 与 60x120 隐藏火焰可辨识度',
            stageTitle: '窗口设计',
            status: 'active',
            parentRefs: [oldNode.id],
            cardMd: '正在对比 33 组窗口工况。',
            metrics: { cases: 33 },
          },
        ],
        edges: [
          // Attempted cycle back from child to parent must be silently skipped
          { fromRef: 'n-win', toRef: oldNode.id },
        ],
      }),
      RESEARCH_ORGANIZE_END,
    ].join('\n');

    const proposal = parseResearchOrganizeProposal(rawAi, graphBefore, {
      workspaceId: ws.id,
      mode: 'auto',
      provider: 'gemini-local',
      model: 'gemini-4-hydrogen',
    })!;
    expect(proposal).not.toBeNull();
    expect(proposal.stages).toHaveLength(2);
    expect(proposal.stages[0].action).toBe('rename');
    expect(proposal.nodes[0].previousTitle).toContain('forward_data.mat');

    const after = store.applyResearchProposal(ws.id, proposal);
    const updatedOld = after.nodes.find((n) => n.id === oldNode.id)!;
    expect(updatedOld.title).toBe('旧版仿真基线');
    expect(updatedOld.summary).toBe('20x20 网格含壁面反射基准数据');
    // Original detailed cardMd + original long title preserved safely!
    expect(updatedOld.cardMd).toContain('保留原始参数：网格 20x20');
    expect(updatedOld.cardMd).toContain('forward_data.mat');

    const createdNew = after.nodes.find((n) => n.title === '居中窗口选型')!;
    expect(createdNew.summary).toBe('对比 60x90 与 60x120 隐藏火焰可辨识度');
    expect(createdNew.metrics).toEqual({ cases: 33 });
    expect(after.edges).toEqual([{ workspaceId: ws.id, fromId: oldNode.id, toId: createdNew.id }]);

    // Stage reordering works cleanly
    const reordered = store.reorderResearchStages(ws.id, [after.stages[1].id, after.stages[0].id]);
    expect(reordered[0].id).toBe(after.stages[1].id);
    expect(reordered[0].orderIndex).toBe(0);
    expect(reordered[1].orderIndex).toBe(1);
  });
});
