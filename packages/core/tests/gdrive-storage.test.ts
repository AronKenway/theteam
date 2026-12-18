import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COLAB_COMPUTE_NODE_ID, type ComputeNode } from '@theteam/shared';
import {
  parseRcloneAuthorizeOutput,
  parseRcloneConfToken,
  resolveSharedStorageBackend,
} from '../src/bridge/gdrive-storage.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Google Drive rclone parsers & smart routing', () => {
  it('parses auth URL and final OAuth token JSON from rclone authorize output', () => {
    const sample = [
      '2026/12/18 15:00:00 NOTICE: Make sure your Redirect URL is set to "http://127.0.0.1:53682/"',
      "If your browser doesn't open automatically go to the following link: http://127.0.0.1:53682/auth?state=abc123XYZ",
      'Waiting for code...',
      'Paste the following into your remote machine --->',
      '{"access_token":"ya29.test_access","token_type":"Bearer","refresh_token":"1//0g_test_refresh","expiry":"2026-12-18T16:00:00+08:00"}',
      '--->End paste',
    ].join('\n');

    const parsed = parseRcloneAuthorizeOutput(sample);
    expect(parsed.authUrl).toBe('http://127.0.0.1:53682/auth?state=abc123XYZ');
    expect(parsed.tokenJson).toBeTruthy();
    const obj = JSON.parse(parsed.tokenJson!);
    expect(obj.access_token).toBe('ya29.test_access');
    expect(obj.refresh_token).toBe('1//0g_test_refresh');
  });

  it('extracts refreshed token JSON from temporary rclone.conf', () => {
    const conf = [
      '[gdrive]',
      'type = drive',
      'scope = drive',
      'token = {"access_token":"ya29.refreshed","token_type":"Bearer","refresh_token":"1//0g_ref","expiry":"2026-12-19T00:00:00Z"}',
    ].join('\n');
    const extracted = parseRcloneConfToken(conf);
    expect(extracted).toBeTruthy();
    expect(JSON.parse(extracted!).access_token).toBe('ya29.refreshed');
  });

  it('routes campus NAS nodes to nas, off-campus Tailscale 5070 and Colab to gdrive under auto mode', () => {
    const nasConfig = { enabled: true, host: '10.101.8.6' };
    const gdriveConfig = {
      enabled: true,
      authenticated: true,
      nodePreferredStorage: { 'explicit-node': 'gdrive' as const },
    };

    const labNode: ComputeNode = {
      id: 'lab-node',
      name: '实验室算力机',
      connectionMode: 'vps-relay',
      relayPort: 17921,
      tunnelUser: 'tt',
      agentPort: 47921,
      workRoot: 'C:\\TheTeamCompute',
      osHint: 'windows',
      createdAt: '',
      updatedAt: '',
    };

    const private5070: ComputeNode = {
      id: 'private-5070',
      name: '私人 5070 算力机',
      connectionMode: 'direct',
      directHost: '100.89.149.71',
      relayPort: 17922,
      tunnelUser: 'tt',
      agentPort: 47921,
      workRoot: 'D:\\theteam-compute',
      osHint: 'windows',
      createdAt: '',
      updatedAt: '',
    };

    expect(resolveSharedStorageBackend({ nodeId: 'lab-node', node: labNode, nasConfig, gdriveConfig })).toBe('nas');
    expect(resolveSharedStorageBackend({ nodeId: 'private-5070', node: private5070, nasConfig, gdriveConfig })).toBe(
      'gdrive',
    );
    expect(resolveSharedStorageBackend({ nodeId: COLAB_COMPUTE_NODE_ID, nasConfig, gdriveConfig })).toBe('gdrive');
    expect(resolveSharedStorageBackend({ nodeId: 'explicit-node', node: labNode, nasConfig, gdriveConfig })).toBe(
      'gdrive',
    );
    expect(
      resolveSharedStorageBackend({ explicit: 'nas', nodeId: 'private-5070', node: private5070, nasConfig, gdriveConfig }),
    ).toBe('nas');
    expect(
      resolveSharedStorageBackend({ explicit: 'gdrive', nodeId: 'lab-node', node: labNode, nasConfig, gdriveConfig }),
    ).toBe('gdrive');
  });
});

describe('HarnessStore Google Drive encryption & task-switch SQLite optimizations', () => {
  it('encrypts Google Drive OAuth tokens at rest and supports disconnect', () => {
    const dataDir = makeTempDir('theteam-gdrive-store-');
    const store = new HarnessStore(dataDir);
    try {
      expect(store.getGDriveStorageConfig().authenticated).toBe(false);

      const saved = store.saveGDriveAuthState({
        tokenJson: JSON.stringify({ access_token: 'ya29.secret', refresh_token: '1//refresh' }),
        accountEmail: 'researcher@gmail.com',
        rootFolderId: 'folder_123',
        storageTotalBytes: 2 * 1024 ** 4,
        storageUsedBytes: 120 * 1024 ** 3,
        enabled: true,
      });
      expect(saved.authenticated).toBe(true);
      expect(saved.enabled).toBe(true);
      expect(saved.accountEmail).toBe('researcher@gmail.com');
      expect(saved.webUrl).toBe('https://drive.google.com/drive/folders/folder_123');
      expect(JSON.stringify(saved)).not.toContain('ya29.secret');
      expect(JSON.stringify(saved)).not.toContain('1//refresh');

      const secrets = store.getGDriveStorageSecrets();
      expect(secrets.tokenJson).toContain('ya29.secret');

      const routed = store.saveGDriveStorageConfig({
        nodePreferredStorage: { 'node-5070': 'gdrive', 'node-lab': 'nas' },
        nodeProxyUrls: { 'node-5070': 'http://127.0.0.1:7897' },
      });
      expect(routed.nodePreferredStorage['node-5070']).toBe('gdrive');
      expect(routed.nodeProxyUrls['node-5070']).toBe('http://127.0.0.1:7897');

      const cleared = store.clearGDriveAuthToken();
      expect(cleared.authenticated).toBe(false);
      expect(cleared.enabled).toBe(false);
      expect(store.getGDriveStorageSecrets().tokenJson).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('batches run_events queries, lists bounded recent completed runs, and prunes noise events on init', () => {
    const dataDir = makeTempDir('theteam-perf-store-');
    const wsDir = makeTempDir('theteam-perf-ws-');
    const store1 = new HarnessStore(dataDir);
    let taskId = '';
    let run1Id = '';
    let run2Id = '';
    try {
      const ws = store1.createWorkspace({ name: 'perf', rootPath: wsDir });
      const task = store1.createTask(ws.id, 'perf-task');
      taskId = task.id;
      const now = new Date().toISOString();
      run1Id = 'run-perf-1';
      store1.createRunRecord({
        id: run1Id,
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'full-auto',
        sessionStrategy: 'resume',
        userMessage: 'q1',
        finalText: '',
        status: 'running',
        startedAt: now,
      });
      store1.finishRunRecord(run1Id, { status: 'completed', finalText: 'answer 1' });
      store1.appendRunEvent({ type: 'tool.started', runId: run1Id, callId: 'c1', toolName: 'workspace_read', inputSummary: 'a', ts: 1 });
      store1.appendRunEvent({ type: 'status.updated', runId: run1Id, status: 'noise', ts: 2 });
      store1.appendRunEvent({ type: 'usage.updated', runId: run1Id, inputTokens: 10, outputTokens: 5, ts: 3 });

      run2Id = 'run-perf-2';
      store1.createRunRecord({
        id: run2Id,
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'gemini-local',
        permission: 'full-auto',
        sessionStrategy: 'resume',
        userMessage: 'q2',
        finalText: '',
        status: 'running',
        startedAt: now,
      });
      store1.finishRunRecord(run2Id, { status: 'completed', finalText: 'answer 2' });
      store1.appendRunEvent({ type: 'tool.finished', runId: run2Id, callId: 'c2', toolName: 'workspace_read', ok: true, durationMs: 12, ts: 4 });

      const recent = store1.listRecentCompletedRuns(taskId, 1);
      expect(recent.totalCompletedCount).toBe(2);
      expect(recent.runs).toHaveLength(1);
      expect(recent.runs[0].id).toBe(run2Id);

      const batchBeforePrune = store1.listRunEventsBatch([run1Id, run2Id]);
      expect(batchBeforePrune[run1Id]).toHaveLength(3);
      expect(batchBeforePrune[run2Id]).toHaveLength(1);
    } finally {
      store1.close();
    }

    // Reopening store triggers startup maintenance pruning status.updated / usage.updated noise
    const store2 = new HarnessStore(dataDir);
    try {
      const batchAfterPrune = store2.listRunEventsBatch([run1Id, run2Id]);
      expect(batchAfterPrune[run1Id].map((e) => e.type)).toEqual(['tool.started']);
      expect(batchAfterPrune[run2Id].map((e) => e.type)).toEqual(['tool.finished']);
    } finally {
      store2.close();
    }
  });
});
