import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovalDecision, NormalizedEvent } from '@theteam/shared';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'myharness-mcp-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore transient Windows file lock in temp cleanup
    }
  }
});

describe('LocalMcpBridgeHandler', () => {
  it('hides and blocks write tools in read-only mode', async () => {
    const root = makeTempDir();
    const events: NormalizedEvent[] = [];
    const handler = new LocalMcpBridgeHandler({
      runId: 'run-ro',
      provider: 'claude-vps',
      workspaceRoot: root,
      permission: 'read-only',
      emit: (e) => events.push(e),
      requestApproval: async () => 'deny',
    });

    const listResp = await handler.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const toolNames = ((listResp?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(toolNames).toContain('workspace_read');
    expect(toolNames).not.toContain('workspace_write');
    expect(toolNames).not.toContain('workspace_shell');

    const writeResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'workspace_write', arguments: { path: '/workspace/a.txt', content: 'hi' } },
    });
    expect((writeResp?.result as { isError: boolean }).isError).toBe(true);
  });

  it('auto-allows workspace edits and gates mutating shell commands in guided mode', async () => {
    const root = makeTempDir();
    const approvalCalls: string[] = [];
    let nextDecision: ApprovalDecision = 'deny';

    const handler = new LocalMcpBridgeHandler({
      runId: 'run-guided',
      provider: 'claude-vps',
      workspaceRoot: root,
      permission: 'guided',
      emit: () => {},
      requestApproval: async (req) => {
        approvalCalls.push(req.summary);
        return nextDecision;
      },
    });

    // Write inside /workspace succeeds without approval prompt in guided mode
    const writeResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'workspace_write', arguments: { path: '/workspace/hello.txt', content: 'hello world' } },
    });
    expect((writeResp?.result as { isError: boolean }).isError).toBe(false);
    expect(fs.readFileSync(path.join(root, 'hello.txt'), 'utf8')).toBe('hello world');

    // Mutating shell triggers approval gate and respects deny
    const deniedResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'workspace_shell', arguments: { command: 'node -e "console.log(123)"' } },
    });
    expect(approvalCalls).toHaveLength(1);
    expect((deniedResp?.result as { isError: boolean }).isError).toBe(true);

    // Allow-once runs the command and returns sanitized stdout
    nextDecision = 'allow-once';
    const okResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'workspace_shell', arguments: { command: 'node -e "console.log(123)"' } },
    });
    expect(approvalCalls).toHaveLength(2);
    expect((okResp?.result as { isError: boolean }).isError).toBe(false);
    expect(JSON.stringify(okResp?.result)).toContain('123');
  }, 60_000);

  it('does not misclassify Format-Table as high risk and resolves attachment fallback names', async () => {
    const root = makeTempDir();
    const attDir = makeTempDir();
    fs.writeFileSync(path.join(attDir, 'a1b2c3d4-note.txt'), 'hello attachment', 'utf8');
    fs.writeFileSync(path.join(attDir, '11111111-image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(attDir, '22222222-image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const risks: string[] = [];
    const handler = new LocalMcpBridgeHandler({
      runId: 'run-att',
      provider: 'claude-vps',
      workspaceRoot: root,
      attachmentsDir: attDir,
      permission: 'guided',
      emit: () => {},
      requestApproval: async (req) => {
        risks.push(req.riskLevel);
        return 'allow-run';
      },
    });

    // Read-only echo | Format-Table should not trigger high-risk approval
    const lsResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'workspace_shell', arguments: { command: 'echo ok | Format-Table' } },
    });
    expect((lsResp?.result as { isError: boolean }).isError).toBe(false);
    expect(risks).toHaveLength(0);

    // Unique display-name fallback resolves automatically
    const uniqueResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'workspace_read_attachment', arguments: { filename: 'note.txt' } },
    });
    expect((uniqueResp?.result as { isError: boolean }).isError).toBe(false);
    expect(JSON.stringify(uniqueResp?.result)).toContain('hello attachment');

    // Ambiguous display name returns helpful list of exact stored IDs
    const multiResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'workspace_read_attachment', arguments: { filename: 'image.png' } },
    });
    expect((multiResp?.result as { isError: boolean }).isError).toBe(true);
    expect(JSON.stringify(multiResp?.result)).toContain('11111111-image.png');
    expect(JSON.stringify(multiResp?.result)).toContain('22222222-image.png');
  }, 60_000);

  it('returns native MCP image blocks when workspace_read opens an image under /workspace', async () => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, 'output'), { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    fs.writeFileSync(path.join(root, 'output', 'sigshare.png'), pngBytes);

    const handler = new LocalMcpBridgeHandler({
      runId: 'run-img',
      provider: 'claude-vps',
      workspaceRoot: root,
      permission: 'read-only',
      emit: () => {},
      requestApproval: async () => 'deny',
    });

    const resp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'workspace_read', arguments: { path: '/workspace/output/sigshare.png' } },
    });
    const result = resp?.result as { isError: boolean; content: Array<Record<string, unknown>> };
    expect(result.isError).toBe(false);
    expect(result.content[0]).toEqual({
      type: 'image',
      mimeType: 'image/png',
      data: pngBytes.toString('base64'),
    });
    expect(String(result.content[1]?.text ?? '')).toContain('/workspace/output/sigshare.png');
    expect(String(result.content[1]?.text ?? '')).not.toContain(root);
  });

  it('auto-extracts metadata and visual keyframes for video files in workspace_read and direct attachments', async () => {
    let hasFfmpeg = false;
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true });
      hasFfmpeg = true;
    } catch {
      hasFfmpeg = false;
    }
    if (!hasFfmpeg) return;

    const root = makeTempDir();
    const externalDir = makeTempDir();
    fs.mkdirSync(path.join(root, 'clips'), { recursive: true });
    const wsVideo = path.join(root, 'clips', 'camera.mp4');
    const extVideo = path.join(externalDir, 'large-recording.mp4');

    execFileSync(
      'ffmpeg',
      ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=1.5:size=320x240:rate=10', '-pix_fmt', 'yuv420p', wsVideo],
      { windowsHide: true },
    );
    fs.copyFileSync(wsVideo, extVideo);

    const handler = new LocalMcpBridgeHandler({
      runId: 'run-vid',
      provider: 'claude-vps',
      workspaceRoot: root,
      attachments: [
        {
          id: 'vid12345-large-recording.mp4',
          name: 'large-recording.mp4',
          localPath: extVideo,
          mimeType: 'video/mp4',
          size: fs.statSync(extVideo).size,
          isImage: false,
        },
      ],
      permission: 'read-only',
      emit: () => {},
      requestApproval: async () => 'deny',
    });

    const wsResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: { name: 'workspace_read', arguments: { path: '/workspace/clips/camera.mp4', frameCount: 3 } },
    });
    const wsRes = wsResp?.result as { isError: boolean; content: Array<Record<string, unknown>> };
    expect(wsRes.isError).toBe(false);
    expect(String(wsRes.content[0]?.text ?? '')).toContain('320x240');
    expect(String(wsRes.content[0]?.text ?? '')).not.toContain(root);
    const wsImages = wsRes.content.filter((b) => b.type === 'image' && b.mimeType === 'image/jpeg');
    expect(wsImages).toHaveLength(3);

    // Direct-referenced attachment (like >50MB local videos not copied into attachmentsDir)
    const attResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: {
        name: 'workspace_read_attachment',
        arguments: { filename: 'vid12345-large-recording.mp4', frameCount: 2, startSec: 0.2, endSec: 1.2 },
      },
    });
    const attRes = attResp?.result as { isError: boolean; content: Array<Record<string, unknown>> };
    expect(attRes.isError).toBe(false);
    expect(String(attRes.content[0]?.text ?? '')).toContain('large-recording.mp4');
    expect(String(attRes.content[0]?.text ?? '')).not.toContain(externalDir);
    const attImages = attRes.content.filter((b) => b.type === 'image' && b.mimeType === 'image/jpeg');
    expect(attImages).toHaveLength(2);
  }, 30_000);

  it('keeps JS String.replace special patterns ($&, $\', $1) literal in workspace_edit and enforces uniqueness', async () => {
    const root = makeTempDir();
    const matlabFile = path.join(root, 'go_night.m');
    const original = [
      'function ok = go_night(t)',
      "  pat = 'OLD_PATTERN';",
      '  ok = ~isempty(regexp(t, pat, "once"));',
      '  disp("TAIL_LINE_MUST_APPEAR_ONCE");',
      'end',
      '',
    ].join('\n');
    fs.writeFileSync(matlabFile, original, 'utf8');

    const handler = new LocalMcpBridgeHandler({
      runId: 'run-edit-dollar',
      provider: 'claude-vps',
      workspaceRoot: root,
      permission: 'full-auto',
      emit: () => {},
      requestApproval: async () => 'allow-once',
    });

    // Exact regression from MATLAB regex containing `$'` (JS replace would have duplicated the tail of the file!)
    const editResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: {
        name: 'workspace_edit',
        arguments: {
          path: '/workspace/go_night.m',
          oldText: "  pat = 'OLD_PATTERN';",
          newText: "  pat = '^\\d{1,2}:\\d{2}$'; % keep $& $` $$ $1 literal",
        },
      },
    });
    expect((editResp?.result as { isError: boolean }).isError).toBe(false);

    const after = fs.readFileSync(matlabFile, 'utf8');
    expect(after).toContain("pat = '^\\d{1,2}:\\d{2}$'; % keep $& $` $$ $1 literal");
    expect(after.split('TAIL_LINE_MUST_APPEAR_ONCE')).toHaveLength(2);
    // Ensure atomic write leaves no temporary .theteam-tmp-* artifacts behind
    expect(fs.readdirSync(root).filter((f) => f.startsWith('.theteam-tmp-'))).toEqual([]);

    // Ambiguous oldText must fail cleanly by default
    const dupFile = path.join(root, 'dup.txt');
    fs.writeFileSync(dupFile, 'alpha\nbeta\nalpha\n', 'utf8');
    const dupErr = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: {
        name: 'workspace_edit',
        arguments: { path: '/workspace/dup.txt', oldText: 'alpha', newText: 'gamma' },
      },
    });
    expect((dupErr?.result as { isError: boolean }).isError).toBe(true);
    expect(JSON.stringify(dupErr?.result)).toContain('2 occurrences');
    expect(fs.readFileSync(dupFile, 'utf8')).toBe('alpha\nbeta\nalpha\n');

    // Explicit replaceAll: true replaces every match safely even with $'
    const dupAll = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: {
        name: 'workspace_edit',
        arguments: { path: '/workspace/dup.txt', oldText: 'alpha', newText: "$'", replaceAll: true },
      },
    });
    expect((dupAll?.result as { isError: boolean }).isError).toBe(false);
    expect(fs.readFileSync(dupFile, 'utf8')).toBe("$'\nbeta\n$'\n");
  });

  it('attaches a non-blocking harnessHint when workspace_shell uses detached launchers alongside computeBridge', async () => {
    const root = makeTempDir();
    const handler = new LocalMcpBridgeHandler({
      runId: 'run-shell-hint',
      provider: 'claude-vps',
      workspaceRoot: root,
      permission: 'full-auto',
      computeBridge: {
        getStatus: async () => '{}',
        runJob: async () => '{}',
        getJobLogs: async () => '{}',
        killJob: async () => '{}',
        syncPull: async () => '{}',
      },
      emit: () => {},
      requestApproval: async () => 'allow-once',
    });

    const resp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: {
        name: 'workspace_shell',
        arguments: { command: 'echo "testing Start-Process hint"' },
      },
    });
    const res = resp?.result as { isError: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(false);
    const parsed = JSON.parse(res.content[0].text) as { exitCode: number; harnessHint?: string };
    expect(parsed.exitCode).toBe(0);
    expect(parsed.harnessHint).toContain('compute_run');
  }, 30_000);
});
