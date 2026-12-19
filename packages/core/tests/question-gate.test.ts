import { describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@theteam/shared';
import { QuestionGate } from '../src/runtime/question-gate.js';
import { HarnessOrchestrator, looksLikeDroppedAskCardPromise } from '../src/runtime/orchestrator.js';
import { HarnessStore } from '../src/storage/workspace-store.js';
import type { WorkerAdapter } from '../src/adapters/types.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import {
  AGY_ASK_HOOK_ENTRY_NAME,
  ensureAgyAskHookInstalled,
} from '../src/adapters/agy-ask-hook.js';
import { parseCodexQuestions } from '../src/adapters/codex-app-server.js';
import { buildRemoteClaudeLaunch } from '../src/adapters/vps-claude.js';
import {
  loadRemoteRelaySource,
  loadRemoteSessionHostSource,
  startLocalMcpTcpBridge,
} from '../src/bridge/ssh-relay.js';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function findLocalPython(): string | null {
  for (const bin of ['python3', 'python']) {
    const res = spawnSync(bin, ['--version'], { stdio: 'pipe', windowsHide: true });
    if (res.status === 0) return bin;
  }
  return null;
}

describe('Mid-turn Interactive Question Gate & MCP ask_user_question', () => {
  it('suspends mid-turn, emits question.required -> question.answered, and returns structured JSON without ending the turn', async () => {
    const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-qgate-'));
    try {
      const gate = new QuestionGate();
      const events: NormalizedEvent[] = [];
      const emit = (ev: NormalizedEvent) => events.push(ev);

      const handler = new LocalMcpBridgeHandler({
        runId: 'run-q1',
        provider: 'claude-vps',
        workspaceRoot: wsRoot,
        permission: 'full-auto',
        emit,
        requestApproval: async () => 'allow-once',
        askUserQuestion: (req) => gate.request(req, emit),
      });

      const callPromise = handler.handleJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'ask_user_question',
          arguments: {
            title: '算力调度确认',
            questions: [
              {
                question: '4 个正式层点怎么分配？',
                options: ['(推荐) 本机跑 B91/B92，实验室机接力 B94/B95', '全部放本机', '其他'],
              },
            ],
          },
        },
      });

      // Should have emitted question.required and auto-stripped redundant "其他"
      const pending = gate.listPending();
      expect(pending).toHaveLength(1);
      expect(pending[0].title).toBe('算力调度确认');
      expect(pending[0].questions[0].options).toEqual([
        '(推荐) 本机跑 B91/B92，实验室机接力 B94/B95',
        '全部放本机',
      ]);
      expect(events.some((e) => e.type === 'question.required')).toBe(true);

      // User clicks option in docked sheet -> resolves gate seamlessly
      const ok = gate.resolve(pending[0].questionId, {
        cancelled: false,
        answers: [
          {
            questionIndex: 0,
            question: '4 个正式层点怎么分配？',
            selectedOptions: ['本机跑 B91/B92，实验室机接力 B94/B95'],
          },
        ],
      });
      expect(ok).toBe(true);

      const rpcResp = (await callPromise) as { result?: { content?: Array<{ text?: string }> } };
      const payload = JSON.parse(rpcResp.result?.content?.[0]?.text ?? '{}');
      expect(payload.cancelled).toBe(false);
      expect(payload.answers[0].selectedOptions).toEqual(['本机跑 B91/B92，实验室机接力 B94/B95']);
      expect(payload.summary).toContain('本机跑 B91/B92，实验室机接力 B94/B95');
      expect(gate.listPending()).toHaveLength(0);
      expect(events.some((e) => e.type === 'question.answered')).toBe(true);
    } finally {
      fs.rmSync(wsRoot, { recursive: true, force: true });
    }
  });

  it('auto-cancels pending mid-turn question cleanly when the run is aborted', async () => {
    const gate = new QuestionGate();
    const ac = new AbortController();
    const events: NormalizedEvent[] = [];

    const waitPromise = gate.request(
      {
        runId: 'run-q2',
        provider: 'gemini-local',
        title: '确认方案',
        questions: [{ question: '走哪套？', options: ['方案 A', '方案 B'] }],
      },
      (ev) => events.push(ev),
      ac.signal,
    );

    expect(gate.listPending()).toHaveLength(1);
    ac.abort();
    const res = await waitPromise;
    expect(res.cancelled).toBe(true);
    expect(gate.listPending()).toHaveLength(0);
    expect(events.some((e) => e.type === 'question.answered')).toBe(true);
  });

  it('installs agy PostToolUse ask_question hook non-destructively and returns overwriteResult via loopback bridge', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-agy-hook-'));
    const hooksPath = path.join(tmpDir, 'hooks.json');
    const scriptPath = path.join(tmpDir, 'theteam-agy-ask-hook.cjs');
    // Seed an existing unrelated user hook to ensure merge never clobbers it
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({ 'my-custom-linter': { PostToolUse: [{ matcher: 'write_file', hooks: [] }] } }, null, 2),
      'utf8',
    );

    let srv: http.Server | null = null;
    try {
      const res1 = ensureAgyAskHookInstalled({ hooksConfigPath: hooksPath, hookScriptPath: scriptPath });
      expect(res1.installed).toBe(true);
      const merged = JSON.parse(fs.readFileSync(hooksPath, 'utf8')) as Record<string, unknown>;
      expect(merged['my-custom-linter']).toBeDefined();
      expect(merged[AGY_ASK_HOOK_ENTRY_NAME]).toBeDefined();

      // 1. Outside The Team (no THETEAM_ASK_URL): hook must be a silent no-op `{}`
      const noopRun = spawnSync(process.execPath, [scriptPath], {
        input: JSON.stringify({
          toolCall: { name: 'ask_question', args: { questions: [{ question: 'Pick?', options: ['A', 'B'] }] } },
        }),
        encoding: 'utf8',
        env: { ...process.env, THETEAM_ASK_URL: '', THETEAM_ASK_TOKEN: '' },
        windowsHide: true,
      });
      expect(noopRun.status).toBe(0);
      expect(JSON.parse(noopRun.stdout)).toEqual({});

      // 2. Inside The Team: hook POSTs to local bridge and returns native `overwriteResult`
      let receivedAuth = '';
      let receivedBody: Record<string, unknown> | null = null;
      srv = http.createServer((req, res) => {
        receivedAuth = String(req.headers.authorization || '');
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              cancelled: false,
              answers: [
                {
                  questionIndex: 0,
                  question: '选哪个方案？',
                  selectedOptions: ['(推荐) 交叉口径'],
                  otherText: '补做 B94 对照',
                },
              ],
            }),
          );
        });
      });
      await new Promise<void>((resolve) => srv!.listen(0, '127.0.0.1', () => resolve()));
      const addr = srv.address() as { port: number };

      const liveRun = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [scriptPath], {
          env: {
            ...process.env,
            THETEAM_ASK_URL: `http://127.0.0.1:${addr.port}/api/runs/r-agy/ask-question`,
            THETEAM_ASK_TOKEN: 'tok-agy-123',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
        child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
        child.stdin.write(
          JSON.stringify({
            toolCall: {
              name: 'ask_question',
              args: {
                questions: [
                  { question: '选哪个方案？', options: ['(推荐) 交叉口径', '平均口径', '其他'], is_multi_select: false },
                ],
              },
            },
          }),
          'utf8',
        );
        child.stdin.end();
      });
      expect(liveRun.status).toBe(0);
      expect(receivedAuth).toBe('Bearer tok-agy-123');
      expect((receivedBody as { questions?: Array<{ options: string[] }> } | null)?.questions?.[0].options).toEqual([
        '(推荐) 交叉口径',
        '平均口径',
      ]);
      expect(JSON.parse(liveRun.stdout)).toEqual({
        overwriteResult: 'A1: (推荐) 交叉口径, 补做 B94 对照',
      });
    } finally {
      if (srv) await new Promise<void>((resolve) => srv!.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('normalizes both blocking RPC and async agentMessage questions for Codex native request_user_input', () => {
    const parsed = parseCodexQuestions([
      {
        id: 'q_algo',
        header: '算法口径',
        question: '以后采用哪种口径？',
        options: [
          { label: '交叉口径', description: '去噪声' },
          { label: '平均口径', description: '沿用旧批' },
          { label: '其他', description: '自填' },
        ],
      },
      {
        title: '今晚开跑吗？',
        options: ['(推荐) 22:30 开跑', '不跑', 'Other'],
        multiSelect: true,
      },
    ]);

    expect(parsed).toEqual([
      {
        id: 'q_algo',
        header: '算法口径',
        question: '以后采用哪种口径？',
        options: ['交叉口径 — 去噪声', '平均口径 — 沿用旧批'],
        isMultiSelect: false,
      },
      {
        id: 'q2',
        header: undefined,
        question: '今晚开跑吗？',
        options: ['(推荐) 22:30 开跑', '不跑'],
        isMultiSelect: true,
      },
    ]);
  });

  it('enables Claude native AskUserQuestion and bridges PreToolUse/PostToolUse hooks over the pure-ASCII VPS session host', async () => {
    const hostSource = loadRemoteSessionHostSource();
    // Enforce pure-ASCII invariant for remote-session-host.py
    for (let i = 0; i < hostSource.length; i++) {
      expect(hostSource.charCodeAt(i)).toBeLessThanOrEqual(127);
    }

    const launch = buildRemoteClaudeLaunch({
      profile: {
        id: 'vps-1',
        name: 'VPS',
        host: '10.0.0.1',
        port: 22,
        username: 'root',
        authMethod: 'key',
        hasPassword: false,
      },
      request: {
        runId: 'run-cld-ask',
        workspaceId: 'w1',
        taskId: 't1',
        provider: 'claude-vps',
        permission: 'full-auto',
        sessionStrategy: 'fresh',
        userMessage: 'test',
        contextPack: { items: [], estimatedTokens: 0, renderedPromptPrefix: '' },
        requireStructuredHandoff: false,
      },
      remotePort: 45123,
      token: 'tok-mcp',
      relaySource: loadRemoteRelaySource(),
      hostSource,
      prompt: 'hi',
      systemAppend: 'sys',
      enableNativeAskHook: true,
    });
    const parsedLaunch = JSON.parse(launch.stdinJson) as { args: string[]; enableNativeAskHook: boolean };
    expect(parsedLaunch.enableNativeAskHook).toBe(true);
    const disallowedIdx = parsedLaunch.args.indexOf('--disallowedTools');
    expect(disallowedIdx).toBeGreaterThan(-1);
    expect(parsedLaunch.args[disallowedIdx + 1]).not.toContain('AskUserQuestion');

    const pyBin = findLocalPython();
    if (!pyBin) return;

    const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-cld-hook-'));
    const gate = new QuestionGate();
    const events: NormalizedEvent[] = [];
    const emit = (ev: NormalizedEvent) => events.push(ev);
    const mcpHandler = new LocalMcpBridgeHandler({
      runId: 'run-cld-hook',
      provider: 'claude-vps',
      workspaceRoot: wsRoot,
      permission: 'full-auto',
      emit,
      requestApproval: async () => 'allow-once',
      askUserQuestion: (req) => gate.request(req, emit),
    });
    const bridge = await startLocalMcpTcpBridge(mcpHandler);

    try {
      // Mock "claude" script: reads --settings, invokes PreToolUse -> PostToolUse (both native-ok and fallback cases)
      const fakeClaudePy = path.join(wsRoot, 'fake_claude_hooks.py');
      fs.writeFileSync(
        fakeClaudePy,
        [
          'import json, os, subprocess, sys',
          'idx = sys.argv.index("--settings")',
          'settings = json.load(open(sys.argv[idx + 1], "r", encoding="utf-8"))',
          'pre_cmd = settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]',
          'post_cmd = settings["hooks"]["PostToolUse"][0]["hooks"][0]["command"]',
          'fail_cmd = settings["hooks"]["PostToolUseFailure"][0]["hooks"][0]["command"]',
          'ask_in = {',
          '  "tool_use_id": "tu_1",',
          '  "tool_name": "AskUserQuestion",',
          '  "tool_input": {',
          '    "questions": [{',
          '      "question": "Use which algorithm?",',
          '      "header": "Algorithm",',
          '      "options": [',
          '        {"label": "Cross-method", "description": "Less noise"},',
          '        {"label": "Avg-method", "description": "Legacy"},',
          '        {"label": "\u5176\u4ed6", "description": "Custom"}',
          '      ],',
          '      "multiSelect": False',
          '    }]',
          '  }',
          '}',
          'r_pre = subprocess.run(pre_cmd, input=json.dumps(ask_in), text=True, encoding="utf-8", capture_output=True, shell=True)',
          'print(json.dumps({"phase": "pre", "rc": r_pre.returncode, "out": json.loads(r_pre.stdout)}), flush=True)',
          '# Native success case: tool_response contains the selected label -> PostToolUse returns {}',
          'r_post_ok = subprocess.run(post_cmd, input=json.dumps({"tool_use_id": "tu_1", "tool_response": "User answered: Cross-method"}), text=True, encoding="utf-8", capture_output=True, shell=True)',
          'print(json.dumps({"phase": "post_ok", "out": json.loads(r_post_ok.stdout)}), flush=True)',
          '# Fallback case: second call where headless CLI returned "Answer questions?" error -> PostToolUseFailure injects additionalContext',
          'ask_in2 = dict(ask_in, tool_use_id="tu_2")',
          'r_pre2 = subprocess.run(pre_cmd, input=json.dumps(ask_in2), text=True, encoding="utf-8", capture_output=True, shell=True)',
          'r_fail = subprocess.run(fail_cmd, input=json.dumps({"tool_use_id": "tu_2", "error": "Answer questions?"}), text=True, encoding="utf-8", capture_output=True, shell=True)',
          'print(json.dumps({"phase": "post_fail", "out": json.loads(r_fail.stdout)}), flush=True)',
        ].join('\n'),
        'utf8',
      );

      // Auto-answer the QuestionGate whenever a question pops up
      const autoAnswer = setInterval(() => {
        for (const q of gate.listPending()) {
          gate.resolve(q.questionId, {
            cancelled: false,
            answers: [
              {
                questionIndex: 0,
                question: q.questions[0].question,
                selectedOptions: [q.questions[0].options[0]],
              },
            ],
          });
        }
      }, 25);

      const hostPayload = JSON.stringify({
        claudeBin: pyBin,
        args: ['-u', fakeClaudePy],
        remotePort: bridge.localPort,
        mcpToken: bridge.token,
        hostToken: 'test-host-tok-ask',
        relay: loadRemoteRelaySource(),
        hostScript: hostSource,
        prompt: 'hi',
        systemAppend: 'sys',
        extraHttpMcps: [],
        enableNativeAskHook: true,
      });

      const records: Array<Record<string, unknown>> = [];
      let hostStderr: string[] = [];
      try {
        await new Promise<void>((resolve, reject) => {
          const proc = spawn(
            pyBin,
            [
              '-I',
              '-B',
              '-u',
              '-c',
              'import json, sys; raw = sys.stdin.read(); p = json.loads(raw); exec(compile(p["hostScript"], "host.py", "exec"), {"__name__": "__main__", "__theteam_raw_payload__": raw})',
            ],
            { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
          );
          let buf = '';
          const timer = setTimeout(() => {
            proc.kill();
            reject(new Error('Timed out waiting for Claude AskUserQuestion hook test'));
          }, 15_000);
          proc.stdout.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            let nl: number;
            while ((nl = buf.indexOf('\n')) !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              const obj = JSON.parse(line) as Record<string, unknown>;
              if (typeof obj.__theteam_seq__ === 'number' && typeof obj.line === 'string') {
                records.push(JSON.parse(obj.line) as Record<string, unknown>);
              }
              if (obj.__theteam_eof__ === true) {
                if (Array.isArray(obj.stderr)) hostStderr = obj.stderr.map(String);
                clearTimeout(timer);
                resolve();
              }
            }
          });
          proc.on('error', (e) => {
            clearTimeout(timer);
            reject(e);
          });
          proc.stdin.write(hostPayload, 'utf8');
          proc.stdin.end();
        });
      } finally {
        clearInterval(autoAnswer);
      }

      if (hostStderr.length > 0 && records.length === 0) {
        throw new Error(`fake_claude_hooks stderr:\n${hostStderr.join('\n')}`);
      }

      const preRec = records.find((r) => r.phase === 'pre') as {
        rc: number;
        out: { hookSpecificOutput: { permissionDecision: string; updatedInput: { answers: Record<string, string> } } };
      };
      expect(preRec.rc).toBe(0);
      expect(preRec.out.hookSpecificOutput.permissionDecision).toBe('allow');
      // Must map rich display "Cross-method -- Less noise" back to original exact label "Cross-method"!
      expect(preRec.out.hookSpecificOutput.updatedInput.answers).toEqual({
        'Use which algorithm?': 'Cross-method',
      });

      const postOk = records.find((r) => r.phase === 'post_ok') as { out: Record<string, unknown> };
      expect(postOk.out).toEqual({});

      const postFail = records.find((r) => r.phase === 'post_fail') as {
        out: { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
      };
      expect(postFail.out.hookSpecificOutput.hookEventName).toBe('PostToolUseFailure');
      expect(postFail.out.hookSpecificOutput.additionalContext).toContain('Cross-method');

      // Native hook calls must NOT emit duplicate MCP tool.started cards
      expect(events.some((e) => e.type === 'tool.started' && e.toolName === 'ask_user_question')).toBe(false);
    } finally {
      await bridge.close();
      fs.rmSync(wsRoot, { recursive: true, force: true });
    }
  });

  it('auto-recovers when Gemini promises an interactive choice card in prose without emitting ask_question', async () => {
    expect(looksLikeDroppedAskCardPromise('完整设计书已落盘。\n\n请直接在下方弹出的交互选择卡中拍板推进细节：')).toBe(true);
    expect(looksLikeDroppedAskCardPromise('现在我调用原生交互选择卡，请你拍板以下 4 个关键决策：')).toBe(true);
    expect(looksLikeDroppedAskCardPromise('本轮重构已完成，全部 207 个单测通过。')).toBe(false);

    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-q-recover-data-'));
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'theteam-q-recover-ws-'));
    const store = new HarnessStore(tmpData);
    try {
      const ws = store.createWorkspace({ name: 'RecoverWs', rootPath: tmpWs });
      const task = store.createTask(ws.id, 'Gemini Ask Recovery');

      let calls = 0;
      let resumedSid: string | undefined;
      let receivedRecoveryPrompt = '';
      const fakeGemini: WorkerAdapter = {
        id: 'gemini-local',
        checkHealth: async () => ({ provider: 'gemini-local', available: true, detail: 'ok' }),
        run: async (req, ctx) => {
          calls++;
          if (calls === 1) {
            const text = '方案已经整理完毕。\n\n请直接在下方弹出的交互选择卡中拍板推进细节：';
            ctx.emit({ type: 'text.delta', runId: req.runId, delta: text, ts: Date.now() });
            return { sessionId: 'agy-sess-recover-1', finalText: text, exitCode: 0 };
          }
          resumedSid = ctx.previousSessionId;
          receivedRecoveryPrompt = ctx.renderedPrompt;
          const answer = await ctx.askUserQuestion!({
            runId: req.runId,
            provider: 'gemini-local',
            title: '拍板细节',
            questions: [{ question: '先做哪一项？', options: ['(推荐) A', 'B'] }],
          });
          const reply = `已收到选择：${answer.answers[0]?.selectedOptions[0]}`;
          ctx.emit({ type: 'text.delta', runId: req.runId, delta: reply, ts: Date.now() });
          return { sessionId: 'agy-sess-recover-1', finalText: reply, exitCode: 0 };
        },
      };

      const orch = new HarnessOrchestrator(store, [fakeGemini]);
      let questionFired = 0;
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((r) => {
        resolveDone = r;
      });
      orch.on('event', (ev: NormalizedEvent) => {
        if (ev.type === 'question.required') {
          questionFired++;
          orch.questions.resolve(ev.request.questionId, {
            cancelled: false,
            answers: [
              {
                questionIndex: 0,
                question: ev.request.questions[0].question,
                selectedOptions: ['(推荐) A'],
              },
            ],
          });
        } else if (ev.type === 'run.completed' || ev.type === 'run.error') {
          resolveDone();
        }
      });

      const run = await orch.startRun({
        workspaceId: ws.id,
        taskId: task.id,
        provider: 'gemini-local',
        permission: 'full-auto',
        sessionStrategy: 'fresh',
        userMessage: '帮我设计新架构并让我拍板',
      });
      await donePromise;

      expect(calls).toBe(2);
      expect(resumedSid).toBe('agy-sess-recover-1');
      expect(receivedRecoveryPrompt).toContain('ask_question');
      expect(questionFired).toBe(1);
      const savedRun = store.getRun(run.id);
      expect(savedRun?.finalText).toContain('已收到选择：(推荐) A');
    } finally {
      store.close();
      fs.rmSync(tmpData, { recursive: true, force: true });
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });
});
