import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { VpsProfile } from '@theteam/shared';
import { killProcessTree } from '../process-utils.js';
import { buildSshBaseArgs, buildSshEnv } from './ssh-relay.js';

const execFileAsync = promisify(execFile);

export interface ManagedKeyProvisionResult {
  ok: boolean;
  privateKeyPath?: string;
  reason?: string;
}

export function sanitizeProfileKeyTag(profileId: string): string {
  const clean = profileId.replace(/[^A-Za-z0-9_-]/g, '');
  return clean || 'default';
}

export function getManagedKeyPaths(dataDir: string, profileId: string): {
  keysDir: string;
  privateKeyPath: string;
  publicKeyPath: string;
  commentTag: string;
} {
  const tag = sanitizeProfileKeyTag(profileId);
  const keysDir = path.join(dataDir, 'ssh-keys');
  const privateKeyPath = path.join(keysDir, `${tag}_ed25519`);
  const publicKeyPath = `${privateKeyPath}.pub`;
  return {
    keysDir,
    privateKeyPath,
    publicKeyPath,
    commentTag: `theteam:${tag}`,
  };
}

export function removeManagedSshKey(dataDir: string, profileId: string): void {
  const { privateKeyPath, publicKeyPath } = getManagedKeyPaths(dataDir, profileId);
  for (const p of [privateKeyPath, publicKeyPath]) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // ignore cleanup errors
    }
  }
}

/**
 * Builds a minimal, zero-bloat POSIX shell command that installs or replaces the single
 * managed public key line (matched by its trailing comment tag) in `~/.ssh/authorized_keys`.
 * The public key is passed over stdin to eliminate all shell-quoting risks.
 */
export function buildAuthorizedKeysInstallScript(profileId: string): string {
  const tag = sanitizeProfileKeyTag(profileId);
  const marker = ` theteam:${tag}`;
  return [
    'umask 077',
    'mkdir -p ~/.ssh',
    'chmod 700 ~/.ssh',
    'touch ~/.ssh/authorized_keys',
    'chmod 600 ~/.ssh/authorized_keys',
    'KEY=$(cat)',
    `[ -n "$KEY" ]`,
    `(grep -Fv "${marker}" ~/.ssh/authorized_keys || true; printf '%s\\n' "$KEY") > ~/.ssh/authorized_keys.theteam.tmp`,
    'mv ~/.ssh/authorized_keys.theteam.tmp ~/.ssh/authorized_keys',
    'chmod 600 ~/.ssh/authorized_keys',
  ].join(' && ');
}

async function tightenPrivateKeyPermissions(privateKeyPath: string): Promise<void> {
  if (process.platform === 'win32') {
    const user = process.env.USERDOMAIN && process.env.USERNAME
      ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
      : process.env.USERNAME;
    if (!user) return;
    try {
      await execFileAsync(
        'icacls',
        [privateKeyPath, '/inheritance:r', '/grant:r', `${user}:(R,W)`],
        { timeout: 8000, windowsHide: true },
      );
    } catch {
      // %APPDATA% already inherits current-user-only ACLs on standard Windows installs
    }
  } else {
    try {
      fs.chmodSync(privateKeyPath, 0o600);
    } catch {
      // ignore
    }
  }
}

export async function generateManagedEd25519Key(
  dataDir: string,
  profileId: string,
): Promise<{ privateKeyPath: string; publicKeyLine: string }> {
  const { keysDir, privateKeyPath, publicKeyPath, commentTag } = getManagedKeyPaths(dataDir, profileId);
  fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  removeManagedSshKey(dataDir, profileId);

  const keygenBin = process.platform === 'win32' ? 'ssh-keygen.exe' : 'ssh-keygen';
  await execFileAsync(
    keygenBin,
    ['-t', 'ed25519', '-N', '', '-C', commentTag, '-f', privateKeyPath, '-q'],
    { timeout: 15000, windowsHide: true },
  );

  await tightenPrivateKeyPermissions(privateKeyPath);
  const publicKeyLine = fs.readFileSync(publicKeyPath, 'utf8').trim();
  if (!publicKeyLine || !publicKeyLine.startsWith('ssh-ed25519 ')) {
    throw new Error('Generated Ed25519 public key is empty or invalid');
  }
  return { privateKeyPath, publicKeyLine };
}

function runSshSimple(params: {
  sshArgs: string[];
  remoteCommand: string;
  env: NodeJS.ProcessEnv;
  stdinText?: string;
  timeoutMs: number;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [...params.sshArgs, params.remoteCommand], {
      env: params.env,
      stdio: [params.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      killProcessTree(child);
      reject(new Error(`SSH 操作超时 (${Math.round(params.timeoutMs / 1000)}s)`));
    }, params.timeoutMs);

    if (params.stdinText !== undefined && child.stdin) {
      child.stdin.write(params.stdinText, 'utf8');
      child.stdin.end();
    }

    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      err += d.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout: out, stderr: err, exitCode: code ?? 1 });
    });
  });
}

/**
 * Generates (or rotates) a local Ed25519 keypair for `profile.id`, installs/replaces its
 * public key in the VPS user's `~/.ssh/authorized_keys` using the provided password once,
 * and verifies passwordless key login before returning success.
 *
 * On any failure (e.g. VPS disables PubkeyAuthentication or wrong password), cleans up
 * the unused local key files and returns `{ ok: false, reason }` so password auth remains intact.
 */
export async function provisionManagedSshKey(params: {
  dataDir: string;
  profile: VpsProfile;
  password: string;
}): Promise<ManagedKeyProvisionResult> {
  const { dataDir, profile, password } = params;
  if (!password) {
    return { ok: false, reason: '未提供密码，跳过自动密钥升级' };
  }

  let privateKeyPath: string;
  let publicKeyLine: string;
  try {
    const generated = await generateManagedEd25519Key(dataDir, profile.id);
    privateKeyPath = generated.privateKeyPath;
    publicKeyLine = generated.publicKeyLine;
  } catch (err) {
    removeManagedSshKey(dataDir, profile.id);
    return {
      ok: false,
      reason: `本机生成 Ed25519 密钥失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // 1. Install / replace public key on VPS using the supplied password once
  const passwordProfile: VpsProfile = {
    ...profile,
    authMethod: 'password',
    privateKeyPath: undefined,
  };
  try {
    const installRes = await runSshSimple({
      sshArgs: buildSshBaseArgs(passwordProfile),
      remoteCommand: buildAuthorizedKeysInstallScript(profile.id),
      env: buildSshEnv(passwordProfile, password),
      stdinText: `${publicKeyLine}\n`,
      timeoutMs: 22000,
    });
    if (installRes.exitCode !== 0) {
      const errLine = installRes.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || `exit ${installRes.exitCode}`;
      removeManagedSshKey(dataDir, profile.id);
      return {
        ok: false,
        reason: /permission denied/i.test(errLine)
          ? 'SSH 密码验证未通过，暂未升级为密钥登录'
          : `写入远端公钥失败（已自动保留密码登录）: ${errLine}`,
      };
    }
  } catch (err) {
    removeManagedSshKey(dataDir, profile.id);
    return {
      ok: false,
      reason: `连接 VPS 写入公钥超时或失败（已自动保留密码登录）: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // 2. Verify passwordless Ed25519 key login before switching profile authMethod to 'key'
  const keyProfile: VpsProfile = {
    ...profile,
    authMethod: 'key',
    privateKeyPath,
  };
  try {
    const verifyRes = await runSshSimple({
      sshArgs: buildSshBaseArgs(keyProfile),
      remoteCommand: 'echo THETEAM_KEY_OK',
      env: buildSshEnv(keyProfile, null),
      timeoutMs: 18000,
    });
    if (verifyRes.exitCode !== 0 || !verifyRes.stdout.includes('THETEAM_KEY_OK')) {
      const errLine = verifyRes.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || `exit ${verifyRes.exitCode}`;
      removeManagedSshKey(dataDir, profile.id);
      return {
        ok: false,
        reason: `VPS 可能禁用了公钥登录（已自动保留密码登录）: ${errLine}`,
      };
    }
  } catch (err) {
    removeManagedSshKey(dataDir, profile.id);
    return {
      ok: false,
      reason: `免密密钥验证失败（已自动保留密码登录）: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return { ok: true, privateKeyPath };
}
