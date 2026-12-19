import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HANDOFF_END_MARKER, HANDOFF_START_MARKER } from '@theteam/shared';
import {
  ContextMemoryIndex,
  extractQueryTokens,
  tokenizeForFts,
} from '../src/context/context-memory-index.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import { upsertLabEntry } from '../src/storage/lab-notebook-store.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows SQLite handle release can lag slightly in rare cases; ignore cleanup failure
    }
  }
});

describe('ContextMemoryIndex (SQLite FTS5 Context Virtualization & Project Memory)', () => {
  it('tokenizes bilingual CJK + English + camelCase/snake_case accurately without scattered CJK false positives', () => {
    const docTokens = tokenizeForFts('火焰温度场重建发散 compute_job_logs residualError 1800K');
    expect(docTokens).toContain('火焰');
    expect(docTokens).toContain('重建');
    expect(docTokens).toContain('发散');
    expect(docTokens).toContain('compute_job_logs');
    expect(docTokens).toContain('residual');
    expect(docTokens).toContain('error');
    expect(docTokens).toContain('1800k');

    // Query "发散" must emit exact bigram ["发散"] rather than scattered unigrams ["发", "散"]
    const qTokens = extractQueryTokens('发散');
    expect(qTokens).toEqual(['发散']);
  });

  it('virtualizes oversized logs into SQLite FTS5, extracts buried error signals, and recovers middle lines via context_search', () => {
    const dataDir = makeTempDir('theteam-ctx-data-');
    const wsDir = makeTempDir('theteam-ctx-ws-');
    const store = new HarnessStore(dataDir);
    const index = new ContextMemoryIndex(store);

    try {
      const ws = store.createWorkspace({ name: 'CombustionSim', rootPath: wsDir });

      // Small output passes through untouched
      const small = index.virtualizeOutput({
        workspaceId: ws.id,
        sourceTool: 'compute_job_logs',
        label: 'short-job',
        content: 'Iter 1 residual=1e-3\nIter 2 converged\n',
        thresholdChars: 12_000,
      });
      expect(small.virtualized).toBe(false);
      expect(small.summaryText).toContain('Iter 2 converged');

      // Large 45KB solver log with a buried divergence error in the middle
      const lines: string[] = [];
      for (let i = 1; i <= 700; i++) {
        if (i === 360) {
          lines.push(
            `Iter 360: Floating point exception - solution diverged at zone_burner_outlet (火焰重建发散, beta=0.042)`,
          );
        } else if (i === 361) {
          lines.push('Diagnostic: 发现网格纵横比超限 aspect_ratio=482.5，建议收紧松弛因子');
        } else {
          lines.push(
            `Iter ${String(i).padStart(4, '0')}: continuity=1.23e-04 x-vel=4.56e-05 energy=7.89e-06 temp_max=1842.3K [routine solver step padding]`,
          );
        }
      }
      const bigLog = lines.join('\n');
      expect(bigLog.length).toBeGreaterThan(45_000);

      const virt = index.virtualizeOutput({
        workspaceId: ws.id,
        sourceTool: 'compute_job_logs',
        label: '5070:job-fluent-01',
        content: bigLog,
        thresholdChars: 12_000,
        provider: 'claude-vps',
      });

      expect(virt.virtualized).toBe(true);
      expect(virt.outputId).toMatch(/^ctx_[0-9a-f]{8}$/);
      expect(virt.totalLines).toBe(700);
      expect(virt.chunkCount).toBeGreaterThan(10);
      // Summary stays compact (~6-8KB) instead of 45KB+
      expect(virt.summaryText.length).toBeLessThan(10_000);
      // Signal extractor catches the buried line 360 error automatically!
      expect(virt.summaryText).toContain('L360:');
      expect(virt.summaryText).toContain('diverged');
      expect(virt.summaryText).toContain('mcp__myharness__context_search');

      // Search by Chinese phrase buried in the middle
      const zhHits = index.searchOutputs({
        workspaceId: ws.id,
        outputId: virt.outputId,
        query: '火焰重建发散',
      });
      expect(zhHits.mode).toBe('search');
      expect(zhHits.totalHits).toBeGreaterThan(0);
      expect(zhHits.hits[0].excerpt).toContain('zone_burner_outlet');
      expect(zhHits.hits[0].startLine).toBeLessThanOrEqual(360);
      expect(zhHits.hits[0].endLine).toBeGreaterThanOrEqual(360);

      // Search by English technical token
      const enHits = index.searchOutputs({
        workspaceId: ws.id,
        outputId: virt.outputId,
        query: 'aspect_ratio 482',
      });
      expect(enHits.totalHits).toBeGreaterThan(0);
      expect(enHits.hits[0].excerpt).toContain('收紧松弛因子');

      // Sequential chunk read recovers the exact beginning (line 1) — never silently lost!
      const headChunks = index.searchOutputs({
        workspaceId: ws.id,
        outputId: virt.outputId,
        chunkIndex: 0,
        chunkCount: 2,
      });
      expect(headChunks.mode).toBe('chunk');
      expect(headChunks.hits.length).toBe(2);
      expect(headChunks.hits[0].startLine).toBe(1);
      expect(headChunks.hits[0].excerpt).toContain('Iter 0001:');

      // Ensure scattered CJK characters ("发现...散点") do NOT falsely match bigram query "发散"
      const unrelatedVirt = index.virtualizeOutput({
        workspaceId: ws.id,
        sourceTool: 'workspace_shell',
        label: 'noise',
        content: '发现有很多散点需要平滑处理\n'.repeat(1200),
        thresholdChars: 5_000,
      });
      const strictHits = index.searchOutputs({
        workspaceId: ws.id,
        outputId: unrelatedVirt.outputId,
        query: '发散',
      });
      expect(strictHits.totalHits).toBe(0);
    } finally {
      index.close();
      store.close();
    }
  });

  it('recalls Research Tree verified/rejected nodes, Lab Notebook entries, and historical Handoffs on demand', () => {
    const dataDir = makeTempDir('theteam-mem-data-');
    const wsDir = makeTempDir('theteam-mem-ws-');
    const store = new HarnessStore(dataDir);
    const index = new ContextMemoryIndex(store);

    try {
      const ws = store.createWorkspace({ name: 'OpticalTomography', rootPath: wsDir });

      // 1. Seed Research Tree: one verified node & one rejected pitfall tombstone
      const verifiedNode = store.createResearchNode(ws.id, {
        title: '双视角火焰温度场重建标定',
        status: 'verified',
        summary: '双视角标定 RMSE 降至 12.4K',
        cardMd: '使用黑体炉 1500K 标定双相机辐射响应系数，重建误差稳定在 1.1%。',
      });
      store.updateResearchNode(verifiedNode.id, {
        metrics: { rmse_k: 12.4, error_pct: 1.1 },
      });

      const rejectedNode = store.createResearchNode(ws.id, {
        title: '单视角无先验直接反演',
        status: 'rejected',
        summary: '病态矩阵导致迭代严重发散',
        cardMd: '尝试不加正则化直接求解单视角投影矩阵。',
      });
      store.updateResearchNode(rejectedNode.id, {
        rejectReason: '单视角投影矩阵条件数过大，病态矩阵导致迭代严重发散',
        rejectEvidence: '条件数 cond(A)=1.8e9，温度场出现负值震荡',
        reconsiderWhen: '引入多光谱或物理先验正则项后可重访',
      });

      // 2. Seed Lab Notebook (.theteam/lab-notebook.json)
      upsertLabEntry(ws, {
        title: '黑体炉 1500K 双波长标定实验',
        section: '标定实验',
        status: 'verified',
        tags: ['黑体炉', '1500K', '双波长'],
        bodyMd: '测得 650nm 与 850nm 通道比色系数 K=1.428，重复性误差小于 0.4%。',
      });
      upsertLabEntry(ws, {
        title: 'L-BFGS 无约束反演失败记录',
        section: '算法对比',
        status: 'rejected',
        tags: ['L-BFGS', '失败'],
        bodyMd: '未施加非负约束时 L-BFGS 在 18 步后发散为 NaN。',
      });

      // 3. Seed Historical Task + Handoff + Completed Run
      const task = store.createTask(ws.id, 'Tikhonov 正则化参数网格扫描');
      fs.writeFileSync(
        task.handoffPath,
        '## 本轮完成\n- 完成了 Tikhonov 正则化参数扫描，最优 lambda=0.052。\n## 待办\n- 在 5070 上跑大网格验证。\n',
        'utf8',
      );
      store.createRunRecord({
        id: 'run-hist-1',
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'claude-vps',
        permission: 'auto',
        sessionStrategy: 'new',
        userMessage: '帮我扫描 Tikhonov 正则化参数 lambda 的最优区间',
        finalText: '',
        status: 'running',
        startedAt: new Date().toISOString(),
      });
      store.finishRunRecord('run-hist-1', {
        status: 'completed',
        finalText: [
          '经过 L-curve 拐点分析，Tikhonov 正则化最优参数为 lambda=0.052，此时重建残差与平滑项达到最佳平衡。',
          HANDOFF_START_MARKER,
          '## 关键改动与决策\n- 锁定 Tikhonov lambda=0.052 作为基线参数。',
          HANDOFF_END_MARKER,
        ].join('\n'),
      });

      // Query 1: Search rejected pitfalls (should hit rejected Research Tree tombstone!)
      const pitfallRes = index.searchProjectMemory({
        workspaceId: ws.id,
        query: '病态矩阵 发散',
        statusFilter: 'rejected',
      });
      expect(pitfallRes.totalHits).toBeGreaterThan(0);
      expect(pitfallRes.hits[0].sourceKind).toBe('research');
      expect(pitfallRes.hits[0].status).toBe('rejected');
      expect(pitfallRes.hits[0].statusLabel).toContain('已淘汰');
      expect(pitfallRes.hits[0].excerpt).toContain('cond(A)=1.8e9');

      // Query 2: Search Lab Notebook only
      const nbRes = index.searchProjectMemory({
        workspaceId: ws.id,
        query: '650nm 1.428 黑体炉',
        sources: ['notebook'],
      });
      expect(nbRes.totalHits).toBe(1);
      expect(nbRes.hits[0].sourceKind).toBe('notebook');
      expect(nbRes.hits[0].section).toBe('标定实验');
      expect(nbRes.hits[0].statusLabel).toContain('已验证');

      // Query 3: Cross-session historical conversation recall
      const histRes = index.searchProjectMemory({
        workspaceId: ws.id,
        query: 'Tikhonov lambda 0.052',
        sources: ['history'],
      });
      expect(histRes.totalHits).toBeGreaterThan(0);
      expect(histRes.hits.some((h) => h.excerpt.includes('0.052'))).toBe(true);

      // Query 4: excludeRunId filters out current active run
      const excluded = index.searchProjectMemory({
        workspaceId: ws.id,
        query: 'L-curve 拐点分析',
        sources: ['history'],
        excludeRunId: 'run-hist-1',
      });
      expect(excluded.hits.every((h) => h.sourceId !== 'run-hist-1')).toBe(true);

      // Query 5: Incremental re-sync picks up newly added Lab Notebook entries immediately after dirty mark
      upsertLabEntry(ws, {
        title: '新增多光谱滤光片透射率标定',
        section: '硬件升级',
        status: 'verified',
        tags: ['滤光片'],
        bodyMd: '窄带滤光片中心波长 710nm，实测峰值透射率 92.6%。',
      });
      index.markWorkspaceDirty(ws.id);
      const freshRes = index.searchProjectMemory({
        workspaceId: ws.id,
        query: '710nm 92.6%',
        sources: ['notebook'],
      });
      expect(freshRes.totalHits).toBe(1);
      expect(freshRes.hits[0].title).toContain('滤光片');
    } finally {
      index.close();
      store.close();
    }
  });

  it('exposes context_search & project_memory_search via LocalMcpBridgeHandler (even in read-only) and auto-virtualizes large shell outputs', async () => {
    const dataDir = makeTempDir('theteam-mcp-ctx-data-');
    const wsDir = makeTempDir('theteam-mcp-ctx-ws-');
    const store = new HarnessStore(dataDir);
    const index = new ContextMemoryIndex(store);

    try {
      const ws = store.createWorkspace({ name: 'BridgeTest', rootPath: wsDir });
      store.createResearchNode(ws.id, {
        title: '热辐射网格收敛准则',
        status: 'verified',
        cardMd: '网格加密至 128x128 后辐射热流误差收敛到 0.3% 以内。',
      });

      const bridge = {
        virtualizeOutput: (req: {
          sourceTool: string;
          label?: string;
          content: string;
          thresholdChars?: number;
        }) =>
          index.virtualizeOutput({
            workspaceId: ws.id,
            provider: 'claude-vps',
            ...req,
          }),
        searchContext: async (req: {
          outputId?: string;
          query?: string;
          chunkIndex?: number;
          chunkCount?: number;
          limit?: number;
        }) => JSON.stringify(index.searchOutputs({ workspaceId: ws.id, ...req }), null, 2),
        searchProjectMemory: async (req: {
          query: string;
          sources?: Array<'research' | 'notebook' | 'history'>;
          statusFilter?: 'all' | 'verified' | 'rejected';
          sinceDays?: number;
          limit?: number;
        }) => JSON.stringify(index.searchProjectMemory({ workspaceId: ws.id, ...req }), null, 2),
      };

      // 1. Read-only handler STILL exposes context_search & project_memory_search
      const roHandler = new LocalMcpBridgeHandler({
        runId: 'run-ro',
        provider: 'claude-vps',
        workspaceRoot: wsDir,
        permission: 'read-only',
        emit: () => {},
        requestApproval: async () => 'deny',
        contextMemoryBridge: bridge,
      });
      const roListResp = await roHandler.handleJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      });
      const roNames = ((roListResp?.result as { tools: Array<{ name: string }> }).tools ?? []).map(
        (t) => t.name,
      );
      expect(roNames).toContain('context_search');
      expect(roNames).toContain('project_memory_search');
      expect(roNames).not.toContain('workspace_shell');

      // Invoke project_memory_search over JSON-RPC in read-only mode
      const memResp = await roHandler.handleJsonRpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'project_memory_search',
          arguments: { query: '128x128 辐射热流' },
        },
      });
      const memText = (memResp?.result as { content: Array<{ text: string }> }).content[0].text;
      const memParsed = JSON.parse(memText) as { totalHits: number; hits: Array<{ title: string }> };
      expect(memParsed.totalHits).toBe(1);
      expect(memParsed.hits[0].title).toBe('热辐射网格收敛准则');

      // 2. Auto-mode handler auto-virtualizes oversized workspace_shell output and recovers needle via context_search
      const autoHandler = new LocalMcpBridgeHandler({
        runId: 'run-auto',
        provider: 'claude-vps',
        workspaceRoot: wsDir,
        permission: 'auto',
        emit: () => {},
        requestApproval: async () => 'allow-once',
        contextMemoryBridge: bridge,
      });

      const nodeCmd =
        process.platform === 'win32'
          ? `node -e "for(let i=1;i<=400;i++){if(i===210)console.log('ERROR: NEEDLE_SOLVER_CRASH_XYZ987 at step 210');else console.log('line '+i+' routine diagnostic payload padding 1234567890abcdef');}"`
          : `node -e 'for(let i=1;i<=400;i++){if(i===210)console.log("ERROR: NEEDLE_SOLVER_CRASH_XYZ987 at step 210");else console.log("line "+i+" routine diagnostic payload padding 1234567890abcdef");}'`;

      const shellRaw = await autoHandler.executeTool('workspace_shell', { command: nodeCmd });
      const shellParsed = JSON.parse(shellRaw) as {
        exitCode: number;
        virtualized?: boolean;
        outputId?: string;
        summary?: string;
      };
      expect(shellParsed.exitCode).toBe(0);
      expect(shellParsed.virtualized).toBe(true);
      expect(shellParsed.outputId).toMatch(/^ctx_[0-9a-f]{8}$/);
      expect(shellParsed.summary).toContain('NEEDLE_SOLVER_CRASH_XYZ987');

      const searchRaw = await autoHandler.executeTool('context_search', {
        outputId: shellParsed.outputId,
        query: 'NEEDLE_SOLVER_CRASH_XYZ987',
      });
      const searchParsed = JSON.parse(searchRaw) as {
        totalHits: number;
        hits: Array<{ excerpt: string }>;
      };
      expect(searchParsed.totalHits).toBeGreaterThan(0);
      expect(searchParsed.hits[0].excerpt).toContain('NEEDLE_SOLVER_CRASH_XYZ987 at step 210');
      autoHandler.dispose();
      roHandler.dispose();
    } finally {
      index.close();
      store.close();
    }
  });
});
