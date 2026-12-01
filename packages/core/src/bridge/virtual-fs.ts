import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SAFE_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'NODE_ENV',
  'PYTHONIOENCODING',
  'FORCE_COLOR',
  'NO_COLOR',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
]);

export class WorkspaceSandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceSandboxError';
  }
}

export class VirtualPathMapper {
  readonly virtualRoot = '/workspace';
  readonly hostRoot: string;
  private readonly realHostRoot: string;
  private readonly hostUser: string;
  private readonly hostHome: string;
  private readonly hostName: string;

  constructor(hostRoot: string) {
    if (!hostRoot || !path.isAbsolute(hostRoot)) {
      throw new WorkspaceSandboxError(`Workspace root must be an absolute path: ${hostRoot}`);
    }
    this.hostRoot = path.resolve(hostRoot);
    this.realHostRoot = fs.existsSync(this.hostRoot)
      ? fs.realpathSync(this.hostRoot)
      : this.hostRoot;
    this.hostUser = safeOs(() => os.userInfo().username);
    this.hostHome = safeOs(() => os.homedir());
    this.hostName = safeOs(() => os.hostname());
  }

  /**
   * Maps a virtual path (e.g. "/workspace/src/app.ts" or "src/app.ts") to a validated host path.
   * Rejects directory traversal, absolute paths outside /workspace, and symlink escapes.
   */
  toHostPath(virtualPath: string): string {
    const raw = (virtualPath ?? '').trim();
    if (!raw || raw === '.' || raw === '/' || raw === this.virtualRoot || raw === `${this.virtualRoot}/`) {
      return this.realHostRoot;
    }

    // Reject Windows drive letters or UNC paths explicitly
    if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('\\\\')) {
      throw new WorkspaceSandboxError(`Absolute host path is forbidden; use ${this.virtualRoot}/...`);
    }

    const normalizedPosix = raw.replace(/\\/g, '/');
    let rel: string;
    if (normalizedPosix === this.virtualRoot) {
      rel = '';
    } else if (normalizedPosix.startsWith(`${this.virtualRoot}/`)) {
      rel = normalizedPosix.slice(this.virtualRoot.length + 1);
    } else if (normalizedPosix.startsWith('/')) {
      throw new WorkspaceSandboxError(`Path outside ${this.virtualRoot} is forbidden: ${raw}`);
    } else {
      rel = normalizedPosix;
    }

    const resolved = path.resolve(this.realHostRoot, rel);
    this.assertInsideRoot(resolved, raw);

    // Check symlink escape on the target or its deepest existing ancestor
    const existingAncestor = findDeepestExistingPath(resolved);
    if (existingAncestor) {
      const realAncestor = fs.realpathSync(existingAncestor);
      this.assertInsideRoot(realAncestor, raw);
    }

    return resolved;
  }

  toVirtualPath(hostPath: string): string {
    const resolved = path.resolve(hostPath);
    const rel = path.relative(this.realHostRoot, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return '<outside-workspace>';
    }
    const posixRel = rel.replace(/\\/g, '/');
    return posixRel ? `${this.virtualRoot}/${posixRel}` : this.virtualRoot;
  }

  /**
   * Redacts local host paths, user home directory, username, and hostname from output text.
   */
  sanitizeOutput(text: string): string {
    if (!text) return text;
    let out = text;

    const rootVariants = Array.from(
      new Set([
        this.hostRoot,
        this.realHostRoot,
        this.hostRoot.replace(/\\/g, '/'),
        this.realHostRoot.replace(/\\/g, '/'),
      ]),
    ).filter(Boolean);

    for (const variant of rootVariants) {
      out = replaceCaseInsensitive(out, variant, this.virtualRoot);
    }

    if (this.hostHome && this.hostHome.length > 3) {
      out = replaceCaseInsensitive(out, this.hostHome, '/home/user');
      out = replaceCaseInsensitive(out, this.hostHome.replace(/\\/g, '/'), '/home/user');
    }

    if (this.hostName && this.hostName.length > 2) {
      out = replaceCaseInsensitive(out, this.hostName, 'workstation');
    }

    if (this.hostUser && this.hostUser.length > 2) {
      out = replaceCaseInsensitive(out, `\\Users\\${this.hostUser}`, '/home/user');
      out = replaceCaseInsensitive(out, `/Users/${this.hostUser}`, '/home/user');
    }

    return out;
  }

  /**
   * Returns a minimal, sanitized environment for local workspace shell commands.
   */
  buildSanitizedEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PYTHONIOENCODING: 'utf-8',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      LANG: 'C.UTF-8',
    };

    for (const [key, val] of Object.entries(process.env)) {
      if (val === undefined) continue;
      if (SAFE_ENV_KEYS.has(key.toUpperCase())) {
        env[key] = val;
      }
    }

    return env;
  }

  private assertInsideRoot(candidate: string, originalInput: string): void {
    const rel = path.relative(this.realHostRoot, candidate);
    const escapes = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    if (escapes) {
      throw new WorkspaceSandboxError(`Path escapes workspace sandbox: ${originalInput}`);
    }
  }
}

function findDeepestExistingPath(target: string): string | null {
  let current = target;
  while (true) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function replaceCaseInsensitive(source: string, needle: string, replacement: string): string {
  if (!needle) return source;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  return source.replace(new RegExp(escaped, flags), replacement);
}

function safeOs(fn: () => string): string {
  try {
    return fn();
  } catch {
    return '';
  }
}
