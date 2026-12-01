import { describe, expect, it } from 'vitest';
import { ConcurrencyController } from '../src/runtime/concurrency.js';
import { parseAgyQuotaOutput } from '../src/runtime/quota-reader.js';

describe('ConcurrencyController', () => {
  it('allows multiple concurrent read locks on the same lane', async () => {
    const cc = new ConcurrencyController();
    const r1 = await cc.acquire('ws1::codex-local', 'read', 'run-1');
    const r2 = await cc.acquire('ws1::codex-local', 'read', 'run-2');

    expect(cc.getActiveRuns('ws1::codex-local')).toHaveLength(2);
    r1();
    r2();
    expect(cc.getActiveRuns('ws1::codex-local')).toHaveLength(0);
  });

  it('allows parallel write locks across different providers in the same workspace', async () => {
    const cc = new ConcurrencyController();
    const relCodex = await cc.acquire('ws1::codex-local', 'write', 'c1');
    const relGemini = await cc.acquire('ws1::gemini-local', 'write', 'g1');
    const relClaude = await cc.acquire('ws1::claude-vps', 'write', 'cl1');

    expect(cc.getActiveRuns('ws1::codex-local')).toHaveLength(1);
    expect(cc.getActiveRuns('ws1::gemini-local')).toHaveLength(1);
    expect(cc.getActiveRuns('ws1::claude-vps')).toHaveLength(1);

    relCodex();
    relGemini();
    relClaude();
  });

  it('serializes write locks on the same lane and supports aborting queued runs immediately', async () => {
    const cc = new ConcurrencyController();
    const order: string[] = [];

    const releaseWrite = await cc.acquire('ws1::codex-local', 'write', 'w1');
    order.push('w1-start');

    const ctrl = new AbortController();
    let queuedNotified = false;
    const abortedWait = cc.acquire('ws1::codex-local', 'write', 'w-abort', {
      signal: ctrl.signal,
      onQueued: () => {
        queuedNotified = true;
      },
    });
    expect(queuedNotified).toBe(true);
    ctrl.abort();
    await expect(abortedWait).rejects.toThrow(/aborted/i);

    const readPending = cc.acquire('ws1::codex-local', 'read', 'r1').then((rel) => {
      order.push('r1-start');
      rel();
      order.push('r1-end');
    });

    const write2Pending = cc.acquire('ws1::codex-local', 'write', 'w2').then((rel) => {
      order.push('w2-start');
      rel();
      order.push('w2-end');
    });

    expect(order).toEqual(['w1-start']);
    releaseWrite();
    await Promise.all([readPending, write2Pending]);
    expect(order).toEqual(['w1-start', 'r1-start', 'r1-end', 'w2-start', 'w2-end']);
  });
});

describe('parseAgyQuotaOutput', () => {
  it('parses Antigravity /quota 5h and 7d remaining limits and reset timestamps', () => {
    const fiveHourFuture = new Date(Date.now() + 2 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const sevenDayFuture = new Date(Date.now() + 4 * 86400 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const sample = [
      `Gemini Models\tWeekly Limit Remaining\t62%\t${sevenDayFuture}`,
      `Gemini Models\tFive Hour Limit Remaining\t66%\t${fiveHourFuture}`,
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    ].join('\n');

    const parsed = parseAgyQuotaOutput(sample);
    expect(parsed).not.toBeNull();
    expect(parsed?.provider).toBe('gemini-local');
    expect(parsed?.fiveHourRemainingPct).toBe(66);
    expect(parsed?.sevenDayRemainingPct).toBe(62);
    expect(parsed?.remainingPct).toBe(66);
    expect(parsed?.source).toBe('live');
    expect(parsed?.fiveHourResetsAt).toBe(Math.floor(Date.parse(fiveHourFuture) / 1000));
    expect(parsed?.sevenDayResetsAt).toBe(Math.floor(Date.parse(sevenDayFuture) / 1000));
  });
});
