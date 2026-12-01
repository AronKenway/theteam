import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSshBaseArgs, buildSshEnv } from '../src/bridge/ssh-relay.js';
import {
  buildAuthorizedKeysInstallScript,
  getManagedKeyPaths,
} from '../src/bridge/ssh-key-manager.js';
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

  it('builds atomic authorized_keys rotation script, preserves key auth on partial edit, and cleans keys on delete', () => {
    const dir = makeTempDir();
    const store = new HarnessStore(dir);
    stores.push(store);

    const script = buildAuthorizedKeysInstallScript('prof-abc_123');
    expect(script).toContain('grep -Fv " theteam:prof-abc_123"');
    expect(script).toContain('~/.ssh/authorized_keys');
    expect(script).toContain('chmod 600 ~/.ssh/authorized_keys');

    const created = store.saveVpsProfile({
      name: 'Key VPS',
      host: '10.0.0.2',
      port: 22,
      username: 'root',
      password: 'init-password',
    });

    const { keysDir, privateKeyPath, publicKeyPath } = getManagedKeyPaths(dir, created.id);
    fs.mkdirSync(keysDir, { recursive: true });
    fs.writeFileSync(privateKeyPath, 'dummy-private', 'utf8');
    fs.writeFileSync(publicKeyPath, 'ssh-ed25519 AAAA theteam:test', 'utf8');

    const upgraded = store.saveVpsProfile({
      ...created,
      authMethod: 'key',
      privateKeyPath,
    });
    expect(upgraded.authMethod).toBe('key');
    expect(upgraded.privateKeyPath).toBe(privateKeyPath);

    // Partial edit without authMethod or password preserves key auth & key path
    const edited = store.saveVpsProfile({
      id: created.id,
      name: 'Key VPS Renamed',
      host: '10.0.0.2',
      port: 22,
      username: 'root',
      runAsUser: 'claudeweb',
    });
    expect(edited.authMethod).toBe('key');
    expect(edited.privateKeyPath).toBe(privateKeyPath);

    const keyArgs = buildSshBaseArgs(edited);
    expect(keyArgs).toContain('BatchMode=yes');
    expect(keyArgs).toContain('IdentitiesOnly=yes');
    expect(keyArgs).toContain(privateKeyPath);

    // Deleting the profile cleans up managed local key files
    store.deleteVpsProfile(created.id);
    expect(fs.existsSync(privateKeyPath)).toBe(false);
    expect(fs.existsSync(publicKeyPath)).toBe(false);
  });
});
