import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ensurePowerShellUtf8Bom,
  extractReferencedPs1Paths,
  lintPowerShellScript,
  resolveWorkspacePs1Path,
} from '../src/bridge/ps-lint.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import { ComputeManager } from '../src/bridge/compute-manager.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

describe('PowerShell static safety linter & UTF-8 BOM helper', () => {
  it('catches case-only variable collisions like $g vs $G (exact real-world NAS overwrite bug)', () => {
    const script = [
      '$g = "C:\\work\\LFimaging\\gpumc"',
      '$G = "\\\\10.101.8.6\\牛志田老师\\沃宇峥\\GPU_results"',
      'if (-not (Test-Path "$g\\run.m")) { exit 1 }',
    ].join('\n');

    const res = lintPowerShellScript(script);
    expect(res.caseCollisions).toHaveLength(1);
    expect(res.caseCollisions[0].lowerName).toBe('g');
    expect(res.caseCollisions[0].variants.map((v) => v.name)).toEqual(['g', 'G']);
    expect(res.warnings[0]).toContain('$g');
    expect(res.warnings[0]).toContain('$G');
  });

  it('ignores automatic variables, single-quoted strings, and comments (zero false positives)', () => {
    const script = [
      '# Comment mentioning $g = 1 and $G = 2 and a && b',
      '<# Block comment:',
      '   $dir = "a"; $DIR = "b" && echo hi',
      '#>',
      "$single = '$g = 1; $G = 2; foo && bar'",
      '$okDir = "C:\\work"',
      'if ($null -eq $Null -and $true -eq $True) {',
      '  Write-Host "safe path: $okDir && done"',
      '}',
    ].join('\n');

    const res = lintPowerShellScript(script);
    expect(res.caseCollisions).toHaveLength(0);
    expect(res.unsupportedChainLines).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it('detects unsupported PowerShell 5.1 && / || operators in code and ignores them inside strings', () => {
    const script = [
      'Write-Host "a && b || c"',
      'python train.py && echo done',
      'matlab -batch "disp(1)" || exit 1',
    ].join('\n');

    const res = lintPowerShellScript(script);
    expect(res.unsupportedChainLines).toEqual([2, 3]);
    expect(res.warnings.some((w) => w.includes('L2, L3'))).toBe(true);
  });

  it('auto-adds UTF-8 BOM only for .ps1/.psm1 containing non-ASCII characters', () => {
    const asciiPs = ensurePowerShellUtf8Bom('run.ps1', '$x = 1\n');
    expect(asciiPs.bomAdded).toBe(false);
    expect(asciiPs.content.startsWith('\uFEFF')).toBe(false);

    const zhPs = ensurePowerShellUtf8Bom('go_switch.ps1', '$nas = "\\\\10.101.8.6\\牛志田老师"\n');
    expect(zhPs.bomAdded).toBe(true);
    expect(zhPs.content.startsWith('\uFEFF')).toBe(true);

    const alreadyBom = ensurePowerShellUtf8Bom('go_switch.ps1', '\uFEFF$nas = "中文"\n');
    expect(alreadyBom.bomAdded).toBe(false);

    const jsonFile = ensurePowerShellUtf8Bom('config.json', '{"name":"中文"}');
    expect(jsonFile.bomAdded).toBe(false);
    expect(jsonFile.content.startsWith('\uFEFF')).toBe(false);
  });

  it('extracts and safely resolves .ps1 script paths from compute_run commands', () => {
    const cmd = 'powershell -NoProfile -ExecutionPolicy Bypass -File LFimaging/gpumc/go_switch_main.ps1';
    expect(extractReferencedPs1Paths(cmd)).toEqual(['LFimaging/gpumc/go_switch_main.ps1']);
    const ws = os.tmpdir();
    expect(resolveWorkspacePs1Path(ws, 'LFimaging/gpumc/go_switch_main.ps1')).toBe(
      path.resolve(ws, 'LFimaging/gpumc/go_switch_main.ps1'),
    );
    expect(resolveWorkspacePs1Path(ws, '..\\..\\outside.ps1')).toBeNull();
  });
});

describe('workspace_write / workspace_edit PS1 integration & workspace sync prioritization', () => {
  it('auto-adds UTF-8 BOM, warns on $g/$G collision, and keeps workspace_read + workspace_edit line 1 seamless', async () => {
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-pslint-mcp-'));
    const server = new LocalMcpBridgeHandler({
      runId: 'test-ps-lint',
      provider: 'claude-vps',
      workspaceRoot: wsDir,
      permission: 'full-auto',
      requestApproval: async () => 'allow-once',
      emit: () => {},
    });

    const callTool = async (id: number, name: string, args: Record<string, unknown>): Promise<string> => {
      const resp = await server.handleJsonRpc({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      const content = (resp?.result as { content?: Array<{ text?: string }> } | undefined)?.content ?? [];
      return content.map((c) => c.text ?? '').join('\n');
    };

    try {
      const writeRes = await callTool(1, 'workspace_write', {
        path: '/workspace/run_nas.ps1',
        content: '$g = "C:\\code"\n$G = "\\\\10.101.8.6\\牛志田老师\\GPU"\nWrite-Host $g\n',
      });

      expect(writeRes).toContain('PowerShell UTF-8 BOM');
      expect(writeRes).toContain('PowerShell 静态预警');
      expect(writeRes).toContain('$g');
      expect(writeRes).toContain('$G');

      // Verify actual bytes on disk start with UTF-8 BOM (EF BB BF)
      const rawBytes = fs.readFileSync(path.join(wsDir, 'run_nas.ps1'));
      expect(rawBytes[0]).toBe(0xef);
      expect(rawBytes[1]).toBe(0xbb);
      expect(rawBytes[2]).toBe(0xbf);

      // Verify workspace_read strips leading BOM cleanly on line 1
      const readRes = await callTool(2, 'workspace_read', { path: '/workspace/run_nas.ps1' });
      expect(readRes.startsWith('1: $g =')).toBe(true);

      // Fix collision via workspace_edit on line 1 + 2 -> warning disappears and BOM stays intact!
      const editRes = await callTool(3, 'workspace_edit', {
        path: '/workspace/run_nas.ps1',
        oldText: '$g = "C:\\code"\n$G = "\\\\10.101.8.6\\牛志田老师\\GPU"\nWrite-Host $g',
        newText: '$codeDir = "C:\\code"\n$nasGpuDir = "\\\\10.101.8.6\\牛志田老师\\GPU"\nWrite-Host $codeDir',
      });
      expect(editRes).not.toContain('PowerShell 静态预警');
      const afterBytes = fs.readFileSync(path.join(wsDir, 'run_nas.ps1'));
      expect(afterBytes[0]).toBe(0xef);
      expect(afterBytes[1]).toBe(0xbb);
      expect(afterBytes[2]).toBe(0xbf);
    } finally {
      server.dispose();
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('does not let oversized data files crowd out .ps1/.m scripts in pushWorkspaceToNode', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-sync-prio-data-'));
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-sync-prio-ws-'));
    const store = new HarnessStore(dataDir);
    const compute = new ComputeManager(store);

    try {
      const node = store.saveComputeNode({
        name: 'Lab Node',
        connectionMode: 'direct',
        directHost: '127.0.0.1',
        agentPort: 47921,
        workRoot: 'F:\\Compute',
        osHint: 'windows',
      });

      // Alphabetically early folder with 10 "oversized" files (> maxFileBytes=100) AND 6 small non-script .dat files
      const earlyDir = path.join(wsDir, '00_assets');
      fs.mkdirSync(earlyDir, { recursive: true });
      for (let i = 0; i < 10; i += 1) {
        fs.writeFileSync(path.join(earlyDir, `big_${i}.mat`), Buffer.alloc(200, 1));
      }
      for (let i = 0; i < 6; i += 1) {
        fs.writeFileSync(path.join(earlyDir, `small_${i}.dat`), 'abc', 'utf8');
      }
      // Alphabetically late folder containing the .ps1 and .m scripts we actually need!
      const scriptDir = path.join(wsDir, 'ZZ_scripts');
      fs.mkdirSync(scriptDir, { recursive: true });
      fs.writeFileSync(path.join(scriptDir, 'lab_list_cpu.ps1'), 'Write-Host "ok"\n', 'utf8');
      fs.writeFileSync(path.join(scriptDir, 'run_gpu.m'), 'disp(1);\n', 'utf8');

      const uploaded: string[] = [];
      (compute as unknown as {
        callNode: (
          nodeId: string,
          method: string,
          p: string,
          body?: { files?: Array<{ path: string }> },
        ) => Promise<{ status: number; data: Record<string, unknown> }>;
      }).callNode = async (_nodeId, _method, reqPath, body) => {
        if (reqPath === '/sync/manifest') {
          return { status: 200, data: { files: {} } };
        }
        if (reqPath === '/sync/push') {
          for (const f of body?.files ?? []) uploaded.push(f.path);
          return { status: 200, data: { ok: true } };
        }
        return { status: 200, data: {} };
      };

      // Strict cap maxFiles = 4, maxFileBytes = 100: oversized files must NOT consume quota,
      // and .ps1 / .m scripts MUST be prioritized ahead of .dat files!
      const res = await compute.pushWorkspaceToNode(node.id, wsDir, 'workspaces/demo', {
        maxFileBytes: 100,
        maxFiles: 4,
      });

      expect(res.skippedLargeCount).toBe(10);
      expect(uploaded).toContain('ZZ_scripts/lab_list_cpu.ps1');
      expect(uploaded).toContain('ZZ_scripts/run_gpu.m');
      expect(uploaded).toHaveLength(4);
    } finally {
      compute.closeAll();
      store.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
