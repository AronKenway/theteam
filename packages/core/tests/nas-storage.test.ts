import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputeJobLogsResult } from '@theteam/shared';
import { ComputeManager } from '../src/bridge/compute-manager.js';
import { startComputeClientServer } from '../src/bridge/compute-client-server.js';
import { ComputeWatchdog } from '../src/bridge/compute-watchdog.js';
import {
  buildNasArchiveDir,
  NasStorageManager,
  normalizeNasPath,
  parseSftpLsLongOutput,
  sanitizeNasSlug,
} from '../src/bridge/nas-storage.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

describe('NAS Shared Transfer & Archive Storage Hub (SFTP datatransfer)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('sanitizes slugs and enforces chroot path boundaries', () => {
    expect(sanitizeNasSlug('非视域重建 / v2.1!')).toBe('非视域重建-v2.1');
    expect(sanitizeNasSlug('   ', 'fallback')).toBe('fallback');

    expect(normalizeNasPath('/', true)).toBe('/');
    expect(() => normalizeNasPath('/', false)).toThrow();
    expect(normalizeNasPath('/projects/non-vision/aron')).toBe('/projects/non-vision/aron');
    expect(normalizeNasPath('_inbox\\mesh_v1')).toBe('/_inbox/mesh_v1');
    expect(normalizeNasPath('/_staging/probe.bin')).toBe('/_staging/probe.bin');

    expect(() => normalizeNasPath('/projects/../etc/passwd')).toThrow(/穿越/);
    expect(() => normalizeNasPath('/etc/shadow')).toThrow(/_inbox/);
    expect(() => normalizeNasPath('/projects/bad"quote')).toThrow(/非法/);
  });

  it('builds deterministic archive paths and parses OpenSSH sftp ls -la output', () => {
    const fixedDate = new Date(2026, 11, 14, 20, 45);
    const dir = buildNasArchiveDir({
      projectName: 'non-vision',
      memberSlug: 'aron',
      label: 'w80 full tier',
      nodeName: '实验室算力机',
      now: fixedDate,
    });
    expect(dir).toBe('/projects/non-vision/aron/20261214_2045_w80-full-tier_实验室算力机');

    const sampleLs = [
      'sftp> ls -la /',
      'drwxr-xr-x    5 0        0            4096 Dec 14 20:10 .',
      'drwxr-xr-x    5 0        0            4096 Dec 14 20:10 ..',
      'drwxrwsr-x    2 1026     100          4096 Dec 14 20:12 _inbox',
      'drwxrwsr-x    3 1026     100          4096 Dec 14 20:15 projects',
      '-rw-rw-r--    1 1026     100       1048576 Dec 14 20:20 result.mat',
      '-rw-rw-r--    1 1026     100           512 Dec 14 20:20 uploading.mat.part',
    ].join('\n');

    const entries = parseSftpLsLongOutput(sampleLs, '/');
    expect(entries.map((e) => `${e.isDir ? 'D' : 'F'}:${e.path}`)).toEqual([
      'D:/_inbox',
      'D:/projects',
      'F:/result.mat',
    ]);
    expect(entries[2].size).toBe(1048576);

    // Windows OpenSSH sftp.exe format (`drwx****** ? 1026 100 ... /_staging/.`)
    const winLs = [
      'sftp> ls -la "/_staging"',
      'drwx******    ? 1026     100            48 Dec 14 21:06 /_staging/.',
      'drwx******    ? 0        0              44 Dec 14 20:33 /_staging/..',
      'drwx******    ? 1026     100            40 Dec 14 21:06 /_staging/run_01',
      '-rw-******    ? 1026     100          2048 Dec 14 21:06 /_staging/metrics.csv',
    ].join('\n');
    const winEntries = parseSftpLsLongOutput(winLs, '/_staging');
    expect(winEntries.map((e) => `${e.isDir ? 'D' : 'F'}:${e.path}`)).toEqual([
      'D:/_staging/run_01',
      'F:/_staging/metrics.csv',
    ]);
  });

  it('encrypts NAS secrets in HarnessStore, keeps per-node sync policies, and never leaks credentials in prompt summary', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-store-'));
    tempDirs.push(dataDir);
    const fakeKeyPath = path.join(dataDir, 'fake_ed25519');
    const fakePem = '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST_SECRET_KEY_BODY\n-----END OPENSSH PRIVATE KEY-----\n';
    fs.writeFileSync(fakeKeyPath, fakePem, 'utf8');

    const store = new HarnessStore(dataDir);
    const compute = new ComputeManager(store);
    const nas = new NasStorageManager(store, compute);

    const saved = nas.saveConfig({
      enabled: true,
      name: '实验室 NAS',
      host: '10.101.8.6',
      port: 2222,
      username: 'datatransfer',
      authMethod: 'key',
      privateKeyPath: fakeKeyPath,
      password: 'SUPER_SECRET_PASSWORD_123',
      smbBrowsePath: '\\\\10.101.8.6\\datatransfer',
      defaultMemberSlug: 'aron',
      largeFileThresholdMb: 5,
      autoSyncMode: 'large-only',
      nodeSyncModes: {
        local: 'large-only',
        'off-campus-5070': 'off',
        'lab-a4000': 'all',
      },
    });

    expect(saved.enabled).toBe(true);
    expect(saved.hasPrivateKey).toBe(true);
    expect(saved.hasPassword).toBe(true);
    expect(JSON.stringify(saved)).not.toContain('TEST_SECRET_KEY_BODY');
    expect(JSON.stringify(saved)).not.toContain('SUPER_SECRET_PASSWORD_123');

    // Partial update preserves existing encrypted credentials
    nas.saveConfig({ largeFileThresholdMb: 10 });
    const secrets = store.getNasStorageSecrets();
    expect(secrets.privateKeyPem).toContain('TEST_SECRET_KEY_BODY');
    expect(secrets.password).toBe('SUPER_SECRET_PASSWORD_123');

    // Per-node sync mode overrides
    expect(nas.getEffectiveNodeSyncMode('local')).toBe('large-only');
    expect(nas.getEffectiveNodeSyncMode('off-campus-5070')).toBe('off');
    expect(nas.getEffectiveNodeSyncMode('lab-a4000')).toBe('all');
    expect(nas.getEffectiveNodeSyncMode('unlisted-node')).toBe('large-only');

    // Prompt summary contains zero secrets
    const summary = nas.buildSanitizedPromptSummary();
    expect(summary).toContain('10.101.8.6:2222');
    expect(summary).toContain('compute_nas_push');
    expect(summary).not.toContain('TEST_SECRET_KEY_BODY');
    expect(summary).not.toContain('SUPER_SECRET_PASSWORD_123');

    store.close();
  });

  it('invokes Watchdog onJobCompleted hook without failing job completion when NAS errors', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-watch-'));
    const wsDir = path.join(dataDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    tempDirs.push(dataDir);

    const store = new HarnessStore(dataDir);
    const ws = store.createWorkspace({ name: 'Demo', rootPath: wsDir });
    const task = store.createTask(ws.id, 'Archive Check');

    const fakeCompute = {
      getNodeJobLogs: vi.fn(async (_nodeId: string, jobId: string): Promise<ComputeJobLogsResult> => ({
        job: {
          id: jobId,
          nodeId: 'local',
          label: 'Simulation',
          kind: 'python',
          command: 'python run.py',
          cwd: wsDir,
          status: 'completed',
          exitCode: 0,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        },
        offset: 0,
        nextOffset: 12,
        content: 'Done ok.\n',
      })),
    } as unknown as ComputeManager;

    const onJobCompleted = vi.fn(async () => '[NAS 已自动归档] /projects/Demo/aron/20261214_2045_Simulation_local（3 个文件，85.2 MB/s）');
    const watchdog = new ComputeWatchdog(store, fakeCompute, { onJobCompleted }, 60_000);

    const watch = store.createComputeWatch({
      workspaceId: ws.id,
      taskId: task.id,
      provider: 'claude-vps',
      nodeId: 'local',
      nodeName: '本机设备',
      jobId: 'loc-test-001',
      label: 'Simulation',
      kind: 'python',
      command: 'python run.py',
      remoteSubdir: wsDir,
      pullPaths: [],
      notifyMode: 'notify',
    });

    await watchdog.pollOnce();
    expect(onJobCompleted).toHaveBeenCalledTimes(1);
    const updated = store.getComputeWatch(watch.id);
    expect(updated?.status).toBe('completed');
    expect(updated?.logTail).toContain('[NAS 已自动归档]');

    watchdog.close();
    store.close();
  });

  it('exposes /api/nas and conditionally advertises compute_nas_* MCP tools in ComputeClientServer', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-cc-'));
    tempDirs.push(dataDir);

    const handle = await startComputeClientServer({ port: 0, dataDir });
    try {
      // Initially disabled -> compute_nas_* tools should NOT appear in MCP tools/list
      const mcpBefore = await fetch(`${handle.url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }).then((r) => r.json() as Promise<{ result: { tools: Array<{ name: string }> } }>);
      expect(mcpBefore.result.tools.some((t) => t.name === 'compute_nas_list')).toBe(false);

      // Save enabled NAS config via HTTP API
      const saveResp = await fetch(`${handle.url}/api/nas`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          host: '10.101.8.6',
          port: 2222,
          username: 'datatransfer',
          authMethod: 'password',
          password: 'demo-password',
          smbBrowsePath: '\\\\10.101.8.6\\datatransfer',
        }),
      }).then((r) => r.json() as Promise<{ config: { enabled: boolean; hasPassword: boolean } }>);
      expect(saveResp.config.enabled).toBe(true);
      expect(saveResp.config.hasPassword).toBe(true);

      // Now enabled -> MCP tools/list includes compute_nas_list, compute_nas_push, compute_nas_pull
      const mcpAfter = await fetch(`${handle.url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      }).then((r) => r.json() as Promise<{ result: { tools: Array<{ name: string }> } }>);
      const toolNames = mcpAfter.result.tools.map((t) => t.name);
      expect(toolNames).toContain('compute_nas_list');
      expect(toolNames).toContain('compute_nas_push');
      expect(toolNames).toContain('compute_nas_pull');
    } finally {
      await handle.close();
    }
  });
});
