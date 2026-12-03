import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProviderQuota } from '@theteam/shared';
import { buildEnrichedCliEnv, resolveCliBinary } from '../process-utils.js';

const execFileAsync = promisify(execFile);

interface CodexRateLimitWindow {
  used_percent?: number;
  window_minutes?: number;
  resets_at?: number;
}

interface CodexRateLimitsPayload {
  primary?: CodexRateLimitWindow | null;
  secondary?: CodexRateLimitWindow | null;
}

function collectRecentCodexRollouts(rootDir: string, maxFiles = 6): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const found: Array<{ file: string; mtimeMs: number }> = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl') && ent.name.startsWith('rollout-')) {
        try {
          const st = fs.statSync(full);
          found.push({ file: full, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };

  walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxFiles).map((f) => f.file);
}

function windowRemainingPct(win?: CodexRateLimitWindow | null): number | undefined {
  if (!win || typeof win.used_percent !== 'number') return undefined;
  // If reset timestamp has already passed, the window has refreshed to 100%
  if (typeof win.resets_at === 'number' && win.resets_at * 1000 <= Date.now()) {
    return 100;
  }
  return Math.max(0, Math.min(100, Math.round(100 - win.used_percent)));
}

/**
 * Reads Codex's real live 5h (300m) and 7d (10080m) rate limits directly from local
 * `~/.codex/sessions/.../rollout-*.jsonl` files (zero network / zero tokens).
 */
export function readCodexLocalQuota(): ProviderQuota | null {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const sessionsDir = path.join(codexHome, 'sessions');
  const files = collectRecentCodexRollouts(sessionsDir, 8);

  for (const file of files) {
    try {
      const content = fs.readFileSync(file, 'utf8');
      const lines = content.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || !line.includes('"rate_limits"')) continue;
        try {
          const parsed = JSON.parse(line) as {
            timestamp?: string;
            payload?: { rate_limits?: CodexRateLimitsPayload };
          };
          const rl = parsed.payload?.rate_limits;
          if (!rl || (!rl.primary && !rl.secondary)) continue;

          const fiveH =
            rl.primary?.window_minutes === 300
              ? rl.primary
              : rl.secondary?.window_minutes === 300
                ? rl.secondary
                : rl.primary;
          const sevenD =
            rl.secondary?.window_minutes === 10080
              ? rl.secondary
              : rl.primary?.window_minutes === 10080
                ? rl.primary
                : rl.secondary;

          const fiveRem = windowRemainingPct(fiveH);
          const sevenRem = windowRemainingPct(sevenD);
          if (fiveRem === undefined && sevenRem === undefined) continue;

          return {
            provider: 'codex-local',
            remainingPct: fiveRem ?? sevenRem ?? null,
            fiveHourRemainingPct: fiveRem,
            fiveHourResetsAt: typeof fiveH?.resets_at === 'number' ? fiveH.resets_at : undefined,
            sevenDayRemainingPct: sevenRem,
            sevenDayResetsAt: typeof sevenD?.resets_at === 'number' ? sevenD.resets_at : undefined,
            source: 'live',
            updatedAt: parsed.timestamp || new Date().toISOString(),
          };
        } catch {
          // skip malformed line
        }
      }
    } catch {
      // skip unreadable file
    }
  }
  return null;
}

/**
 * Reads Codex's TRUE single-call context occupancy (`last_token_usage.input_tokens`, distinct from
 * multi-step cumulative `total_token_usage`) directly from `~/.codex/sessions/.../rollout-*.jsonl`.
 */
export function readCodexLastContextTokens(sessionId?: string): number | undefined {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const sessionsDir = path.join(codexHome, 'sessions');
  const files = collectRecentCodexRollouts(sessionsDir, 10);
  const ordered = sessionId
    ? [...files.filter((f) => f.includes(sessionId)), ...files.filter((f) => !f.includes(sessionId))]
    : files;

  for (const file of ordered) {
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || !line.includes('"last_token_usage"')) continue;
        try {
          const parsed = JSON.parse(line) as {
            payload?: { info?: { last_token_usage?: { input_tokens?: number } } };
          };
          const ctx = parsed.payload?.info?.last_token_usage?.input_tokens;
          if (typeof ctx === 'number' && ctx > 0) {
            return ctx;
          }
        } catch {
          // skip malformed line
        }
      }
    } catch {
      // skip unreadable file
    }
  }
  return undefined;
}

/**
 * Normalizes a stored quota so expired reset windows don't show stale depleted numbers.
 */
export function normalizeStoredQuota(q: ProviderQuota): ProviderQuota {
  const nowSec = Math.floor(Date.now() / 1000);
  let fiveRem = q.fiveHourRemainingPct;
  let sevenRem = q.sevenDayRemainingPct;
  if (fiveRem !== undefined && q.fiveHourResetsAt && q.fiveHourResetsAt <= nowSec) {
    fiveRem = 100;
  }
  if (sevenRem !== undefined && q.sevenDayResetsAt && q.sevenDayResetsAt <= nowSec) {
    sevenRem = 100;
  }
  const primary = fiveRem ?? sevenRem ?? q.remainingPct;
  return {
    ...q,
    remainingPct: primary,
    fiveHourRemainingPct: fiveRem,
    sevenDayRemainingPct: sevenRem,
  };
}

/**
 * Parses `agy -p "/quota"` tab-separated output into a live ProviderQuota for `gemini-local`.
 * Example lines:
 *   Gemini Models\tWeekly Limit Remaining\t62%\t2026-12-04T04:33:40Z
 *   Gemini Models\tFive Hour Limit Remaining\t66%\t2026-11-30T11:02:44Z
 */
export function parseAgyQuotaOutput(stdout: string): ProviderQuota | null {
  let fiveRem: number | undefined;
  let fiveResetsAt: number | undefined;
  let sevenRem: number | undefined;
  let sevenResetsAt: number | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\t+/).map((c) => c.trim());
    if (cols.length < 3) continue;
    const group = cols[0].toLowerCase();
    // Prioritize the Gemini Models bucket for the Gemini/Antigravity card
    if (!group.includes('gemini')) continue;

    const metric = cols[1].toLowerCase();
    const pctMatch = cols[2].match(/(\d+(?:\.\d+)?)\s*%/);
    if (!pctMatch) continue;
    const pct = Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))));

    let resetSec: number | undefined;
    if (cols[3]) {
      const ms = Date.parse(cols[3]);
      if (Number.isFinite(ms) && ms > 86_400_000) {
        resetSec = Math.floor(ms / 1000);
      }
    }

    if (metric.includes('five hour') || metric.includes('5h') || metric.includes('5 hour')) {
      fiveRem = pct;
      fiveResetsAt = resetSec;
    } else if (metric.includes('weekly') || metric.includes('7d') || metric.includes('7 day')) {
      sevenRem = pct;
      sevenResetsAt = resetSec;
    }
  }

  if (fiveRem === undefined && sevenRem === undefined) return null;

  return normalizeStoredQuota({
    provider: 'gemini-local',
    remainingPct: fiveRem ?? sevenRem ?? null,
    fiveHourRemainingPct: fiveRem,
    fiveHourResetsAt: fiveResetsAt,
    sevenDayRemainingPct: sevenRem,
    sevenDayResetsAt: sevenResetsAt,
    source: 'live',
    updatedAt: new Date().toISOString(),
  });
}

const AGY_QUOTA_TTL_MS = 90_000;
let cachedAgyQuota: { quota: ProviderQuota | null; fetchedAt: number } | null = null;
let inFlightAgyQuota: Promise<ProviderQuota | null> | null = null;

/**
 * Reads Antigravity / Gemini's real 5h and 7d remaining quota via the official `agy -p "/quota"` CLI.
 * Uses a 90s cache and single-flight deduplication so repeated dashboard polls stay instant.
 */
export async function readAgyLocalQuota(options?: { force?: boolean }): Promise<ProviderQuota | null> {
  const force = Boolean(options?.force);
  const now = Date.now();
  if (!force && cachedAgyQuota && now - cachedAgyQuota.fetchedAt < AGY_QUOTA_TTL_MS) {
    return cachedAgyQuota.quota ? normalizeStoredQuota(cachedAgyQuota.quota) : null;
  }
  if (inFlightAgyQuota) {
    return await inFlightAgyQuota;
  }

  const bin = resolveCliBinary('agy');
  const env = buildEnrichedCliEnv(bin);
  const isBatchShim = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
  inFlightAgyQuota = (async () => {
    try {
      const { stdout } = isBatchShim
        ? await execFileAsync('cmd.exe', ['/d', '/s', '/c', bin, '-p', '/quota', '--print-timeout', '12s'], {
            timeout: 15_000,
            windowsHide: true,
            env,
          })
        : await execFileAsync(bin, ['-p', '/quota', '--print-timeout', '12s'], {
            timeout: 15_000,
            windowsHide: true,
            env,
          });
      const parsed = parseAgyQuotaOutput(stdout || '');
      cachedAgyQuota = { quota: parsed, fetchedAt: Date.now() };
      return parsed;
    } catch {
      cachedAgyQuota = { quota: cachedAgyQuota?.quota ?? null, fetchedAt: Date.now() };
      return cachedAgyQuota.quota;
    } finally {
      inFlightAgyQuota = null;
    }
  })();

  return await inFlightAgyQuota;
}
