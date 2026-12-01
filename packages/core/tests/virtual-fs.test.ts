import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VirtualPathMapper, WorkspaceSandboxError } from '../src/bridge/virtual-fs.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'myharness-vfs-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('VirtualPathMapper', () => {
  it('maps /workspace and relative paths inside root cleanly', () => {
    const root = makeTempDir();
    const mapper = new VirtualPathMapper(root);
    const resolved = mapper.toHostPath('/workspace/src/app.ts');
    expect(resolved).toBe(path.join(fs.realpathSync(root), 'src', 'app.ts'));
    expect(mapper.toVirtualPath(resolved)).toBe('/workspace/src/app.ts');
  });

  it('blocks ../ path traversal and absolute host paths', () => {
    const root = makeTempDir();
    const mapper = new VirtualPathMapper(root);
    expect(() => mapper.toHostPath('/workspace/../../etc/passwd')).toThrow(WorkspaceSandboxError);
    expect(() => mapper.toHostPath('../outside.txt')).toThrow(WorkspaceSandboxError);
    expect(() => mapper.toHostPath('C:\\Windows\\System32\\cmd.exe')).toThrow(WorkspaceSandboxError);
    expect(() => mapper.toHostPath('/etc/hosts')).toThrow(WorkspaceSandboxError);
  });

  it('sanitizes host paths, home directory, and username from outputs', () => {
    const root = makeTempDir();
    const mapper = new VirtualPathMapper(root);
    const raw = `Error at ${path.join(root, 'src', 'index.ts')} on ${os.hostname()} home=${os.homedir()}`;
    const clean = mapper.sanitizeOutput(raw);
    expect(clean).toContain('/workspace');
    expect(clean).not.toContain(root);
    expect(clean).not.toContain(os.homedir());
  });

  it('builds sanitized env without leaking arbitrary secrets', () => {
    const root = makeTempDir();
    process.env.MY_TOP_SECRET_API_KEY = 'sk-super-secret';
    try {
      const mapper = new VirtualPathMapper(root);
      const env = mapper.buildSanitizedEnv();
      expect(env.MY_TOP_SECRET_API_KEY).toBeUndefined();
      expect(env.PYTHONIOENCODING).toBe('utf-8');
    } finally {
      delete process.env.MY_TOP_SECRET_API_KEY;
    }
  });
});
