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
  });
});
