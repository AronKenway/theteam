import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const AGY_ASK_HOOK_ENTRY_NAME = 'theteam-ask-bridge';

/**
 * Self-contained CommonJS PostToolUse hook script for Antigravity CLI (`agy`).
 *
 * When `agy` runs inside The Team, `LocalGeminiAdapter` injects `THETEAM_ASK_URL`
 * and `THETEAM_ASK_TOKEN` into the child process env. Whenever the model invokes its
 * native `ask_question` tool in headless mode (which otherwise returns blank "A1: "),
 * this hook forwards the questions to The Team's docked stepped choice sheet, waits
 * for the user's selection, and returns `{"overwriteResult": "A1: ..."}` so `agy`
 * receives the real user answer cleanly in the same turn.
 *
 * Outside The Team (Antigravity App / IDE / standalone `agy` CLI), `THETEAM_ASK_URL`
 * is unset and the script exits immediately with `{}` (zero interference).
 */
export function buildAgyAskHookScriptSource(): string {
  return [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    "const http = require('node:http');",
    "const https = require('node:https');",
    '',
    'function finish(obj) {',
    '  try { process.stdout.write(JSON.stringify(obj)); } catch {}',
    '  process.exit(0);',
    '}',
    '',
    'const askUrl = process.env.THETEAM_ASK_URL;',
    'const askToken = process.env.THETEAM_ASK_TOKEN;',
    'if (!askUrl || !askToken) {',
    '  finish({});',
    '}',
    '',
    "let raw = '';",
    'try {',
    "  raw = fs.readFileSync(0, 'utf8');",
    '} catch {',
    '  finish({});',
    '}',
    '',
    'let payload;',
    'try {',
    '  payload = JSON.parse(raw);',
    '} catch {',
    '  finish({});',
    '}',
    '',
    "const toolCall = payload && typeof payload.toolCall === 'object' ? payload.toolCall : null;",
    "const toolName = toolCall && typeof toolCall.name === 'string' ? toolCall.name.trim() : '';",
    "if (!toolCall || (toolName !== 'ask_question' && !toolName.endsWith(':ask_question'))) {",
    '  finish({});',
    '}',
    '',
    "const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};",
    'let rawQs = [];',
    'if (Array.isArray(args.questions)) {',
    '  rawQs = args.questions;',
    "} else if (typeof args.questions === 'string') {",
    '  try {',
    '    const parsedQs = JSON.parse(args.questions);',
    '    if (Array.isArray(parsedQs)) rawQs = parsedQs;',
    '  } catch {}',
    '}',
    'const questions = [];',
    'for (const q of rawQs.slice(0, 6)) {',
    "  if (!q || typeof q !== 'object') continue;",
    "  const text = String(q.question || '').trim();",
    '  const opts = Array.isArray(q.options)',
    '    ? q.options',
    '        .map((o) => {',
    "          if (typeof o === 'string') {",
    '            const s = o.trim();',
    "            return /^(其他|其它|other)$/i.test(s) ? '' : s;",
    '          }',
    "          if (o && typeof o === 'object') {",
    "            const label = String(o.label || o.text || '').trim();",
    "            if (!label || /^(其他|其它|other)$/i.test(label)) return '';",
    "            const desc = String(o.description || '').trim();",
    '            return desc && !label.includes(desc) ? `${label} — ${desc}` : label;',
    '          }',
    "          return '';",
    '        })',
    '        .filter(Boolean)',
    '        .slice(0, 8)',
    '    : [];',
    '  if (!text || opts.length < 2) continue;',
    '  questions.push({',
    '    question: text,',
    '    options: opts,',
    '    isMultiSelect: Boolean(q.is_multi_select || q.isMultiSelect),',
    '  });',
    '}',
    'if (questions.length === 0) {',
    '  finish({});',
    '}',
    '',
    'const bodyBuf = Buffer.from(',
    '  JSON.stringify({',
    "    title: typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 80) : undefined,",
    '    questions,',
    '  }),',
    "  'utf8',",
    ');',
    '',
    'let parsedUrl;',
    'try {',
    '  parsedUrl = new URL(askUrl);',
    '} catch {',
    '  finish({});',
    '}',
    '',
    "const client = parsedUrl.protocol === 'https:' ? https : http;",
    'const req = client.request(',
    '  {',
    '    hostname: parsedUrl.hostname,',
    "    port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),",
    '    path: parsedUrl.pathname + parsedUrl.search,',
    "    method: 'POST',",
    '    headers: {',
    "      'Content-Type': 'application/json; charset=utf-8',",
    "      'Content-Length': bodyBuf.length,",
    '      Authorization: `Bearer ${askToken}`,',
    '    },',
    '    timeout: 0,',
    '  },',
    '  (res) => {',
    '    const chunks = [];',
    "    res.on('data', (c) => chunks.push(c));",
    "    res.on('end', () => {",
    '      try {',
    "        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));",
    '        if (data && data.cancelled) {',
    '          finish({',
    "            overwriteResult: 'User cancelled the question prompt. Briefly summarize the remaining decision points and wait for free-form reply.',",
    '          });',
    '          return;',
    '        }',
    '        const answers = Array.isArray(data && data.answers) ? data.answers : [];',
    '        const lines = answers.map((a, idx) => {',
    '          const chosen = Array.isArray(a && a.selectedOptions) ? [...a.selectedOptions] : [];',
    "          if (typeof (a && a.otherText) === 'string' && a.otherText.trim()) {",
    '            chosen.push(a.otherText.trim());',
    '          }',
    "          return `A${idx + 1}: ${chosen.join(', ') || '(no selection)'}`;",
    '        });',
    "        const outText = lines.length > 0 ? lines.join('\\n') : String((data && data.summary) || 'A1: (confirmed)');",
    '        finish({ overwriteResult: outText });',
    '      } catch {',
    '        finish({});',
    '      }',
    '    });',
    '  },',
    ');',
    "req.on('error', () => finish({}));",
    'req.write(bodyBuf);',
    'req.end();',
    '',
  ].join('\n');
}

export interface EnsureAgyAskHookOptions {
  hooksConfigPath?: string;
  hookScriptPath?: string;
}

export interface EnsureAgyAskHookResult {
  installed: boolean;
  hooksConfigPath: string;
  hookScriptPath: string;
  reason?: string;
}

/**
 * Idempotently installs or updates The Team's `ask_question` PostToolUse hook in
 * `~/.gemini/config/hooks.json` without clobbering any existing user hooks.
 */
export function ensureAgyAskHookInstalled(
  options?: EnsureAgyAskHookOptions,
): EnsureAgyAskHookResult {
  const geminiConfigDir = path.join(os.homedir(), '.gemini', 'config');
  const hooksConfigPath = options?.hooksConfigPath || path.join(geminiConfigDir, 'hooks.json');
  const hookScriptPath =
    options?.hookScriptPath || path.join(path.dirname(hooksConfigPath), 'theteam-agy-ask-hook.cjs');

  try {
    fs.mkdirSync(path.dirname(hookScriptPath), { recursive: true });
    fs.mkdirSync(path.dirname(hooksConfigPath), { recursive: true });

    const desiredScript = buildAgyAskHookScriptSource();
    let existingScript = '';
    try {
      existingScript = fs.readFileSync(hookScriptPath, 'utf8');
    } catch {
      existingScript = '';
    }
    if (existingScript !== desiredScript) {
      fs.writeFileSync(hookScriptPath, desiredScript, 'utf8');
    }

    let hooksConfig: Record<string, unknown> = {};
    if (fs.existsSync(hooksConfigPath)) {
      const raw = fs.readFileSync(hooksConfigPath, 'utf8').replace(/^\uFEFF/, '').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return {
            installed: false,
            hooksConfigPath,
            hookScriptPath,
            reason: 'Existing hooks.json is not a JSON object; leaving untouched.',
          };
        }
        hooksConfig = parsed as Record<string, unknown>;
      }
    }

    // Use `node "<scriptPath>"` (does not start with a quote so Windows cmd.exe /c
    // never strips outer quotes when paths contain spaces; LocalGeminiAdapter runs via
    // spawnCli which prepends bundled runtime/node.exe to PATH).
    const command = `node "${hookScriptPath}"`;
    const desiredEntry = {
      PostToolUse: [
        {
          matcher: 'ask_question',
          hooks: [
            {
              type: 'command',
              command,
              timeout: 1800,
            },
          ],
        },
      ],
    };

    const currentEntry = hooksConfig[AGY_ASK_HOOK_ENTRY_NAME];
    if (JSON.stringify(currentEntry) !== JSON.stringify(desiredEntry)) {
      const nextConfig = {
        ...hooksConfig,
        [AGY_ASK_HOOK_ENTRY_NAME]: desiredEntry,
      };
      const tmpPath = `${hooksConfigPath}.theteam.tmp`;
      fs.writeFileSync(tmpPath, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpPath, hooksConfigPath);
    }

    return {
      installed: true,
      hooksConfigPath,
      hookScriptPath,
    };
  } catch (err) {
    return {
      installed: false,
      hooksConfigPath,
      hookScriptPath,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
