import { spawn } from 'node:child_process';
import { sharedCodexAppServer } from '../adapters/codex-app-server.js';
import {
  buildEnrichedCliEnv,
  clearPreferredCliCaches,
  killProcessTree,
  pickNewestCodexBinary,
  probeCliVersion,
  resolveCliBinary,
} from '../process-utils.js';

export type LocalCliInstallTarget = 'agy' | 'codex';

export interface LocalCliInstallResult {
  ok: boolean;
  target: LocalCliInstallTarget;
  beforeVersion?: string | null;
  afterVersion?: string | null;
  binaryPath?: string;
  message: string;
  logs: string;
}

function runHiddenInstall(
  command: string,
  args: string[],
  timeoutMs = 150_000,
): Promise<{ exitCode: number; output: string }> {
  const env = buildEnrichedCliEnv();
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    let settled = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, output: output.trim().slice(-8000) });
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      output += `\n[安装/更新超时 (${Math.round(timeoutMs / 1000)}s)]`;
      finish(124);
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => {
      output += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      output += d.toString('utf8');
    });
    child.on('error', (err) => {
      output += `\n${err.message}`;
      finish(1);
    });
    child.on('close', (code) => finish(code ?? 1));
  });
}

/**
 * Installs or updates local `agy` (Antigravity CLI) or `codex` (OpenAI Codex CLI)
 * silently in the background (windowsHide: true), refreshes binary version caches,
 * and returns a clean summary for immediate UI feedback with zero app restart required.
 */
export async function installOrUpdateLocalCli(
  target: LocalCliInstallTarget,
): Promise<LocalCliInstallResult> {
  const isWin = process.platform === 'win32';

  if (target === 'agy') {
    const beforeVersion = await probeCliVersion('agy', ['--version']);
    const run = isWin
      ? await runHiddenInstall('powershell.exe', [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          'irm https://antigravity.google/cli/install.ps1 | iex',
        ])
      : await runHiddenInstall('/bin/sh', [
          '-c',
          'curl -fsSL https://antigravity.google/cli/install.sh | sh',
        ]);

    clearPreferredCliCaches();
    const afterVersion = await probeCliVersion('agy', ['--version']);
    const binaryPath = resolveCliBinary('agy');
    const ok = run.exitCode === 0 && Boolean(afterVersion);
    return {
      ok,
      target,
      beforeVersion,
      afterVersion,
      binaryPath: afterVersion ? binaryPath : undefined,
      message: ok
        ? beforeVersion
          ? `Antigravity CLI (agy) 已更新：${beforeVersion} → ${afterVersion}`
          : `Antigravity CLI (agy) 安装成功（${afterVersion}），已自动识别！`
        : `安装/更新 agy CLI 未完成（exit=${run.exitCode}），请检查网络代理是否可访问 antigravity.google。`,
      logs: run.output,
    };
  }

  // target === 'codex'
  const beforeBest = await pickNewestCodexBinary(true);
  const beforeVersion = beforeBest?.version ?? (await probeCliVersion('codex', ['--version']));

  const run = isWin
    ? await runHiddenInstall('cmd.exe', ['/d', '/s', '/c', 'npm install -g @openai/codex@latest'])
    : await runHiddenInstall('npm', ['install', '-g', '@openai/codex@latest']);

  clearPreferredCliCaches();
  // Restart cached codex app-server so quota/runs immediately pick up the freshly upgraded binary!
  try {
    (sharedCodexAppServer as unknown as { close?: () => void }).close?.();
  } catch {
    // ignore
  }
  const afterBest = await pickNewestCodexBinary(true);
  const afterVersion = afterBest?.version ?? (await probeCliVersion('codex', ['--version']));
  const ok = run.exitCode === 0 && Boolean(afterVersion);

  return {
    ok,
    target,
    beforeVersion,
    afterVersion,
    binaryPath: afterBest?.path,
    message: ok
      ? beforeVersion && beforeVersion !== afterVersion
        ? `Codex CLI 已更新：${beforeVersion} → ${afterVersion}`
        : `Codex CLI 已是最新版本（${afterVersion}）！`
      : `更新 Codex CLI 失败（exit=${run.exitCode}），请确认本机已安装 npm 且网络可访问 npm registry。`,
    logs: run.output,
  };
}
