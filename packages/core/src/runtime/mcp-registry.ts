import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { McpProbeResult, McpServerConfig } from '@theteam/shared';
import { killProcessTree } from '../process-utils.js';

/**
 * Reads all `[mcp_servers.<name>]` section names defined in `~/.codex/config.toml`.
 * Only names that genuinely exist in `config.toml` can be safely overridden via
 * `codex exec -c mcp_servers.<name>.enabled=false` (passing nonexistent names fails config validation).
 */
export function readCodexConfigMcpNames(tomlPath?: string): string[] {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const filePath = tomlPath ?? path.join(codexHome, 'config.toml');
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const names = new Set<string>();
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      const m = line.match(/^\[mcp_servers\.([A-Za-z0-9_-]+)(?:\.env)?\]$/);
      if (m) names.add(m[1]);
    }
    return Array.from(names);
  } catch {
    return [];
  }
}

/**
 * Computes which Codex `config.toml` MCP servers should be disabled for a CLI run:
 * - `node_repl` (Codex Desktop internal pipe) is always disabled for CLI runs.
 * - All other configured servers default to OFF unless explicitly enabled in MyHarness MCP settings.
 */
export function computeCodexDisabledMcpNames(
  codexConfigMcpNames: string[],
  enabledMcpNames: string[],
): string[] {
  const enabledSet = new Set(enabledMcpNames.map((n) => n.trim().toLowerCase()));
  return codexConfigMcpNames.filter((name) => {
    const lower = name.toLowerCase();
    if (lower === 'node_repl') return true;
    return !enabledSet.has(lower);
  });
}

/**
 * Discovers existing MCP servers configured in local Codex (`~/.codex/config.toml`)
 * and Antigravity (`~/.gemini/antigravity/mcp_config.json`) so users can import them in 1 click.
 */
export function discoverLocalMcpConfigs(): Array<Omit<McpServerConfig, 'id'>> {
  const home = os.homedir();
  const discovered: Array<Omit<McpServerConfig, 'id'>> = [];
  const seenNames = new Set<string>();

  // 1. Parse ~/.gemini/antigravity/mcp_config.json (standard mcpServers JSON)
  const agyPaths = [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'settings.json'),
  ];
  for (const cfgPath of agyPaths) {
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
        mcpServers?: Record<string, Record<string, unknown>>;
      };
      for (const [name, entry] of Object.entries(parsed.mcpServers ?? {})) {
        if (!name || seenNames.has(name)) continue;
        const url = typeof entry.url === 'string' ? entry.url : typeof entry.serverUrl === 'string' ? entry.serverUrl : undefined;
        const command = typeof entry.command === 'string' ? entry.command : undefined;
        if (!url && !command) continue;
        seenNames.add(name);
        discovered.push({
          name,
          transport: url ? 'http' : 'stdio',
          command,
          args: Array.isArray(entry.args) ? entry.args.map(String) : undefined,
          cwd: typeof entry.cwd === 'string' ? entry.cwd : undefined,
          env: entry.env && typeof entry.env === 'object' ? (entry.env as Record<string, string>) : undefined,
          url,
          enabled: false,
          source: 'antigravity',
          description: `从 ${path.basename(cfgPath)} 发现`,
        });
      }
    } catch {
      // ignore invalid JSON
    }
  }

  // 2. Lightweight TOML parser for [mcp_servers.<name>] in ~/.codex/config.toml
  const codexTomlPath = path.join(home, '.codex', 'config.toml');
  if (fs.existsSync(codexTomlPath)) {
    try {
      const raw = fs.readFileSync(codexTomlPath, 'utf8');
      const sections = new Map<string, { command?: string; args?: string[]; cwd?: string; url?: string; env: Record<string, string> }>();
      let curName: string | null = null;
      let inEnv = false;

      for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;

        const secMatch = line.match(/^\[mcp_servers\.([A-Za-z0-9_-]+)(\.env)?\]$/);
        if (secMatch) {
          curName = secMatch[1];
          inEnv = Boolean(secMatch[2]);
          if (!sections.has(curName)) {
            sections.set(curName, { env: {} });
          }
          continue;
        }
        if (line.startsWith('[')) {
          curName = null;
          inEnv = false;
          continue;
        }
        if (!curName) continue;
        const sec = sections.get(curName)!;

        const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
        if (!kv) continue;
        const key = kv[1];
        const val = kv[2].trim();

        const unquote = (v: string) => {
          if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) {
            return v.slice(1, -1);
          }
          return v;
        };

        if (inEnv) {
          sec.env[key] = unquote(val);
        } else if (key === 'command') {
          sec.command = unquote(val);
        } else if (key === 'cwd') {
          sec.cwd = unquote(val);
        } else if (key === 'url') {
          sec.url = unquote(val);
        } else if (key === 'args' && val.startsWith('[') && val.endsWith(']')) {
          const inner = val.slice(1, -1).trim();
          sec.args = inner
            ? inner.split(',').map((item) => unquote(item.trim())).filter(Boolean)
            : [];
        }
      }

      for (const [name, sec] of sections.entries()) {
        // Skip Codex's internal runtime repl
        if (name === 'node_repl' || seenNames.has(name)) continue;
        if (!sec.command && !sec.url) continue;
        seenNames.add(name);
        discovered.push({
          name,
          transport: sec.url ? 'http' : 'stdio',
          command: sec.command,
          args: sec.args,
          cwd: sec.cwd,
          env: Object.keys(sec.env).length > 0 ? sec.env : undefined,
          url: sec.url,
          enabled: false,
          source: 'codex',
          description: '从本机 ~/.codex/config.toml 导入',
        });
      }
    } catch {
      // ignore parse errors
    }
  }

  return discovered;
}

/**
 * Performs a live JSON-RPC 2.0 MCP handshake (`initialize` -> `tools/list`) to verify
 * connectivity and report available tools directly inside the Settings UI.
 */
export async function probeMcpServer(cfg: McpServerConfig, timeoutMs = 10000): Promise<McpProbeResult> {
  if (cfg.transport === 'http') {
    if (!cfg.url) return { ok: false, tools: [], error: '未填写 HTTP MCP URL' };
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const initResp = await fetch(cfg.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2024-11-05',
              capabilities: {},
              clientInfo: { name: 'myharness', version: '0.1.0' },
            },
          }),
          signal: ctrl.signal,
        });
        if (!initResp.ok) {
          return { ok: false, tools: [], error: `HTTP ${initResp.status} ${initResp.statusText}` };
        }
        const sessionHeader = initResp.headers.get('mcp-session-id');
        const listResp = await fetch(cfg.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(sessionHeader ? { 'mcp-session-id': sessionHeader } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
          signal: ctrl.signal,
        });
        const text = await listResp.text();
        const jsonLine = text.startsWith('data:')
          ? text
              .split(/\r?\n/)
              .find((l) => l.startsWith('data:'))
              ?.replace(/^data:\s*/, '')
          : text;
        const data = JSON.parse(jsonLine || '{}') as {
          result?: { tools?: Array<{ name: string; description?: string }> };
        };
        return {
          ok: true,
          serverName: cfg.name,
          tools: (data.result?.tools ?? []).map((t) => ({ name: t.name, description: t.description })),
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return { ok: false, tools: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  // stdio MCP probe
  if (!cfg.command) return { ok: false, tools: [], error: '未填写 stdio 启动命令' };
  return await new Promise<McpProbeResult>((resolve) => {
    const child = spawn(cfg.command!, cfg.args ?? [], {
      cwd: cfg.cwd || undefined,
      env: { ...process.env, ...(cfg.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let buf = '';
    let errBuf = '';
    let settled = false;
    let serverName = cfg.name;

    const finish = (res: McpProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killProcessTree(child);
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, tools: [], error: `连接超时 (${Math.round(timeoutMs / 1000)}s)${errBuf ? `: ${errBuf.slice(0, 180)}` : ''}` });
    }, timeoutMs);

    child.on('error', (err) => finish({ ok: false, tools: [], error: err.message }));
    child.stderr?.on('data', (d: Buffer) => {
      if (errBuf.length < 1000) errBuf += d.toString('utf8');
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const msg = JSON.parse(trimmed) as {
            id?: number;
            result?: {
              serverInfo?: { name?: string };
              tools?: Array<{ name: string; description?: string }>;
            };
            error?: { message?: string };
          };
          if (msg.id === 1) {
            if (msg.error) {
              finish({ ok: false, tools: [], error: msg.error.message || 'initialize failed' });
              return;
            }
            if (msg.result?.serverInfo?.name) serverName = msg.result.serverInfo.name;
            child.stdin?.write(
              JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
            );
            child.stdin?.write(
              JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n',
            );
          } else if (msg.id === 2) {
            if (msg.error) {
              finish({ ok: false, tools: [], error: msg.error.message || 'tools/list failed' });
              return;
            }
            finish({
              ok: true,
              serverName,
              tools: (msg.result?.tools ?? []).map((t) => ({
                name: t.name,
                description: t.description,
              })),
            });
          }
        } catch {
          // ignore non-JSON stdout
        }
      }
    });

    child.on('close', (code) => {
      finish({
        ok: false,
        tools: [],
        error: errBuf.trim().slice(0, 260) || `进程提前退出 (code ${code ?? 1})`,
      });
    });

    child.stdin?.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'myharness', version: '0.1.0' },
        },
      }) + '\n',
    );
  });
}
