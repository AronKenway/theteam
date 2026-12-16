import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COLAB_COMPUTE_NODE_ID } from '@theteam/shared';
import {
  ColabComputeDriver,
  buildColabNewArgs,
  buildColabRemoteRunnerScript,
  extractColabOAuthUrl,
  parseColabSessionsOutput,
  parseColabUsageOutput,
  stripAnsi,
} from '../src/bridge/colab-driver.js';
import { startComputeClientServer } from '../src/bridge/compute-client-server.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Writes a tiny fake `colab` CLI executed via Node (`process.execPath`) so we can exercise
 * real stdin/stdout/stderr pipes, OAuth2 copy-paste login, workspace bundle upload, exec,
 * artifact download, and guaranteed VM auto-stop on Windows/macOS/Linux with zero network calls.
 */
function writeFakeColabScript(dir: string): { scriptPath: string; stateFile: string } {
  const scriptPath = path.join(dir, 'fake-colab.mjs');
  const stateFile = path.join(dir, 'fake-colab-state.json');
  const code = `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const stateFile = ${JSON.stringify(stateFile)};
function loadState() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
  catch { return { authed: false, balance: 96.5, rate: 0, sessions: [], calls: [], uploaded: {} }; }
}
function saveState(st) {
  fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), 'utf8');
}

const args = process.argv.slice(2);
const cmd = args[0] || '';
const st = loadState();
st.calls.push(args);
saveState(st);

if (cmd === 'version') {
  console.log('Version: 0.8.1');
  process.exit(0);
}

if (cmd === 'logout') {
  st.authed = false;
  st.sessions = [];
  saveState(st);
  console.log('Logged out.');
  process.exit(0);
}

if (cmd === 'usage') {
  if (st.authed) {
    console.log('Current balance: ' + st.balance.toFixed(2) + ' compute units');
    console.log('Usage rate: ' + st.rate.toFixed(2) + '/hr');
    console.log('Active assignments: ' + st.sessions.length);
    process.exit(0);
  }
  process.stderr.write('To authorize colab-cli, open the following URL in your browser:\\n\\n');
  process.stderr.write('https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=test&scope=colab\\n\\n');
  process.stderr.write('Enter the authorization code: ');
  const rl = readline.createInterface({ input: process.stdin });
  let gotLine = false;
  rl.on('line', (line) => {
    gotLine = true;
    rl.close();
    if (line.trim() === 'VALID_AUTH_CODE_123') {
      st.authed = true;
      saveState(st);
      console.log('Current balance: ' + st.balance.toFixed(2) + ' compute units');
      console.log('Usage rate: 0.00/hr');
      console.log('Active assignments: 0');
      process.exit(0);
    } else {
      process.stderr.write('Invalid authorization code\\n');
      process.exit(1);
    }
  });
  rl.on('close', () => {
    if (!gotLine) {
      process.stderr.write('EOFError: EOF when reading a line\\n');
      process.exit(1);
    }
  });
} else if (cmd === 'sessions') {
  for (const s of st.sessions) {
    console.log('[' + s.name + '] ep-' + s.name + ' | Hardware: ' + s.hw + ' | Shape: ' + s.shape + ' | Variant: GPU | Status: RUNNING');
  }
  process.exit(0);
} else if (cmd === 'new') {
  const sIdx = args.indexOf('-s');
  const gIdx = args.indexOf('--gpu');
  const name = sIdx >= 0 ? args[sIdx + 1] : 'default';
  const hw = gIdx >= 0 ? args[gIdx + 1] : 'CPU';
  const shape = args.includes('--high-mem') ? 'HIGHMEM' : 'STANDARD';
  st.sessions.push({ name, hw, shape });
  saveState(st);
  console.log('Created session ' + name + ' (' + hw + ')');
  process.exit(0);
} else if (cmd === 'upload') {
  const localSrc = args[args.length - 2];
  const remoteName = args[args.length - 1];
  st.uploaded[remoteName] = fs.existsSync(localSrc) ? fs.statSync(localSrc).size : 0;
  saveState(st);
  console.log('Uploaded ' + remoteName);
  process.exit(0);
} else if (cmd === 'exec') {
  const fIdx = args.indexOf('-f');
  const runnerFile = fIdx >= 0 ? args[fIdx + 1] : '';
  const src = runnerFile && fs.existsSync(runnerFile) ? fs.readFileSync(runnerFile, 'utf8') : '';
  if (src.includes('FORCE_FAIL')) {
    console.log('simulated failure');
    console.log('__THETEAM_COLAB_EXIT__=2');
    process.exit(2);
  }
  console.log('[Colab GPU] NVIDIA L4, 23034 MiB, 22900 MiB');
  console.log('hello from fake colab');
  console.log('__THETEAM_COLAB_EXIT__=0');
  process.exit(0);
} else if (cmd === 'download') {
  const dest = args[args.length - 1];
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, 'result_val=42\\n', 'utf8');
  console.log('Downloaded -> ' + dest);
  process.exit(0);
} else if (cmd === 'stop') {
  if (args.includes('--all')) {
    st.sessions = [];
  } else {
    const sIdx = args.indexOf('-s');
    const target = sIdx >= 0 ? args[sIdx + 1] : '';
    st.sessions = st.sessions.filter((s) => s.name !== target);
  }
  saveState(st);
  console.log('Stopped session');
  process.exit(0);
} else {
  process.stderr.write('Unknown command: ' + cmd + '\\n');
  process.exit(1);
}
`;
  fs.writeFileSync(scriptPath, code, 'utf8');
  return { scriptPath, stateFile };
}

describe('Colab parsers & runner builder', () => {
  it('parses colab usage output with ANSI codes', () => {
    const raw = '\x1b[32mCurrent balance:\x1b[0m 98.42 compute units\nUsage rate: 1.96/hr\nActive assignments: 2\n';
    const parsed = parseColabUsageOutput(raw);
    expect(parsed).toEqual({
      balanceUnits: 98.42,
      usageRateHourly: 1.96,
      activeAssignments: 2,
      rawText: 'Current balance: 98.42 compute units\nUsage rate: 1.96/hr\nActive assignments: 2',
    });
    expect(parseColabUsageOutput('EOFError: nothing')).toBeUndefined();
    expect(stripAnsi('\x1b[1;31merr\x1b[0m')).toBe('err');
  });

  it('parses colab sessions lines', () => {
    const raw = [
      'Active sessions:',
      '[tt-abc123] m-s-xyz99 | Hardware: A100 | Shape: HIGHMEM | Variant: GPU | Status: RUNNING',
      '[tt-def456] m-s-abc11 | Hardware: L4 | Shape: STANDARD | Variant: GPU | Status: RUNNING',
    ].join('\n');
    const sessions = parseColabSessionsOutput(raw);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toEqual({
      name: 'tt-abc123',
      endpoint: 'm-s-xyz99',
      hardware: 'A100',
      shape: 'HIGHMEM',
      variant: 'GPU',
      status: 'RUNNING',
    });
    expect(sessions[1].hardware).toBe('L4');
  });

  it('extracts Google OAuth URL even when wrapped across lines', () => {
    const raw = [
      'To authorize colab-cli, open the following URL in your browser:',
      '',
      'https://accounts.google.com/o/oauth2/auth?response_type=code',
      '&client_id=12345&redirect_uri=https://sdk.cloud.google.com/applicationdefaultauthcode.html',
      '',
      'Enter the authorization code: ',
    ].join('\n');
    expect(extractColabOAuthUrl(raw)).toBe(
      'https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=12345&redirect_uri=https://sdk.cloud.google.com/applicationdefaultauthcode.html',
    );
    expect(extractColabOAuthUrl('no url here')).toBeNull();
  });

  it('builds colab new arguments for CPU, GPU, TPU, and high-mem', () => {
    expect(buildColabNewArgs('s1', 'CPU', false)).toEqual(['new', '-s', 's1']);
    expect(buildColabNewArgs('s2', 'L4', false)).toEqual(['new', '-s', 's2', '--gpu', 'L4']);
    expect(buildColabNewArgs('s3', 'A100', true)).toEqual(['new', '-s', 's3', '--gpu', 'A100', '--high-mem']);
    expect(buildColabNewArgs('s4', 'V5E1', false)).toEqual(['new', '-s', 's4', '--tpu', 'V5E1']);
  });

  it('generates remote runner script with workspace unpack guard and exit sentinel', () => {
    const py = buildColabRemoteRunnerScript({
      kind: 'python',
      command: 'train.py --epochs 3',
      hasWorkspaceBundle: true,
      bundleRemoteName: '_theteam_ws_test.json.gz',
    });
    expect(py).toContain('WS_DIR = "/content/workspace"');
    expect(py).toContain('".." in rel.split("/")');
    expect(py).toContain('__THETEAM_COLAB_EXIT__=');
  });
});

describe('ColabComputeDriver end-to-end lifecycle', () => {
  it('persists preferences, rejects MATLAB cleanly, completes OAuth2 login, runs jobs with auto-pull & guaranteed VM auto-stop', async () => {
    const dataDir = makeTempDir('theteam-colab-data-');
    const wsDir = makeTempDir('theteam-colab-ws-');
    const fakeDir = makeTempDir('theteam-colab-bin-');
    const store = new HarnessStore(dataDir);

    try {
      // 1. Default preferences & persistence
      expect(store.getColabComputePreferences()).toEqual({
        enabled: false,
        defaultAccelerator: 'L4',
        highMem: false,
        autoStopAfterJob: true,
      });

      const { scriptPath, stateFile } = writeFakeColabScript(fakeDir);
      store.setColabComputePreferences({
        defaultAccelerator: 'L4',
        colabBinPath: scriptPath,
      });

      const driver = new ColabComputeDriver(store, {
        resolveSpawn: (_bin, args) => ({ command: process.execPath, args: [scriptPath, ...args] }),
      });

      // 2. Rejects MATLAB cleanly with GPU Python guidance
      await expect(driver.startJob({ kind: 'matlab', command: 'disp(1)' })).rejects.toThrow(/GPU Python|scipy\.io\.savemat/);

      // 3. Initial status: installed, unauthenticated (closed stdin must NOT hang)
      const st0 = await driver.getStatus({ force: true });
      expect(st0.cliInstalled).toBe(true);
      expect(st0.cliVersion).toBe('0.8.1');
      expect(st0.authenticated).toBe(false);

      // 4. Interactive OAuth2 copy-paste flow
      const loginStart = await driver.startLogin();
      expect(loginStart.ok).toBe(true);
      expect(loginStart.alreadyAuthenticated).toBe(false);
      expect(loginStart.authUrl).toContain('https://accounts.google.com/o/oauth2/auth');
      expect(loginStart.loginId).toBeTruthy();

      const loginSubmit = await driver.submitLoginCode(loginStart.loginId!, 'VALID_AUTH_CODE_123');
      expect(loginSubmit.ok).toBe(true);
      expect(loginSubmit.authenticated).toBe(true);
      expect(loginSubmit.usage?.balanceUnits).toBe(96.5);
      expect(driver.getPreferences().enabled).toBe(true);

      // 5. Run a Python job with workspace sync + pullPaths and verify guaranteed VM auto-stop!
      fs.writeFileSync(path.join(wsDir, 'sim.py'), 'print("ok")\n', 'utf8');
      const exitPromise = new Promise<string>((resolve) => {
        const unsub = driver.onJobExit((id) => {
          unsub();
          resolve(id);
        });
      });

      const job = await driver.startJob({
        kind: 'python',
        command: 'sim.py',
        label: 'Test L4 Run',
        workspaceRoot: wsDir,
        syncWorkspace: true,
        pullPaths: ['out.mat'],
        colabAccelerator: 'A100',
        colabHighMem: true,
      });
      expect(job.nodeId).toBe(COLAB_COMPUTE_NODE_ID);
      expect(job.colabAccelerator).toBe('A100');

      const exitedId = await exitPromise;
      expect(exitedId).toBe(job.id);

      const logs = driver.getJobLogs(job.id, 0);
      expect(logs.job.status).toBe('completed');
      expect(logs.job.exitCode).toBe(0);
      expect(logs.content).toContain('hello from fake colab');
      expect(logs.content).toContain('已自动销毁会话');
      expect(fs.existsSync(path.join(wsDir, 'compute_outputs', 'out.mat'))).toBe(true);

      // Verify fake Colab state: workspace bundle uploaded AND sessions list is 0 (auto-stopped!)
      const finalState = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
        sessions: unknown[];
        calls: string[][];
        uploaded: Record<string, number>;
      };
      expect(finalState.sessions).toHaveLength(0);
      expect(Object.keys(finalState.uploaded).some((k) => k.endsWith('.json.gz'))).toBe(true);
      expect(finalState.calls.some((c) => c[0] === 'new' && c.includes('--gpu') && c.includes('A100') && c.includes('--high-mem'))).toBe(true);
      expect(finalState.calls.some((c) => c[0] === 'stop' && c.includes('-s'))).toBe(true);

      // 6. Failure also triggers guaranteed VM auto-stop!
      const failExitPromise = new Promise<string>((resolve) => {
        const unsub = driver.onJobExit((id) => {
          unsub();
          resolve(id);
        });
      });
      const failJob = await driver.startJob({
        kind: 'python',
        command: 'FORCE_FAIL',
        label: 'Failing Job',
      });
      await failExitPromise;
      const failLogs = driver.getJobLogs(failJob.id, 0);
      expect(failLogs.job.status).toBe('failed');
      expect(failLogs.job.exitCode).toBe(2);
      const afterFailState = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { sessions: unknown[] };
      expect(afterFailState.sessions).toHaveLength(0);

      // 7. Cleanup finished jobs
      const cleaned = driver.cleanupJobs({ statuses: ['failed', 'killed'] });
      expect(cleaned.deletedIds).toEqual([failJob.id]);
      expect(driver.listJobs().map((j) => j.id)).toEqual([job.id]);

      // 8. Logout disables node
      const logoutRes = await driver.logout();
      expect(logoutRes.ok).toBe(true);
      expect(driver.getPreferences().enabled).toBe(false);

      driver.dispose();
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
      fs.rmSync(fakeDir, { recursive: true, force: true });
    }
  });
});

describe('Compute Client Server Colab API & MCP schema', () => {
  it('exposes /api/compute/colab/* routes and colabAccelerator in MCP compute_run schema', async () => {
    const dataDir = makeTempDir('theteam-colab-srv-');
    const srv = await startComputeClientServer({ port: 0, dataDir, version: '0.1.42' });
    try {
      const patchRes = await fetch(`${srv.url}/api/compute/colab/prefs`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultAccelerator: 'H100', highMem: true, autoStopAfterJob: true }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as { prefs: { defaultAccelerator: string; highMem: boolean } };
      expect(patchJson.prefs.defaultAccelerator).toBe('H100');
      expect(patchJson.prefs.highMem).toBe(true);

      const mcpRes = await fetch(`${srv.url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(mcpRes.status).toBe(200);
      const mcpJson = (await mcpRes.json()) as {
        result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> };
      };
      const runTool = mcpJson.result.tools.find((t) => t.name === 'compute_run');
      expect(runTool).toBeDefined();
      expect(runTool?.inputSchema.properties?.colabAccelerator).toBeDefined();
      expect(runTool?.inputSchema.properties?.colabHighMem).toBeDefined();

      // Health includes numeric pid for stale-daemon version replacement; install-cli/status returns idle progress
      const healthRes = await fetch(`${srv.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { ok: boolean; pid: number; version: string };
      expect(healthJson.ok).toBe(true);
      expect(typeof healthJson.pid).toBe('number');
      expect(healthJson.pid).toBeGreaterThan(0);

      const installStatusRes = await fetch(`${srv.url}/api/compute/colab/install-cli/status`);
      expect(installStatusRes.status).toBe(200);
      const installStatusJson = (await installStatusRes.json()) as {
        progress: { state: string; stage: string; logs: string };
      };
      expect(installStatusJson.progress.state).toBe('idle');
    } finally {
      await srv.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('Colab orphan-session reconciliation & run_events delta pruning', () => {
  it('auto-stops orphaned Colab sessions on startup after an unclean shutdown', async () => {
    const dataDir = makeTempDir('theteam-colab-orphan-');
    const fakeDir = makeTempDir('theteam-colab-orphan-bin-');
    const store = new HarnessStore(dataDir);
    try {
      const { scriptPath, stateFile } = writeFakeColabScript(fakeDir);
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          authed: true,
          balance: 100,
          rate: 2.0,
          sessions: [{ name: 'tt-crashed1', hw: 'L4', shape: 'STANDARD' }],
          calls: [],
          uploaded: {},
        }),
        'utf8',
      );
      store.setColabComputePreferences({ colabBinPath: scriptPath });
      const jobDir = path.join(dataDir, 'colab-jobs', 'colab_crashed_1');
      fs.mkdirSync(jobDir, { recursive: true });
      const logFile = path.join(jobDir, 'output.log');
      fs.writeFileSync(logFile, 'running before crash\n', 'utf8');
      fs.writeFileSync(
        path.join(jobDir, 'meta.json'),
        JSON.stringify({
          id: 'colab_crashed_1',
          nodeId: COLAB_COMPUTE_NODE_ID,
          label: 'Crashed Job',
          kind: 'python',
          command: 'train.py',
          cwd: '/content/workspace',
          status: 'running',
          colabSessionName: 'tt-crashed1',
          colabAccelerator: 'L4',
          startedAt: new Date().toISOString(),
          logFile,
          keepSession: false,
        }),
        'utf8',
      );

      const driver = new ColabComputeDriver(store, {
        resolveSpawn: (_bin, args) => ({ command: process.execPath, args: [scriptPath, ...args] }),
      });

      // Wait briefly for the background orphan-stop command to complete
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const st = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { sessions: unknown[] };
        if (st.sessions.length === 0) break;
        await new Promise((r) => setTimeout(r, 80));
      }

      const finalState = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
        sessions: unknown[];
        calls: string[][];
      };
      expect(finalState.sessions).toHaveLength(0);
      expect(finalState.calls.some((c) => c[0] === 'stop' && c[1] === '-s' && c[2] === 'tt-crashed1')).toBe(true);
      const jobs = driver.listJobs();
      expect(jobs[0]?.status).toBe('failed');
      driver.dispose();
    } finally {
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(fakeDir, { recursive: true, force: true });
    }
  });

  it('prunes legacy per-token text.delta and thinking.delta rows on store open while preserving structural events', () => {
    const dataDir = makeTempDir('theteam-delta-prune-');
    const store1 = new HarnessStore(dataDir);
    try {
      store1.appendRunEvent({ type: 'run.started', runId: 'r1', ts: 1 } as never);
      store1.appendRunEvent({ type: 'thinking.delta', runId: 'r1', delta: 'a', ts: 2 } as never);
      store1.appendRunEvent({ type: 'text.delta', runId: 'r1', delta: 'hi', ts: 3 } as never);
      store1.appendRunEvent({ type: 'run.completed', runId: 'r1', text: 'hi', ts: 4 } as never);
      expect(store1.listRunEvents('r1')).toHaveLength(4);
    } finally {
      store1.close();
    }

    const store2 = new HarnessStore(dataDir);
    try {
      const remaining = store2.listRunEvents('r1').map((e) => e.type);
      expect(remaining).toEqual(['run.started', 'run.completed']);
    } finally {
      store2.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
