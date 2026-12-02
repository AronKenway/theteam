import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectArtifactFromPath,
  scanTextForArtifacts,
  scanWorkspaceModifiedArtifacts,
} from '../src/runtime/artifact-detector.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];
const stores: HarnessStore[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-artifacts-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('Artifact Detection & Deduplication', () => {
  it('detects Word/Excel files including Chinese names and spaces while ignoring Office lock files', () => {
    const wsDir = makeTempDir();
    const outDir = path.join(wsDir, '输出文档');
    fs.mkdirSync(outDir, { recursive: true });

    const docxPath = path.join(outDir, '实验报告 v2.docx');
    const xlsxPath = path.join(outDir, '数据汇总.xlsx');
    const lockPath = path.join(outDir, '~$实验报告 v2.docx');
    fs.writeFileSync(docxPath, 'fake-docx', 'utf8');
    fs.writeFileSync(xlsxPath, 'fake-xlsx', 'utf8');
    fs.writeFileSync(lockPath, 'lock', 'utf8');

    expect(detectArtifactFromPath(lockPath, 'r1', 'w1')).toBeNull();

    const text = '已为你生成 Word 报告 `输出文档/实验报告 v2.docx` 和表格 输出文档/数据汇总.xlsx，请查收！';
    const found = scanTextForArtifacts(text, wsDir, 'r1', 'w1');

    expect(found.map((a) => a.title)).toEqual(['实验报告 v2.docx', '数据汇总.xlsx']);
    expect(found.map((a) => a.kind)).toEqual(['docx', 'xlsx']);
  });

  it('skips untouched static meta docs like AGENTS.md while catching newly generated Word files', () => {
    const wsDir = makeTempDir();
    const agentsPath = path.join(wsDir, 'AGENTS.md');
    fs.writeFileSync(agentsPath, '# Agents\n', 'utf8');
    // Backdate AGENTS.md to 10 minutes ago
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(agentsPath, oldTime, oldTime);

    const runStartedAtMs = Date.now();
    const generatedDocx = path.join(wsDir, '中期总结.docx');
    fs.writeFileSync(generatedDocx, 'fresh-docx', 'utf8');

    // Reply mentions AGENTS.md in passing, and does NOT mention the docx filename at all
    const found = scanTextForArtifacts(
      '我已按照 AGENTS.md 的规范完成了文档生成。',
      wsDir,
      'r2',
      'w1',
      { runStartedAtMs, includeModifiedWorkspaceFiles: true },
    );

    expect(found.map((a) => a.title)).toEqual(['中期总结.docx']);
    expect(found[0]?.kind).toBe('docx');

    // Direct workspace modified scan also picks up the docx
    const mod = scanWorkspaceModifiedArtifacts(wsDir, 'r2', 'w1', runStartedAtMs - 2000);
    expect(mod.map((a) => a.title)).toEqual(['中期总结.docx']);
  });

  it('deduplicates artifacts by normalized path on save and prunes legacy duplicates on list', () => {
    const dataDir = makeTempDir();
    const wsDir = makeTempDir();
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const ws = store.createWorkspace({ name: 'Test WS', rootPath: wsDir });
    const docPath = path.join(wsDir, 'AGENTS.md');
    fs.writeFileSync(docPath, '# Agents\n', 'utf8');

    const first = detectArtifactFromPath(docPath, 'run-1', ws.id)!;
    const saved1 = store.saveArtifact(first);

    const second = {
      ...detectArtifactFromPath(docPath, 'run-2', ws.id)!,
      createdAt: new Date(Date.now() + 1000).toISOString(),
    };
    const saved2 = store.saveArtifact(second);

    // Same canonical ID reused, single row returned
    expect(saved2.id).toBe(saved1.id);
    const list = store.listArtifacts(ws.id);
    expect(list).toHaveLength(1);
    expect(list[0].runId).toBe('run-2');
  });
});
