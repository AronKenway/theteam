import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { VpsProfile } from '@theteam/shared';
import {
  VpsClaudeAdapter,
  diagnoseVpsBridgeFailure,
  isTransientSshDrop,
} from '../src/adapters/vps-claude.js';
import { spawnCli } from '../src/process-utils.js';
import {
  HarnessStore,
  WorkspacePathError,
  validateAndPrepareWorkspaceRoot,
} from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

const SAMPLE_VPS: VpsProfile = {
  id: 'vps-1',
  name: 'Lab VPS',
  host: '108.165.65.135',
  port: 22,
  username: 'root',
  authMethod: 'key',
  privateKeyPath: '/tmp/key',
  runAsUser: 'claudeweb',
};

describe('VpsClaudeAdapter health caching & MaxStartups resilience', () => {
  it('deduplicates concurrent checkHealth calls into a single SSH probe and caches healthy results', async () => {
    let calls = 0;
    const adapter = new VpsClaudeAdapter({
      probeFn: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { stdout: '2.1.42 (Claude Code)\n', stderr: '', exitCode: 0 };
      },
    });

    // Three concurrent probes should coalesce into 1 SSH invocation
    const [a, b, c] = await Promise.all([
      adapter.checkHealth(SAMPLE_VPS),
      adapter.checkHealth(SAMPLE_VPS),
      adapter.checkHealth(SAMPLE_VPS),
    ]);
    expect(calls).toBe(1);
    expect(a.available).toBe(true);
    expect(b.version).toBe('2.1.42 (Claude Code)');
    expect(c.available).toBe(true);

    // Subsequent call within TTL uses cache without spawning SSH
    const cached = await adapter.checkHealth(SAMPLE_VPS);
    expect(calls).toBe(1);
    expect(cached.available).toBe(true);

    // Explicit force bypasses cache
    const forced = await adapter.checkHealth(SAMPLE_VPS, null, { force: true });
    expect(calls).toBe(2);
    expect(forced.available).toBe(true);

    // Cache invalidation forces next check to probe again
    adapter.invalidateHealthCache(SAMPLE_VPS.id);
    await adapter.checkHealth(SAMPLE_VPS);
    expect(calls).toBe(3);
  });

  it('warms health cache via markProfileHealthy without spawning SSH', async () => {
    let calls = 0;
    const adapter = new VpsClaudeAdapter({
      probeFn: async () => {
        calls += 1;
        return { stdout: '2.1.42\n', stderr: '', exitCode: 0 };
      },
    });

    adapter.markProfileHealthy(SAMPLE_VPS, '2.1.42');
    const res = await adapter.checkHealth(SAMPLE_VPS);
    expect(calls).toBe(0);
    expect(res.available).toBe(true);
    expect(res.version).toBe('2.1.42');
  });

  it('recognizes Exceeded MaxStartups as transient drop and surfaces actionable diagnosis', () => {
    expect(isTransientSshDrop(255, ['Exceeded MaxStartups'])).toBe(true);
    expect(isTransientSshDrop(1, ['banner exchange: Connection to 1.2.3.4 port 22: Connection timed out'])).toBe(true);
    const diag = diagnoseVpsBridgeFailure({
      stderrLines: ['Exceeded MaxStartups'],
    });
    expect(diag).toContain('MaxStartups');
    expect(diag).toContain('fail2ban');
  });
});

describe('Workspace path validation & spawnCli cwd guard', () => {
  it('rejects bare relative folder names instead of resolving into daemon install directory', () => {
    expect(() => validateAndPrepareWorkspaceRoot('ramjet simulation', 'win32')).toThrow(WorkspacePathError);
    expect(() => validateAndPrepareWorkspaceRoot('ramjet simulation', 'linux')).toThrow(WorkspacePathError);
    expect(() => validateAndPrepareWorkspaceRoot('   ', 'win32')).toThrow(WorkspacePathError);
  });

  it('strips surrounding quotes and auto-creates a missing absolute project directory', () => {
    const parent = makeTempDir('theteam-ws-guard-');
    const target = path.join(parent, 'ramjet simulation');
    expect(fs.existsSync(target)).toBe(false);

    const prepared = validateAndPrepareWorkspaceRoot(`"${target}"`);
    expect(prepared).toBe(path.resolve(target));
    expect(fs.existsSync(prepared)).toBe(true);
    expect(fs.statSync(prepared).isDirectory()).toBe(true);
  });

  it('rejects file paths passed as workspace root and rejects relative paths in HarnessStore', () => {
    const parent = makeTempDir('theteam-ws-file-');
    const filePath = path.join(parent, 'not-a-dir.txt');
    fs.writeFileSync(filePath, 'hello', 'utf8');
    expect(() => validateAndPrepareWorkspaceRoot(filePath)).toThrow(WorkspacePathError);

    const dataDir = makeTempDir('theteam-store-guard-');
    const store = new HarnessStore(dataDir);
    try {
      expect(() =>
        store.createWorkspace({ name: 'Bad', rootPath: 'ramjet simulation' }),
      ).toThrow(WorkspacePathError);
    } finally {
      store.close();
    }
  });

  it('throws a clear Chinese error in spawnCli when cwd does not exist instead of ENOENT on binary', () => {
    const missing = path.join(os.tmpdir(), `theteam-definitely-missing-${Date.now()}`);
    expect(() =>
      spawnCli({
        command: 'agy',
        args: ['--version'],
        cwd: missing,
      }),
    ).toThrow(/工作区目录不存在/);
  });
});
