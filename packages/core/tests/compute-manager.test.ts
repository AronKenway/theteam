import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ComputeManager, buildVpsRelayProvisionScript, decodeMixedBuffer } from '../src/bridge/compute-manager.js';
import { killProcessTree } from '../src/process-utils.js';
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
      fs.rmSync(d, { recursive: true, force: true });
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
      });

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
});
