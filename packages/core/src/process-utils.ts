import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SpawnCliOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdinText?: string;
}

/**
 * Spawns a CLI process safely across Windows (.cmd shims) and POSIX.
 * Prompts should always be passed via stdinText to avoid shell quoting or length limits.
 */
export function spawnCli(options: SpawnCliOptions): ChildProcess {
  const isWin = process.platform === 'win32';
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    ...options.env,
  };

  let child: ChildProcess;
  if (isWin && !options.command.toLowerCase().endsWith('.exe')) {
    // Use cmd.exe /d /s /c for npm .cmd shims (codex.cmd, gemini.cmd)
    const cmdBin = options.command.toLowerCase().endsWith('.cmd')
      ? options.command
      : `${options.command}.cmd`;
    child = spawn('cmd.exe', ['/d', '/s', '/c', cmdBin, ...options.args], {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } else {
    child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }

  if (options.stdinText !== undefined && child.stdin) {
    child.stdin.write(options.stdinText, 'utf8');
    child.stdin.end();
  }

  return child;
}

export async function probeCliVersion(command: string, args: string[] = ['--version']): Promise<string | null> {
  const isWin = process.platform === 'win32';
  try {
    if (isWin && !command.toLowerCase().endsWith('.exe')) {
      const cmdBin = command.toLowerCase().endsWith('.cmd') ? command : `${command}.cmd`;
      const { stdout, stderr } = await execFileAsync('cmd.exe', ['/d', '/s', '/c', cmdBin, ...args], {
        timeout: 8000,
        windowsHide: true,
      });
      return (stdout || stderr).trim().split(/\r?\n/)[0] || null;
    }
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout: 8000,
      windowsHide: true,
    });
    return (stdout || stderr).trim().split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

export function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}
