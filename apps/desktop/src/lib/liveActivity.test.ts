import { describe, expect, it } from 'vitest';
import { describeToolAction } from './liveActivity';

describe('describeToolAction', () => {
  it('formats workspace file reads and edits cleanly even from truncated JSON summaries', () => {
    expect(
      describeToolAction({
        toolName: 'workspace_read',
        inputSummary: '{"path":"/workspace/src/nlos/reconstruct.py","startLine":1}',
      }),
    ).toBe('正在读取 …/nlos/reconstruct.py');

    expect(
      describeToolAction({
        toolName: 'workspace_write',
        inputSummary: '{"path":"config.yaml","content":"very long truncated...',
      }),
    ).toBe('正在写入 config.yaml');
  });

  it('formats shell commands, searches, and peer collaboration tools', () => {
    expect(
      describeToolAction({
        toolName: 'workspace_shell',
        inputSummary: '{"command":"python eval.py --fast"}',
      }),
    ).toBe('正在执行命令：python eval.py --fast');

    expect(
      describeToolAction({
        toolName: 'command_execution',
        inputSummary: 'git status --short',
      }),
    ).toBe('正在执行命令：git status --short');

    expect(
      describeToolAction({
        toolName: 'peer_dispatch',
        inputSummary: '{"peer":"codex-local","instruction":"run benchmark"}',
      }),
    ).toBe('正在派发任务给 Codex...');

    expect(
      describeToolAction({
        toolName: 'peer_dispatch_cancel',
        inputSummary: '{"runId":"r1","reason":"plan B"}',
      }),
    ).toBe('正在撤回已派发子任务...');

    expect(
      describeToolAction({
        toolName: 'invoke_subagent',
        inputSummary: '{"Role":"Codebase Researcher","Prompt":"scan modules"}',
      }),
    ).toBe('正在运行子代理：Codebase Researcher');

    expect(
      describeToolAction({
        toolName: 'spawn_agent',
        inputSummary: '{"prompt":"Audit solver stability"}',
      }),
    ).toBe('正在运行子代理：Audit solver stability');

    expect(
      describeToolAction({
        toolName: 'literature_search',
        inputSummary: '{"query":"hydrogen flame tomography"}',
      }),
    ).toBe('正在检索学术文献：hydrogen flame tomography');

    expect(
      describeToolAction({
        toolName: 'literature_fetch_oa',
        inputSummary: '{"doi":"10.1016/j.combustflame.2024.113001"}',
      }),
    ).toBe('正在拉取全文：10.1016/j.combustflame.2024.113001');

    expect(
      describeToolAction({
        toolName: 'context_search',
        inputSummary: '{"outputId":"ctx_a1b2c3d4","query":"火焰重建发散"}',
      }),
    ).toBe('正在检索归档日志：火焰重建发散');

    expect(
      describeToolAction({
        toolName: 'project_memory_search',
        inputSummary: '{"query":"黑体炉 1500K 标定"}',
      }),
    ).toBe('正在检索项目记忆：黑体炉 1500K 标定');
  });
});
