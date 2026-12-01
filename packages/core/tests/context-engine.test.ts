import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HANDOFF_END_MARKER, HANDOFF_START_MARKER } from '@theteam/shared';
import { ContextEngine, estimateTokens, extractHandoffBlock } from '../src/context/context-engine.js';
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
});
