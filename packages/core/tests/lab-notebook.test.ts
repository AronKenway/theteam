import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkspaceConfig } from '@theteam/shared';
import {
  buildWorkspaceImageResolver,
  deleteLabEntry,
  exportLabNotebook,
  getLocalDateKey,
  listWorkspaceImageFiles,
  mergeLabEntries,
  normalizeLabEntryFigures,
  readLabNotebook,
  renameLabSection,
  reorderLabNotebook,
  upsertLabEntry,
} from '../src/storage/lab-notebook-store.js';
import { HarnessStore } from '../src/storage/workspace-store.js';
import {
  DAILY_DIGEST_END,
  DAILY_DIGEST_START,
  LAB_EXTRACT_END,
  LAB_EXTRACT_START,
  extractMarkedMarkdown,
  parseExtractedLabEntries,
} from '../src/runtime/orchestrator.js';

const tempDirs: string[] = [];
const stores: HarnessStore[] = [];

function makeTempDir(prefix = 'theteam-lab-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWs(rootPath: string, extraRootPaths?: string[]): WorkspaceConfig {
  const now = new Date().toISOString();
  return {
    id: 'ws-test-1',
    name: 'NLOS Flame Study',
    rootPath,
    ...(extraRootPaths ? { extraRootPaths } : {}),
    storageMode: 'external',
    createdAt: now,
    updatedAt: now,
  };
}

// 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

afterEach(() => {
  for (const s of stores.splice(0)) {
    try {
      s.close();
    } catch {
      // ignore
    }
  }
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Project-Local Lab Notebook Store', () => {
  it('stays lazy on read without polluting project directories', () => {
    const root = makeTempDir();
    const ws = makeWs(root);
    const doc = readLabNotebook(ws);
    expect(doc.entries).toEqual([]);
    expect(doc.sectionOrder).toEqual([]);
    expect(fs.existsSync(path.join(root, '.theteam', 'lab-notebook.json'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'lab-notebook.md'))).toBe(false);
  });

  it('stores entries project-locally, syncs lab-notebook.md, supports custom sections, reorder, rename, merge and delete', () => {
    const root = makeTempDir();
    const ws = makeWs(root);

    const a = upsertLabEntry(ws, {
      title: '发射率 0.1~1.0 扫描',
      date: '2026-12-09',
      section: '正演敏感性分析',
      status: 'verified',
      tags: ['发射率', '蒙特卡洛'],
      bodyMd: '核心结论：$em=0.1$ 时隐藏火焰占比 **10.97%**。',
      figures: ['/workspace/output/sigshare.png'],
    });
    const b = upsertLabEntry(ws, {
      title: '壁面反射二次贡献拟合',
      date: '2026-12-09',
      section: '正演敏感性分析',
      status: 'exploring',
      tags: ['拟合'],
      bodyMd: '四参数拟合残差降至 $0.21\\%$。',
    });
    const c = upsertLabEntry(ws, {
      title: '相机标定误差检查',
      date: '2026-12-08',
      section: '硬件与标定',
      status: 'inconclusive',
      tags: ['标定'],
      bodyMd: '待补测暗场噪声。',
    });

    expect(fs.existsSync(path.join(root, '.theteam', 'lab-notebook.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'lab-notebook.md'))).toBe(true);
    const mdText = fs.readFileSync(path.join(root, 'lab-notebook.md'), 'utf8');
    expect(mdText).toContain('发射率 0.1~1.0 扫描');
    expect(mdText).toContain('硬件与标定');

    // Reorder sections & move entry
    const reordered = reorderLabNotebook(ws, {
      sectionOrder: ['正演敏感性分析', '硬件与标定'],
      orderedIds: [a.entry.id, b.entry.id, c.entry.id],
    });
    expect(reordered.sectionOrder).toEqual(['正演敏感性分析', '硬件与标定']);
    expect(reordered.entries.map((e) => e.id)).toEqual([a.entry.id, b.entry.id, c.entry.id]);

    // Rename section
    const renamed = renameLabSection(ws, '正演敏感性分析', '敏感性与反射机制');
    expect(renamed.sectionOrder[0]).toBe('敏感性与反射机制');
    expect(renamed.entries.filter((e) => e.section === '敏感性与反射机制')).toHaveLength(2);

    // Merge two related analyses into one unified card
    const mergedRes = mergeLabEntries(ws, {
      entryIds: [a.entry.id, b.entry.id],
      title: '发射率与壁面反射综合分析',
      section: '敏感性与反射机制',
    });
    expect(mergedRes.notebook.entries).toHaveLength(2);
    expect(mergedRes.merged.title).toBe('发射率与壁面反射综合分析');
    expect(mergedRes.merged.bodyMd).toContain('10.97%');
    expect(mergedRes.merged.bodyMd).toContain('0.21');
    expect(mergedRes.merged.tags).toEqual(['发射率', '蒙特卡洛', '拟合']);
    expect(mergedRes.merged.figures).toEqual(['/workspace/output/sigshare.png']);

    // Delete an entry
    const delRes = deleteLabEntry(ws, c.entry.id);
    expect(delRes.deleted).toBe(true);
    expect(delRes.notebook.entries).toHaveLength(1);
  });

  it('exports standalone HTML with base64-embedded primary and /extra workspace images and blocks traversal', () => {
    const root = makeTempDir('theteam-lab-main-');
    const extraDir = makeTempDir('theteam-lab-extra-');
    const extraAlias = path.basename(extraDir);

    fs.mkdirSync(path.join(root, 'output'), { recursive: true });
    fs.writeFileSync(path.join(root, 'output', 'plot1.png'), TINY_PNG);
    fs.writeFileSync(path.join(extraDir, 'plot2.png'), TINY_PNG);
    // Should be ignored by image scanner
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'ignored.png'), TINY_PNG);

    const ws = makeWs(root, [extraDir]);
    const scanned = listWorkspaceImageFiles(ws);
    expect(scanned.map((s) => s.virtualPath)).toContain('/workspace/output/plot1.png');
    expect(scanned.map((s) => s.virtualPath)).toContain(`/extra/${extraAlias}/plot2.png`);
    expect(scanned.some((s) => s.virtualPath.includes('node_modules'))).toBe(false);

    const entry = upsertLabEntry(ws, {
      title: '双目录图表汇总',
      section: '实验图表',
      status: 'verified',
      bodyMd: [
        '主目录图：',
        '![图1](/workspace/output/plot1.png)',
        '',
        '附加目录图：',
        `![图2](/extra/${extraAlias}/plot2.png)`,
        '',
        '非法越界图（不得内嵌）：',
        '![bad](/workspace/../../outside.png)',
      ].join('\n'),
      figures: ['/workspace/output/plot1.png', `/extra/${extraAlias}/plot2.png`],
    });

    const htmlExport = exportLabNotebook(ws, 'html', {
      entryIds: [entry.entry.id],
      title: '组会专项汇报',
    });
    expect(htmlExport.entryCount).toBe(1);
    expect(htmlExport.filename.endsWith('.html')).toBe(true);
    expect(htmlExport.content).toContain('组会专项汇报');
    expect(htmlExport.content).toContain('data:image/png;base64,iVBORw0KGgo');
    // Both valid images embedded, invalid traversal NOT embedded as data URI
    const embeddedCount = (htmlExport.content.match(/data:image\/png;base64,/g) || []).length;
    expect(embeddedCount).toBe(2);

    const mdExport = exportLabNotebook(ws, 'markdown', {
      entryIds: [entry.entry.id],
    });
    expect(mdExport.filename.endsWith('.md')).toBe(true);
    expect(mdExport.content).toContain('双目录图表汇总');
  });

  it('resolves bare/relative figure names from conversation text and auto-embeds figures into bodyMd', () => {
    const root = makeTempDir('theteam-lab-resolve-');
    fs.mkdirSync(path.join(root, 'output', 'sharescan_B_20261208'), { recursive: true });
    fs.writeFileSync(path.join(root, 'output', 'sharescan_B_20261208', 'fig8B_signal_sources_v1.png'), TINY_PNG);
    fs.writeFileSync(path.join(root, 'output', 'sharescan_B_20261208', 'fig_per_ray_lines_v1.png'), TINY_PNG);

    const ws = makeWs(root);
    const resolver = buildWorkspaceImageResolver(ws);

    expect(resolver.resolve('fig8B_signal_sources_v1.png')).toBe(
      '/workspace/output/sharescan_B_20261208/fig8B_signal_sources_v1.png',
    );
    expect(resolver.resolve('output/sharescan_B_20261208/fig_per_ray_lines_v1.png')).toBe(
      '/workspace/output/sharescan_B_20261208/fig_per_ray_lines_v1.png',
    );
    expect(resolver.resolve('C:\\Windows\\secret.png')).toBeNull();

    const extracted = resolver.extractFromText(
      '对比图见 `fig8B_signal_sources_v1.png`，逐射线曲线在 output/sharescan_B_20261208/fig_per_ray_lines_v1.png。',
    );
    expect(extracted).toEqual([
      '/workspace/output/sharescan_B_20261208/fig8B_signal_sources_v1.png',
      '/workspace/output/sharescan_B_20261208/fig_per_ray_lines_v1.png',
    ]);

    const normalized = normalizeLabEntryFigures(
      '核心结果见 ![信号来源](output/sharescan_B_20261208/fig8B_signal_sources_v1.png)。',
      ['fig_per_ray_lines_v1.png'],
      resolver,
    );
    expect(normalized.figures).toEqual([
      '/workspace/output/sharescan_B_20261208/fig8B_signal_sources_v1.png',
      '/workspace/output/sharescan_B_20261208/fig_per_ray_lines_v1.png',
    ]);
    expect(normalized.bodyMd).toContain('![信号来源](/workspace/output/sharescan_B_20261208/fig8B_signal_sources_v1.png)');
    expect(normalized.bodyMd).toContain('![fig per ray lines v1](/workspace/output/sharescan_B_20261208/fig_per_ray_lines_v1.png)');
  });
});

describe('Daily Digests Store & Activity Collection', () => {
  it('stores/updates/deletes daily digests and collects non-trashed completed activity', () => {
    const dataDir = makeTempDir('theteam-db-');
    const wsRoot = makeTempDir('theteam-ws-');
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const ws = store.createWorkspace({ name: 'Non-Vis Recon', rootPath: wsRoot });
    const activeTask = store.createTask(ws.id, '反演求解讨论');
    const trashedTask = store.createTask(ws.id, '已删草稿');

    const nowIso = new Date().toISOString();
    const todayKey = getLocalDateKey();

    store.createRunRecord({
      id: 'run-ok-1',
      workspaceId: ws.id,
      taskId: activeTask.id,
      provider: 'claude-vps',
      permission: 'guided',
      sessionStrategy: 'fresh',
      userMessage: '分析 AMN 隐藏区奇异值分布',
      finalText: '已算出 $F_H = A_H^\\top W A_H$ 的前 6 个主导模态。',
      status: 'completed',
      startedAt: nowIso,
      finishedAt: nowIso,
    });
    store.createRunRecord({
      id: 'run-trashed-1',
      workspaceId: ws.id,
      taskId: trashedTask.id,
      provider: 'gemini-local',
      permission: 'guided',
      sessionStrategy: 'fresh',
      userMessage: '废弃问题',
      finalText: '废弃回复',
      status: 'completed',
      startedAt: nowIso,
      finishedAt: nowIso,
    });
    store.trashTask(trashedTask.id);

    const overviewBefore = store.getDailyActivityOverview(todayKey);
    expect(overviewBefore.hasDigest).toBe(false);
    expect(overviewBefore.runsCount).toBe(1);
    expect(overviewBefore.workspacesActive).toHaveLength(1);
    expect(overviewBefore.workspacesActive[0].name).toBe('Non-Vis Recon');

    const mat = store.collectDigestMaterial({ dateKey: todayKey, days: 1 });
    expect(mat.stats.runCount).toBe(1);
    expect(mat.workspaces).toHaveLength(1);
    expect(mat.workspaces[0].tasks[0].taskTitle).toBe('反演求解讨论');

    const saved = store.saveDailyDigest({
      dateKey: todayKey,
      kind: 'daily',
      title: `今日工作总结（${todayKey}）`,
      markdown: '## 核心进展总览\n- 完成 AMN 隐藏区模态分解。',
      provider: 'gemini-local',
      model: 'gemini-3.8-flash',
      stats: mat.stats,
    });
    expect(saved.dateKey).toBe(todayKey);
    expect(store.getDailyActivityOverview(todayKey).hasDigest).toBe(true);

    const updated = store.updateDailyDigestContent(todayKey, {
      markdown: '## 核心进展总览\n- 已手动补充下一步实验安排。',
    });
    expect(updated?.markdown).toContain('手动补充');

    expect(store.deleteDailyDigest(todayKey)).toBe(true);
    expect(store.getDailyDigest(todayKey)).toBeNull();
  });

  it('aggregates real multi-model activity heatmap with per-provider counts, workspace filtering, and streak', () => {
    const dataDir = makeTempDir('theteam-heatmap-data-');
    const ws1Root = makeTempDir('theteam-heatmap-ws1-');
    const ws2Root = makeTempDir('theteam-heatmap-ws2-');
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const ws1 = store.createWorkspace({ name: 'Project A', rootPath: ws1Root });
    const ws2 = store.createWorkspace({ name: 'Project B', rootPath: ws2Root });
    const t1 = store.createTask(ws1.id, 'Task A');
    const t2 = store.createTask(ws2.id, 'Task B');
    const trashed = store.createTask(ws1.id, 'Trashed Task');

    // Local mid-day timestamps for deterministic local date bucketing
    const day0 = new Date(2026, 11, 10, 10, 0, 0).toISOString(); // 2026-12-10
    const day1 = new Date(2026, 11, 9, 15, 0, 0).toISOString();  // 2026-12-09
    const day2 = new Date(2026, 11, 8, 9, 30, 0).toISOString();  // 2026-12-08
    const day5 = new Date(2026, 11, 5, 14, 0, 0).toISOString();  // 2026-12-05 (gap before streak)

    store.createRunRecord({
      id: 'hm-1',
      workspaceId: ws1.id,
      taskId: t1.id,
      provider: 'claude-vps',
      permission: 'guided',
      sessionStrategy: 'fresh',
      userMessage: 'q1',
      finalText: 'a1',
      status: 'completed',
      startedAt: day0,
      finishedAt: day0,
    });
    store.createRunRecord({
      id: 'hm-2',
      workspaceId: ws1.id,
      taskId: t1.id,
      provider: 'gemini-local',
      permission: 'guided',
      sessionStrategy: 'fresh',
      userMessage: 'q2',
      finalText: 'a2',
      status: 'completed',
      startedAt: day0,
      finishedAt: day0,
    });
    store.createRunRecord({
      id: 'hm-3',
      workspaceId: ws2.id,
      taskId: t2.id,
      provider: 'codex-local',
      permission: 'guided',
      sessionStrategy: 'fresh',
      userMessage: 'q3',
      finalText: 'a3',
      status: 'completed',
      startedAt: day1,
      finishedAt: day1,
    });
    store.createRunRecord({
      id: 'hm-4',
      workspaceId: ws1.id,
      taskId: t1.id,
      provider: 'claude-vps',
      permission: 'guided',
      sessionStrategy: 'fresh',
      userMessage: 'q4',
      finalText: 'a4',
      status: 'completed',
      startedAt: day2,
      finishedAt: day2,
    });
    store.createRunRecord({
      id: 'hm-5',
      workspaceId: ws1.id,
      taskId: t1.id,
      provider: 'claude-vps',
      permission: 'guided',
      sessionStrategy: 'fresh',
      userMessage: 'q5',
      finalText: 'a5',
      status: 'completed',
      startedAt: day5,
      finishedAt: day5,
    });
    // Failed and trashed runs must NOT inflate counts
    store.createRunRecord({
      id: 'hm-failed',
      workspaceId: ws1.id,
      taskId: t1.id,
      provider: 'claude-vps',
      permission: 'guided',
      sessionStrategy: 'fresh',
      userMessage: 'qf',
      finalText: '',
      status: 'failed',
      startedAt: day0,
      finishedAt: day0,
    });
    store.createRunRecord({
      id: 'hm-trashed',
      workspaceId: ws1.id,
      taskId: trashed.id,
      provider: 'gemini-local',
      permission: 'guided',
      sessionStrategy: 'fresh',
      userMessage: 'qt',
      finalText: 'at',
      status: 'completed',
      startedAt: day0,
      finishedAt: day0,
    });
    store.trashTask(trashed.id);

    const all = store.getActivityHeatmap({ days: 14, endDateKey: '2026-12-10' });
    expect(all.rangeDays).toBe(14);
    expect(all.days).toHaveLength(14);
    expect(all.totalRuns).toBe(5);
    expect(all.todayRuns).toBe(2);
    expect(all.activeDays).toBe(4);
    expect(all.streakDays).toBe(3); // 12-08, 12-09, 12-10
    expect(all.maxDayRuns).toBe(2);
    expect(all.providerTotals).toEqual({ claude: 3, gemini: 1, codex: 1 });
    const todayBucket = all.days[all.days.length - 1];
    expect(todayBucket).toEqual({ dateKey: '2026-12-10', total: 2, claude: 1, gemini: 1, codex: 0 });

    // Workspace-scoped query filters out Project B (12-09), breaking streak to 1
    const scoped = store.getActivityHeatmap({ days: 14, workspaceId: ws1.id, endDateKey: '2026-12-10' });
    expect(scoped.workspaceId).toBe(ws1.id);
    expect(scoped.totalRuns).toBe(4);
    expect(scoped.streakDays).toBe(1);
    expect(scoped.providerTotals).toEqual({ claude: 3, gemini: 1, codex: 0 });
  });
});

describe('Journal & Lab AI Response Parsers', () => {
  it('extracts marked markdown ignoring prompt echoes', () => {
    const raw = [
      `Prompt echo: ${DAILY_DIGEST_START}\n## Placeholder\n${DAILY_DIGEST_END}`,
      `Real answer:\n${DAILY_DIGEST_START}\n## 核心进展总览\n- 完成了 3 组扫描\n${DAILY_DIGEST_END}`,
    ].join('\n');
    expect(extractMarkedMarkdown(raw, DAILY_DIGEST_START, DAILY_DIGEST_END)).toBe(
      '## 核心进展总览\n- 完成了 3 组扫描',
    );
  });

  it('parses structured lab notebook JSON array safely and filters invalid figure paths', () => {
    const raw = [
      LAB_EXTRACT_START,
      '```json',
      JSON.stringify([
        {
          title: '发射率对比扫描',
          section: '正演分析',
          status: 'verified',
          tags: ['发射率', 'z15'],
          bodyMd: '| em | 占比 |\n| --- | --- |\n| 0.1 | 10.97% |',
          figures: ['/workspace/output/fig1.png', 'C:\\Users\\evil\\secret.png'],
          sourceTaskId: 'task-1',
        },
        {
          title: '',
          bodyMd: 'should be skipped because title empty',
        },
      ]),
      '```',
      LAB_EXTRACT_END,
    ].join('\n');

    const entries = parseExtractedLabEntries(raw);
    expect(entries).toHaveLength(1);
    expect(entries[0].title).toBe('发射率对比扫描');
    expect(entries[0].section).toBe('正演分析');
    expect(entries[0].status).toBe('verified');
    expect(entries[0].figures).toEqual(['/workspace/output/fig1.png']);
  });
});
