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
  if (low === 'peer_run_status' || low === 'peer_dispatch_status') {
    return '正在查看派发任务进度...';
  }
  if (low === 'peer_dispatch_cancel') {
    return '正在撤回已派发子任务...';
  }
  if (low === 'ask_user_question' || low === 'ask_question' || low === 'request_user_input') {
    const titleVal = extractSummaryField(sum, ['title', 'question']);
    return titleVal ? `等待你确认：${truncateText(titleVal, 34)}` : '等待你拍板选择...';
  }
  if (low === 'literature_search') {
    return queryVal ? `正在检索学术文献：${truncateText(queryVal, 34)}` : '正在检索官方学术文献库...';
  }
  if (low === 'literature_resolve_doi') {
    const doiVal = extractSummaryField(sum, ['doi']);
    return doiVal ? `正在核查 DOI：${truncateText(doiVal, 36)}` : '正在核查 DOI 与引文元数据...';
  }
  if (low === 'literature_fetch_oa') {
    const doiVal = extractSummaryField(sum, ['doi', 'arxivId']);
    return doiVal ? `正在拉取全文：${truncateText(doiVal, 36)}` : '正在拉取开放获取/订阅全文...';
  }
  if (low === 'context_search') {
    const outId = extractSummaryField(sum, ['outputId']);
    return queryVal
      ? `正在检索归档日志：${truncateText(queryVal, 34)}`
      : outId
        ? `正在读取归档日志分块（${truncateText(outId, 18)}）...`
        : '正在检索本地 FTS5 归档日志...';
  }
  if (low === 'project_memory_search') {
    return queryVal ? `正在检索项目记忆：${truncateText(queryVal, 34)}` : '正在检索项目历史记忆与结论...';
  }
  if (low === 'connector_list_tools' || low === 'connector_call') {
    const toolVal = extractSummaryField(sum, ['toolName', 'connectorId']);
    return toolVal ? `正在调用连接器：${truncateText(toolVal, 32)}` : '正在调用官方连接器...';
  }
  if (
    low === 'agent' ||
    low === 'task' ||
    low === 'invoke_subagent' ||
    low === 'define_subagent' ||
    low === 'run_workflow' ||
    low === 'spawn_agent' ||
    low === 'send_input' ||
    low === 'wait_agent' ||
    low === 'collab_agent' ||
    low === 'collab_agent_tool_call' ||
    low === 'collabagenttoolcall' ||
    low === 'subagent'
  ) {
    const roleVal = extractSummaryField(sum, ['Role', 'role', 'description', 'Description', 'subagent_type', 'prompt']);
    if (low === 'run_workflow') {
      return roleVal ? `正在运行并行工作流：${truncateText(roleVal, 34)}` : '正在运行内部并行工作流...';
    }
    return roleVal ? `正在运行子代理：${truncateText(roleVal, 36)}` : '正在运行内部子代理...';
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
