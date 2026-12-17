import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessStore } from '../src/storage/workspace-store.js';
import { startDaemonServer } from '../src/server/index.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows handle cleanup delay
    }
  }
});

describe('Pinned Side-Ask Margin Notes & HTML Artifact Preview Zoom Bridge', () => {
  it('persists, updates follow-ups, lists, and deletes pinned side-ask notes via SQLite and HTTP API', async () => {
    const dataDir = makeTempDir('theteam-sideask-notes-');
    const wsDir = makeTempDir('theteam-sideask-ws-');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      disableRemoteAutoStart: true,
    });

    try {
      const ws = daemon.orchestrator.store.createWorkspace({ name: 'NotesWS', rootPath: wsDir });
      const task = daemon.orchestrator.store.createTask(ws.id, 'Physics Discussion');

      // 1. Pin a new side-ask note via HTTP POST
      const createRes = await fetch(
        `${daemon.url}/api/tasks/${encodeURIComponent(task.id)}/side-ask-notes`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            workspaceId: ws.id,
            taskId: task.id,
            runId: 'run-101',
            selectedText: '扣除空气附加惯量',
            sourceProvider: 'claude-vps',
            provider: 'gemini-local',
            turns: [
              { id: 'u1', role: 'user', content: '通俗解释这段' },
              { id: 'a1', role: 'assistant', content: '叶片振动时会带动周围空气一起运动，需要扣除这部分等效附加惯量。', provider: 'gemini-local' },
            ],
          }),
        },
      );
      expect(createRes.status).toBe(200);
      const { note } = (await createRes.json()) as { note: { id: string; turns: unknown[]; selectedText: string } };
      expect(note.id).toMatch(/^note-/);
      expect(note.selectedText).toBe('扣除空气附加惯量');
      expect(note.turns).toHaveLength(2);

      // 2. Append a follow-up Q&A to the same pinned note
      const updateRes = await fetch(
        `${daemon.url}/api/tasks/${encodeURIComponent(task.id)}/side-ask-notes`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: note.id,
            workspaceId: ws.id,
            taskId: task.id,
            runId: 'run-101',
            selectedText: '扣除空气附加惯量',
            sourceProvider: 'claude-vps',
            provider: 'gemini-local',
            turns: [
              { id: 'u1', role: 'user', content: '通俗解释这段' },
              { id: 'a1', role: 'assistant', content: '叶片振动时会带动周围空气一起运动，需要扣除这部分等效附加惯量。', provider: 'gemini-local' },
              { id: 'u2', role: 'user', content: '一般占比多大？' },
              { id: 'a2', role: 'assistant', content: '对薄壁空心叶片可达 1%~3%，不可忽略。', provider: 'gemini-local' },
            ],
          }),
        },
      );
      expect(updateRes.status).toBe(200);
      const updated = ((await updateRes.json()) as { note: { id: string; turns: unknown[] } }).note;
      expect(updated.id).toBe(note.id);
      expect(updated.turns).toHaveLength(4);

      // 3. List notes for task
      const listRes = await fetch(`${daemon.url}/api/tasks/${encodeURIComponent(task.id)}/side-ask-notes`);
      expect(listRes.status).toBe(200);
      const listData = (await listRes.json()) as { notes: Array<{ id: string; turns: unknown[] }> };
      expect(listData.notes).toHaveLength(1);
      expect(listData.notes[0].turns).toHaveLength(4);

      // 4. Delete pinned note
      const delRes = await fetch(`${daemon.url}/api/side-ask-notes/${encodeURIComponent(note.id)}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      expect(((await delRes.json()) as { ok: boolean }).ok).toBe(true);

      const listAfter = await fetch(`${daemon.url}/api/tasks/${encodeURIComponent(task.id)}/side-ask-notes`);
      const afterData = (await listAfter.json()) as { notes: unknown[] };
      expect(afterData.notes).toHaveLength(0);
    } finally {
      await daemon.close();
    }
  });

  it('injects Ctrl+Wheel zoom bridge into HTML artifact preview only when ?previewZoom=1 without modifying disk file', async () => {
    const dataDir = makeTempDir('theteam-htmlzoom-data-');
    const wsDir = makeTempDir('theteam-htmlzoom-ws-');
    const htmlPath = path.join(wsDir, 'diagram.html');
    const originalHtml = '<!doctype html><html><body><h1>Flowchart</h1></body></html>';
    fs.writeFileSync(htmlPath, originalHtml, 'utf8');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      disableRemoteAutoStart: true,
    });

    try {
      const ws = daemon.orchestrator.store.createWorkspace({ name: 'ZoomWS', rootPath: wsDir });
      const art = daemon.orchestrator.store.saveArtifact({
        id: 'art-z1',
        workspaceId: ws.id,
        runId: 'run-z1',
        title: 'diagram.html',
        kind: 'html',
        localPath: htmlPath,
        mimeType: 'text/html',
        createdAt: new Date().toISOString(),
      });

      const rawResp = await fetch(
        `${daemon.url}/api/artifacts/${encodeURIComponent(art.id)}/raw?workspaceId=${encodeURIComponent(ws.id)}`,
      );
      expect(rawResp.status).toBe(200);
      expect(await rawResp.text()).toBe(originalHtml);

      const zoomResp = await fetch(
        `${daemon.url}/api/artifacts/${encodeURIComponent(art.id)}/raw?workspaceId=${encodeURIComponent(ws.id)}&previewZoom=1`,
      );
      expect(zoomResp.status).toBe(200);
      const zoomHtml = await zoomResp.text();
      expect(zoomHtml).toContain('data-theteam-preview-zoom="1"');
      expect(zoomHtml).toContain('theteam-artifact-zoom');
      expect(zoomHtml).toContain('theteam-artifact-set-zoom');

      // Disk file remains untouched
      expect(fs.readFileSync(htmlPath, 'utf8')).toBe(originalHtml);
    } finally {
      await daemon.close();
    }
  });

  it('handles empty/invalid turn arrays cleanly in HarnessStore.saveSideAskNote', () => {
    const dataDir = makeTempDir('theteam-sideask-store-');
    const store = new HarnessStore(dataDir);
    const saved = store.saveSideAskNote({
      workspaceId: 'ws-1',
      taskId: 't-1',
      runId: 'r-1',
      selectedText: '  质量残差定整体密度  ',
      provider: 'claude-vps',
      turns: [
        { id: '1', role: 'user', content: '解释一下' },
        { id: '2', role: 'assistant', content: '   ' }, // filtered out
        { id: '3', role: 'assistant', content: '核心结论在此。', provider: 'claude-vps' },
      ],
    });
    expect(saved.selectedText).toBe('质量残差定整体密度');
    expect(saved.turns).toHaveLength(2);
    store.close();
  });
});
