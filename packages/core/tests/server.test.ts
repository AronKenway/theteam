import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { HANDOFF_END_MARKER, HANDOFF_START_MARKER, type NormalizedEvent, type ProviderHealth, type RunRequest } from '@theteam/shared';
import type { RunExecutionContext, WorkerAdapter, WorkerRunResult } from '../src/adapters/types.js';
import { HarnessOrchestrator } from '../src/runtime/orchestrator.js';
import { startDaemonServer, type RunningDaemonServer } from '../src/server/index.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];
const daemons: RunningDaemonServer[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

class FakeAdapter implements WorkerAdapter {
  constructor(readonly id: 'claude-vps' | 'codex-local' | 'gemini-local') {}

  async checkHealth(): Promise<ProviderHealth> {
    return { provider: this.id, available: true, version: 'fake-1.0', detail: 'ok' };
  }

  async run(request: RunRequest, ctx: RunExecutionContext): Promise<WorkerRunResult> {
    const htmlPath = path.join(ctx.workspace.rootPath, 'slides.html');
    fs.writeFileSync(htmlPath, '<h1>Demo Slides</h1>', 'utf8');

    const text = `Done! Preview at /workspace/slides.html\n\n${HANDOFF_START_MARKER}\n## Done\n- Generated slides.html\n${HANDOFF_END_MARKER}`;
    ctx.emit({ type: 'text.delta', runId: request.runId, delta: text, ts: Date.now() });
    return { sessionId: `sess-${this.id}`, finalText: text, exitCode: 0, inputTokens: 120, outputTokens: 45 };
  }
}

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Daemon HTTP + WebSocket Server', () => {
  it('runs a task end-to-end, streams WS events, extracts handoff, and serves artifacts', async () => {
    const dataDir = makeTempDir('myharness-srv-data-');
    const repoDir = makeTempDir('myharness-srv-repo-');

    const store = new HarnessStore(dataDir);
    const orchestrator = new HarnessOrchestrator(store, [
      new FakeAdapter('claude-vps'),
      new FakeAdapter('codex-local'),
      new FakeAdapter('gemini-local'),
    ]);
    const daemon = await startDaemonServer({ port: 0, orchestrator });
    daemons.push(daemon);

    const events: NormalizedEvent[] = [];
    const ws = new WebSocket(`ws://${daemon.host}:${daemon.port}/ws`);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.on('message', (data) => events.push(JSON.parse(data.toString('utf8')) as NormalizedEvent));

    const wsResp = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'TestRepo', rootPath: repoDir }),
    });
    const { workspace } = (await wsResp.json()) as { workspace: { id: string } };

    const taskResp = await fetch(`${daemon.url}/api/workspaces/${workspace.id}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Build deck' }),
    });
    const { task } = (await taskResp.json()) as { task: { id: string } };

    const runResp = await fetch(`${daemon.url}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: workspace.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'guided',
        sessionStrategy: 'fresh',
        userMessage: 'Make an HTML slide deck',
      }),
    });
    expect(runResp.status).toBe(202);

    // Wait for run.completed on WebSocket
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for run.completed')), 5000);
      const check = () => {
        if (events.some((e) => e.type === 'run.completed')) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(check, 20);
        }
      };
      check();
    });

    ws.close();

    expect(events.some((e) => e.type === 'handoff.extracted')).toBe(true);
    expect(events.some((e) => e.type === 'artifact.detected')).toBe(true);

    const artifactsResp = await fetch(`${daemon.url}/api/workspaces/${workspace.id}/artifacts`);
    const { artifacts } = (await artifactsResp.json()) as { artifacts: Array<{ id: string; kind: string }> };
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].kind).toBe('html');

    const rawResp = await fetch(`${daemon.url}/api/artifacts/${artifacts[0].id}/raw?workspaceId=${workspace.id}`);
    expect(rawResp.status).toBe(200);
    expect(await rawResp.text()).toContain('Demo Slides');

    // Direct workspace file-raw endpoint for inline Markdown images/HTML + sandbox guard
    const wsRawResp = await fetch(
      `${daemon.url}/api/workspaces/${workspace.id}/file-raw?path=${encodeURIComponent('/workspace/slides.html')}`,
    );
    expect(wsRawResp.status).toBe(200);
    expect(await wsRawResp.text()).toContain('Demo Slides');

    const escapeResp = await fetch(
      `${daemon.url}/api/workspaces/${workspace.id}/file-raw?path=${encodeURIComponent('../../escape.txt')}`,
    );
    expect(escapeResp.status).toBe(403);
  }, 20_000);
});
