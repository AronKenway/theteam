export interface ToolActionInput {
  toolName: string;
  inputSummary: string;
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

function compactPath(rawPath: string): string {
  const normalized = rawPath
    .replace(/\\/g, '/')
    .replace(/^\/workspace\/?/, '')
    .replace(/^\.\//, '')
    .trim();
  if (!normalized) return '';
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `…/${parts.slice(-2).join('/')}`;
}

function extractSummaryField(summary: string, keys: string[]): string | undefined {
  const raw = summary.trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      for (const k of keys) {
        const val = obj[k];
        if (typeof val === 'string' && val.trim()) return val.trim();
      }
    }
  } catch {
    // inputSummary may be truncated at 240 chars; fall back to JSON-field regex extraction
    for (const k of keys) {
      const re = new RegExp(`"${k}"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"`);
      const m = raw.match(re);
      if (m && m[1]?.trim()) {
        return m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
      }
    }
  }
  return undefined;
}

function formatPeerDisplay(raw?: string): string {
  if (!raw) return '其他模型';
  const low = raw.toLowerCase();
  if (low.includes('codex')) return 'Codex';
  if (low.includes('claude')) return 'Claude';
  if (low.includes('gemini') || low.includes('antigravity') || low.includes('agy')) return 'Gemini';
  return raw;
}

/**
 * Translates a live tool invocation into a concise, human-readable Chinese status line
 * (e.g. `正在读取 src/solver.py`, `正在执行命令：python eval.py`).
 */
export function describeToolAction(tool: ToolActionInput): string {
  const rawName = tool.toolName || '';
  const short = rawName.startsWith('mcp__myharness__')
    ? rawName.slice('mcp__myharness__'.length)
    : rawName.startsWith('mcp__')
      ? rawName.split('__').slice(2).join('__') || rawName
      : rawName;
  const low = short.toLowerCase();
  const sum = tool.inputSummary || '';

  const fileVal = extractSummaryField(sum, ['path', 'Path', 'TargetFile', 'file_path', 'AbsolutePath', 'file']);
  const cmdVal =
    extractSummaryField(sum, ['command', 'CommandLine', 'cmd']) ??
    (!sum.trim().startsWith('{') && !sum.trim().startsWith('[') ? sum.trim() : undefined);
  const queryVal = extractSummaryField(sum, ['query', 'Query', 'pattern', 'Pattern', 'search', 'keyword']);
  const dirVal = extractSummaryField(sum, ['path', 'DirectoryPath', 'SearchDirectory', 'dir', 'directory']);
  const urlVal = extractSummaryField(sum, ['url', 'Url']);
  const peerVal = extractSummaryField(sum, ['peer', 'provider', 'target']);

  if (low === 'workspace_read' || low === 'read_file' || low === 'view_file' || low === 'read') {
    const f = fileVal ? compactPath(fileVal) : '';
    return f ? `正在读取 ${truncateText(f, 44)}` : '正在读取工作区文件...';
  }
  if (low === 'workspace_write' || low === 'write_file' || low === 'write_to_file' || low === 'write') {
    const f = fileVal ? compactPath(fileVal) : '';
    return f ? `正在写入 ${truncateText(f, 44)}` : '正在写入工作区文件...';
  }
  if (
    low === 'workspace_edit' ||
    low === 'edit_file' ||
    low === 'replace_file_content' ||
    low === 'multi_replace_file_content' ||
    low === 'edit' ||
    low === 'file_change'
  ) {
    const f = fileVal ? compactPath(fileVal) : '';
    return f ? `正在编辑 ${truncateText(f, 44)}` : '正在编辑工作区文件...';
  }
  if (low === 'workspace_shell' || low === 'run_command' || low === 'command_execution' || low === 'bash' || low === 'shell') {
    return cmdVal ? `正在执行命令：${truncateText(cmdVal, 42)}` : '正在执行本地命令...';
  }
  if (low === 'workspace_search' || low === 'grep_search' || low === 'grep' || low === 'find_by_name' || low === 'glob') {
    return queryVal ? `正在搜索：${truncateText(queryVal, 38)}` : '正在搜索工作区...';
  }
  if (low === 'workspace_list' || low === 'workspace_tree' || low === 'list_dir') {
    const d = dirVal ? compactPath(dirVal) : '';
    return d ? `正在浏览目录 ${truncateText(d, 40)}` : '正在浏览工作区目录...';
  }
  if (low === 'peer_consult') {
    return `正在协同询问 ${formatPeerDisplay(peerVal)}...`;
  }
  if (low === 'peer_dispatch') {
    return `正在派发任务给 ${formatPeerDisplay(peerVal)}...`;
  }
  if (low === 'peer_run_status') {
    return '正在查看协作者执行进度...';
  }
  if (low === 'websearch' || low === 'search_web' || low === 'web_search') {
    return queryVal ? `正在联网搜索：${truncateText(queryVal, 38)}` : '正在联网搜索...';
  }
  if (low === 'webfetch' || low === 'read_url_content') {
    return urlVal ? `正在读取网页：${truncateText(urlVal, 40)}` : '正在读取网页...';
  }
  if (low === 'toolsearch') {
    return '正在检索可用工具...';
  }

  const hint = fileVal ? compactPath(fileVal) : queryVal || cmdVal || '';
  return hint ? `正在调用 ${short}（${truncateText(hint, 32)}）...` : `正在调用 ${short}...`;
}
