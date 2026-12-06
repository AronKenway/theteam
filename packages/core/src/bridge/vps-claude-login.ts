import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import type { VpsClaudeLoginState, VpsProfile } from '@theteam/shared';
import { buildSshBaseArgs, buildSshEnv, shellQuote } from './ssh-relay.js';
import { killProcessTree } from '../process-utils.js';

// Captures Claude / Anthropic OAuth URLs from ANSI-stripped PTY output or our BROWSER hook
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g;
const AUTH_URL_RE = /https:\/\/(?:claude\.ai|console\.anthropic\.com|platform\.claude\.com)\/[^\s"'<>]+/i;

export function extractClaudeAuthUrl(rawText: string): string | null {
  const clean = rawText.replace(ANSI_RE, '');
  const markerMatch = clean.match(/THETEAM_OAUTH_URL:(https:\/\/[^\s"'<>]+)/);
  if (markerMatch?.[1]) return markerMatch[1].replace(/[.,;)]+$/, '');
  const m = clean.match(AUTH_URL_RE);
  if (m?.[0]) return m[0].replace(/[.,;)]+$/, '');
  return null;
}

const REMOTE_PTY_LOGIN_PY = [
  'import os, pty, select, signal, subprocess, sys, tempfile',
  'claude_bin = sys.argv[1]',
  'helper_dir = tempfile.mkdtemp(prefix="theteam-oauth-")',
  'browser_sh = os.path.join(helper_dir, "print-url.sh")',
  'with open(browser_sh, "w") as f:',
  '    f.write("#!/bin/sh\\nprintf \'THETEAM_OAUTH_URL:%s\\n\' \\"$1\\"\\n")',
  'os.chmod(browser_sh, 0o700)',
  'env = os.environ.copy()',
  'env["BROWSER"] = browser_sh',
  'env["TERM"] = "xterm-256color"',
  'env["PATH"] = f"{os.path.expanduser(\'~\')}/.local/bin:{os.path.expanduser(\'~\')}/.claude/local:/usr/local/bin:/usr/bin:/bin:" + env.get("PATH", "")',
  'master_fd, slave_fd = pty.openpty()',
  'proc = subprocess.Popen([claude_bin, "auth", "login", "--claudeai"], stdin=slave_fd, stdout=slave_fd, stderr=slave_fd, env=env, close_fds=True)',
  'os.close(slave_fd)',
  'stdin_fd = sys.stdin.fileno()',
  'try:',
  '    while True:',
  '        rlist = [master_fd]',
  '        if stdin_fd is not None:',
  '            rlist.append(stdin_fd)',
  '        r, _, _ = select.select(rlist, [], [], 0.25)',
  '        if master_fd in r:',
  '            try:',
  '                data = os.read(master_fd, 4096)',
  '                if not data: break',
  '                sys.stdout.buffer.write(data)',
  '                sys.stdout.buffer.flush()',
  '            except OSError:',
  '                break',
  '        if stdin_fd is not None and stdin_fd in r:',
  '            try:',
  '                inp = os.read(stdin_fd, 4096)',
  '                if not inp:',
  '                    stdin_fd = None',
  '                else:',
  '                    os.write(master_fd, inp)',
  '            except OSError:',
  '                stdin_fd = None',
  '        if proc.poll() is not None:',
  '            # Drain remaining PTY bytes briefly',
  '            for _ in range(5):',
  '                r2, _, _ = select.select([master_fd], [], [], 0.05)',
  '                if master_fd not in r2: break',
  '                try:',
  '                    d2 = os.read(master_fd, 4096)',
  '                    if not d2: break',
  '                    sys.stdout.buffer.write(d2)',
  '                    sys.stdout.buffer.flush()',
  '                except OSError:',
  '                    break',
  '            break',
  'finally:',
  '    try: os.close(master_fd)',
  '    except Exception: pass',
  '    if proc.poll() is None:',
  '        try: proc.terminate()',
  '        except Exception: pass',
  '    try:',
  '        os.unlink(browser_sh)',
  '        os.rmdir(helper_dir)',
  '    except Exception: pass',
  'sys.exit(proc.returncode if proc.returncode is not None else 1)',
].join('\n');

function wrapRemoteRunAs(runAsUser: string | undefined, innerScript: string): string {
  if (runAsUser) {
    return (
      `if [ "$(id -u)" = 0 ]; then ` +
      `MH_HOME=$(getent passwd ${shellQuote(runAsUser)} | cut -d: -f6); ` +
      `exec runuser -u ${shellQuote(runAsUser)} -- env -i HOME="$MH_HOME" USER=${shellQuote(runAsUser)} PATH="$MH_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8 sh -c ${shellQuote(innerScript)}; ` +
      `else sh -c ${shellQuote(innerScript)}; fi`
    );
  }
  return `sh -c ${shellQuote(innerScript)}`;
}

interface ActiveLoginJob {
  state: VpsClaudeLoginState;
  child: ChildProcess;
  timer: NodeJS.Timeout;
}

export class VpsClaudeLoginManager {
  private readonly jobs = new Map<string, ActiveLoginJob>();

  getState(loginId: string): VpsClaudeLoginState | null {
    const job = this.jobs.get(loginId);
    return job ? { ...job.state, logs: [...job.state.logs] } : null;
  }

  startLogin(params: {
    profile: VpsProfile;
    password?: string | null;
    onAuthUrl?: (url: string) => void;
  }): VpsClaudeLoginState {
    const { profile, password, onAuthUrl } = params;
    const loginId = randomUUID();
    const runAsUser = profile.runAsUser?.trim() || (profile.username === 'root' ? 'theteam' : profile.username);
    const claudeBin = profile.claudeBinPath?.trim() || 'claude';

    const state: VpsClaudeLoginState = {
      loginId,
      vpsProfileId: profile.id,
      runAsUser,
      status: 'starting',
      message: '正在 VPS 上启动 Claude OAuth 登录流程...',
      logs: [],
      startedAt: new Date().toISOString(),
    };

    const inner = `exec python3 -I -B -u -c ${shellQuote(REMOTE_PTY_LOGIN_PY)} ${shellQuote(claudeBin)}`;
    const remoteCmd = wrapRemoteRunAs(profile.username === 'root' ? runAsUser : undefined, inner);
    const sshArgs = buildSshBaseArgs(profile);
    const sshEnv = buildSshEnv(profile, password);

    const child = spawn('ssh', [...sshArgs, remoteCmd], {
      env: sshEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (state.status === 'starting' || state.status === 'awaiting_browser') {
        state.status = 'error';
        state.message = '登录等待超时（10 分钟），请重新发起一键登录。';
        state.finishedAt = new Date().toISOString();
        killProcessTree(child);
      }
    }, 10 * 60_000);

    const job: ActiveLoginJob = { state, child, timer };
    this.jobs.set(loginId, job);

    let rolling = '';
    const handleChunk = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      rolling = (rolling + text).slice(-12000);
      const cleanLines = text
        .replace(ANSI_RE, '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of cleanLines) {
        state.logs.push(line);
        if (state.logs.length > 100) state.logs.shift();
      }

      if (!state.authUrl) {
        const foundUrl = extractClaudeAuthUrl(rolling);
        if (foundUrl) {
          state.authUrl = foundUrl;
          state.status = 'awaiting_browser';
          state.message = '已获取授权链接，正在内置 VPS 浏览器中打开（走 VPS 纯净 IP）...';
          onAuthUrl?.(foundUrl);
        }
      }

      if (/paste\s+code|enter\s+code|authorization\s+code/i.test(rolling)) {
        state.needsCodeInput = true;
      }
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);

    child.on('error', (err) => {
      clearTimeout(timer);
      if (state.status === 'starting' || state.status === 'awaiting_browser') {
        state.status = 'error';
        state.message = `启动登录失败：${err.message}`;
        state.finishedAt = new Date().toISOString();
      }
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (state.status === 'cancelled') return;
      if (code === 0) {
        state.status = 'completed';
        state.message = '✅ Claude 登录成功！凭证已安全保存在 VPS 上，现在可以关闭浏览器并开始对话。';
      } else if (state.status !== 'error') {
        const tail = state.logs.slice(-3).join(' | ');
        state.status = 'error';
        state.message = `登录流程退出 (code=${code ?? 1})${tail ? `：${tail}` : ''}`;
      }
      state.finishedAt = new Date().toISOString();
    });

    return { ...state, logs: [...state.logs] };
  }

  submitCode(loginId: string, code: string): boolean {
    const job = this.jobs.get(loginId);
    if (!job || !job.child.stdin?.writable) return false;
    try {
      job.child.stdin.write(`${code.trim()}\n`, 'utf8');
      job.state.message = '已提交授权码，等待 Claude CLI 验证完成...';
      return true;
    } catch {
      return false;
    }
  }

  cancelLogin(loginId: string): boolean {
    const job = this.jobs.get(loginId);
    if (!job) return false;
    clearTimeout(job.timer);
    job.state.status = 'cancelled';
    job.state.message = '已取消登录流程';
    job.state.finishedAt = new Date().toISOString();
    killProcessTree(job.child);
    return true;
  }

  closeAll(): void {
    for (const id of Array.from(this.jobs.keys())) {
      const job = this.jobs.get(id);
      if (job && (job.state.status === 'starting' || job.state.status === 'awaiting_browser')) {
        this.cancelLogin(id);
      }
    }
  }
}
