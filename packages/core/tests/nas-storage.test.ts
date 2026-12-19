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
  computePerFileSftpTimeoutMs,
  NasStorageManager,
  normalizeNasPath,
  parseSftpLsLongOutput,
  parseSftpLsSizes,
  resolveNasEffectiveHost,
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

  it('parses POSIX & Windows sftp ls -l sizes (skipping dirs and .part files) and scales per-file timeouts beyond 10 min', () => {
    const sample = [
      'sftp> ls -l "/projects/demo/outputs"',
      'drwxr-xr-x    2 1026     100          4096 Dec 17 09:00 subdir',
      '-rw-rw-r--    1 1026     100    1073741824 Dec 17 09:10 big_case.mat',
      '-rw-******    ? 1026     100          2048 Dec 17 09:12 /projects/demo/outputs/summary.csv',
      '-rw-******    ? 1026     100        512000 Dec 17 09:13 /projects/demo/outputs/incomplete.mat.part',
    ].join('\n');

    const sizes = parseSftpLsSizes(sample);
    expect(sizes.get('big_case.mat')).toBe(1073741824);
    expect(sizes.get('summary.csv')).toBe(2048);
    expect(sizes.get('/projects/demo/outputs/summary.csv')).toBe(2048);
    expect(sizes.has('subdir')).toBe(false);
    expect(sizes.has('incomplete.mat.part')).toBe(false);

    // Small file gets >= 10 minutes floor; 10 GB single file scales to > 11 hours
    expect(computePerFileSftpTimeoutMs(1024)).toBe(600_000);
    expect(computePerFileSftpTimeoutMs(10 * 1024 * 1024 * 1024)).toBeGreaterThan(10 * 3600 * 1000);
  });

  it('uses v1.6.0 /nas/transfers/start for unlimited remote background transfer and auto-chunks legacy 404 agents', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-async-'));
    tempDirs.push(dataDir);
    const store = new HarnessStore(dataDir);
    const node = store.saveComputeNode({
      name: '实验室算力机',
      connectionMode: 'direct',
      host: '10.101.8.88',
      agentPort: 47921,
      workRoot: 'C:\\TheTeamCompute',
      authToken: 'test-tok',
    });

    // 1. Upgraded v1.6.0 agent returns background handoff snapshot
    const mockComputeV16 = {
      requestNode: vi.fn(async (_nodeId: string, _method: string, route: string, body: Record<string, unknown>) => {
        expect(route).toBe('/nas/transfers/start');
        expect(body.direction).toBe('push');
        expect(body.skipExisting).toBe(true);
        expect(body.waitSeconds).toBe(55);
        return {
          status: 200,
          data: {
            ok: true,
            direction: 'push',
            remoteNasDir: String(body.remoteDir),
            background: true,
            transferJobId: 'nas-abc1234567',
            transferredFiles: [{ relPath: 'a.mat', size: 1024 }],
            skippedFiles: [{ relPath: 'b.mat', size: 2048 }],
            failedFiles: [],
            totalBytes: 50_000_000_000,
            durationMs: 55_010,
            speedMBps: 28.4,
            progress: {
              completedFiles: 1,
              skippedFiles: 1,
              totalFiles: 10,
              transferredBytes: 1024,
              totalBytes: 50_000_000_000,
              currentFile: 'c.mat',
            },
          },
        };
      }),
    } as unknown as ComputeManager;

    const nasV16 = new NasStorageManager(store, mockComputeV16);
    nasV16.saveConfig({
      enabled: true,
      host: '10.101.8.6',
      port: 2222,
      username: 'datatransfer',
      authMethod: 'password',
      password: 'demo-password',
    });

    const bgRes = await nasV16.pushToNas({
      nodeId: node.id,
      jobId: 'job-999',
      remoteDir: '/projects/demo/aron/run_big',
      paths: ['a.mat', 'b.mat', 'c.mat'],
    });
    expect(bgRes.ok).toBe(true);
    expect(bgRes.background).toBe(true);
    expect(bgRes.transferJobId).toBe('nas-abc1234567');
    expect(bgRes.skippedFiles).toHaveLength(1);
    expect(bgRes.progress?.totalFiles).toBe(10);

    // 2. Legacy agent returns 404 on /nas/transfers/start -> automatically chunks 7 files into 3 + 3 + 1 legacy calls
    const legacyBatches: string[][] = [];
    const mockComputeLegacy = {
      requestNode: vi.fn(async (_nodeId: string, _method: string, route: string, body: Record<string, unknown>) => {
        if (route === '/nas/transfers/start') {
          throw new Error('HTTP 404: Not found');
        }
        expect(route).toBe('/nas/push');
        const paths = (body.paths as string[]) ?? [];
        legacyBatches.push(paths);
        return {
          status: 200,
          data: {
            ok: true,
            direction: 'push',
            remoteNasDir: String(body.remoteDir),
            transferredFiles: paths.map((p) => ({ relPath: p, size: 1000 })),
            failedFiles: [],
            totalBytes: paths.length * 1000,
            durationMs: 120,
            speedMBps: 25,
          },
        };
      }),
    } as unknown as ComputeManager;

    const nasLegacy = new NasStorageManager(store, mockComputeLegacy);
    const legacyRes = await nasLegacy.pushToNas({
      nodeId: node.id,
      jobId: 'job-999',
      remoteDir: '/projects/demo/aron/run_legacy',
      paths: ['f1.mat', 'f2.mat', 'f3.mat', 'f4.mat', 'f5.mat', 'f6.mat', 'f7.mat'],
    });
    expect(legacyRes.ok).toBe(true);
    expect(legacyBatches.map((b) => b.length)).toEqual([3, 3, 1]);
    expect(legacyRes.transferredFiles).toHaveLength(7);
    expect(legacyRes.message).toContain('3 批');

    store.close();
  });

  it('tracks managed local NAS jobs natively in ComputeManager with live logs, kill hook, and exit wake', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-localjob-'));
    tempDirs.push(dataDir);
    const store = new HarnessStore(dataDir);
    const compute = new ComputeManager(store);

    const exitedIds: string[] = [];
    const unsub = compute.onLocalJobExit((id) => exitedIds.push(id));

    let killCalled = false;
    const { job, logPath } = compute.createManagedLocalJob(
      {
        id: 'nas-testjob01',
        label: 'NAS 归档 · test',
        command: '[NAS push] 2 files -> /projects/demo',
        cwd: dataDir,
      },
      () => {
        killCalled = true;
      },
    );
    expect(job.status).toBe('running');
    fs.appendFileSync(logPath, '[10:00:00] [1/2] OK 512.0 MB: f1.mat\n', 'utf8');

    // While active in memory, listNodeJobs & getNodeJobLogs report running (not prematurely marked dead!)
    const logs = await compute.getNodeJobLogs('local', 'nas-testjob01', 0);
    expect(logs.job.status).toBe('running');
    expect(logs.content).toContain('OK 512.0 MB');

    // Killing triggers the cancel callback and marks job killed
    const killed = await compute.killNodeJob('local', 'nas-testjob01');
    expect(killCalled).toBe(true);
    expect(killed.status).toBe('killed');
    expect(exitedIds).toContain('nas-testjob01');

    // Normal completion marks completed and fires exit listener
    compute.createManagedLocalJob({
      id: 'nas-testjob02',
      label: 'NAS 归档 · ok',
      command: '[NAS push] 1 file -> /projects/demo',
      cwd: dataDir,
    });
    const done = compute.finishManagedLocalJob('nas-testjob02', 'completed', 0);
    expect(done?.status).toBe('completed');
    expect(exitedIds).toContain('nas-testjob02');

    unsub();
    store.close();
  });

  it('prefers LAN primary host when reachable, falls back to Tailscale fallbackHost when unreachable, and forwards fallbackHost to remote nodes', async () => {
    // 1. Primary LAN host reachable -> stays on 10.101.8.6 (never touches fallback!)
    const probedLan: string[] = [];
    const lanRes = await resolveNasEffectiveHost({
      host: '10.101.8.6',
      fallbackHost: '100.94.54.115',
      port: 2222,
      probeFn: async (h) => {
        probedLan.push(h);
        return h === '10.101.8.6';
      },
    });
    expect(lanRes).toEqual({ host: '10.101.8.6', usedFallback: false });
    expect(probedLan).toEqual(['10.101.8.6']);

    // 2. Off-campus node: primary LAN host unreachable -> falls back seamlessly to 100.94.54.115
    const probedOffCampus: string[] = [];
    const fbRes = await resolveNasEffectiveHost({
      host: '10.101.8.6',
      fallbackHost: '100.94.54.115',
      port: 2222,
      probeFn: async (h) => {
        probedOffCampus.push(h);
        return h === '100.94.54.115';
      },
    });
    expect(fbRes).toEqual({ host: '100.94.54.115', usedFallback: true });
    expect(probedOffCampus).toEqual(['10.101.8.6', '100.94.54.115']);

    // 3. Store persistence + forwarding fallbackHost in /nas/test payload
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-nas-fallback-'));
    tempDirs.push(dataDir);
    const store = new HarnessStore(dataDir);
    const node = store.saveComputeNode({
      name: '私人 5070 算力机',
      connectionMode: 'direct',
      directHost: '100.89.149.71',
      agentPort: 47921,
      workRoot: 'D:\\theteam-compute',
      authToken: 'tok-5070',
    });

    const mockCompute = {
      requestNode: vi.fn(async (_nodeId: string, _method: string, route: string, body: Record<string, unknown>) => {
        expect(route).toBe('/nas/test');
        const nasPayload = body.nas as Record<string, unknown>;
        expect(nasPayload.host).toBe('10.101.8.6');
        expect(nasPayload.fallbackHost).toBe('100.94.54.115');
        return {
          status: 200,
          data: {
            ok: true,
            resolvedHost: '100.94.54.115',
            usedFallback: true,
            latencyMs: 320,
            uploadMBps: 14.5,
            directories: ['_inbox', 'projects', '_staging'],
            detail: '直连 NAS SFTP 正常（备用地址 100.94.54.115 · 实测 14.5 MB/s）',
          },
        };
      }),
    } as unknown as ComputeManager;

    const nasMgr = new NasStorageManager(store, mockCompute);
    const saved = nasMgr.saveConfig({
      enabled: true,
      host: '10.101.8.6',
      fallbackHost: '100.94.54.115',
      port: 2222,
      username: 'datatransfer',
      authMethod: 'password',
      password: 'demo-password',
    });
    expect(saved.fallbackHost).toBe('100.94.54.115');

    const testRes = await nasMgr.testConnection(node.id);
    expect(testRes.ok).toBe(true);
    expect(testRes.resolvedHost).toBe('100.94.54.115');
    expect(testRes.usedFallback).toBe(true);
    expect(testRes.uploadMBps).toBe(14.5);

    store.close();
  });
});
