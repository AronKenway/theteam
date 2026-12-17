import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startComputeClientServer } from '../src/bridge/compute-client-server.js';

describe('Standalone Compute Client Bridge Server & MCP', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('serves health, settings, local execution, AI integration kit, and JSON-RPC /mcp tools', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-compute-client-srv-'));
    tempDirs.push(dataDir);

    const handle = await startComputeClientServer({
      port: 0,
      dataDir,
      version: '0.1.47-test',
      cliScriptPath: path.join(dataDir, 'ttcompute.mjs'),
      nodeExecPath: process.execPath,
    });

    try {
      const health = (await fetch(`${handle.url}/api/health`).then((r) => r.json())) as {
        ok: boolean;
        app: string;
        version: string;
      };
      expect(health.ok).toBe(true);
      expect(health.app).toBe('theteam-compute');
      expect(health.version).toBe('0.1.47-test');

      // Verify Chromium/WebView2 Private Network Access preflight succeeds for POST routes
      const pnaRes = await fetch(`${handle.url}/api/compute/import-invite`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://tauri.localhost',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type',
          'Access-Control-Request-Private-Network': 'true',
        },
      });
      expect(pnaRes.status).toBe(204);
      expect(pnaRes.headers.get('access-control-allow-private-network')).toBe('true');

      // Save default workspaceDir
      await fetch(`${handle.url}/api/compute/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultWorkspaceDir: dataDir }),
      });

      // Generate AI integration kit
      const kitRes = (await fetch(`${handle.url}/api/compute/ai-kit`).then((r) => r.json())) as {
        kit: { promptText: string; skillMarkdown: string; mcpConfigJson: string; mcpUrl: string };
      };
      expect(kitRes.kit.mcpUrl).toBe(`${handle.url}/mcp`);
      expect(kitRes.kit.promptText).toContain('The Team Compute');
      expect(kitRes.kit.promptText).toContain(dataDir);
      expect(kitRes.kit.skillMarkdown).toContain('name: lab-compute-bridge');
      expect(kitRes.kit.mcpConfigJson).toContain('theteam-compute');

      // MCP initialize + tools/list + tools/call(compute_run on local)
      const initRes = (await fetch(`${handle.url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }).then((r) => r.json())) as { result: { serverInfo: { name: string } } };
      expect(initRes.result.serverInfo.name).toBe('theteam-compute');

      const toolsRes = (await fetch(`${handle.url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      }).then((r) => r.json())) as { result: { tools: Array<{ name: string }> } };
      expect(toolsRes.result.tools.map((t) => t.name)).toEqual([
        'compute_status',
        'compute_run',
        'compute_job_logs',
        'compute_kill_job',
        'compute_sync_pull',
      ]);

      const runRes = (await fetch(`${handle.url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'compute_run',
            arguments: {
              nodeId: 'local',
              kind: 'python',
              command: 'print("MCP_COMPUTE_BRIDGE_OK_777")',
              waitSeconds: 15,
            },
          },
        }),
      }).then((r) => r.json())) as { result: { content: Array<{ text: string }> } };
      const parsedRun = JSON.parse(runRes.result.content[0].text) as {
        status: string;
        outputTail: string;
      };
      expect(parsedRun.status).toBe('completed');
      expect(parsedRun.outputTail).toContain('MCP_COMPUTE_BRIDGE_OK_777');
    } finally {
      await handle.close();
    }
  }, 20_000);
});
