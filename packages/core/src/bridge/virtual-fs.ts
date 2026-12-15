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

export interface ExtraWorkspaceMount {
  alias: string;
  virtualRoot: string;
  hostRoot: string;
  realHostRoot: string;
}

export function buildExtraWorkspaceMounts(hostRoot: string, extraHostRoots?: string[]): ExtraWorkspaceMount[] {
  if (!Array.isArray(extraHostRoots) || extraHostRoots.length === 0) return [];
  const keyOf = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const primaryResolved = path.resolve(hostRoot);
  const primaryReal = fs.existsSync(primaryResolved) ? fs.realpathSync(primaryResolved) : primaryResolved;
  const seenPaths = new Set<string>([keyOf(primaryResolved), keyOf(primaryReal)]);
  const usedAliases = new Set<string>();
  const mounts: ExtraWorkspaceMount[] = [];

  for (const raw of extraHostRoots) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed || !path.isAbsolute(trimmed)) continue;
    const resolved = path.resolve(trimmed);
    const real = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
    if (seenPaths.has(keyOf(resolved)) || seenPaths.has(keyOf(real))) continue;
    seenPaths.add(keyOf(resolved));
    seenPaths.add(keyOf(real));

    const rawBase = path.basename(resolved).replace(/[\\/:"*?<>|]/g, '_').replace(/^\.+$/, '').trim();
    const baseAlias = rawBase || 'folder';
    let alias = baseAlias;
    let suffix = 2;
    while (usedAliases.has(alias.toLowerCase())) {
      alias = `${baseAlias}-${suffix}`;
      suffix += 1;
    }
    usedAliases.add(alias.toLowerCase());
    mounts.push({
      alias,
      virtualRoot: `/extra/${alias}`,
      hostRoot: resolved,
      realHostRoot: real,
    });
  }
  return mounts;
}

export class VirtualPathMapper {
  readonly virtualRoot = '/workspace';
  readonly extraPrefix = '/extra';
  readonly hostRoot: string;
  readonly extraMounts: ExtraWorkspaceMount[];
  private readonly realHostRoot: string;
  private readonly hostUser: string;
  private readonly hostHome: string;
  private readonly hostName: string;

  constructor(hostRoot: string, extraHostRoots?: string[]) {
    if (!hostRoot || !path.isAbsolute(hostRoot)) {
      throw new WorkspaceSandboxError(`Workspace root must be an absolute path: ${hostRoot}`);
    }
    this.hostRoot = path.resolve(hostRoot);
    this.realHostRoot = fs.existsSync(this.hostRoot)
      ? fs.realpathSync(this.hostRoot)
      : this.hostRoot;
    this.extraMounts = buildExtraWorkspaceMounts(this.hostRoot, extraHostRoots);
    this.hostUser = safeOs(() => os.userInfo().username);
    this.hostHome = safeOs(() => os.homedir());
    this.hostName = safeOs(() => os.hostname());
  }

  /**
   * Maps a virtual path (e.g. "/workspace/src/app.ts", "src/app.ts", or "/extra/<alias>/...")
   * to a validated host path.
   * Rejects directory traversal, absolute host paths, unknown mounts, and symlink escapes.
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

    // Check mounted extra workspace roots: /extra/<alias> or /extra/<alias>/...
    if (normalizedPosix === this.extraPrefix || normalizedPosix.startsWith(`${this.extraPrefix}/`)) {
      const rest = normalizedPosix.slice(this.extraPrefix.length + 1);
      const slashIdx = rest.indexOf('/');
      const alias = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
      const rel = slashIdx === -1 ? '' : rest.slice(slashIdx + 1);
      if (!alias) {
        throw new WorkspaceSandboxError(
          `Specify an extra folder mount under ${this.extraPrefix}/<alias> (available: ${this.extraMounts.map((m) => m.virtualRoot).join(', ') || 'none'})`,
        );
      }
      const mount = this.extraMounts.find(
        (m) => (process.platform === 'win32' ? m.alias.toLowerCase() === alias.toLowerCase() : m.alias === alias),
      );
      if (!mount) {
        throw new WorkspaceSandboxError(
          `Unknown extra workspace mount '${this.extraPrefix}/${alias}' (available: ${this.extraMounts.map((m) => m.virtualRoot).join(', ') || 'none'})`,
        );
      }
      const resolved = rel ? path.resolve(mount.realHostRoot, rel) : mount.realHostRoot;
      this.assertInsideRoot(resolved, mount.realHostRoot, raw);
      const existingAncestor = findDeepestExistingPath(resolved);
      if (existingAncestor) {
        const realAncestor = fs.realpathSync(existingAncestor);
        this.assertInsideRoot(realAncestor, mount.realHostRoot, raw);
      }
      return resolved;
    }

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
    this.assertInsideRoot(resolved, this.realHostRoot, raw);

    // Check symlink escape on the target or its deepest existing ancestor
    const existingAncestor = findDeepestExistingPath(resolved);
    if (existingAncestor) {
      const realAncestor = fs.realpathSync(existingAncestor);
      this.assertInsideRoot(realAncestor, this.realHostRoot, raw);
    }

    return resolved;
  }

  toVirtualPath(hostPath: string): string {
    const resolved = path.resolve(hostPath);
    const primaryRel = path.relative(this.realHostRoot, resolved);
    if (!primaryRel.startsWith('..') && !path.isAbsolute(primaryRel)) {
      const posixRel = primaryRel.replace(/\\/g, '/');
      return posixRel ? `${this.virtualRoot}/${posixRel}` : this.virtualRoot;
    }

    // Match longest extra mount root first in case one extra folder is nested under another
    const sortedExtras = [...this.extraMounts].sort((a, b) => b.realHostRoot.length - a.realHostRoot.length);
    for (const mount of sortedExtras) {
      const rel = path.relative(mount.realHostRoot, resolved);
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
        const posixRel = rel.replace(/\\/g, '/');
        return posixRel ? `${mount.virtualRoot}/${posixRel}` : mount.virtualRoot;
      }
    }

    return '<outside-workspace>';
  }

  /**
   * Redacts local host paths (primary + all extra roots, including JSON-escaped double backslashes),
   * user home directory, username, and standalone hostname tokens from output text.
   *
   * Never corrupts filenames or paths containing the hostname (e.g. `bench_<hostname>.log`).
   */
  sanitizeOutput(text: string, options?: { redactHostname?: boolean }): string {
    if (!text) return text;
    let out = text;

    const replacementPairs: Array<{ needle: string; replacement: string }> = [];
    const addRootVariants = (host: string, real: string, virt: string) => {
      const variants = [
        host,
        real,
        host.replace(/\\/g, '/'),
        real.replace(/\\/g, '/'),
        host.replace(/\\/g, '\\\\'),
        real.replace(/\\/g, '\\\\'),
      ];
      for (const variant of Array.from(new Set(variants)).filter(Boolean)) {
        replacementPairs.push({ needle: variant, replacement: virt });
      }
    };
    addRootVariants(this.hostRoot, this.realHostRoot, this.virtualRoot);
    for (const mount of this.extraMounts) {
      addRootVariants(mount.hostRoot, mount.realHostRoot, mount.virtualRoot);
    }
    // Longest needle first so nested roots and JSON-escaped \\ variants redact cleanly before shorter prefixes
    replacementPairs.sort((a, b) => b.needle.length - a.needle.length);
    for (const { needle, replacement } of replacementPairs) {
      out = replaceCaseInsensitive(out, needle, replacement);
    }

    if (this.hostHome && this.hostHome.length > 3) {
      const homeVariants = Array.from(
        new Set([
          this.hostHome.replace(/\\/g, '\\\\'),
          this.hostHome,
          this.hostHome.replace(/\\/g, '/'),
        ]),
      ).sort((a, b) => b.length - a.length);
      for (const variant of homeVariants) {
        out = replaceCaseInsensitive(out, variant, '/home/user');
      }
    }

    if (options?.redactHostname !== false && this.hostName && this.hostName.length > 2) {
      out = replaceStandaloneTokenCaseInsensitive(out, this.hostName, 'workstation');
    }

    if (this.hostUser && this.hostUser.length > 2) {
      out = replaceCaseInsensitive(out, `\\\\Users\\\\${this.hostUser}`, '/home/user');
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

  private assertInsideRoot(candidate: string, allowedRealRoot: string, originalInput: string): void {
    const rel = path.relative(allowedRealRoot, candidate);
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
  return source.replace(new RegExp(escaped, flags), () => replacement);
}

const PATH_OR_IDENTIFIER_CHAR_RE = /[A-Za-z0-9_./\\-]/;

/**
 * Replaces `needle` only when it appears as a standalone token — never when embedded inside
 * a filename, path segment, or identifier (e.g. `bench_<hostname>.log` or `/workspace/<hostname>`).
 */
function replaceStandaloneTokenCaseInsensitive(source: string, needle: string, replacement: string): string {
  if (!needle) return source;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  const re = new RegExp(escaped, flags);
  return source.replace(re, (match, offset: number, full: string) => {
    const prev = offset > 0 ? full[offset - 1] : '';
    const next = offset + match.length < full.length ? full[offset + match.length] : '';
    if ((prev && PATH_OR_IDENTIFIER_CHAR_RE.test(prev)) || (next && PATH_OR_IDENTIFIER_CHAR_RE.test(next))) {
      return match;
    }
    return replacement;
  });
}

function safeOs(fn: () => string): string {
  try {
    return fn();
  } catch {
    return '';
  }
}
