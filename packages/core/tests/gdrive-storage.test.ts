import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COLAB_COMPUTE_NODE_ID, type ComputeNode } from '@theteam/shared';
import {
  formatDriveErrorDetail,
  GDriveStorageManager,
  isRetryableDriveError,
  parseRcloneAuthorizeOutput,
  parseRcloneConfToken,
  resolveSharedStorageBackend,
} from '../src/bridge/gdrive-storage.js';
import type { ComputeManager } from '../src/bridge/compute-manager.js';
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

    // Once NAS configures a Tailscale/external fallbackHost, off-campus Tailscale nodes auto-route to NAS
    // (while Colab still routes to Google Drive).
    const nasWithFallback = { ...nasConfig, fallbackHost: '100.94.54.115' };
    expect(
      resolveSharedStorageBackend({ nodeId: 'private-5070', node: private5070, nasConfig: nasWithFallback, gdriveConfig }),
    ).toBe('nas');
    expect(
      resolveSharedStorageBackend({ nodeId: COLAB_COMPUTE_NODE_ID, nasConfig: nasWithFallback, gdriveConfig }),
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

describe('GDriveStorageManager native custom OAuth & 403 quota retries', () => {
  it('completes pure-Node loopback OAuth 2.0 + PKCE for custom Client ID and retries 403 quota errors', async () => {
    const dataDir = makeTempDir('theteam-gdrive-native-oauth-');
    const store = new HarnessStore(dataDir);
    let aboutAttempts = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://mock.google.test/token') {
        const body = String(init?.body || '');
        expect(body).toContain('client_id=140036731264-test.apps.googleusercontent.com');
        expect(body).toContain('client_secret=GOCSPX-test-secret');
        expect(body).toContain('code=auth-code-xyz');
        expect(body).toContain('code_verifier=');
        return new Response(
          JSON.stringify({
            access_token: 'ya29.custom_token',
            refresh_token: '1//0g_custom_refresh',
            expires_in: 3600,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://mock.drive.test/about')) {
        aboutAttempts += 1;
        if (aboutAttempts <= 2) {
          return new Response(
            JSON.stringify({
              error: {
                code: 403,
                message: "Quota exceeded for quota metric 'Queries' and limit 'Previous quota: Requests per minute'",
              },
            }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            user: { emailAddress: 'woyuzh@gmail.com', displayName: 'Yuzheng' },
            storageQuota: { limit: String(2 * 1024 ** 4), usage: String(100 * 1024 ** 3) },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://mock.drive.test/files?q=')) {
        const parsed = new URL(url);
        const q = parsed.searchParams.get('q') || '';
        if (q.includes("'root' in parents")) {
          return new Response(JSON.stringify({ files: [{ id: 'root-folder-1', name: 'TheTeamTransfer' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (q.includes("'root-folder-1' in parents")) {
          return new Response(
            JSON.stringify({
              files: [
                { id: 'f-inbox', name: '_inbox', mimeType: 'application/vnd.google-apps.folder' },
                { id: 'f-projects', name: 'projects', mimeType: 'application/vnd.google-apps.folder' },
                { id: 'f-staging', name: '_staging', mimeType: 'application/vnd.google-apps.folder' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }
      return new Response('unexpected url: ' + url, { status: 404 });
    };

    const manager = new GDriveStorageManager(store, {} as unknown as ComputeManager, {
      apiBaseUrl: 'https://mock.drive.test',
      uploadBaseUrl: 'https://mock.drive.test/upload',
      authUrl: 'https://mock.google.test/auth',
      tokenUrl: 'https://mock.google.test/token',
      retryBaseDelayMs: 5,
      maxRetries: 3,
      fetchImpl: mockFetch,
    });

    try {
      const start = await manager.startAuth({
        customClientId: '140036731264-test.apps.googleusercontent.com',
        customClientSecret: 'GOCSPX-test-secret',
      });
      expect(start.ok).toBe(true);
      expect(start.status).toBe('waiting_browser');
      expect(start.authUrl).toContain('https://mock.google.test/auth?');

      const authUrlObj = new URL(start.authUrl!);
      const redirectUri = authUrlObj.searchParams.get('redirect_uri')!;
      const state = authUrlObj.searchParams.get('state')!;
      expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/);

      const cbResp = await fetch(`${redirectUri}?code=auth-code-xyz&state=${encodeURIComponent(state)}`);
      expect(cbResp.status).toBe(200);
      const html = await cbResp.text();
      expect(html).toContain('授权成功');

      const finalState = manager.getAuthState();
      expect(finalState.status).toBe('completed');
      expect(aboutAttempts).toBe(3);

      const cfg = manager.getConfig();
      expect(cfg.authenticated).toBe(true);
      expect(cfg.enabled).toBe(true);
      expect(cfg.accountEmail).toBe('woyuzh@gmail.com');
      expect(cfg.rootFolderId).toBe('root-folder-1');
    } finally {
      manager.cancelAuth();
      store.close();
    }
  });

  it('classifies retryable 403 quota errors and gives actionable guidance for rclone public pool 202264815644', () => {
    const rcloneErr =
      '{"error":{"code":403,"message":"Quota exceeded for quota metric \'Queries\' of service \'drive.googleapis.com\' for consumer \'project_number:202264815644\'."}}';
    expect(isRetryableDriveError(403, rcloneErr)).toBe(true);
    expect(isRetryableDriveError(429, 'Too Many Requests')).toBe(true);
    expect(isRetryableDriveError(503, 'Backend Error')).toBe(true);
    expect(isRetryableDriveError(403, '{"error":{"message":"Insufficient Permission"}}')).toBe(false);
    expect(formatDriveErrorDetail(403, rcloneErr)).toContain('202264815644');
    expect(formatDriveErrorDetail(403, rcloneErr)).toContain('自定义 Google Cloud OAuth Client ID');
  });

  it('returns clear Chinese re-auth guidance when refreshing an old token against a newly configured Client ID', async () => {
    const dataDir = makeTempDir('theteam-gdrive-mismatch-');
    const store = new HarnessStore(dataDir);
    store.saveGDriveStorageConfig({
      customClientId: 'new-client.apps.googleusercontent.com',
      customClientSecret: 'GOCSPX-new',
    });
    store.saveGDriveAuthState({
      tokenJson: JSON.stringify({
        access_token: 'ya29.expired',
        refresh_token: '1//0g_old_rclone_refresh',
        expiry: '2020-01-01T00:00:00Z',
      }),
      enabled: true,
    });

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'unauthorized_client', error_description: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });

    const manager = new GDriveStorageManager(store, {} as unknown as ComputeManager, {
      tokenUrl: 'https://mock.google.test/token',
      fetchImpl: mockFetch,
    });

    try {
      await expect(manager.getFreshAccessToken()).rejects.toThrow('不匹配');
    } finally {
      store.close();
    }
  });

  it('compute-agent.py start_gdrive_transfer push unpacks (rel_path, fp, sz) without Path.replace regression', () => {
    const agentSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/bridge/compute-agent.py'),
      'utf8',
    );
    expect(agentSrc).toContain('all_items: List[Tuple[str, Path, int]] = list(candidates)');
    expect(agentSrc).toContain('for idx, (rel_path, fp, sz) in enumerate(all_items):');
    expect(agentSrc).not.toContain('for idx, (fp, rel_path, sz) in enumerate(all_items):');
  });
});
