import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSshBaseArgs, buildSshEnv } from '../src/bridge/ssh-relay.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];
const stores: HarnessStore[] = [];

function makeTempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'myharness-auth-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('VPS SSH Password Storage & Askpass', () => {
  it('encrypts saved password, preserves it on partial edit, and updates it when changed', () => {
    const dir = makeTempDir();
    const store = new HarnessStore(dir);
    stores.push(store);

    const created = store.saveVpsProfile({
      name: 'Main VPS',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
      password: 's3cr3t&p@ss!%1',
      runAsUser: 'claudeweb',
    });

    expect(created.authMethod).toBe('password');
    expect(created.hasPassword).toBe(true);
    expect(store.getVpsProfilePassword(created.id)).toBe('s3cr3t&p@ss!%1');

    // Editing without supplying a new password keeps the previously saved password
    const edited = store.saveVpsProfile({
      id: created.id,
      name: 'Renamed VPS',
      host: '10.0.0.1',
      port: 2222,
      username: 'root',
      runAsUser: 'claudeweb',
    });
    expect(edited.name).toBe('Renamed VPS');
    expect(edited.port).toBe(2222);
    expect(edited.hasPassword).toBe(true);
    expect(store.getVpsProfilePassword(created.id)).toBe('s3cr3t&p@ss!%1');

    // Supplying a new password replaces it
    store.saveVpsProfile({
      id: created.id,
      name: 'Renamed VPS',
      host: '10.0.0.1',
      port: 2222,
      username: 'root',
      password: 'new-password-999',
    });
    expect(store.getVpsProfilePassword(created.id)).toBe('new-password-999');
  });

  it('builds password SSH args without BatchMode and prepares SSH_ASKPASS env', () => {
    const profile = {
      id: 'p1',
      name: 'VPS',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
      authMethod: 'password' as const,
      hasPassword: true,
    };

    const args = buildSshBaseArgs(profile);
    expect(args).not.toContain('BatchMode=yes');
    expect(args).toContain('PubkeyAuthentication=no');
    expect(args).toContain('IPQoS=none');
    expect(args).toContain('PreferredAuthentications=password,keyboard-interactive');

    const env = buildSshEnv(profile, 'abc&123');
    expect(env.SSH_ASKPASS_REQUIRE).toBe('force');
    expect(env.MYHARNESS_SSH_PASS).toBe('abc&123');
    expect(env.SSH_ASKPASS).toBeTruthy();
    expect(fs.existsSync(env.SSH_ASKPASS!)).toBe(true);
  });
});
