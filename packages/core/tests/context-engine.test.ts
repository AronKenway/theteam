import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HANDOFF_END_MARKER, HANDOFF_START_MARKER } from '@theteam/shared';
import { ContextEngine, estimateTokens, extractHandoffBlock } from '../src/context/context-engine.js';
import {
  DOC_SYNC_MEMORY_END,
  DOC_SYNC_MEMORY_START,
  DOC_SYNC_SPEC_END,
  DOC_SYNC_SPEC_START,
  extractSyncedBothDocs,
} from '../src/runtime/orchestrator.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];
const stores: HarnessStore[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('ContextEngine & HarnessStore', () => {
  it('estimates CJK and Latin token counts reasonably', () => {
    expect(estimateTokens('hello world')).toBeGreaterThan(0);
    expect(estimateTokens('你好世界测试上下文工程')).toBeGreaterThan(5);
  });

  it('extracts structured handoff blocks accurately', () => {
    const text = `完成修改！\n${HANDOFF_START_MARKER}\n## 本轮完成\n- 新增登录接口\n${HANDOFF_END_MARKER}\n`;
    expect(extractHandoffBlock(text)).toBe('## 本轮完成\n- 新增登录接口');
    expect(extractHandoffBlock('no markers here')).toBeNull();
  });

  it('builds ContextPack with external storage by default and supports project-local migration', async () => {
    const dataDir = makeTempDir('myharness-data-');
    const repoDir = makeTempDir('myharness-repo-');
    fs.writeFileSync(path.join(repoDir, 'demo.ts'), 'export const answer = 42;\n', 'utf8');

    const store = new HarnessStore(dataDir);
    stores.push(store);
    const engine = new ContextEngine(store);

    const ws = store.createWorkspace({ name: 'Demo', rootPath: repoDir });
    expect(ws.storageMode).toBe('external');
    expect(fs.existsSync(path.join(repoDir, '.myharness'))).toBe(false);

    const task = store.createTask(ws.id, 'Implement feature X', '# Spec\nBuild feature X');
    const pack = await engine.buildPack(ws.id, task.id, { extraFilePaths: ['/workspace/demo.ts'] });
    expect(pack.items.some((i) => i.id === 'spec')).toBe(true);
    expect(pack.items.some((i) => i.id === 'file:/workspace/demo.ts')).toBe(true);
    expect(pack.renderedPromptPrefix).toContain('Build feature X');
    expect(pack.renderedPromptPrefix).toContain('export const answer = 42;');

    // Persist handoff
    const saved = engine.extractAndPersistHandoff(
      task.id,
      `Done\n${HANDOFF_START_MARKER}\n## Next\n- Add tests\n${HANDOFF_END_MARKER}`,
    );
    expect(saved).toContain('Add tests');
    expect(store.readTaskDocs(task.id).handoff).toContain('Add tests');

    // Migrate to project-local
    store.updateWorkspace(ws.id, { storageMode: 'project-local' });
    expect(fs.existsSync(path.join(repoDir, '.myharness', 'memory.md'))).toBe(true);
  });

  it('orders static/imported context before volatile handoff for prompt caching and supports delta resume', async () => {
    const dataDir = makeTempDir('myharness-cache-data-');
    const repoDir = makeTempDir('myharness-cache-repo-');
    fs.writeFileSync(path.join(repoDir, 'ref.ts'), 'export const PI = 3.14;\n', 'utf8');

    const store = new HarnessStore(dataDir);
    stores.push(store);
    const engine = new ContextEngine(store);

    const ws = store.createWorkspace({ name: 'CacheTest', rootPath: repoDir });
    const task = store.createTask(ws.id, 'Imported Task', '# Spec\nStay cached');
    const { recentPath, transcriptPath } = store.getTaskImportedPaths(task.id);
    fs.writeFileSync(recentPath, '# Recent Imported\nTurn 9 verbatim', 'utf8');
    fs.writeFileSync(transcriptPath, '# Full Imported\nAll 50 turns', 'utf8');

    const pack = await engine.buildPack(ws.id, task.id, { extraFilePaths: ['/workspace/ref.ts'] });
    const ids = pack.items.map((i) => i.id);
    expect(ids.indexOf('spec')).toBeLessThan(ids.indexOf('imported-recent'));
    expect(ids.indexOf('imported-recent')).toBeLessThan(ids.indexOf('file:/workspace/ref.ts'));
    expect(ids.indexOf('file:/workspace/ref.ts')).toBeLessThan(ids.indexOf('handoff'));
    expect(pack.items.find((i) => i.id === 'imported-recent')?.enabled).toBe(true);
    expect(pack.items.find((i) => i.id === 'imported-full')?.enabled).toBe(false);

    const baseReq = {
      runId: 'r1',
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps' as const,
      permission: 'guided' as const,
      sessionStrategy: 'resume' as const,
      userMessage: '继续下一步',
      contextPack: pack,
      requireStructuredHandoff: false,
    };

    const fullPrompt = engine.renderDispatchPrompt(baseReq, { resumeMode: 'full' });
    expect(fullPrompt).toContain('<myharness_context>');
    expect(fullPrompt.indexOf('Turn 9 verbatim')).toBeLessThan(fullPrompt.indexOf('Latest Handoff'));

    const sameModelPrompt = engine.renderDispatchPrompt(baseReq, { resumeMode: 'same-model-delta' });
    expect(sameModelPrompt).not.toContain('<myharness_context>');
    expect(sameModelPrompt).toContain('继续下一步');

    const peerPrompt = engine.renderDispatchPrompt(baseReq, {
      resumeMode: 'peer-delta',
      peerUpdates: '### Gemini\n建议优化缓存键',
    });
    expect(peerPrompt).not.toContain('<myharness_context>');
    expect(peerPrompt).toContain('<peer_updates>');
    expect(peerPrompt).toContain('建议优化缓存键');
  });

  it('includes a bounded recent-turns hot window after handoff for Fresh continuity and avoids duplicating branch snapshots', async () => {
    const dataDir = makeTempDir('myharness-hot-data-');
    const repoDir = makeTempDir('myharness-hot-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);
    const engine = new ContextEngine(store);

    const ws = store.createWorkspace({ name: 'HotWindow', rootPath: repoDir });
    const task = store.createTask(ws.id, 'LongChat', '# Spec\nCore goal');

    // 0 completed runs -> no recent-turns item
    const emptyPack = await engine.buildPack(ws.id, task.id);
    expect(emptyPack.items.some((i) => i.id === 'recent-turns')).toBe(false);

    // Add 8 completed runs (only latest 6 should be packed; handoff markers stripped)
    let lastRunId = '';
    for (let i = 1; i <= 8; i++) {
      lastRunId = `run-${i}`;
      store.createRunRecord({
        id: lastRunId,
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'guided',
        sessionStrategy: 'resume',
        userMessage: `第 ${i} 轮需求：讨论参数 alpha=${i}`,
        finalText: `第 ${i} 轮结论：已采用方案 ${i}。\n${HANDOFF_START_MARKER}\n## 本轮完成\n- 重复标记 ${i}\n${HANDOFF_END_MARKER}`,
        status: 'completed',
        startedAt: `2026-12-03T10:0${i}:00.000Z`,
        finishedAt: `2026-12-03T10:0${i}:30.000Z`,
      });
    }

    const pack = await engine.buildPack(ws.id, task.id);
    const ids = pack.items.map((i) => i.id);
    expect(ids).toContain('recent-turns');
    expect(ids.indexOf('handoff')).toBeLessThan(ids.indexOf('recent-turns'));
    expect(pack.renderedPromptPrefix).toContain('第 8 轮结论：已采用方案 8');
    expect(pack.renderedPromptPrefix).toContain('第 3 轮结论：已采用方案 3');
    expect(pack.renderedPromptPrefix).not.toContain('第 1 轮结论：已采用方案 1');
    expect(pack.renderedPromptPrefix).not.toContain('重复标记 8');

    // Right after branching, imported-recent.md already captures run-8 -> recent-turns should not duplicate it
    const branched = store.branchTaskFromRun(task.id, lastRunId, { includeTargetRun: true });
    const branchPack = await engine.buildPack(ws.id, branched.task.id);
    expect(branchPack.items.some((i) => i.id === 'imported-recent')).toBe(true);
    expect(branchPack.items.some((i) => i.id === 'recent-turns')).toBe(false);

    // Once a new turn finishes on the branch, recent-turns activates with the newest turn
    store.createRunRecord({
      id: 'run-branch-9',
      workspaceId: ws.id,
      taskId: branched.task.id,
      provider: 'claude-vps',
      permission: 'guided',
      sessionStrategy: 'resume',
      userMessage: '分支第 9 轮新问题：验证 beta=99',
      finalText: '分支第 9 轮新回复：beta=99 已验证通过。',
      status: 'completed',
      startedAt: '2026-12-03T11:00:00.000Z',
      finishedAt: '2026-12-03T11:01:00.000Z',
    });
    const branchAfterPack = await engine.buildPack(ws.id, branched.task.id);
    expect(branchAfterPack.items.some((i) => i.id === 'recent-turns')).toBe(true);
    expect(branchAfterPack.renderedPromptPrefix).toContain('beta=99 已验证通过');
  });

  it('extracts both spec.md and memory.md from a single joint sync response', () => {
    const raw = [
      '（前面就算回显了示例标记也不影响）',
      DOC_SYNC_SPEC_START,
      '# Task Spec: 示例',
      DOC_SYNC_SPEC_END,
      '',
      DOC_SYNC_SPEC_START,
      '```markdown',
      '# Task Spec: Z15 正问题生产',
      '- 当前阶段：40 进程续算 C1z15',
      '```',
      DOC_SYNC_SPEC_END,
      DOC_SYNC_MEMORY_START,
      '# Project Memory — Lab',
      '- 实验室 80 核机内存上限：最多 40 个 MATLAB 进程',
      DOC_SYNC_MEMORY_END,
    ].join('\n');

    const extracted = extractSyncedBothDocs(raw);
    expect(extracted.spec).toBe('# Task Spec: Z15 正问题生产\n- 当前阶段：40 进程续算 C1z15');
    expect(extracted.memory).toBe('# Project Memory — Lab\n- 实验室 80 核机内存上限：最多 40 个 MATLAB 进程');

    const partial = `${DOC_SYNC_SPEC_START}\n# Task Spec: Only Spec\n${DOC_SYNC_SPEC_END}`;
    expect(extractSyncedBothDocs(partial)).toEqual({
      spec: '# Task Spec: Only Spec',
      memory: null,
    });
  });

  it('soft-deletes tasks into the Recycle Bin, restores them losslessly, and permanently deletes on confirmation', () => {
    const dataDir = makeTempDir('myharness-trash-data-');
    const repoDir = makeTempDir('myharness-trash-repo-');
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const ws = store.createWorkspace({ name: 'TrashLab', rootPath: repoDir });
    const task = store.createTask(ws.id, '重要实验推进', '# Spec\n核心目标');
    store.createRunRecord({
      id: 'run-keep-1',
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      permission: 'guided',
      sessionStrategy: 'fresh',
      userMessage: '第 1 轮实验',
      finalText: '实验完成',
      status: 'completed',
      startedAt: '2026-12-07T10:00:00.000Z',
      finishedAt: '2026-12-07T10:01:00.000Z',
    });

    // Default deleteTask moves to Recycle Bin (soft delete)
    store.deleteTask(task.id);
    expect(store.listTasks(ws.id).some((t) => t.id === task.id)).toBe(false);
    const trashed = store.listTrashedTasks();
    expect(trashed).toHaveLength(1);
    expect(trashed[0].id).toBe(task.id);
    expect(trashed[0].workspaceName).toBe('TrashLab');
    expect(trashed[0].runCount).toBe(1);
    expect(trashed[0].deletedAt).toBeTruthy();
    expect(fs.existsSync(task.specPath)).toBe(true);

    // Restore brings back task, runs, and docs intact
    const restored = store.restoreTask(task.id);
    expect(restored?.status).toBe('active');
    expect(restored?.deletedAt).toBeUndefined();
    expect(store.listTasks(ws.id).some((t) => t.id === task.id)).toBe(true);
    expect(store.listTrashedTasks()).toHaveLength(0);
    expect(store.listRuns(task.id)).toHaveLength(1);

    // Move back to trash and permanently delete
    store.trashTask(task.id);
    store.permanentlyDeleteTask(task.id);
    expect(store.getTask(task.id)).toBeNull();
    expect(store.listRuns(task.id)).toHaveLength(0);
    expect(store.listTrashedTasks()).toHaveLength(0);
    expect(fs.existsSync(path.dirname(task.specPath))).toBe(false);
  });

  it('persists manual project order, conversation pinning, and conversation ordering across updates', () => {
    const dataDir = makeTempDir('myharness-order-data-');
    const repoA = makeTempDir('myharness-order-a-');
    const repoB = makeTempDir('myharness-order-b-');
    const repoC = makeTempDir('myharness-order-c-');
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const wsA = store.createWorkspace({ name: 'Alpha', rootPath: repoA });
    const wsB = store.createWorkspace({ name: 'Beta', rootPath: repoB });
    const wsC = store.createWorkspace({ name: 'Gamma', rootPath: repoC });

    // Reorder projects explicitly: Beta -> Alpha -> Gamma
    const orderedWs = store.reorderWorkspaces([wsB.id, wsA.id, wsC.id]);
    expect(orderedWs.map((w) => w.name)).toEqual(['Beta', 'Alpha', 'Gamma']);
    expect(store.listWorkspaces().map((w) => w.name)).toEqual(['Beta', 'Alpha', 'Gamma']);

    // Conversations inside wsA: pin main chat, reorder unpinned chats, ensure pinning survives activity
    const t1 = store.createTask(wsA.id, '调研对话');
    const t2 = store.createTask(wsA.id, '主线讨论对话');
    const t3 = store.createTask(wsA.id, '杂项测试');

    store.setTaskPinned(t2.id, true);
    expect(store.listTasks(wsA.id)[0].id).toBe(t2.id);
    expect(store.listTasks(wsA.id)[0].pinned).toBe(true);

    // Reorder unpinned tasks: 调研对话 before 杂项测试
    store.reorderTasks(wsA.id, [t1.id, t3.id]);
    expect(store.listTasks(wsA.id).map((t) => t.title)).toEqual(['主线讨论对话', '调研对话', '杂项测试']);

    // Updating timestamp on an unpinned task (simulating new chat turn) does NOT break pinned or manual order
    store.renameTask(t3.id, '杂项测试-已活跃');
    expect(store.listTasks(wsA.id).map((t) => t.title)).toEqual(['主线讨论对话', '调研对话', '杂项测试-已活跃']);

    // Newly created task slots in right below pinned tasks
    const t4 = store.createTask(wsA.id, '新建对话');
    expect(store.listTasks(wsA.id).map((t) => t.id)).toEqual([t2.id, t4.id, t1.id, t3.id]);

    // Unpinning returns the task cleanly to unpinned section
    store.setTaskPinned(t2.id, false);
    expect(store.listTasks(wsA.id).every((t) => !t.pinned)).toBe(true);
  });
});
