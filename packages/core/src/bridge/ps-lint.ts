import path from 'node:path';

export interface CaseCollisionIssue {
  lowerName: string;
  variants: Array<{ name: string; lines: number[]; assignedLines: number[] }>;
}

export interface PowerShellLintResult {
  caseCollisions: CaseCollisionIssue[];
  unsupportedChainLines: number[];
  missingBomWithNonAscii: boolean;
  warnings: string[];
}

const PS_SCRIPT_EXT_RE = /\.(?:ps1|psm1)$/i;

/**
 * Built-in / automatic PowerShell variables whose casing differences are harmless
 * (e.g. `$null` / `$Null`, `$true` / `$True`, `$LASTEXITCODE` / `$LastExitCode`).
 */
const PS_AUTOMATIC_VARS = new Set([
  '_',
  'psitem',
  'null',
  'true',
  'false',
  'args',
  'input',
  'env',
  'psscriptroot',
  'pscommandpath',
  'lastexitcode',
  'erroractionpreference',
  'warningpreference',
  'verbosepreference',
  'debugpreference',
  'informationpreference',
  'progresspreference',
  'confirmpreference',
  'whatifpreference',
  'error',
  'myinvocation',
  'pid',
  'pwd',
  'home',
  'profile',
  'host',
  'ofs',
  'matches',
  'psversiontable',
  'executioncontext',
  'foreach',
  'switch',
  'this',
  'sender',
  'event',
  'eventargs',
  'psboundparameters',
  'pscmdlet',
  'psculture',
  'psuiculture',
  'shellid',
  'stacktrace',
  'consolefilename',
  'outputencoding',
  'formatenumerationlimit',
  'maximumhistorycount',
  'nestedpromptlevel',
]);

export function isPowerShellScriptPath(filePath: string): boolean {
  return PS_SCRIPT_EXT_RE.test(filePath.trim());
}

/**
 * Windows PowerShell 5.1 decodes UTF-8 `.ps1` files WITHOUT a BOM using the system ANSI code page
 * (CP936/GBK on Chinese Windows), mangling Chinese paths/strings. Prepending UTF-8 BOM (`\uFEFF`)
 * ONLY for `.ps1`/`.psm1` files containing non-ASCII characters keeps PS 5.1 & PS 7+ 100% consistent.
 */
export function ensurePowerShellUtf8Bom(
  filePath: string,
  content: string,
): { content: string; bomAdded: boolean } {
  if (!isPowerShellScriptPath(filePath)) {
    return { content, bomAdded: false };
  }
  if (!content || content.startsWith('\uFEFF')) {
    return { content, bomAdded: false };
  }
  if (!/[^\x00-\x7F]/.test(content)) {
    return { content, bomAdded: false };
  }
  return { content: `\uFEFF${content}`, bomAdded: true };
}

interface LexedPowerShell {
  /** Same line structure as input, with comments and all string bodies replaced by spaces. */
  codeOnly: string;
  /** Same line structure as input, containing ONLY double-quoted string bodies (where `$var` interpolates). */
  doubleQuotedOnly: string;
}

/**
 * Lightweight line-preserving PowerShell lexer that separates executable code from
 * line comments (`#`), block comments (`<# #>`), single-quoted strings/here-strings,
 * and double-quoted strings/here-strings so static checks have near-zero false positives.
 */
function lexPowerShell(raw: string): LexedPowerShell {
  const src = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const n = src.length;
  const codeChars: string[] = new Array(n);
  const dqChars: string[] = new Array(n);
  for (let k = 0; k < n; k += 1) {
    const ch = src[k];
    codeChars[k] = ch === '\n' ? '\n' : ' ';
    dqChars[k] = ch === '\n' ? '\n' : ' ';
  }

  let i = 0;
  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : '';

    // Block comment: <# ... #>
    if (ch === '<' && next === '#') {
      i += 2;
      while (i < n) {
        if (src[i] === '#' && src[i + 1] === '>') {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Line comment: # ... until newline
    if (ch === '#') {
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }

    // Single-quoted here-string: @'\n ... \n'@
    if (ch === '@' && next === "'" && (src[i + 2] === '\n' || (src[i + 2] === '\r' && src[i + 3] === '\n'))) {
      i += src[i + 2] === '\r' ? 4 : 3;
      while (i < n) {
        if ((i === 0 || src[i - 1] === '\n') && src[i] === "'" && src[i + 1] === '@') {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Double-quoted here-string: @"\n ... \n"@ (supports $var interpolation)
    if (ch === '@' && next === '"' && (src[i + 2] === '\n' || (src[i + 2] === '\r' && src[i + 3] === '\n'))) {
      i += src[i + 2] === '\r' ? 4 : 3;
      while (i < n) {
        if ((i === 0 || src[i - 1] === '\n') && src[i] === '"' && src[i + 1] === '@') {
          i += 2;
          break;
        }
        if (src[i] === '`' && i + 1 < n) {
          i += 2;
          continue;
        }
        dqChars[i] = src[i];
        i += 1;
      }
      continue;
    }

    // Single-quoted literal string: '...' ('' escapes quote, no variable interpolation)
    if (ch === "'") {
      i += 1;
      while (i < n) {
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Double-quoted expandable string: "..." (` escapes next char; $var interpolates)
    if (ch === '"') {
      i += 1;
      while (i < n) {
        if (src[i] === '`' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i += 1;
          break;
        }
        dqChars[i] = src[i];
        i += 1;
      }
      continue;
    }

    // Regular executable code
    codeChars[i] = ch;
    i += 1;
  }

  return {
    codeOnly: codeChars.join(''),
    doubleQuotedOnly: dqChars.join(''),
  };
}

/**
 * Runs fast, deterministic PowerShell 5.1 static safety checks:
 * 1. Case-only variable name collisions (e.g. `$g` vs `$G` — PowerShell variables are case-insensitive!).
 * 2. Unsupported Bash-style `&&` / `||` pipeline chain operators in Windows PowerShell 5.1.
 * 3. Optional check for non-ASCII characters without UTF-8 BOM.
 */
export function lintPowerShellScript(
  content: string,
  opts?: { checkBom?: boolean },
): PowerShellLintResult {
  const missingBomWithNonAscii =
    Boolean(opts?.checkBom) && !content.startsWith('\uFEFF') && /[^\x00-\x7F]/.test(content);

  const { codeOnly, doubleQuotedOnly } = lexPowerShell(content);
  const codeLines = codeOnly.split('\n');
  const dqLines = doubleQuotedOnly.split('\n');

  // Map: lowerName -> Map<exactCasing, { lines: Set<number>, assignedLines: Set<number> }>
  const varMap = new Map<string, Map<string, { lines: Set<number>; assignedLines: Set<number> }>>();
  const recordVar = (name: string, lineNo: number, isAssign: boolean) => {
    const lower = name.toLowerCase();
    if (PS_AUTOMATIC_VARS.has(lower)) return;
    let byCase = varMap.get(lower);
    if (!byCase) {
      byCase = new Map();
      varMap.set(lower, byCase);
    }
    let entry = byCase.get(name);
    if (!entry) {
      entry = { lines: new Set(), assignedLines: new Set() };
      byCase.set(name, entry);
    }
    entry.lines.add(lineNo);
    if (isAssign) entry.assignedLines.add(lineNo);
  };

  // Patterns on codeOnly (strings and comments already stripped!)
  // Ignore drive-scoped vars like $env:PATH, $function:foo, $using:bar by only allowing optional local/script/global/private scope
  const assignRe =
    /(?<![`\\])\$\{?(?:(?:script|local|global|private):)?([A-Za-z_][A-Za-z0-9_]*)\}?(?![\w:.])\s*(?:\+|-|\*|\/|%|\?\?)?=(?!=)/gi;
  const foreachRe = /\bforeach\s*\(\s*\$([A-Za-z_][A-Za-z0-9_]*)\s+in\b/gi;
  const refRe = /(?<![`\\])\$\{?(?:(?:script|local|global|private):)?([A-Za-z_][A-Za-z0-9_]*)\}?(?!:)/gi;

  const unsupportedChainLines: number[] = [];

  for (let idx = 0; idx < codeLines.length; idx += 1) {
    const lineNo = idx + 1;
    const codeLine = codeLines[idx];

    for (const m of codeLine.matchAll(assignRe)) {
      recordVar(m[1], lineNo, true);
    }
    for (const m of codeLine.matchAll(foreachRe)) {
      recordVar(m[1], lineNo, true);
    }
    for (const m of codeLine.matchAll(refRe)) {
      recordVar(m[1], lineNo, false);
    }

    const dqLine = dqLines[idx] ?? '';
    if (dqLine.includes('$')) {
      for (const m of dqLine.matchAll(refRe)) {
        recordVar(m[1], lineNo, false);
      }
    }

    if (/(?:&&|\|\|)/.test(codeLine)) {
      unsupportedChainLines.push(lineNo);
    }
  }

  const caseCollisions: CaseCollisionIssue[] = [];
  for (const [lowerName, byCase] of varMap.entries()) {
    if (byCase.size < 2) continue;
    const variants = Array.from(byCase.entries())
      .map(([name, info]) => ({
        name,
        lines: Array.from(info.lines).sort((a, b) => a - b),
        assignedLines: Array.from(info.assignedLines).sort((a, b) => a - b),
      }))
      .sort((a, b) => (a.lines[0] ?? 0) - (b.lines[0] ?? 0));

    const assignedVariantCount = variants.filter((v) => v.assignedLines.length > 0).length;
    // Flag whenever:
    //  - 2+ distinct casings are BOTH assigned (almost always an accidental overwrite like `$g = ...` vs `$G = ...`), OR
    //  - short 1-2 char variable names appear with 2+ casings and at least 1 assignment (e.g. `$g = ...` then reading `$G`).
    if (assignedVariantCount >= 2 || (lowerName.length <= 2 && assignedVariantCount >= 1)) {
      caseCollisions.push({ lowerName, variants });
    }
  }

  const warnings: string[] = [];
  for (const col of caseCollisions) {
    const desc = col.variants
      .map((v) => {
        const lineList = (v.assignedLines.length > 0 ? v.assignedLines : v.lines).slice(0, 4).join(',');
        return `$${v.name} (L${lineList})`;
      })
      .join(' vs ');
    warnings.push(
      `PowerShell 变量名不区分大小写，检测到仅差大小写的同名变量：${desc} —— 后赋值会静默覆盖前者，请改用语义明确且不重名的变量名！`,
    );
  }
  if (unsupportedChainLines.length > 0) {
    const shown = unsupportedChainLines.slice(0, 5).map((n) => `L${n}`).join(', ');
    warnings.push(
      `Windows PowerShell 5.1 不支持 && / || 命令连接符（位于 ${shown}），请改用换行或分号 ; 并检查 $LASTEXITCODE。`,
    );
  }
  if (missingBomWithNonAscii) {
    warnings.push(
      '该 .ps1 文件含中文/非 ASCII 字符但缺少 UTF-8 BOM，Windows PowerShell 5.1 会按 GBK 乱码解析，请以带 UTF-8 BOM 保存。',
    );
  }

  return {
    caseCollisions,
    unsupportedChainLines,
    missingBomWithNonAscii,
    warnings,
  };
}

export function formatPowerShellLintNotice(
  virtualPath: string,
  lint: PowerShellLintResult,
  opts?: { bomAdded?: boolean },
): string {
  const parts: string[] = [];
  if (opts?.bomAdded) {
    parts.push(`[PowerShell UTF-8 BOM] 已自动为含非 ASCII 字符的 ${virtualPath} 写入 UTF-8 BOM（兼容 Windows PowerShell 5.1 中文路径/日志）。`);
  }
  if (lint.warnings.length > 0) {
    parts.push(
      `[PowerShell 静态预警 · ${virtualPath}]\n${lint.warnings.map((w) => `- ${w}`).join('\n')}`,
    );
  }
  return parts.join('\n');
}

/**
 * Extracts `.ps1` script paths referenced inside a shell command (e.g., `-File path/to/run.ps1` or `.\run.ps1`).
 */
export function extractReferencedPs1Paths(command: string): string[] {
  const found = new Set<string>();
  // Match quoted or unquoted paths ending with .ps1
  const patterns = [
    /"([^"\r\n]+\.ps1)"/gi,
    /'([^'\r\n]+\.ps1)'/gi,
    /(?:^|[\s&;|])([^\s"'&;|<>]+\.ps1)(?=$|[\s&;|])/gi,
  ];
  for (const re of patterns) {
    for (const m of command.matchAll(re)) {
      const raw = (m[1] || '').trim();
      if (!raw) continue;
      // Ignore pure flags or URLs
      if (/^https?:\/\//i.test(raw)) continue;
      found.add(raw);
    }
  }
  return Array.from(found);
}

/**
 * Resolves a referenced `.ps1` path safely inside `workspaceRoot` (returns null if outside or missing).
 */
export function resolveWorkspacePs1Path(workspaceRoot: string, refPath: string): string | null {
  const rootAbs = path.resolve(workspaceRoot);
  const cleaned = refPath
    .replace(/^\/workspace[\\/]/i, '')
    .replace(/^\.[\\/]/, '')
    .trim();
  if (!cleaned) return null;
  const candidate = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(rootAbs, cleaned);
  const rel = path.relative(rootAbs, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return candidate;
}
