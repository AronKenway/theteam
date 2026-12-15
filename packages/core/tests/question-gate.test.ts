import { describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@theteam/shared';
import { QuestionGate } from '../src/runtime/question-gate.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
});
