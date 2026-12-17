import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ComputeManager,
  buildVpsRelayClientKeyProvisionScript,
  buildVpsRelayProvisionScript,
  decodeComputeInviteCode,
  decodeMixedBuffer,
  encodeComputeInviteCode,
  getBundledComputeAgentVersion,
} from '../src/bridge/compute-manager.js';
import { killProcessTree, resolveSshBinary, setProcessKillLogDir } from '../src/process-utils.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('no port')));
        return;
      }
      const p = addr.port;
      srv.close(() => resolve(p));
    });
  });
}

describe('ComputeManager & Python Compute Agent', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore transient Windows file lock
      }
    }
  });

  it('persists compute nodes with encrypted secrets, auto-assigns unique relay ports, and isolates VPS relay script', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-compute-store-'));
    tempDirs.push(dataDir);
    const store = new HarnessStore(dataDir);
    try {
      const vps = store.saveVpsProfile({
        name: 'Test VPS',
        host: '203.0.113.10',
        port: 22,
        username: 'root',
        authMethod: 'key',
        runAsUser: 'claudeweb',
      });
      // Relay-only NAS profile without runAsUser must sort AFTER Claude VPS profiles even if alphabetically earlier
      store.saveVpsProfile({
        name: 'AAA Lab NAS Relay',
        host: '10.0.0.6',
        port: 2222,
        username: 'root',
        authMethod: 'key',
      });
      expect(store.listVpsProfiles().map((p) => p.name)).toEqual(['Test VPS', 'AAA Lab NAS Relay']);

      const n1 = store.saveComputeNode({
        name: 'Lab A4000',
        connectionMode: 'vps-relay',
        vpsProfileId: vps.id,
        workRoot: 'D:\\TheTeamCompute',
        osHint: 'windows',
      });
      const n2 = store.saveComputeNode({
        name: 'Cloud GPU',
        connectionMode: 'vps-relay',
        vpsProfileId: vps.id,
        workRoot: '~/theteam_compute',
        osHint: 'linux',
      });

      expect(n1.relayPort).toBe(17921);
      expect(n2.relayPort).toBe(17922);
      expect(n1.hasAuthToken).toBe(true);
      expect(n1.hasTunnelKey).toBe(false);

      const secrets = store.getComputeNodeSecrets(n1.id);
      expect(secrets?.authToken).toMatch(/^[a-f0-9]{48}$/);

      // Isolated VPS relay script must NEVER reference claudeweb and MUST lock down permitlisten + nologin
      const provisionScript = buildVpsRelayProvisionScript({
        tunnelUser: n1.tunnelUser,
        relayPort: n1.relayPort,
        nodeId: n1.id,
      });
      expect(provisionScript).toContain('theteam-tunnel');
      expect(provisionScript).toContain('nologin');
      expect(provisionScript).toContain('permitlisten="127.0.0.1:17921"');
      expect(provisionScript).toContain('ClientAliveInterval 15');
      expect(provisionScript).toContain('ClientAliveCountMax 2');
      expect(provisionScript).not.toContain('claudeweb');

      // Simulate provisioned tunnel key & generate universal deploy scripts
      store.saveComputeNodeTunnelKeys(n1.id, {
        privateKeyPem: '-----BEGIN OPENSSH PRIVATE KEY-----\nTESTKEY\n-----END OPENSSH PRIVATE KEY-----\n',
        publicKeyLine: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITEST theteam-compute:test',
      });
      const mgr = new ComputeManager(store);
      const bundle = mgr.generateDeployBundle(n1.id);
      expect(bundle.vpsRelayReady).toBe(true);
      expect(bundle.windowsInstallScript).toContain('theteam-tunnel@203.0.113.10:22');
      expect(bundle.windowsInstallScript).toContain('127.0.0.1:17921');
      const runnerB64Match = bundle.windowsInstallScript.match(
        /WriteAllText\(\$RunnerFile,\s*\[System\.Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\("([^"]+)"\)\)/,
      );
      expect(runnerB64Match).toBeTruthy();
      const decodedRunner = Buffer.from(runnerB64Match![1], 'base64').toString('utf8');
      expect(decodedRunner).toContain('Test-AgentPortListening');
      expect(bundle.posixInstallScript).toContain('127.0.0.1:17921:127.0.0.1:47921');
      expect(bundle.posixInstallScript).toContain('theteam-tunnel@203.0.113.10');
      expect(bundle.posixInstallScript).toContain('compute-agent.py');
      mgr.closeAll();
    } finally {
      store.close();
    }
  });

  it('connects to live zero-dependency compute-agent.py, reads metrics, runs a detached job, and streams logs', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-compute-live-'));
    const workRoot = path.join(dataDir, 'workroot');
    tempDirs.push(dataDir);

    const store = new HarnessStore(dataDir);
    const mgr = new ComputeManager(store);
    const port = await getFreePort();
    const token = 'test-secret-token-1234567890abcdef';

    const node = store.saveComputeNode({
      name: 'Local Test Agent',
      connectionMode: 'direct',
      directHost: '127.0.0.1',
      agentPort: port,
      workRoot,
      osHint: process.platform === 'win32' ? 'windows' : 'linux',
      authToken: token,
    });

    const agentPath = path.resolve(__dirname, '../src/bridge/compute-agent.py');
    const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
    const child = spawn(
      pythonBin,
      ['-u', agentPath, '--host', '127.0.0.1', '--port', String(port), '--work-root', workRoot, '--token', token],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );

    try {
      // Wait for agent ready line
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('compute-agent.py startup timeout')), 10_000);
        let buf = '';
        child.stdout?.on('data', (d: Buffer) => {
          buf += d.toString('utf8');
          if (buf.includes('"ready": true')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`compute-agent exited early: ${code}`));
        });
      });

      const metrics = await mgr.getNodeMetrics(node.id);
      expect(metrics.online).toBe(true);
      expect(metrics.route).toBe('direct');
      expect((metrics.cpuCores ?? 0) > 0).toBe(true);
      expect(metrics.runtimes.python).toContain('Python');

      // Run a detached Python job
      const job = await mgr.runNodeJob(node.id, {
        kind: 'python',
        command: 'print("HELLO_FROM_COMPUTE_AGENT_42")',
        label: 'Smoke Test',
      });
      expect(job.id).toBeTruthy();

      // Poll until completed
      let finalLogs = '';
      for (let i = 0; i < 30; i++) {
        const logRes = await mgr.getNodeJobLogs(node.id, job.id, 0);
        finalLogs = logRes.content;
        if (logRes.job.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(finalLogs).toContain('HELLO_FROM_COMPUTE_AGENT_42');

      const jobs = await mgr.listNodeJobs(node.id);
      expect(jobs.some((j) => j.id === job.id && j.status === 'completed')).toBe(true);

      // Verify sanitized AI compute context NEVER leaks IPs, tokens, or real workRoot paths
      const summary = await mgr.buildSanitizedComputeSummary({
        policy: 'ask',
        preferredNodeId: node.id,
        provider: 'claude-vps',
      });
      expect(summary).toContain('<compute_nodes>');
      expect(summary).toContain('Local Test Agent');
      expect(summary).toContain('mcp__myharness__compute_run');
      expect(summary).not.toContain('127.0.0.1');
      expect(summary).not.toContain(token);
      expect(summary).not.toContain(workRoot);

      // Verify incremental SHA-256 push + remote execution producing an output file + selective pull back!
      const localWs = path.join(dataDir, 'local-ws');
      fs.mkdirSync(localWs, { recursive: true });
      fs.writeFileSync(
        path.join(localWs, 'calc.py'),
        'from pathlib import Path\nPath("result.txt").write_text("SYNC_ROUNDTRIP_OK_99", encoding="utf-8")\nprint("CALC_DONE")\n',
        'utf8',
      );
      const push1 = await mgr.pushWorkspaceToNode(node.id, localWs, 'workspaces/demo-ws');
      expect(push1.uploadedFiles).toContain('calc.py');
      expect(push1.skippedUnchangedCount).toBe(0);

      // Second push with no changes uploads 0 files!
      const push2 = await mgr.pushWorkspaceToNode(node.id, localWs, 'workspaces/demo-ws');
      expect(push2.uploadedFiles).toHaveLength(0);
      expect(push2.skippedUnchangedCount).toBe(1);

      const calcJob = await mgr.runNodeJob(node.id, {
        kind: 'python',
        command: 'calc.py',
        subdir: 'workspaces/demo-ws',
      });
      for (let i = 0; i < 30; i++) {
        const logRes = await mgr.getNodeJobLogs(node.id, calcJob.id, 0);
        if (logRes.job.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 150));
      }

      // Run a detached Python job that emits raw GBK/CP936 Chinese bytes (simulating Windows MATLAB stdout)
      const gbkJob = await mgr.runNodeJob(node.id, {
        kind: 'python',
        command:
          'import sys; sys.stdout.buffer.write("正问题资产：光线追踪进度 70/70 完成\\n".encode("gb18030")); sys.stdout.buffer.flush()',
        label: 'GBK MATLAB Sim',
      });
      let gbkLogs = '';
      for (let i = 0; i < 30; i++) {
        const logRes = await mgr.getNodeJobLogs(node.id, gbkJob.id, 0);
        gbkLogs = logRes.content;
        if (logRes.job.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(gbkLogs).toContain('正问题资产：光线追踪进度 70/70 完成');
      expect(gbkLogs).not.toContain('\ufffd');

      const pulled = await mgr.pullFilesFromNode(
        node.id,
        localWs,
        'workspaces/demo-ws',
        ['result.txt'],
        'compute_outputs',
      );
      expect(pulled.pulledFiles).toHaveLength(1);
      expect(pulled.pulledFiles[0].localVirtualPath).toBe('/workspace/compute_outputs/result.txt');
      expect(fs.readFileSync(path.join(localWs, 'compute_outputs', 'result.txt'), 'utf8')).toBe(
        'SYNC_ROUNDTRIP_OK_99',
      );

      // Verify deleting failed job records (single delete + batch cleanup) while protecting running jobs
      const failJob1 = await mgr.runNodeJob(node.id, {
        kind: 'python',
        command: 'import sys; print("boom1"); sys.exit(1)',
        label: 'Failing Job 1',
      });
      const failJob2 = await mgr.runNodeJob(node.id, {
        kind: 'python',
        command: 'import sys; print("boom2"); sys.exit(2)',
        label: 'Failing Job 2',
      });
      for (let i = 0; i < 30; i++) {
        const list = await mgr.listNodeJobs(node.id);
        const f1 = list.find((j) => j.id === failJob1.id);
        const f2 = list.find((j) => j.id === failJob2.id);
        if (f1?.status === 'failed' && f2?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const del1 = await mgr.deleteNodeJob(node.id, failJob1.id);
      expect(del1.ok).toBe(true);
      expect(del1.deletedJobId).toBe(failJob1.id);
      expect(fs.existsSync(path.join(workRoot, 'jobs', failJob1.id))).toBe(false);
      expect((await mgr.listNodeJobs(node.id)).some((j) => j.id === failJob1.id)).toBe(false);

      // Running jobs cannot be deleted directly
      const runningJob = await mgr.runNodeJob(node.id, {
        kind: 'python',
        command: 'import time; time.sleep(10)',
        label: 'Active Sleep Job',
      });
      await expect(mgr.deleteNodeJob(node.id, runningJob.id)).rejects.toThrow();

      // Batch cleanup of failed/killed jobs removes failJob2 while keeping completed & running jobs intact
      const cleaned = await mgr.cleanupNodeJobs(node.id, { statuses: ['failed', 'killed'] });
      expect(cleaned.ok).toBe(true);
      expect(cleaned.deletedIds).toContain(failJob2.id);
      expect(cleaned.deletedIds).not.toContain(runningJob.id);
      const afterClean = await mgr.listNodeJobs(node.id);
      expect(afterClean.some((j) => j.id === failJob2.id)).toBe(false);
      expect(afterClean.some((j) => j.id === runningJob.id)).toBe(true);
      expect(afterClean.some((j) => j.id === job.id && j.status === 'completed')).toBe(true);

      await mgr.killNodeJob(node.id, runningJob.id);
    } finally {
      killProcessTree(child);
      mgr.closeAll();
      store.close();
    }
  });

  it('decodeMixedBuffer cleanly decodes mixed UTF-8 and GB18030/CP936 Chinese lines without replacement diamonds', () => {
    const utf8Line = Buffer.from('[The Team] 启动任务：测试\n', 'utf8');
    // GBK bytes for "计算完成\n": BC C6 CB E3 CD EA B3 C9 0A
    const gbkLine = Buffer.from([0xbc, 0xc6, 0xcb, 0xe3, 0xcd, 0xea, 0xb3, 0xc9, 0x0a]);
    const decoded = decodeMixedBuffer(Buffer.concat([utf8Line, gbkLine]));
    expect(decoded).toBe('[The Team] 启动任务：测试\n计算完成\n');
    expect(decoded).not.toContain('\ufffd');
  });

  it('hot-upgrades a live legacy v1.0.0 compute-agent.py to latest without killing running detached jobs', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-compute-upgrade-'));
    const workRoot = path.join(dataDir, 'workroot');
    const agentDir = path.join(workRoot, 'agent');
    fs.mkdirSync(agentDir, { recursive: true });
    tempDirs.push(dataDir);

    const token = 'upgrade-test-token-1234567890abcdef';
    const tokenFile = path.join(agentDir, 'agent-token.txt');
    fs.writeFileSync(tokenFile, token, 'utf8');

    // Create a simulated legacy v1.0.0 agent copy (version=1.0.0 and /agent/upgrade route disabled)
    const realAgentPath = path.resolve(__dirname, '../src/bridge/compute-agent.py');
    const legacySource = fs
      .readFileSync(realAgentPath, 'utf8')
      .replace(/AGENT_VERSION\s*=\s*"[^"]+"/, 'AGENT_VERSION = "1.0.0"')
      .replace('if path == "/agent/upgrade":', 'if path == "/agent/upgrade_disabled":');
    const tempAgentPy = path.join(agentDir, 'compute-agent.py');
    fs.writeFileSync(tempAgentPy, legacySource, 'utf8');

    const store = new HarnessStore(dataDir);
    const mgr = new ComputeManager(store);
    const port = await getFreePort();
    const node = store.saveComputeNode({
      name: 'Upgrade Test Node',
      connectionMode: 'direct',
      directHost: '127.0.0.1',
      agentPort: port,
      workRoot,
      osHint: process.platform === 'win32' ? 'windows' : 'linux',
      authToken: token,
    });

    const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
    const child = spawn(
      pythonBin,
      ['-u', tempAgentPy, '--host', '127.0.0.1', '--port', String(port), '--work-root', workRoot, '--token-file', tokenFile],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );

    let upgradedChildPidToCleanup: number | null = null;
    try {
      // Wait for legacy v1.0.0 agent ready
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('legacy compute-agent startup timeout')), 10_000);
        let buf = '';
        child.stdout?.on('data', (d: Buffer) => {
          buf += d.toString('utf8');
          if (buf.includes('"ready": true')) {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      const beforeMetrics = await mgr.getNodeMetrics(node.id);
      expect(beforeMetrics.online).toBe(true);
      expect(beforeMetrics.agentVersion).toBe('1.0.0');
      expect(beforeMetrics.bundledAgentVersion).toBe(getBundledComputeAgentVersion());

      // Launch a detached 4-second job BEFORE hot-upgrade and verify it survives the agent swap!
      const longJob = await mgr.runNodeJob(node.id, {
        kind: 'python',
        command:
          'import time, pathlib; time.sleep(3.5); pathlib.Path("survived.txt").write_text("SURVIVED_HOT_UPGRADE", encoding="utf-8"); print("JOB_SURVIVED_OK")',
        label: 'Survivor Job',
        subdir: 'workspaces/survivor',
      });

      // Perform zero-downtime hot-upgrade from v1.0.0 -> v1.1.2 via legacy-bootstrap!
      const up = await mgr.upgradeNodeAgent(node.id);
      expect(up.ok).toBe(true);
      expect(up.method).toBe('legacy-bootstrap');
      expect(up.previousVersion).toBe('1.0.0');
      expect(up.currentVersion).toBe(getBundledComputeAgentVersion());

      const afterMetrics = await mgr.getNodeMetrics(node.id);
      expect(afterMetrics.online).toBe(true);
      expect(afterMetrics.agentVersion).toBe(getBundledComputeAgentVersion());

      // Wait for the adopted survivor job to finish cleanly and check its output!
      let finalStatus = 'running';
      for (let i = 0; i < 40; i++) {
        const logs = await mgr.getNodeJobLogs(node.id, longJob.id, 0);
        finalStatus = logs.job.status;
        if (finalStatus !== 'running') break;
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(finalStatus).toBe('completed');
      expect(
        fs.readFileSync(path.join(workRoot, 'workspaces', 'survivor', 'survived.txt'), 'utf8'),
      ).toBe('SURVIVED_HOT_UPGRADE');

      // Calling upgrade again when already latest returns already-latest immediately
      const second = await mgr.upgradeNodeAgent(node.id);
      expect(second.ok).toBe(true);
      expect(second.method).toBe('already-latest');

      // Force native hot-upgrade to verify native POST /agent/upgrade path too!
      const nativeRes = await mgr.upgradeNodeAgent(node.id, true);
      expect(nativeRes.ok).toBe(true);
      expect(nativeRes.method).toBe('native');
      expect(nativeRes.currentVersion).toBe(getBundledComputeAgentVersion());

      // Cleanly terminate the respawned temp agent via a tiny self-exit job so no test process lingers
      try {
        const probe = await mgr.runNodeJob(node.id, {
          kind: 'python',
          command: 'import os; print(f"PPID={os.getppid()}")',
          label: 'Get Agent PID',
        });
        for (let i = 0; i < 20; i++) {
          const l = await mgr.getNodeJobLogs(node.id, probe.id, 0);
          const m = l.content.match(/PPID=(\d+)/);
          if (m) {
            upgradedChildPidToCleanup = Number(m[1]);
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
      } catch {
        // ignore
      }
    } finally {
      killProcessTree(child);
      if (upgradedChildPidToCleanup && upgradedChildPidToCleanup > 0) {
        try {
          process.kill(upgradedChildPidToCleanup);
        } catch {
          // already exited
        }
      }
      mgr.closeAll();
      store.close();
    }
  }, 30_000);

  it('enforces multi-user token isolation, workspace jailing, invite codes, and instant revocation on live agent', async () => {
    const adminDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-multi-admin-'));
    const aliceDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-multi-alice-'));
    const workRoot = path.join(adminDataDir, 'workroot');
    tempDirs.push(adminDataDir, aliceDataDir);

    const clientRelayScript = buildVpsRelayClientKeyProvisionScript({
      tunnelUser: 'theteam-tunnel',
      relayPort: 17921,
      nodeId: 'node-1',
    });
    expect(clientRelayScript).toContain('permitopen="127.0.0.1:17921"');
    expect(clientRelayScript).toContain('no-pty');
    expect(clientRelayScript).not.toContain('permitlisten');
    expect(clientRelayScript).not.toContain('claudeweb');

    const adminStore = new HarnessStore(adminDataDir);
    const adminMgr = new ComputeManager(adminStore);
    const aliceStore = new HarnessStore(aliceDataDir);
    const aliceMgr = new ComputeManager(aliceStore);

    const port = await getFreePort();
    const adminToken = 'admin-secret-token-abcdef0123456789';
    const adminNode = adminStore.saveComputeNode({
      name: 'Lab Shared A4000',
      connectionMode: 'direct',
      directHost: '127.0.0.1',
      agentPort: port,
      workRoot,
      osHint: process.platform === 'win32' ? 'windows' : 'linux',
      authToken: adminToken,
    });

    const agentPath = path.resolve(__dirname, '../src/bridge/compute-agent.py');
    const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
    const child = spawn(
      pythonBin,
      ['-u', agentPath, '--host', '127.0.0.1', '--port', String(port), '--work-root', workRoot, '--token', adminToken],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('agent startup timeout')), 10_000);
        let buf = '';
        child.stdout?.on('data', (d: Buffer) => {
          buf += d.toString('utf8');
          if (buf.includes('"ready": true')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`agent exited early: ${code}`));
        });
      });

      // 1. Admin issues a v2 ONE-TIME claim invite code for Alice (never contains permanent token or admin token!)
      const invite = await adminMgr.createMemberInvite(adminNode.id, {
        userId: 'alice',
        label: 'Alice 同门',
      });
      expect(invite.ok).toBe(true);
      expect(invite.inviteVersion).toBe(2);
      expect(invite.claimTtlMinutes).toBe(30);
      expect(invite.inviteCode.startsWith('theteam-compute://v2/')).toBe(true);
      const decoded = decodeComputeInviteCode(invite.inviteCode);
      expect(decoded.v).toBe(2);
      expect(decoded.userId).toBe('alice');
      expect(decoded.token).toBeUndefined();
      expect(decoded.claimToken).toBeTruthy();
      expect(decoded.claimToken).not.toBe(adminToken);

      // Before claiming, Alice appears in admin's member list as pending-claim
      const pendingUsers = await adminMgr.listNodeUsers(adminNode.id);
      const pendingAlice = pendingUsers.find((u) => u.userId === 'alice');
      expect(pendingAlice?.status).toBe('pending-claim');

      // 2. Alice imports invite code into her own standalone store -> atomically claims & binds device
      const imported = await aliceMgr.importInviteCode(invite.inviteCode);
      expect(imported.node.role).toBe('member');
      expect(imported.node.memberUserId).toBe('alice');
      expect(imported.metrics.online).toBe(true);
      expect(imported.metrics.role).toBe('member');
      expect(imported.metrics.userId).toBe('alice');
      expect(Array.isArray(imported.metrics.cpuPerCorePercent)).toBe(true);
      expect((imported.metrics.cpuPerCorePercent?.length ?? 0) > 0).toBe(true);
      expect(typeof imported.metrics.uptimeSeconds).toBe('number');

      // 2b. Anti-forwarding check: a second device trying to reuse Alice's forwarded invite MUST BE REJECTED!
      const bobDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-bob-'));
      tempDirs.push(bobDataDir);
      const bobStore = new HarnessStore(bobDataDir);
      const bobMgr = new ComputeManager(bobStore);
      try {
        await expect(bobMgr.importInviteCode(invite.inviteCode)).rejects.toThrow(/已被使用|已失效/);
        expect(bobStore.listComputeNodes()).toHaveLength(0);
      } finally {
        bobMgr.closeAll();
        bobStore.close();
      }

      // After claiming, admin sees Alice bound to her device hostname and active!
      const boundUsers = await adminMgr.listNodeUsers(adminNode.id);
      const boundAlice = boundUsers.find((u) => u.userId === 'alice');
      expect(boundAlice?.status).toBe('active');
      expect(boundAlice?.deviceName).toBeTruthy();
      expect(boundAlice?.claimedAt).toBeTruthy();

      // 3. Both Admin and Alice sync files to the SAME subdir name — must be strictly jailed!
      const adminWs = path.join(adminDataDir, 'ws-admin');
      const aliceWs = path.join(aliceDataDir, 'ws-alice');
      fs.mkdirSync(adminWs, { recursive: true });
      fs.mkdirSync(aliceWs, { recursive: true });
      fs.writeFileSync(path.join(adminWs, 'who.txt'), 'ADMIN_DATA', 'utf8');
      fs.writeFileSync(path.join(aliceWs, 'who.txt'), 'ALICE_DATA', 'utf8');

      await adminMgr.pushWorkspaceToNode(adminNode.id, adminWs, 'workspaces/shared-proj');
      await aliceMgr.pushWorkspaceToNode(imported.node.id, aliceWs, 'workspaces/shared-proj');

      expect(fs.readFileSync(path.join(workRoot, 'workspaces', 'shared-proj', 'who.txt'), 'utf8')).toBe('ADMIN_DATA');
      expect(
        fs.readFileSync(path.join(workRoot, 'workspaces', 'u_alice', 'shared-proj', 'who.txt'), 'utf8'),
      ).toBe('ALICE_DATA');

      // 4. Admin runs a job, Alice runs a job — Alice MUST NOT see/read/kill Admin's job!
      const adminJob = await adminMgr.runNodeJob(adminNode.id, {
        kind: 'python',
        command: 'print("ADMIN_SECRET_JOB_OUTPUT")',
        label: 'Admin Private Job',
        subdir: 'workspaces/shared-proj',
      });
      const aliceJob = await aliceMgr.runNodeJob(imported.node.id, {
        kind: 'python',
        command: 'import os; print("ALICE_JOB", os.environ.get("THETEAM_USER_ID"))',
        label: 'Alice Own Job',
        subdir: 'workspaces/shared-proj',
      });

      // Wait briefly for both to complete
      for (let i = 0; i < 30; i++) {
        const [al, adm] = await Promise.all([
          aliceMgr.getNodeJobLogs(imported.node.id, aliceJob.id, 0),
          adminMgr.getNodeJobLogs(adminNode.id, adminJob.id, 0),
        ]);
        if (al.job.status === 'completed' && adm.job.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const aliceJobs = await aliceMgr.listNodeJobs(imported.node.id);
      expect(aliceJobs.map((j) => j.id)).toContain(aliceJob.id);
      expect(aliceJobs.map((j) => j.id)).not.toContain(adminJob.id);

      await expect(aliceMgr.getNodeJobLogs(imported.node.id, adminJob.id, 0)).rejects.toThrow(/Forbidden/i);
      await expect(aliceMgr.killNodeJob(imported.node.id, adminJob.id)).rejects.toThrow(/Forbidden/i);
      await expect(aliceMgr.deleteNodeJob(imported.node.id, adminJob.id)).rejects.toThrow(/Forbidden/i);
      await expect(aliceMgr.listNodeUsers(imported.node.id)).rejects.toThrow(/Admin/i);

      // Admin sees BOTH jobs and sees owner="alice"
      const adminJobs = await adminMgr.listNodeJobs(adminNode.id);
      const seenAliceJob = adminJobs.find((j) => j.id === aliceJob.id);
      expect(seenAliceJob?.owner).toBe('alice');

      // Admin cleaning with ownerScope='mine' removes ONLY admin's completed job, keeping Alice's intact!
      const scopedCleanup = await adminMgr.cleanupNodeJobs(adminNode.id, {
        statuses: ['completed'],
        ownerScope: 'mine',
      });
      expect(scopedCleanup.deletedIds).toContain(adminJob.id);
      expect(scopedCleanup.deletedIds).not.toContain(aliceJob.id);
      const jobsAfterScopedCleanup = await adminMgr.listNodeJobs(adminNode.id);
      expect(jobsAfterScopedCleanup.map((j) => j.id)).toContain(aliceJob.id);
      expect(jobsAfterScopedCleanup.map((j) => j.id)).not.toContain(adminJob.id);

      // 5. Admin lists users and revokes Alice — Alice's token immediately fails!
      const usersBefore = await adminMgr.listNodeUsers(adminNode.id);
      expect(usersBefore.some((u) => u.userId === 'alice')).toBe(true);

      await adminMgr.revokeNodeUser(adminNode.id, 'alice');
      const usersAfter = await adminMgr.listNodeUsers(adminNode.id);
      expect(usersAfter.some((u) => u.userId === 'alice')).toBe(false);

      const revokedMetrics = await aliceMgr.getNodeMetrics(imported.node.id);
      expect(revokedMetrics.online).toBe(false);
      expect(revokedMetrics.error).toContain('401');
    } finally {
      killProcessTree(child);
      adminMgr.closeAll();
      aliceMgr.closeAll();
      adminStore.close();
      aliceStore.close();
    }
  }, 30_000);

  it('enforces v2 claim TTL expiry, decoupled access expiry + renewal, and zero plaintext NAS secrets inside invite code', async () => {
    const adminDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-v2-admin-'));
    const guestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-v2-guest-'));
    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-v2-agent-'));
    tempDirs.push(adminDir, guestDir, workRoot);

    const adminStore = new HarnessStore(adminDir);
    const guestStore = new HarnessStore(guestDir);
    const adminMgr = new ComputeManager(adminStore);
    const guestMgr = new ComputeManager(guestStore);

    // Configure NAS secret on admin so we verify it is NEVER put into the invite code string
    const secretNasPass = 'SUPER_SECRET_NAS_PASS_998877';
    adminStore.saveNasStorageConfig({
      enabled: true,
      name: 'Lab NAS',
      host: '10.101.8.6',
      port: 2222,
      username: 'datatransfer',
      authMethod: 'password',
      password: secretNasPass,
    });

    const port = await getFreePort();
    const adminToken = 'admin-v2-secret-token';
    const adminNode = adminStore.saveComputeNode({
      name: 'Lab V2 Node',
      connectionMode: 'direct',
      directHost: '127.0.0.1',
      agentPort: port,
      workRoot,
      osHint: process.platform === 'win32' ? 'windows' : 'linux',
      authToken: adminToken,
    });

    const agentPath = path.resolve(__dirname, '../src/bridge/compute-agent.py');
    const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
    const child = spawn(
      pythonBin,
      ['-u', agentPath, '--host', '127.0.0.1', '--port', String(port), '--work-root', workRoot, '--token', adminToken],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('agent startup timeout')), 10_000);
        let buf = '';
        child.stdout?.on('data', (d: Buffer) => {
          buf += d.toString('utf8');
          if (buf.includes('"ready": true')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`agent exited early: ${code}`));
        });
      });

      // 1. Expired claim code (1s TTL) MUST be rejected after expiry
      const shortInvite = await adminMgr.createMemberInvite(adminNode.id, {
        userId: 'expiredguy',
        label: 'Short Claim',
        claimTtlSeconds: 1,
      });
      await new Promise((r) => setTimeout(r, 1250));
      await expect(guestMgr.importInviteCode(shortInvite.inviteCode)).rejects.toThrow(/超过有效期|已失效/);

      // 2. Invite with NAS enabled + 1s access TTL:
      //    - Invite string MUST NOT contain plaintext NAS password!
      //    - Claiming delivers NAS secret securely once & wipes pendingNasConfig from users.json!
      const nasInvite = await adminMgr.createMemberInvite(adminNode.id, {
        userId: 'charlie',
        label: 'Charlie 短期访客',
        includeNas: true,
        claimTtlMinutes: 30,
        accessTtlSeconds: 1.2,
      });
      const decodedNasInvite = decodeComputeInviteCode(nasInvite.inviteCode);
      expect(decodedNasInvite.v).toBe(2);
      expect(decodedNasInvite.nas).toBeUndefined();
      expect(JSON.stringify(decodedNasInvite)).not.toContain(secretNasPass);

      const claimed = await guestMgr.importInviteCode(nasInvite.inviteCode);
      expect(claimed.metrics.online).toBe(true);
      expect(guestStore.getNasStorageConfig().host).toBe('10.101.8.6');
      expect(guestStore.getNasStorageSecrets().password).toBe(secretNasPass);

      // Verify pendingNasConfig was wiped from agent disk immediately after claim
      const usersJson = fs.readFileSync(path.join(workRoot, 'users.json'), 'utf8');
      expect(usersJson).not.toContain(secretNasPass);

      // 3. Wait for short access permission to expire -> member blocked with clear expiry error
      await new Promise((r) => setTimeout(r, 1400));
      const expiredMetrics = await guestMgr.getNodeMetrics(claimed.node.id);
      expect(expiredMetrics.online).toBe(false);
      expect(expiredMetrics.error).toContain('到期');

      // 4. Admin extends Charlie's permission to 30 days -> works again immediately without new invite!
      const extended = await adminMgr.extendNodeUser(adminNode.id, 'charlie', 30);
      expect(extended.ok).toBe(true);
      const restoredMetrics = await guestMgr.getNodeMetrics(claimed.node.id);
      expect(restoredMetrics.online).toBe(true);

      // 5. Legacy v1 member (direct /users endpoint) remains 100% backward compatible
      const legacyRes = await adminMgr.requestNode<{ ok: boolean; token: string }>(
        adminNode.id,
        'POST',
        '/users',
        { userId: 'legacyuser', label: '老成员' },
      );
      expect(legacyRes.data.ok).toBe(true);
      const legacyCode = encodeComputeInviteCode({
        v: 1,
        nodeName: 'Legacy Node',
        osHint: process.platform === 'win32' ? 'windows' : 'linux',
        connectionMode: 'direct',
        directHost: '127.0.0.1',
        agentPort: port,
        userId: 'legacyuser',
        label: '老成员',
        token: legacyRes.data.token,
      });
      const legacyImported = await guestMgr.importInviteCode(legacyCode);
      expect(legacyImported.metrics.online).toBe(true);
      expect(legacyImported.metrics.userId).toBe('legacyuser');

      // 6. Safe non-disruptive rotation + server-clock claimRemainingSeconds:
      //    Re-issuing an invite for an active member keeps their existing device online until the new code is claimed!
      const secondDeviceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-v2-dev2-'));
      tempDirs.push(secondDeviceDir);
      const dev2Store = new HarnessStore(secondDeviceDir);
      const dev2Mgr = new ComputeManager(dev2Store);
      try {
        const rotatedInvite = await adminMgr.createMemberInvite(adminNode.id, {
          userId: 'charlie',
          label: 'Charlie 换机',
          rotate: true,
          claimTtlMinutes: 15,
          accessTtlDays: null,
        });
        expect(rotatedInvite.rotated).toBe(true);
        expect(rotatedInvite.claimTtlMinutes).toBe(15);

        const usersBeforeClaim = await adminMgr.listNodeUsers(adminNode.id);
        const charlieBefore = usersBeforeClaim.find((u) => u.userId === 'charlie');
        expect(charlieBefore?.status).toBe('active');
        expect(charlieBefore?.pendingClaim).toBe(true);
        expect(charlieBefore?.claimRemainingSeconds ?? 0).toBeGreaterThan(800);
        expect(charlieBefore?.claimRemainingSeconds ?? 0).toBeLessThanOrEqual(905);

        // Old device MUST remain online before the replacement invite is redeemed!
        const stillWorking = await guestMgr.getNodeMetrics(claimed.node.id);
        expect(stillWorking.online).toBe(true);

        // Once the new device redeems the rotated invite, new device works and old device is cut off immediately
        const claimedDev2 = await dev2Mgr.importInviteCode(rotatedInvite.inviteCode);
        expect(claimedDev2.metrics.online).toBe(true);

        const oldAfterSwap = await guestMgr.getNodeMetrics(claimed.node.id);
        expect(oldAfterSwap.online).toBe(false);
        expect(oldAfterSwap.error).toContain('401');

        const usersAfterClaim = await adminMgr.listNodeUsers(adminNode.id);
        const charlieAfter = usersAfterClaim.find((u) => u.userId === 'charlie');
        expect(charlieAfter?.status).toBe('active');
        expect(charlieAfter?.pendingClaim).toBe(false);
      } finally {
        dev2Mgr.closeAll();
        dev2Store.close();
      }
    } finally {
      killProcessTree(child);
      adminMgr.closeAll();
      guestMgr.closeAll();
      adminStore.close();
      guestStore.close();
    }
  }, 30_000);

  it('resolves SSH binary safely and never crashes when relay tunnel SSH fails', async () => {
    // resolveSshBinary honors valid override and ignores nonexistent override
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-ssh-resolve-'));
    tempDirs.push(tmpDir);
    const fakeBin = path.join(tmpDir, process.platform === 'win32' ? 'ssh.exe' : 'ssh');
    fs.writeFileSync(fakeBin, 'stub', 'utf8');
    expect(resolveSshBinary({ THETEAM_SSH_BIN: fakeBin }, process.platform)).toBe(fakeBin);
    expect(resolveSshBinary({ PATH: tmpDir }, process.platform)).toBe(fakeBin);

    // Relay invite targeting a closed local SSH port must reject cleanly without crashing Node
    const clientDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-relay-fail-'));
    tempDirs.push(clientDir);
    const store = new HarnessStore(clientDir);
    const mgr = new ComputeManager(store);
    try {
      const closedPort = await getFreePort();
      const badRelayCode = encodeComputeInviteCode({
        v: 2,
        nodeName: 'Offline Relay Node',
        osHint: 'windows',
        connectionMode: 'vps-relay',
        agentPort: 47921,
        userId: 'xzs',
        label: 'xzs',
        claimToken: 'deadbeef1234567890',
        claimExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        relay: {
          host: '127.0.0.1',
          sshPort: closedPort,
          tunnelUser: 'theteam-tunnel',
          relayPort: 17921,
          clientPrivateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST\n-----END OPENSSH PRIVATE KEY-----\n',
        },
      });
      await expect(mgr.importInviteCode(badRelayCode)).rejects.toThrow(/中继隧道失败|OpenSSH/);
    } finally {
      mgr.closeAll();
      store.close();
    }
  }, 20_000);

  it('launches local background jobs detached with disk logs, re-attaches across manager restarts, and logs kills', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-local-detach-'));
    const workDir = path.join(dataDir, 'proj');
    fs.mkdirSync(workDir, { recursive: true });
    tempDirs.push(dataDir);
    setProcessKillLogDir(dataDir);

    const store = new HarnessStore(dataDir);
    const mgr1 = new ComputeManager(store);
    let mgr2: ComputeManager | null = null;
    try {
      // 1. Launch a short ~2.2s local Python job and simulate daemon restart mid-run!
      const job = await mgr1.runNodeJob('local', {
        kind: 'python',
        command: 'import time; print("STEP_1", flush=True); time.sleep(2.2); print("STEP_2_DONE", flush=True)',
        label: 'Local Reattach Test',
        subdir: workDir,
      });
      expect(job.id).toMatch(/^loc-/);
      expect(job.pid).toBeGreaterThan(0);
      expect(job.pidCreatedAt).toBeTruthy();

      // Simulate daemon restart: drop mgr1 (without killing the detached job!) and create a brand-new mgr2
      mgr1.closeAll();
      mgr2 = new ComputeManager(store);

      const exitEvents: string[] = [];
      mgr2.onLocalJobExit((id) => exitEvents.push(id));

      // Immediately after restart the detached job MUST still be observed as running (not failed -1)
      const afterRestart = await mgr2.getNodeJobLogs('local', job.id, 0);
      expect(['running', 'completed']).toContain(afterRestart.job.status);
      if (afterRestart.job.status === 'running') {
        expect(afterRestart.job.exitCode).toBeNull();
      }

      // Poll until completion via the new manager instance
      let finalRes = afterRestart;
      const deadline = Date.now() + 15_000;
      while (finalRes.job.status === 'running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
        finalRes = await mgr2.getNodeJobLogs('local', job.id, 0);
      }
      expect(finalRes.job.status).toBe('completed');
      expect(finalRes.job.exitCode).toBe(0);
      expect(finalRes.content).toContain('STEP_1');
      expect(finalRes.content).toContain('STEP_2_DONE');

      // 2. Launch a long-sleeping local job, kill it cleanly, and verify process-kill.log audit record
      const longJob = await mgr2.runNodeJob('local', {
        kind: 'python',
        command: 'import time; print("SLEEPING", flush=True); time.sleep(60)',
        label: 'Local Kill Audit Test',
        subdir: workDir,
      });
      await new Promise((r) => setTimeout(r, 600));
      const killed = await mgr2.killNodeJob('local', longJob.id);
      expect(killed.status).toBe('killed');

      const killLogPath = path.join(dataDir, 'process-kill.log');
      expect(fs.existsSync(killLogPath)).toBe(true);
      const killLogText = fs.readFileSync(killLogPath, 'utf8');
      expect(killLogText).toContain(`compute:killLocalJob:${longJob.id}`);
    } finally {
      setProcessKillLogDir(null);
      mgr1.closeAll();
      mgr2?.closeAll();
      store.close();
    }
  }, 30_000);
});
