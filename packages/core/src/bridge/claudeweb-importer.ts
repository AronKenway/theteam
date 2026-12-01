import { spawn } from 'node:child_process';
import type { VpsClaudeSessionSummary, VpsProfile } from '@theteam/shared';
import { buildSshBaseArgs, buildSshEnv, shellQuote } from './ssh-relay.js';
import { killProcessTree } from '../process-utils.js';

export interface ParsedClaudeTurn {
  userMessage: string;
  assistantText: string;
  startedAt: string;
  finishedAt: string;
  model?: string;
}

export interface FetchedClaudeSessionPayload {
  sessionId: string;
  title: string;
  projectSlug: string;
  turns: ParsedClaudeTurn[];
  vpsClaudeMd?: string;
  vpsMemoryJson?: string;
}

const LIST_SESSIONS_PY = `
import datetime, glob, json, os, re, sys

cfg = json.loads(sys.stdin.read() or "{}")
run_as = (cfg.get("runAsUser") or "").strip()

roots = []
if run_as:
    roots.append(f"/home/{run_as}/.claude/projects")
home = os.path.expanduser("~")
roots.append(os.path.join(home, ".claude", "projects"))

seen = set()
files = []
for root in roots:
    if not os.path.isdir(root):
        continue
    for p in glob.glob(os.path.join(root, "*", "*.jsonl")):
        rp = os.path.realpath(p)
        if rp in seen:
            continue
        seen.add(rp)
        try:
            st = os.stat(rp)
            if st.st_size < 100:
                continue
            files.append((st.st_mtime, st.st_size, rp))
        except OSError:
            pass

files.sort(key=lambda x: x[0], reverse=True)
files = files[:50]

TAG_RE = re.compile(r"<(?:system-reminder|local-command-caveat|command-name|ide_[^>]+)>.*?</(?:system-reminder|local-command-caveat|command-name|ide_[^>]+)>", re.S)

def extract_user_text(msg):
    content = msg.get("content")
    if isinstance(content, str):
        txt = TAG_RE.sub("", content).strip()
        return txt
    if isinstance(content, list):
        parts = []
        has_tool_result = False
        for block in content:
            if isinstance(block, dict):
                bt = block.get("type")
                if bt == "tool_result":
                    has_tool_result = True
                elif bt == "text" and isinstance(block.get("text"), str):
                    parts.append(block["text"])
            elif isinstance(block, str):
                parts.append(block)
        if has_tool_result and not parts:
            return ""
        txt = TAG_RE.sub("", "\\n".join(parts)).strip()
        return txt
    return ""

results = []
for mtime, size, rp in files:
    session_id = os.path.splitext(os.path.basename(rp))[0]
    project_slug = os.path.basename(os.path.dirname(rp))
    ai_title = ""
    first_user = ""
    turn_count = 0
    try:
        with open(rp, "r", encoding="utf-8", errors="replace") as fp:
            for line in fp:
                if not line.strip():
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                t = obj.get("type")
                if t == "ai-title":
                    cand = obj.get("aiTitle") or obj.get("title") or obj.get("summary") or ""
                    if isinstance(cand, str) and cand.strip():
                        ai_title = cand.strip()
                elif t == "user" and not obj.get("isMeta"):
                    txt = extract_user_text(obj.get("message") or {})
                    if txt:
                        turn_count += 1
                        if not first_user:
                            first_user = txt.replace("\\n", " ").strip()[:120]
    except OSError:
        continue

    if turn_count == 0:
        continue
    title = ai_title or first_user[:48] or session_id[:12]
    updated_at = datetime.datetime.fromtimestamp(mtime, tz=datetime.timezone.utc).isoformat()
    results.append({
        "sessionId": session_id,
        "remotePath": rp,
        "projectSlug": project_slug,
        "title": title,
        "firstUserPreview": first_user,
        "turnCount": turn_count,
        "sizeBytes": size,
        "updatedAt": updated_at,
    })

print(json.dumps({"sessions": results}, ensure_ascii=False))
`;

const FETCH_SESSION_PY = `
import datetime, json, os, re, sys

cfg = json.loads(sys.stdin.read() or "{}")
rp = os.path.realpath(cfg.get("remotePath") or "")
run_as = (cfg.get("runAsUser") or "").strip()
include_mem = bool(cfg.get("includeVpsMemory"))

if not rp.endswith(".jsonl") or "/.claude/projects/" not in rp or not os.path.isfile(rp):
    raise SystemExit("Invalid or inaccessible Claude session path")

TAG_RE = re.compile(r"<(?:system-reminder|local-command-caveat|command-name|ide_[^>]+)>.*?</(?:system-reminder|local-command-caveat|command-name|ide_[^>]+)>", re.S)

def extract_user_text(msg):
    content = msg.get("content")
    if isinstance(content, str):
        return TAG_RE.sub("", content).strip()
    if isinstance(content, list):
        parts = []
        has_tool_result = False
        for block in content:
            if isinstance(block, dict):
                bt = block.get("type")
                if bt == "tool_result":
                    has_tool_result = True
                elif bt == "text" and isinstance(block.get("text"), str):
                    parts.append(block["text"])
            elif isinstance(block, str):
                parts.append(block)
        if has_tool_result and not parts:
            return ""
        return TAG_RE.sub("", "\\n".join(parts)).strip()
    return ""

def extract_assistant_text(msg):
    content = msg.get("content")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                t = block["text"].strip()
                if t:
                    parts.append(t)
        return "\\n\\n".join(parts).strip()
    return ""

session_id = os.path.splitext(os.path.basename(rp))[0]
project_slug = os.path.basename(os.path.dirname(rp))
ai_title = ""
turns = []
current = None
now_iso = datetime.datetime.now(tz=datetime.timezone.utc).isoformat()

with open(rp, "r", encoding="utf-8", errors="replace") as fp:
    for line in fp:
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        t = obj.get("type")
        ts = obj.get("timestamp") if isinstance(obj.get("timestamp"), str) else now_iso
        if t == "ai-title":
            cand = obj.get("aiTitle") or obj.get("title") or obj.get("summary") or ""
            if isinstance(cand, str) and cand.strip():
                ai_title = cand.strip()
        elif t == "user" and not obj.get("isMeta"):
            utxt = extract_user_text(obj.get("message") or {})
            if not utxt:
                continue
            if current is not None:
                turns.append({
                    "userMessage": current["userMessage"],
                    "assistantText": "\\n\\n".join(current["assistantParts"]).strip(),
                    "startedAt": current["startedAt"],
                    "finishedAt": current["finishedAt"],
                    "model": current["model"],
                })
            current = {
                "userMessage": utxt,
                "assistantParts": [],
                "startedAt": ts,
                "finishedAt": ts,
                "model": None,
            }
        elif t == "assistant" and current is not None:
            msg = obj.get("message") or {}
            if isinstance(msg.get("model"), str) and msg.get("model"):
                current["model"] = msg["model"]
            atxt = extract_assistant_text(msg)
            if atxt:
                if not current["assistantParts"] or current["assistantParts"][-1] != atxt:
                    current["assistantParts"].append(atxt)
                current["finishedAt"] = ts

if current is not None:
    turns.append({
        "userMessage": current["userMessage"],
        "assistantText": "\\n\\n".join(current["assistantParts"]).strip(),
        "startedAt": current["startedAt"],
        "finishedAt": current["finishedAt"],
        "model": current["model"],
    })

turns = [tr for tr in turns if tr["userMessage"].strip()]
title = ai_title or (turns[0]["userMessage"].replace("\\n", " ").strip()[:48] if turns else session_id[:12])

vps_claude_md = ""
vps_memory_json = ""
if include_mem:
    base_home = f"/home/{run_as}" if run_as else os.path.expanduser("~")
    md_path = os.path.join(base_home, ".claude", "CLAUDE.md")
    mem_path = os.path.join(base_home, ".claude-code-ui", "claude-memory.json")
    if os.path.isfile(md_path):
        try:
            with open(md_path, "r", encoding="utf-8", errors="replace") as f:
                vps_claude_md = f.read(60000).strip()
        except OSError:
            pass
    if os.path.isfile(mem_path):
        try:
            with open(mem_path, "r", encoding="utf-8", errors="replace") as f:
                vps_memory_json = f.read(60000).strip()
        except OSError:
            pass

print(json.dumps({
    "sessionId": session_id,
    "title": title,
    "projectSlug": project_slug,
    "turns": turns,
    "vpsClaudeMd": vps_claude_md,
    "vpsMemoryJson": vps_memory_json,
}, ensure_ascii=False))
`;

async function runReadOnlySshPython<T>(
  profile: VpsProfile,
  password: string | null,
  pythonScript: string,
  inputJson: Record<string, unknown>,
  timeoutMs = 25000,
): Promise<T> {
  const sshArgs = buildSshBaseArgs(profile);
  const sshEnv = buildSshEnv(profile, password);
  // Pass script via -c and payload via stdin so nothing is ever written to the VPS disk!
  const remoteCmd = `python3 -I -B -u -c ${shellQuote(pythonScript)}`;

  const { stdout, stderr, exitCode } = await new Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
  }>((resolve, reject) => {
    const child = spawn('ssh', [...sshArgs, remoteCmd], {
      env: sshEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    child.stdin?.write(JSON.stringify(inputJson), 'utf8');
    child.stdin?.end();

    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      killProcessTree(child);
      reject(new Error(`读取 VPS 会话超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      err += d.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout: out, stderr: err, exitCode: code ?? 1 });
    });
  });

  if (exitCode !== 0 || !stdout.trim()) {
    throw new Error(stderr.trim() || `SSH Python 读取失败 (exit ${exitCode})`);
  }

  return JSON.parse(stdout.trim()) as T;
}

export async function listVpsClaudeSessions(
  profile: VpsProfile,
  password: string | null,
): Promise<VpsClaudeSessionSummary[]> {
  const res = await runReadOnlySshPython<{ sessions: VpsClaudeSessionSummary[] }>(
    profile,
    password,
    LIST_SESSIONS_PY,
    { runAsUser: profile.runAsUser || '' },
    20000,
  );
  return res.sessions ?? [];
}

export async function fetchVpsClaudeSessionPayload(
  profile: VpsProfile,
  password: string | null,
  remotePath: string,
  includeVpsMemory: boolean,
): Promise<FetchedClaudeSessionPayload> {
  return await runReadOnlySshPython<FetchedClaudeSessionPayload>(
    profile,
    password,
    FETCH_SESSION_PY,
    {
      remotePath,
      runAsUser: profile.runAsUser || '',
      includeVpsMemory,
    },
    35000,
  );
}

/**
 * Formats cleaned conversation turns into a crisp Markdown document (used for both
 * Layer 1 frozen hot window `imported-recent.md` and Layer 3 lossless `imported-transcript.md`).
 */
export function formatTurnsMarkdown(
  title: string,
  turns: ParsedClaudeTurn[],
  headerNote: string,
  startIndex = 1,
): string {
  const lines: string[] = [`# ${title}`, '', `> ${headerNote}`, ''];
  turns.forEach((t, idx) => {
    const turnNo = startIndex + idx;
    lines.push(`## Turn ${turnNo} (${t.startedAt.slice(0, 16).replace('T', ' ')})`);
    lines.push('');
    lines.push('**User:**');
    lines.push(t.userMessage.trim());
    lines.push('');
    if (t.assistantText.trim()) {
      lines.push(`**Claude${t.model ? ` (${t.model})` : ''}:**`);
      lines.push(t.assistantText.trim());
      lines.push('');
    }
    lines.push('---');
    lines.push('');
  });
  return lines.join('\n').trim() + '\n';
}

export function formatVpsMemorySection(vpsClaudeMd?: string, vpsMemoryJson?: string): string {
  const sections: string[] = [];
  if (vpsClaudeMd?.trim()) {
    sections.push(`### 来自 VPS CLAUDE.md\n\n${vpsClaudeMd.trim()}`);
  }
  if (vpsMemoryJson?.trim()) {
    try {
      const parsed = JSON.parse(vpsMemoryJson) as unknown;
      const pretty =
        Array.isArray(parsed)
          ? parsed
              .map((item) =>
                typeof item === 'string'
                  ? `- ${item}`
                  : `- ${JSON.stringify(item)}`,
              )
              .join('\n')
          : JSON.stringify(parsed, null, 2);
      if (pretty && pretty !== '[]' && pretty !== '{}') {
        sections.push(`### 来自 ClaudeWeb 记忆库\n\n${pretty}`);
      }
    } catch {
      sections.push(`### 来自 ClaudeWeb 记忆库\n\n${vpsMemoryJson.trim()}`);
    }
  }
  return sections.join('\n\n').trim();
}
