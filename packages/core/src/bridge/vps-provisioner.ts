import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type {
  VpsExistingClaudeUser,
  VpsInspectionResult,
  VpsProfile,
  VpsProvisionOptions,
  VpsProvisionProgress,
  VpsProvisionStep,
} from '@theteam/shared';
import { buildSshBaseArgs, buildSshEnv, shellQuote } from './ssh-relay.js';
import { killProcessTree } from '../process-utils.js';

const SUPPORTED_OS_IDS = new Set(['ubuntu', 'debian']);
const USERNAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

/**
 * Pure-memory read-only shell script that inspects a Linux VPS in one SSH round-trip
 * and outputs a single JSON object (never mutates any file on disk).
 */
export function buildVpsInspectionScript(preferredRunAsUser?: string): string {
  const pref = preferredRunAsUser && USERNAME_RE.test(preferredRunAsUser) ? preferredRunAsUser : '';
  return [
    'set +e',
    `PREF_USER=${shellQuote(pref)}`,
    'python3 - <<\'PYEOF\' 2>/dev/null || sh -c \'echo "{\\"no_python\\":true}"\'',
    'import glob, json, os, pwd, shutil, subprocess',
    '',
    'def run(cmd, timeout=8):',
    '    try:',
    '        p = subprocess.run(cmd, shell=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=timeout)',
    '        return p.returncode, (p.stdout or "").strip()',
    '    except Exception as e:',
    '        return 1, str(e)',
    '',
    'os_info = {}',
    'if os.path.exists("/etc/os-release"):',
    '    for line in open("/etc/os-release", "r", encoding="utf-8", errors="ignore"):',
    '        line = line.strip()',
    '        if "=" in line and not line.startswith("#"):',
    '            k, v = line.split("=", 1)',
    '            os_info[k] = v.strip().strip(\'"\')',
    '',
    '_, arch = run("uname -m")',
    'uid = os.geteuid()',
    'try:',
    '    ssh_user = pwd.getpwuid(uid).pw_name',
    'except Exception:',
    '    ssh_user = os.environ.get("USER", "root")',
    '',
    'mem_mb = 0',
    'swap_mb = 0',
    '_, free_out = run("free -m")',
    'for line in free_out.splitlines():',
    '    parts = line.split()',
    '    if len(parts) >= 2 and parts[0].lower().startswith("mem:"):',
    '        try: mem_mb = int(parts[1])',
    '        except Exception: pass',
    '    elif len(parts) >= 2 and parts[0].lower().startswith("swap:"):',
    '        try: swap_mb = int(parts[1])',
    '        except Exception: pass',
    '',
    'fwd_ok = True',
    'fwd_detail = "AllowTcpForwarding yes (默认允许)"',
    'rc_sshd, sshd_out = run("sshd -T 2>/dev/null | grep -i ^allowtcpforwarding")',
    'if rc_sshd == 0 and sshd_out:',
    '    low = sshd_out.lower()',
    '    if " no" in low or low.endswith("no"):',
    '        fwd_ok = False',
    '        fwd_detail = sshd_out',
    '    else:',
    '        fwd_detail = sshd_out',
    'else:',
    '    _, cfg_out = run("grep -hEi \'^\\s*AllowTcpForwarding\\s+\' /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null | tail -n 1")',
    '    if cfg_out:',
    '        if cfg_out.strip().lower().endswith("no"):',
    '            fwd_ok = False',
    '        fwd_detail = cfg_out.strip()',
    '',
    'def find_claude_for_home(home_dir):',
    '    cands = [',
    '        os.path.join(home_dir, ".local/bin/claude"),',
    '        os.path.join(home_dir, ".claude/local/claude"),',
    '        os.path.join(home_dir, ".npm-global/bin/claude"),',
    '    ]',
    '    cands.extend(sorted(glob.glob(os.path.join(home_dir, ".nvm/versions/node/*/bin/claude")), reverse=True))',
    '    cands.extend(["/usr/local/bin/claude", "/usr/bin/claude"])',
    '    for c in cands:',
    '        if os.path.isfile(c) and os.access(c, os.X_OK):',
    '            return c',
    '    return None',
    '',
    'def has_claude_login(home_dir):',
    '    cred = os.path.join(home_dir, ".claude", ".credentials.json")',
    '    if os.path.isfile(cred):',
    '        try:',
    '            data = json.load(open(cred, "r", encoding="utf-8", errors="ignore"))',
    '            if isinstance(data, dict) and (data.get("claudeAiOauth") or data.get("oauthToken") or len(data) > 0):',
    '                return True',
    '        except Exception:',
    '            pass',
    '    cj = os.path.join(home_dir, ".claude.json")',
    '    if os.path.isfile(cj):',
    '        try:',
    '            data = json.load(open(cj, "r", encoding="utf-8", errors="ignore"))',
    '            if isinstance(data, dict) and data.get("oauthAccount"):',
    '                return True',
    '        except Exception:',
    '            pass',
    '    return False',
    '',
    'def find_browser(extra_homes):',
    '    for name in ("google-chrome-stable", "google-chrome", "chromium", "chromium-browser"):',
    '        p = shutil.which(name)',
    '        if p and os.path.isfile(p):',
    '            # Skip Ubuntu Snap stub wrappers that fail in headless VPS sessions',
    '            if p.startswith("/snap/"):',
    '                continue',
    '            try:',
    '                if os.path.getsize(p) < 4096:',
    '                    head = open(p, "rb").read(1024)',
    '                    if b"snap" in head:',
    '                        continue',
    '            except Exception:',
    '                pass',
    '            return p',
    '    for h in extra_homes:',
    '        for pat in (',
    '            os.path.join(h, ".cache/ms-playwright/chromium-*/chrome-linux*/chrome"),',
    '            os.path.join(h, ".cache/ms-playwright/chromium-*/chrome-linux/chrome"),',
    '        ):',
    '            hits = sorted(glob.glob(pat), reverse=True)',
    '            for hit in hits:',
    '                if os.path.isfile(hit) and os.access(hit, os.X_OK):',
    '                    return hit',
    '    return None',
    '',
    'pref_user = os.environ.get("PREF_USER", "")',
    'cand_names = []',
    'for u in [pref_user, "claudeweb", "theteam", ssh_user]:',
    '    if u and u != "root" and u not in cand_names:',
    '        cand_names.append(u)',
    'for ent in pwd.getpwall():',
    '    if ent.pw_uid >= 1000 and ent.pw_uid < 60000 and ent.pw_dir.startswith("/home/") and ent.pw_name not in cand_names:',
    '        cand_names.append(ent.pw_name)',
    '',
    'existing_users = []',
    'home_dirs = []',
    'user_exists_map = {}',
    'for uname in cand_names:',
    '    try:',
    '        ent = pwd.getpwnam(uname)',
    '        user_exists_map[uname] = True',
    '        home_dirs.append(ent.pw_dir)',
    '        cbin = find_claude_for_home(ent.pw_dir)',
    '        logged = has_claude_login(ent.pw_dir)',
    '        if cbin or logged:',
    '            ver = None',
    '            if cbin:',
    '                rc_v, v_out = run(f"{cbin} --version", timeout=6)',
    '                if rc_v == 0 and v_out:',
    '                    ver = v_out.splitlines()[0].strip()',
    '            existing_users.append({"username": uname, "claudeBin": cbin or "", "claudeVersion": ver, "loggedIn": logged})',
    '    except KeyError:',
    '        user_exists_map[uname] = False',
    '',
    'vnc_path = shutil.which("Xtigervnc") or ("/usr/bin/Xtigervnc" if os.path.isfile("/usr/bin/Xtigervnc") else None)',
    'openbox_path = shutil.which("openbox") or ("/usr/bin/openbox" if os.path.isfile("/usr/bin/openbox") else None)',
    'xclip_path = shutil.which("xclip") or ("/usr/bin/xclip" if os.path.isfile("/usr/bin/xclip") else None)',
    'browser_path = find_browser(home_dirs)',
    'rc_fc, fc_out = run("fc-list :lang=zh 2>/dev/null | head -n 1")',
    'has_cjk = bool(rc_fc == 0 and fc_out.strip())',
    '',
    'print(json.dumps({',
    '    "osName": os_info.get("PRETTY_NAME") or os_info.get("NAME") or "Linux",',
    '    "osId": (os_info.get("ID") or "").lower(),',
    '    "osVersion": os_info.get("VERSION_ID") or "",',
    '    "arch": arch,',
    '    "sshUser": ssh_user,',
    '    "isRoot": uid == 0,',
    '    "memTotalMb": mem_mb,',
    '    "swapTotalMb": swap_mb,',
    '    "python3Path": shutil.which("python3") or "/usr/bin/python3",',
    '    "allowTcpForwardingOk": fwd_ok,',
    '    "allowTcpForwardingDetail": fwd_detail,',
    '    "existingClaudeUsers": existing_users,',
    '    "userExistsMap": user_exists_map,',
    '    "vncPath": vnc_path,',
    '    "openboxPath": openbox_path,',
    '    "xclipPath": xclip_path,',
    '    "browserPath": browser_path,',
    '    "hasCjkFont": has_cjk,',
    '}))',
    'PYEOF',
  ].join('\n');
}

function runSshScript(params: {
  profile: VpsProfile;
  password?: string | null;
  script: string;
  timeoutMs?: number;
  onLine?: (line: string) => void;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const sshArgs = buildSshBaseArgs(params.profile);
  const sshEnv = buildSshEnv(params.profile, params.password);
  const timeoutMs = params.timeoutMs ?? 25_000;

  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [...sshArgs, 'sh -s'], {
      env: sshEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let lineBuf = '';

    const timer = setTimeout(() => {
      killProcessTree(child);
      reject(new Error(`SSH 执行超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    const flushLines = (chunkStr: string) => {
      if (!params.onLine) return;
      lineBuf += chunkStr;
      let idx: number;
      while ((idx = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, idx).replace(/\r$/, '');
        lineBuf = lineBuf.slice(idx + 1);
        if (line.trim()) params.onLine(line);
      }
    };

    child.stdout?.on('data', (d: Buffer) => {
      const s = d.toString('utf8');
      stdout += s;
      flushLines(s);
    });
    child.stderr?.on('data', (d: Buffer) => {
      const s = d.toString('utf8');
      stderr += s;
      flushLines(s);
    });

    if (child.stdin) {
      child.stdin.write(params.script.endsWith('\n') ? params.script : `${params.script}\n`, 'utf8');
      child.stdin.end();
    }

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (params.onLine && lineBuf.trim()) {
        params.onLine(lineBuf.trim());
      }
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Pure parser for the JSON emitted by `buildVpsInspectionScript` (exported for unit testing).
 */
export function parseVpsInspectionPayload(
  raw: Record<string, unknown>,
  preferredRunAsUser?: string,
): VpsInspectionResult {
  if (raw.no_python === true) {
    const fallbackUser = preferredRunAsUser?.trim() || 'theteam';
    return {
      ok: true,
      osName: 'Linux (缺少 python3)',
      osId: 'debian',
      osVersion: '',
      arch: 'x86_64',
      supported: true,
      sshUser: 'root',
      isRoot: true,
      memTotalMb: 0,
      swapTotalMb: 0,
      recommendedRunAsUser: fallbackUser,
      existingClaudeUsers: [],
      checks: {
        runAsUserExists: false,
        python3: { ok: false },
        allowTcpForwarding: { ok: true, detail: '待安装 python3 后复检' },
        swap: { ok: false, totalMb: 0, needed: true },
        claudeCli: { ok: false, loggedIn: false, runAsUser: fallbackUser },
        browser: {
          ok: false,
          hasCjkFont: false,
          missingItems: ['Xtigervnc', 'openbox', 'Chromium/Chrome', 'xclip', '中文字体'],
        },
      },
    };
  }

  const osId = String(raw.osId ?? '').toLowerCase();
  const osName = String(raw.osName ?? 'Linux');
  const osVersion = String(raw.osVersion ?? '');
  const arch = String(raw.arch ?? '');
  const sshUser = String(raw.sshUser ?? 'root');
  const isRoot = Boolean(raw.isRoot);
  const memTotalMb = Number(raw.memTotalMb ?? 0) || 0;
  const swapTotalMb = Number(raw.swapTotalMb ?? 0) || 0;
  const supported = SUPPORTED_OS_IDS.has(osId) && (arch === 'x86_64' || arch === 'aarch64' || arch === 'arm64');

  const existingClaudeUsers: VpsExistingClaudeUser[] = Array.isArray(raw.existingClaudeUsers)
    ? (raw.existingClaudeUsers as Array<Record<string, unknown>>).map((u) => ({
        username: String(u.username ?? ''),
        claudeBin: String(u.claudeBin ?? ''),
        claudeVersion: typeof u.claudeVersion === 'string' && u.claudeVersion ? u.claudeVersion : undefined,
        loggedIn: Boolean(u.loggedIn),
      }))
    : [];

  const userExistsMap = (raw.userExistsMap ?? {}) as Record<string, boolean>;

  // Priority for recommendedRunAsUser:
  // 1) Configured preferredRunAsUser if it already has Claude or logged-in credentials
  // 2) Any existing user that already has BOTH claude CLI and login credentials (e.g. claudeweb)
  // 3) Any existing user that already has claude CLI
  // 4) Non-root sshUser or preferredRunAsUser or default 'theteam'
  const pref = preferredRunAsUser?.trim();
  const prefEntry = pref ? existingClaudeUsers.find((u) => u.username === pref) : undefined;
  const loggedInEntry = existingClaudeUsers.find((u) => u.claudeBin && u.loggedIn);
  const anyClaudeEntry = existingClaudeUsers.find((u) => u.claudeBin);

  const recommendedRunAsUser =
    (prefEntry?.claudeBin ? prefEntry.username : undefined) ??
    loggedInEntry?.username ??
    anyClaudeEntry?.username ??
    (pref && pref !== 'root' ? pref : undefined) ??
    (!isRoot && sshUser && sshUser !== 'root' ? sshUser : 'theteam');

  const targetClaude = existingClaudeUsers.find((u) => u.username === recommendedRunAsUser);
  const runAsUserExists = Boolean(userExistsMap[recommendedRunAsUser] || (!isRoot && sshUser === recommendedRunAsUser));

  const vncPath = typeof raw.vncPath === 'string' && raw.vncPath ? raw.vncPath : undefined;
  const openboxPath = typeof raw.openboxPath === 'string' && raw.openboxPath ? raw.openboxPath : undefined;
  const browserPath = typeof raw.browserPath === 'string' && raw.browserPath ? raw.browserPath : undefined;
  const xclipPath = typeof raw.xclipPath === 'string' && raw.xclipPath ? raw.xclipPath : undefined;
  const hasCjkFont = Boolean(raw.hasCjkFont);

  const missingItems: string[] = [];
  if (!vncPath) missingItems.push('Xtigervnc');
  if (!openboxPath) missingItems.push('openbox');
  if (!browserPath) missingItems.push('Chromium/Chrome');
  if (!xclipPath) missingItems.push('xclip');
  if (!hasCjkFont) missingItems.push('中文字体');

  const swapNeeded = memTotalMb > 0 && memTotalMb <= 4096 && swapTotalMb < 512;

  return {
    ok: true,
    osName,
    osId,
    osVersion,
    arch,
    supported,
    sshUser,
    isRoot,
    memTotalMb,
    swapTotalMb,
    recommendedRunAsUser,
    existingClaudeUsers,
    checks: {
      runAsUserExists,
      python3: {
        ok: Boolean(raw.python3Path),
        path: typeof raw.python3Path === 'string' ? raw.python3Path : undefined,
      },
      allowTcpForwarding: {
        ok: raw.allowTcpForwardingOk !== false,
        detail: String(raw.allowTcpForwardingDetail ?? 'AllowTcpForwarding yes'),
      },
      swap: {
        ok: !swapNeeded,
        totalMb: swapTotalMb,
        needed: swapNeeded,
      },
      claudeCli: {
        ok: Boolean(targetClaude?.claudeBin),
        path: targetClaude?.claudeBin || undefined,
        version: targetClaude?.claudeVersion,
        loggedIn: Boolean(targetClaude?.loggedIn),
        runAsUser: recommendedRunAsUser,
      },
      browser: {
        ok: missingItems.length === 0,
        vncPath,
        openboxPath,
        browserPath,
        xclipPath,
        hasCjkFont,
        missingItems,
      },
    },
  };
}

export async function inspectVps(
  profile: VpsProfile,
  password?: string | null,
): Promise<VpsInspectionResult> {
  const script = buildVpsInspectionScript(profile.runAsUser);
  const res = await runSshScript({ profile, password, script, timeoutMs: 25_000 });
  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return parseVpsInspectionPayload(parsed, profile.runAsUser);
      } catch {
        // continue scanning
      }
    }
  }
  const errDetail = (res.stderr || res.stdout || `SSH exit ${res.exitCode}`).trim().slice(0, 400);
  throw new Error(`VPS 体检失败：${errDetail}`);
}

const provisionJobs = new Map<string, VpsProvisionProgress>();

export function getVpsProvisionProgress(jobId: string): VpsProvisionProgress | null {
  return provisionJobs.get(jobId) ?? null;
}

export function getLatestVpsProvisionForProfile(vpsProfileId: string): VpsProvisionProgress | null {
  let latest: VpsProvisionProgress | null = null;
  for (const job of provisionJobs.values()) {
    if (job.vpsProfileId === vpsProfileId) {
      if (!latest || job.startedAt > latest.startedAt) latest = job;
    }
  }
  return latest;
}

function appendLog(job: VpsProvisionProgress, line: string): void {
  const clean = line.trim();
  if (!clean) return;
  job.logs.push(clean);
  if (job.logs.length > 240) {
    job.logs.splice(0, job.logs.length - 240);
  }
}

function setStep(
  job: VpsProvisionProgress,
  id: string,
  status: VpsProvisionStep['status'],
  detail?: string,
): void {
  const step = job.steps.find((s) => s.id === id);
  if (step) {
    step.status = status;
    if (detail !== undefined) step.detail = detail;
  }
  if (status === 'running' && step) {
    job.currentStep = step.label;
  }
}

/**
 * Starts an idempotent, background VPS provisioning job:
 * 1) Inspects first so existing Claude CLI, users, swap, and browser packages are never duplicated.
 * 2) Installs only missing base/browser components cleanly on Ubuntu/Debian.
 */
export function startVpsProvisionJob(params: {
  profile: VpsProfile;
  password?: string | null;
  options: VpsProvisionOptions;
  onAdoptRunAsUser?: (runAsUser: string) => void;
}): VpsProvisionProgress {
  const { profile, password, options, onAdoptRunAsUser } = params;
  const installBase = options.installBase !== false;
  const installBrowser = Boolean(options.installBrowser);
  const jobId = randomUUID();

  const steps: VpsProvisionStep[] = [
    { id: 'inspect', label: '体检 VPS 环境（只读扫描）', status: 'pending' },
  ];
  if (installBase) {
    steps.push(
      { id: 'user', label: '准备独立运行用户', status: 'pending' },
      { id: 'swap', label: '检查并保护 Swap 内存', status: 'pending' },
      { id: 'sshd', label: '检查 SSH 反向隧道转发', status: 'pending' },
      { id: 'python3', label: '检查 Python3 与基础依赖', status: 'pending' },
      { id: 'claude', label: '安装官方 Claude Code CLI', status: 'pending' },
    );
  }
  if (installBrowser) {
    steps.push({ id: 'browser', label: '安装内置 VPS 浏览器组件', status: 'pending' });
  }

  const job: VpsProvisionProgress = {
    jobId,
    vpsProfileId: profile.id,
    status: 'running',
    currentStep: '正在连接 VPS 进行体检...',
    steps,
    logs: [],
    startedAt: new Date().toISOString(),
  };
  provisionJobs.set(jobId, job);

  void (async () => {
    try {
      setStep(job, 'inspect', 'running');
      appendLog(job, `开始体检 ${profile.username}@${profile.host}:${profile.port}...`);
      const inspection = await inspectVps(profile, password);
      const requestedUser = options.runAsUser?.trim();
      const targetUser =
        requestedUser && USERNAME_RE.test(requestedUser) && requestedUser !== 'root'
          ? requestedUser
          : inspection.recommendedRunAsUser;
      job.recommendedRunAsUser = targetUser;
      setStep(
        job,
        'inspect',
        'done',
        `${inspection.osName} (${inspection.arch}) · 目标用户: ${targetUser}`,
      );
      appendLog(
        job,
        `系统: ${inspection.osName} (${inspection.arch}), 内存: ${inspection.memTotalMb}MB, Swap: ${inspection.swapTotalMb}MB`,
      );

      if (!inspection.supported) {
        throw new Error(
          `当前系统为 ${inspection.osName} (${inspection.arch})，自动初始化目前仅支持 Ubuntu / Debian (x86_64 / arm64)。请手动安装官方 Claude CLI 后直接连接。`,
        );
      }

      const needsRootApt =
        (installBase &&
          (!inspection.checks.runAsUserExists ||
            inspection.checks.swap.needed ||
            !inspection.checks.allowTcpForwarding.ok ||
            !inspection.checks.python3.ok)) ||
        (installBrowser && !inspection.checks.browser.ok);

      if (needsRootApt && !inspection.isRoot) {
        throw new Error(
          `检测到需要安装系统级组件，但当前 SSH 用户为 ${inspection.sshUser}（非 root）。请使用 root 账户执行一键初始化，初始化完成后可切回普通用户。`,
        );
      }

      const runStepCmd = async (stepId: string, script: string, timeoutMs = 180_000) => {
        const res = await runSshScript({
          profile,
          password,
          script,
          timeoutMs,
          onLine: (line) => appendLog(job, `[${stepId}] ${line}`),
        });
        if (res.exitCode !== 0) {
          const tail = (res.stderr || res.stdout).trim().split(/\r?\n/).slice(-6).join('\n');
          throw new Error(`步骤「${stepId}」执行失败 (exit=${res.exitCode})：${tail}`);
        }
      };

      if (installBase) {
        // 1. User
        const targetAlreadyHasClaude = inspection.existingClaudeUsers.find((u) => u.username === targetUser);
        const userExists =
          inspection.checks.runAsUserExists && targetUser === inspection.recommendedRunAsUser;
        if (userExists || targetAlreadyHasClaude) {
          setStep(job, 'user', 'skipped', `复用已有用户 ${targetUser}`);
        } else {
          setStep(job, 'user', 'running', `创建普通用户 ${targetUser}`);
          await runStepCmd(
            'user',
            `set -e\nif id -u ${shellQuote(targetUser)} >/dev/null 2>&1; then echo "user exists"; else useradd -m -s /bin/bash ${shellQuote(targetUser)}; fi`,
            30_000,
          );
          setStep(job, 'user', 'done', `已就绪：${targetUser}`);
        }
        if (onAdoptRunAsUser && targetUser && targetUser !== profile.runAsUser) {
          onAdoptRunAsUser(targetUser);
        }

        // 2. Swap
        if (!inspection.checks.swap.needed) {
          setStep(job, 'swap', 'skipped', `当前内存 ${inspection.memTotalMb}MB / Swap ${inspection.swapTotalMb}MB`);
        } else {
          setStep(job, 'swap', 'running', '创建 2GB Swap 防止小内存 OOM');
          await runStepCmd(
            'swap',
            [
              'set -e',
              'if [ ! -f /swapfile ]; then',
              '  (fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none)',
              '  chmod 600 /swapfile',
              '  mkswap /swapfile',
              '  swapon /swapfile',
              '  grep -q "/swapfile" /etc/fstab || echo "/swapfile none swap sw 0 0" >> /etc/fstab',
              'fi',
            ].join('\n'),
            90_000,
          );
          setStep(job, 'swap', 'done', '已启用 2GB Swap');
        }

        // 3. sshd AllowTcpForwarding
        if (inspection.checks.allowTcpForwarding.ok) {
          setStep(job, 'sshd', 'skipped', inspection.checks.allowTcpForwarding.detail);
        } else {
          setStep(job, 'sshd', 'running', '开启 AllowTcpForwarding yes');
          await runStepCmd(
            'sshd',
            [
              'set -e',
              'mkdir -p /etc/ssh/sshd_config.d',
              'printf "AllowTcpForwarding yes\\n" > /etc/ssh/sshd_config.d/99-theteam.conf',
              'sshd -t',
              '(systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || service ssh reload 2>/dev/null || true)',
            ].join('\n'),
            30_000,
          );
          setStep(job, 'sshd', 'done', '已启用 AllowTcpForwarding yes');
        }

        // 4. python3 & curl
        if (inspection.checks.python3.ok) {
          setStep(job, 'python3', 'skipped', inspection.checks.python3.path || 'python3 已就绪');
        } else {
          setStep(job, 'python3', 'running', '安装 python3、curl、ca-certificates');
          await runStepCmd(
            'python3',
            'set -e\nexport DEBIAN_FRONTEND=noninteractive\napt-get update -qq\napt-get install -y -qq python3 ca-certificates curl',
            180_000,
          );
          setStep(job, 'python3', 'done', 'python3 已安装');
        }

        // 5. Official Claude CLI (never duplicate if already present for targetUser!)
        if (targetAlreadyHasClaude?.claudeBin) {
          setStep(
            job,
            'claude',
            'skipped',
            `已有 ${targetAlreadyHasClaude.claudeVersion || targetAlreadyHasClaude.claudeBin}${targetAlreadyHasClaude.loggedIn ? '（已登录）' : ''}`,
          );
        } else {
          setStep(job, 'claude', 'running', `为 ${targetUser} 安装官方 Claude Code CLI`);
          const installClaudeInner = [
            'set -e',
            'export PATH="$HOME/.local/bin:$HOME/.claude/local:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
            'if command -v claude >/dev/null 2>&1; then',
            '  echo "Claude CLI already installed: $(claude --version)"',
            '  exit 0',
            'fi',
            'curl -fsSL https://claude.ai/install.sh | bash',
            'export PATH="$HOME/.local/bin:$HOME/.claude/local:/usr/local/bin:/usr/bin:/bin:$PATH"',
            'claude --version',
          ].join('\n');
          const claudeCmd = inspection.isRoot
            ? [
                'set -e',
                'command -v curl >/dev/null 2>&1 || (export DEBIAN_FRONTEND=noninteractive && apt-get update -qq && apt-get install -y -qq curl ca-certificates)',
                `MH_HOME=$(getent passwd ${shellQuote(targetUser)} | cut -d: -f6)`,
                `runuser -u ${shellQuote(targetUser)} -- env -i HOME="$MH_HOME" USER=${shellQuote(targetUser)} PATH="$MH_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8 bash -c ${shellQuote(installClaudeInner)}`,
              ].join('\n')
            : installClaudeInner;
          await runStepCmd('claude', claudeCmd, 240_000);
          setStep(job, 'claude', 'done', '官方 Claude Code CLI 安装完成');
        }
      }

      if (installBrowser) {
        if (inspection.checks.browser.ok) {
          setStep(job, 'browser', 'skipped', '浏览器与 VNC 组件均已就绪');
        } else {
          setStep(
            job,
            'browser',
            'running',
            `按需补齐：${inspection.checks.browser.missingItems.join('、')}`,
          );
          const aptPkgs: string[] = ['xauth'];
          if (!inspection.checks.browser.vncPath) aptPkgs.push('tigervnc-standalone-server');
          if (!inspection.checks.browser.openboxPath) aptPkgs.push('openbox');
          if (!inspection.checks.browser.xclipPath) aptPkgs.push('xclip');
          if (!inspection.checks.browser.hasCjkFont) aptPkgs.push('fonts-noto-cjk');

          const needBrowserInstall = !inspection.checks.browser.browserPath;
          const isUbuntu = inspection.osId === 'ubuntu';
          const isX64 = inspection.arch === 'x86_64';

          const lines = [
            'set -e',
            'export DEBIAN_FRONTEND=noninteractive',
            'apt-get update -qq',
          ];
          if (aptPkgs.length > 0) {
            lines.push(`apt-get install -y -qq ${aptPkgs.join(' ')}`);
          }
          if (needBrowserInstall) {
            if (isUbuntu && isX64) {
              // Avoid Ubuntu's broken Snap chromium-browser wrapper by installing official Google Chrome .deb
              lines.push(
                'apt-get install -y -qq curl ca-certificates gnupg',
                'TMP_DEB=$(mktemp /tmp/google-chrome-XXXXXX.deb)',
                'curl -fsSL -o "$TMP_DEB" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb',
                'apt-get install -y -qq "$TMP_DEB" || (apt-get -f install -y -qq && apt-get install -y -qq "$TMP_DEB")',
                'rm -f "$TMP_DEB"',
              );
            } else if (!isUbuntu) {
              // Debian ships native non-snap chromium for both x86_64 and arm64
              lines.push('apt-get install -y -qq chromium');
            } else {
              // Ubuntu ARM64: install native chromium via apt or fallback with clear message
              lines.push(
                '(apt-get install -y -qq chromium 2>/dev/null || apt-get install -y -qq chromium-browser)',
              );
            }
          }
          await runStepCmd('browser', lines.join('\n'), 360_000);
          setStep(job, 'browser', 'done', '内置 VPS 浏览器组件安装完成');
        }
      }

      job.status = 'completed';
      job.currentStep = 'VPS 初始化已全部完成';
      job.finishedAt = new Date().toISOString();
      appendLog(job, '✅ 初始化全部完成！');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const running = job.steps.find((s) => s.status === 'running');
      if (running) {
        running.status = 'error';
        running.detail = msg;
      }
      job.status = 'error';
      job.error = msg;
      job.currentStep = '初始化中断';
      job.finishedAt = new Date().toISOString();
      appendLog(job, `❌ ${msg}`);
    }
  })();

  return job;
}
