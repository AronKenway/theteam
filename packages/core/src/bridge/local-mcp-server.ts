import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import {
  normalizeInteractiveQuestions,
  type ApprovalDecision,
  type ApprovalRequest,
  type AttachmentItem,
  type ComputeJobKind,
  type InteractiveQuestionRequest,
  type InteractiveQuestionResolution,
  type NormalizedEvent,
  type PermissionTier,
  type ProviderId,
} from '@theteam/shared';
import type {
  ComputeToolBridge,
  ConnectorToolBridge,
  ContextMemoryBridge,
  LiteratureToolBridge,
  PeerConsultHandler,
  PeerDispatchCancelHandler,
  PeerDispatchHandler,
  PeerRunStatusHandler,
} from '../adapters/types.js';
import { isConnectorId } from './connector-manager.js';
import { killProcessTree } from '../process-utils.js';
import { inspectVideoWithFrames, isActualVideoFile } from './video-frames.js';
import { extractDocumentTextAsync, isExtractableDocumentPath } from '../runtime/document-extractor.js';
import {
  ensurePowerShellUtf8Bom,
  formatPowerShellLintNotice,
  isPowerShellScriptPath,
  lintPowerShellScript,
} from './ps-lint.js';
import { VirtualPathMapper } from './virtual-fs.js';

const execFileAsync = promisify(execFile);

const SAFE_READONLY_SHELL_RE =
  /^(git\s+(status|diff|log|branch|show)\b|ls\b|dir\b|pwd\b|echo\b|node\s+-v\b|pnpm\s+-v\b|npm\s+-v\b|python\s+--version\b|Get-ChildItem\b|Get-Content\b|Get-Command\b|Select-String\b|Test-Path\b)/i;

const SAFE_READONLY_PIPE_STAGE_RE =
  /^(Format-Table|Format-List|Select-Object|Where-Object|Sort-Object|Measure-Object|Select-String|Out-String|ft|fl|select|sort|head|tail|wc|findstr|grep)\b/i;

const WRITE_OR_EXEC_SHELL_RE =
  /[<>;&`]|\|\||\$\(|\r|\n|\b(Remove-Item|Set-Content|Add-Content|Out-File|New-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|Start-Process|Invoke-Expression|Invoke-WebRequest|iex|iwr|rm|del|rmdir|mv|cp|mkdir|chmod|chown|kill|Stop-Process|ri|ni|mi|cpi|sc|ac|clc)\b/i;

function isSafeReadOnlyShellCommand(command: string): boolean {
  if (WRITE_OR_EXEC_SHELL_RE.test(command) || HIGH_RISK_SHELL_RE.test(command)) {
    return false;
  }
  const stages = command.split('|').map((s) => s.trim());
  if (stages.length === 0 || !stages[0] || !SAFE_READONLY_SHELL_RE.test(stages[0])) {
    return false;
  }
  for (let i = 1; i < stages.length; i++) {
    if (!stages[i] || !SAFE_READONLY_PIPE_STAGE_RE.test(stages[i])) {
      return false;
    }
  }
  return true;
}

const HIGH_RISK_SHELL_RE =
  /(?:^|[;&|]\s*)format(?:\.com)?\s+[a-z]:|\b(rm\s+-rf|del\s+\/s|rmdir\s+\/s|shutdown\b|reboot\b|reg\s+delete|powershell.*-enc|curl\s+.*\|\s*(sh|bash)|iwr\s+.*\|\s*iex)\b/i;

const DETACHED_LAUNCH_HINT_RE =
  /\b(Win32_Process|Invoke-CimMethod|Invoke-WmiMethod|Start-Process|schtasks)\b/i;

const NO_HOSTNAME_REDACT_TOOLS = new Set([
  'workspace_tree',
  'workspace_write',
  'workspace_edit',
  'workspace_git_status',
  'connector_list_tools',
  'connector_call',
  'context_search',
  'project_memory_search',
]);

const CONNECTOR_READONLY_TOOL_RE =
  /^(list|get|search|read|whoami|docs|describe|inspect|fetch|query|check|show|view|find|accounts_list|zones_list|d1_list|kv_list|r2_list)/i;
const CONNECTOR_MUTATING_TOOL_RE =
  /(^|_)(create|update|delete|remove|patch|put|post|merge|close|push|fork|deploy|execute|run|write|edit|set|add|assign|comment|trigger|dispatch|purge|revoke|submit|approve|request_copilot|reopen|lock|unlock)(_|$)/i;

function isReadOnlyConnectorToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (!normalized) return false;
  if (CONNECTOR_MUTATING_TOOL_RE.test(normalized)) return false;
  return (
    CONNECTOR_READONLY_TOOL_RE.test(normalized) ||
    /(^|_)(list|get|search|read|info|status|whoami|docs|detail|details)(_|$)/i.test(normalized)
  );
}

export interface McpBridgeContext {
  runId: string;
  provider: ProviderId;
  workspaceRoot: string;
  extraWorkspaceRoots?: string[];
  attachmentsDir?: string;
  attachments?: AttachmentItem[];
  permission: PermissionTier;
  emit: (event: NormalizedEvent) => void;
  requestApproval: (
    req: Omit<ApprovalRequest, 'approvalId' | 'createdAt'>,
  ) => Promise<ApprovalDecision>;
  askUserQuestion?: (
    req: Omit<InteractiveQuestionRequest, 'questionId' | 'createdAt'>,
  ) => Promise<InteractiveQuestionResolution>;
  consultPeer?: PeerConsultHandler;
  maxPeerConsults?: number;
  dispatchPeer?: PeerDispatchHandler;
  getPeerRunStatus?: PeerRunStatusHandler;
  cancelPeerDispatch?: PeerDispatchCancelHandler;
  maxPeerDispatches?: number;
  computeBridge?: ComputeToolBridge;
  literatureBridge?: LiteratureToolBridge;
  connectorBridge?: ConnectorToolBridge;
  contextMemoryBridge?: ContextMemoryBridge;
  abortSignal?: AbortSignal;
  onFileTouched?: (hostPath: string) => void;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDef {
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
}

const ALL_TOOLS: McpToolDef[] = [
  {
    name: 'workspace_tree',
    description:
      'List directory tree under /workspace or any linked extra folder under /extra/<alias> (excluding .git and node_modules).',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Virtual path under /workspace or /extra/<alias>, default /workspace',
        },
        maxDepth: { type: 'integer', minimum: 1, maximum: 6, default: 3 },
      },
    },
  },
  {
    name: 'workspace_read',
    description:
      'Read a file under /workspace or /extra/<alias>: returns UTF-8 text (with optional line range) for text/code files, auto-extracted structured text & tables for Office/PDF documents (DOCX/PPTX/XLSX/PDF), visual image content for PNG/JPG/WEBP/GIF files, or auto-extracted metadata + timestamped visual keyframes for video files (MP4/MOV/AVI/MKV/WEBM) — all working even in read-only mode.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'Virtual file path, e.g. /workspace/src/index.ts, /extra/<alias>/README.md, /workspace/output/plot.png, or /workspace/demo.mp4',
        },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
        frameCount: {
          type: 'integer',
          minimum: 1,
          maximum: 12,
          description: 'For video files only: number of evenly spaced keyframes to extract (default 6, max 12).',
        },
        startSec: {
          type: 'number',
          minimum: 0,
          description: 'For video files only: optional start timestamp in seconds to zoom into.',
        },
        endSec: {
          type: 'number',
          minimum: 0,
          description: 'For video files only: optional end timestamp in seconds to zoom into.',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'workspace_search',
    description: 'Search text across files under /workspace.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring or regex to search for' },
        path: { type: 'string', description: 'Optional sub-directory under /workspace' },
        maxResults: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
      required: ['query'],
    },
  },
  {
    name: 'workspace_git_status',
    description: 'Return git status --short for /workspace.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'workspace_git_diff',
    description: 'Return git diff for /workspace.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        staged: { type: 'boolean', default: false },
        path: { type: 'string' },
      },
    },
  },
  {
    name: 'workspace_write',
    description: 'Create or overwrite a text file strictly inside /workspace.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'workspace_edit',
    description:
      'Replace an exact substring inside a file under /workspace. By default requires oldText to appear uniquely once (set replaceAll: true to replace every match). Literal replacement safe for $ / regex patterns.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        oldText: { type: 'string' },
        newText: { type: 'string' },
        replaceAll: {
          type: 'boolean',
          default: false,
          description: 'When true, replaces every occurrence of oldText instead of requiring a unique single match.',
        },
      },
      required: ['path', 'oldText', 'newText'],
    },
  },
  {
    name: 'workspace_shell',
    description: 'Run a shell command inside /workspace with sanitized environment.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string', description: 'Virtual directory under /workspace' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, default: 60000 },
      },
      required: ['command'],
    },
  },
  {
    name: 'peer_consult',
    description:
      'Directly consult or debate with another local AI model inside The Team (codex-local = OpenAI Codex CLI, gemini-local = Google Antigravity/Gemini CLI) in read-only mode. Use this to ask for a second opinion, critique a design, review a diff, or resolve tricky bugs together.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        peer: {
          type: 'string',
          enum: ['codex-local', 'gemini-local'],
          description: 'Which peer model to consult.',
        },
        question: {
          type: 'string',
          description: 'Your concrete question, proposal to critique, or review request.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional /workspace/... file paths to include in the peer context.',
        },
        includeGitDiff: {
          type: 'boolean',
          default: false,
          description: 'Whether to attach the current working tree git diff.',
        },
        blind: {
          type: 'boolean',
          default: false,
          description:
            'Set true for anti-anchoring blind proposal/review: pass ONLY the user original prompt & objective background (never your own draft or preference) so the peer generates a truly independent second opinion.',
        },
      },
      required: ['peer', 'question'],
    },
  },
  {
    name: 'peer_dispatch',
    description:
      'Hand real work to another local model (codex-local or gemini-local), exactly like the user @-mentioning it in the chat: it starts a visible run with the same permission you have, so the peer can edit files and run commands. Returns immediately with a runId; use peer_dispatch_status to follow up. The peer checks your instruction against the user\'s original request first and, if it deviates from the user\'s intent or is unnecessary, does nothing and asks the user to confirm. Write a self-contained instruction (goal, files/docs to follow, how to verify, what to report).',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', enum: ['codex-local', 'gemini-local'], description: 'Which model should do the work.' },
        instruction: { type: 'string', description: 'The complete work order for the peer.' },
        sessionStrategy: {
          type: 'string',
          enum: ['fresh', 'resume'],
          default: 'fresh',
          description: "'fresh' (default) starts a clean session; 'resume' continues the peer's existing session in this chat.",
        },
      },
      required: ['peer', 'instruction'],
    },
  },
  {
    name: 'peer_dispatch_status',
    description:
      'Check a run you started with peer_dispatch: status (running / completed / error / aborted), whether the peer asked the user to confirm, and the tail of its reply.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'runId returned by peer_dispatch.' },
      },
      required: ['runId'],
    },
  },
  {
    name: 'peer_dispatch_cancel',
    description:
      'Cancel a still-running sub-run that YOU yourself dispatched earlier in this turn via peer_dispatch (e.g. if the plan changed or you found a bug in the work order). Strictly scoped: cannot cancel user-initiated runs or unrelated teammates. Always pass a brief reason shown in the timeline.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'runId returned by your own peer_dispatch call in this turn.' },
        reason: { type: 'string', description: 'Brief explanation for why this dispatched sub-run is being cancelled.' },
      },
      required: ['runId'],
    },
  },
  {
    name: 'workspace_read_attachment',
    description:
      'Read a user-attached screenshot, image, video, Office/PDF document (DOCX/PPTX/XLSX/PDF), or text file from the current chat turn. Automatically extracts clean text & tables from Word/PPT/Excel/PDF, visual image content for images, and metadata + keyframes for videos — works even in read-only mode.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        filename: {
          type: 'string',
          description: 'Single-segment attachment filename (id) provided in <attached_files>.',
        },
        startLine: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based start line for reading long text or extracted documents.',
        },
        endLine: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based end line (inclusive) for reading long text or extracted documents.',
        },
        frameCount: {
          type: 'integer',
          minimum: 1,
          maximum: 12,
          description: 'For video attachments only: number of keyframes to extract (default 6, max 12).',
        },
        startSec: {
          type: 'number',
          minimum: 0,
          description: 'For video attachments only: optional start timestamp in seconds.',
        },
        endSec: {
          type: 'number',
          minimum: 0,
          description: 'For video attachments only: optional end timestamp in seconds.',
        },
      },
      required: ['filename'],
    },
  },
  {
    name: 'ask_user_question',
    description:
      'Present 1-4 structured multiple-choice questions to the user as an interactive card mid-turn and wait for their selections. Put your recommended option first prefixed with "(推荐)". The UI automatically numbers choices and adds an "其他" free-text input — do NOT include "其他" or "Other" in options. Use proactively for genuine design/parameter/path forks (or during /grill-me), never for trivial yes/no checks.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional short header for the question card.' },
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'Concise question text.' },
              options: {
                type: 'array',
                minItems: 2,
                maxItems: 6,
                items: { type: 'string' },
                description: 'Unnumbered options without an "Other" entry. Prefix the recommended choice with "(推荐) ".',
              },
              isMultiSelect: {
                type: 'boolean',
                default: false,
                description: 'Whether the user may pick multiple options.',
              },
            },
            required: ['question', 'options'],
          },
        },
      },
      required: ['questions'],
    },
  },
  {
    name: 'compute_status',
    description:
      'Query live sanitized hardware telemetry (CPU cores/utilization, RAM, GPU VRAM/utilization, MATLAB/Python runtimes, active jobs) for the local workstation and configured remote compute nodes.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: {
          type: 'string',
          description: 'Optional compute nodeId to inspect specifically; omit to inspect local + all configured nodes.',
        },
      },
    },
  },
  {
    name: 'compute_run',
    description:
      'Run a MATLAB (-batch), Python, or Shell compute job on the local workstation or a remote compute node. Always provide an honest estimatedMinutes and recommendedTarget ("local" or "remote"): local jobs estimated under 30 minutes run quietly in the background with ZERO approval card or UI popup; heavy jobs estimated >= 30 minutes (local or remote) or remote lab jobs show an inline Compute Routing Card highlighting your recommendedTarget with a 40-second auto-confirm countdown.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['matlab', 'python', 'shell'],
          description: 'Execution runtime: matlab (runs matlab -batch), python, or shell.',
        },
        command: {
          type: 'string',
          description: 'Command or script expression to execute (e.g. "run(\'main.m\')" or "train.py --epochs 50").',
        },
        nodeId: {
          type: 'string',
          description: 'Optional compute nodeId ("local", "colab" for Google Colab Cloud GPU, or a specific remote lab nodeId; omit to follow routing policy).',
        },
        colabAccelerator: {
          type: 'string',
          enum: ['CPU', 'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1'],
          description: 'Optional accelerator override when nodeId="colab" (defaults to user Colab preference, e.g. L4/A100/H100).',
        },
        colabHighMem: {
          type: 'boolean',
          description: 'Optional high-RAM machine shape override when nodeId="colab".',
        },
        estimatedMinutes: {
          type: 'number',
          minimum: 0,
          description: 'Your honest estimated runtime in minutes (e.g., 5 for quick local analysis, 45 for long sweep). Local jobs < 30 min run quietly with zero confirmation card; >= 30 min jobs pop a card with 40s auto-confirm.',
        },
        recommendedTarget: {
          type: 'string',
          enum: ['local', 'remote'],
          description: 'Which device you recommend running this job on ("local" or "remote"). Highlighted as the default 40s auto-confirm option on the Compute Routing Card.',
        },
        recommendationReason: {
          type: 'string',
          description: 'Optional brief reason for your device recommendation (e.g. "预计约 45 分钟，本机 RTX 5070 空闲").',
        },
        label: {
          type: 'string',
          description: 'Short human-readable label for the job shown to the user.',
        },
        syncWorkspace: {
          type: 'boolean',
          default: true,
          description: 'Incrementally sync modified source files (<=5MB) from /workspace to the remote node before running (ignored for local).',
        },
        waitSeconds: {
          type: 'integer',
          minimum: 0,
          maximum: 90,
          default: 60,
          description: 'Seconds to wait inline before handing off to the persistent background watchdog (default 60s).',
        },
        pullPaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative output file paths (e.g. ["results/plot.png", "metrics.csv"]) to auto-register into Artifacts (and auto-pull from remote) upon completion.',
        },
        onCompletePrompt: {
          type: 'string',
          description: 'Concise continuation note reminding what to inspect/analyze next if the job transitions to background and resumes later.',
        },
      },
      required: ['kind', 'command'],
    },
  },
  {
    name: 'compute_job_logs',
    description: 'Fetch status and incremental stdout/stderr logs for a local or remote background compute job.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: 'Compute nodeId ("local" for local background jobs, or remote nodeId).' },
        jobId: { type: 'string', description: 'Job ID returned by compute_run.' },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'Byte offset for incremental tailing.' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'compute_kill_job',
    description: 'Terminate a running local or remote compute job and its full process tree cleanly.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: 'Compute nodeId ("local" for local background jobs, or remote nodeId).' },
        jobId: { type: 'string', description: 'Job ID to terminate.' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'compute_sync_pull',
    description:
      'Pull small result files (figures, CSVs, summaries, <=25MB each) from the remote compute workspace back into /workspace/compute_outputs (auto-registered as Artifacts for user preview). Never pull giant raw datasets.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: 'Optional compute nodeId (defaults to preferred node).' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relative file paths inside the remote workspace (e.g. ["results/plot.png", "metrics.csv"]).',
        },
        destDir: {
          type: 'string',
          default: 'compute_outputs',
          description: 'Destination subdirectory inside /workspace.',
        },
      },
      required: ['paths'],
    },
  },
  {
    name: 'compute_nas_list',
    description:
      'List files and directories inside the configured shared storage transfer hub (Lab NAS SFTP or Google Drive sandbox, roots: /_inbox, /projects, /_staging).',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          default: '/',
          description: 'Remote shared storage path to browse (e.g. "/", "/projects", "/_inbox").',
        },
        storage: {
          type: 'string',
          enum: ['auto', 'nas', 'gdrive'],
          description: 'Optional storage backend ("auto", "nas", or "gdrive"). Defaults to "auto".',
        },
      },
    },
  },
  {
    name: 'compute_nas_push',
    description:
      'Archive/upload compute job outputs or local/remote workspace files directly to the configured shared storage hub (Lab NAS or Google Drive, under /projects/..., /_inbox/..., or /_staging/...) with resumable upload and manifest.json.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: {
          type: 'string',
          description: 'Source node ("local" for local workspace, or remote compute nodeId). Defaults to "local".',
        },
        storage: {
          type: 'string',
          enum: ['auto', 'nas', 'gdrive'],
          description: 'Optional target storage relay ("auto" follows the node\'s preferred route, or explicitly "nas" / "gdrive").',
        },
        jobId: {
          type: 'string',
          description: 'Optional completed jobId whose workspace/log should be archived directly from that node to NAS.',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative file or directory paths to push (omit to archive job outputs / workspace files).',
        },
        label: {
          type: 'string',
          description: 'Short descriptive label for the auto-generated archive directory name.',
        },
        remoteDir: {
          type: 'string',
          description: 'Optional explicit destination NAS directory (must start with /_inbox, /projects, or /_staging).',
        },
        minFileSizeMb: {
          type: 'number',
          minimum: 0,
          description: 'Optional minimum file size filter in MB (0 = push all matched files).',
        },
        waitSeconds: {
          type: 'number',
          minimum: 0,
          maximum: 90,
          description:
            'Max seconds to wait synchronously before automatically handing off to unlimited background transfer + zero-token watchdog (default 55). Never split large batches manually.',
        },
        skipExisting: {
          type: 'boolean',
          description: 'Skip files already present in remoteDir with identical byte size (default true).',
        },
        onCompletePrompt: {
          type: 'string',
          description:
            'Optional follow-up instruction to auto-wake you after a multi-GB background NAS push completes.',
        },
      },
    },
  },
  {
    name: 'compute_nas_pull',
    description:
      'Download a file or directory from the configured shared storage hub (Lab NAS or Google Drive) directly onto the local workspace or directly onto a remote compute node. Large pulls automatically hand off to background tracking with zero time cap.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        remotePath: {
          type: 'string',
          description: 'Remote shared storage file or directory path (e.g. "/_inbox/mesh_v2" or "/projects/non-vision/aron/...").',
        },
        nodeId: {
          type: 'string',
          description: 'Target node ("local" or remote compute nodeId). Defaults to "local".',
        },
        storage: {
          type: 'string',
          enum: ['auto', 'nas', 'gdrive'],
          description: 'Optional source storage relay ("auto" follows node preference, or explicitly "nas" / "gdrive").',
        },
        destDir: {
          type: 'string',
          description: 'Optional destination subdirectory (relative to /workspace for local, or under workRoot for remote node).',
        },
        waitSeconds: {
          type: 'number',
          minimum: 0,
          maximum: 90,
          description: 'Max seconds to wait synchronously before background handoff (default 55).',
        },
        onCompletePrompt: {
          type: 'string',
          description: 'Optional follow-up instruction to auto-wake you after a large background NAS pull completes.',
        },
      },
      required: ['remotePath'],
    },
  },
  {
    name: 'literature_search',
    description:
      'Search real academic papers across official open & configured publisher APIs (OpenAlex, Crossref, arXiv, plus Semantic Scholar / Elsevier ScienceDirect / Springer Nature / IEEE Xplore when API keys are configured). Returns verified titles, authors, years, venues, DOIs, abstracts, citation counts, and OA PDF URLs.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Academic search query (keywords, title, author, topic).' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
        yearFrom: { type: 'integer', description: 'Optional earliest publication year filter (e.g. 2020).' },
        yearTo: { type: 'integer', description: 'Optional latest publication year filter.' },
        providers: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['openalex', 'crossref', 'semantic-scholar', 'arxiv', 'elsevier', 'springer', 'ieee'],
          },
          description: 'Optional subset of official engines to query (omit to auto-query all active engines).',
        },
        openAccessOnly: { type: 'boolean', default: false },
        preferNonOa: {
          type: 'boolean',
          description: 'Prioritize traditional non-OA subscription peer-reviewed journals over OA/preprints (defaults to user Settings preference).',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'literature_resolve_doi',
    description:
      'Verify a DOI authoritatively via Crossref + OpenAlex + Unpaywall, returning exact bibliographic metadata, ready-to-use BibTeX, OA PDF link, and full-text API eligibility (arXiv / OA PDF / Elsevier campus subscription / Springer OA).',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        doi: { type: 'string', description: 'DOI string or https://doi.org/... URL to verify.' },
      },
      required: ['doi'],
    },
  },
  {
    name: 'literature_fetch_oa',
    description:
      'Download legal Open Access PDF (arXiv / Unpaywall / OpenAlex) OR official subscribed full-text via configured publisher API (Elsevier ScienceDirect / Springer Nature OA) directly into /workspace/literature/ so you can inspect the full paper with workspace_read.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        doi: { type: 'string', description: 'Paper DOI (e.g. 10.1016/j.combustflame.2020.04.018).' },
        arxivId: { type: 'string', description: 'Optional arXiv ID (e.g. 2305.12345).' },
        subdir: { type: 'string', description: 'Optional workspace subdirectory (defaults to configured literature folder).' },
        filename: { type: 'string', description: 'Optional base filename without extension.' },
      },
    },
  },
  {
    name: 'connector_list_tools',
    description:
      'List or search available tools exposed by an authorized official connector (e.g. "github" or "cloudflare"). Call this before connector_call to discover exact tool names and parameter schemas.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        connectorId: {
          type: 'string',
          enum: ['github', 'cloudflare'],
          description: 'Authorized official connector ID.',
        },
        query: {
          type: 'string',
          description: 'Optional keyword filter (e.g. "issue", "pull_request", "dns", "pages", "workers", "tunnel").',
        },
        forceRefresh: {
          type: 'boolean',
          description: 'Bypass 5-minute tool list cache and re-fetch from the official MCP server.',
        },
      },
      required: ['connectorId'],
    },
  },
  {
    name: 'connector_call',
    description:
      'Invoke a tool on an authorized official connector (e.g. "github" or "cloudflare") with credentials managed securely on the local host. In read-only mode, only read/inspection tools are permitted.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        connectorId: {
          type: 'string',
          enum: ['github', 'cloudflare'],
          description: 'Authorized official connector ID.',
        },
        toolName: {
          type: 'string',
          description: 'Exact tool name returned by connector_list_tools (e.g. "whoami", "get_me", "list_issues", "search").',
        },
        arguments: {
          type: 'object',
          description: 'JSON object of arguments matching the tool inputSchema.',
        },
      },
      required: ['connectorId', 'toolName'],
    },
  },
  {
    name: 'context_search',
    description:
      'Search or sequentially read oversized tool outputs and compute job logs that were automatically indexed into local SQLite FTS5 (BM25 ranked, CJK + English + code aware). Use this with an outputId (from a virtualized shell/log output) instead of re-running commands.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        outputId: {
          type: 'string',
          description: 'Optional archived output ID (e.g. "ctx_a1b2c3d4"). Omit to search across all recent archived outputs in this workspace.',
        },
        query: {
          type: 'string',
          description: 'Keywords, error messages, Chinese terms, or symbols to search via BM25 FTS5.',
        },
        chunkIndex: {
          type: 'integer',
          minimum: 0,
          description: 'Optional 0-based chunk index to read sequentially (requires outputId).',
        },
        chunkCount: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          description: 'Number of consecutive chunks to read starting at chunkIndex (default 1, max 4).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: 'Maximum matching chunks to return (default 5).',
        },
      },
    },
  },
  {
    name: 'project_memory_search',
    description:
      'On-demand cross-session project memory recall via local SQLite FTS5. Searches this workspace\'s Research Tree cards (verified conclusions & rejected pitfall tombstones), Lab Notebook entries, and historical conversation Handoffs / completed runs. Zero background token cost — call whenever recalling earlier experiments, parameters, or decisions.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (Chinese/English keywords, physical parameters, method names, error terms).',
        },
        sources: {
          type: 'array',
          items: { type: 'string', enum: ['research', 'notebook', 'history'] },
          description: 'Optional source filter (defaults to all three: research, notebook, history).',
        },
        statusFilter: {
          type: 'string',
          enum: ['all', 'verified', 'rejected'],
          description: 'Optional status filter: "verified" for confirmed conclusions, "rejected" for eliminated routes/pitfalls.',
        },
        sinceDays: {
          type: 'integer',
          minimum: 1,
          description: 'Optional recency window in days (e.g. 7 or 30).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 12,
          description: 'Maximum hits to return (default 6).',
        },
      },
      required: ['query'],
    },
  },
];

/**
 * Self-contained MCP JSON-RPC 2.0 handler bound to a single workspace and run.
 * Enforces hard sandbox boundaries, output/env sanitization, and Guided-mode approval gates.
 */
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const MAX_WORKSPACE_IMAGE_BYTES = 20 * 1024 * 1024;

export class LocalMcpBridgeHandler {
  readonly mapper: VirtualPathMapper;
  private shellApprovedForRun = false;
  private peerConsultCount = 0;
  private readonly dispatchedRunIds = new Set<string>();
  private readonly activeShellChildren = new Set<ChildProcess>();
  private readonly rpcInFlight = new Map<string, Promise<JsonRpcResponse | null>>();
  private readonly rpcCompleted = new Map<string, JsonRpcResponse | null>();

  constructor(private readonly ctx: McpBridgeContext) {
    this.mapper = new VirtualPathMapper(ctx.workspaceRoot, ctx.extraWorkspaceRoots);
  }

  /**
   * Terminates any still-running shell process trees (e.g. lingering MATLAB / Python workers)
   * spawned during this run when the run ends or is aborted.
   */
  dispose(): void {
    for (const child of this.activeShellChildren) {
      killProcessTree(child, `local-mcp:dispose:${this.ctx.runId}`);
    }
    this.activeShellChildren.clear();
  }

  getVisibleTools(): McpToolDef[] {
    let tools = this.ctx.permission === 'read-only' ? ALL_TOOLS.filter((t) => t.readOnly) : ALL_TOOLS;
    if (!this.ctx.consultPeer) {
      tools = tools.filter((t) => t.name !== 'peer_consult');
    }
    if (!this.ctx.dispatchPeer || !this.ctx.getPeerRunStatus) {
      tools = tools.filter(
        (t) =>
          t.name !== 'peer_dispatch' &&
          t.name !== 'peer_dispatch_status' &&
          t.name !== 'peer_dispatch_cancel',
      );
    } else if (!this.ctx.cancelPeerDispatch) {
      tools = tools.filter((t) => t.name !== 'peer_dispatch_cancel');
    }
    if (!this.ctx.askUserQuestion) {
      tools = tools.filter((t) => t.name !== 'ask_user_question');
    }
    if (!this.ctx.computeBridge) {
      tools = tools.filter((t) => !t.name.startsWith('compute_'));
    } else if (!this.ctx.computeBridge.nasList) {
      tools = tools.filter((t) => !t.name.startsWith('compute_nas_'));
    }
    if (!this.ctx.literatureBridge) {
      tools = tools.filter((t) => !t.name.startsWith('literature_'));
    }
    if (!this.ctx.connectorBridge) {
      tools = tools.filter((t) => !t.name.startsWith('connector_'));
    }
    if (!this.ctx.contextMemoryBridge) {
      tools = tools.filter((t) => t.name !== 'context_search' && t.name !== 'project_memory_search');
    }
    return tools;
  }

  async handleJsonRpc(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (msg.method === 'notifications/initialized' || msg.id === undefined) {
      return null;
    }

    const id = msg.id ?? null;
    const cacheKey = id !== null ? JSON.stringify([id, msg.method, msg.params ?? null]) : null;
    if (cacheKey) {
      if (this.rpcCompleted.has(cacheKey)) {
        return this.rpcCompleted.get(cacheKey) ?? null;
      }
      const existing = this.rpcInFlight.get(cacheKey);
      if (existing) {
        return existing;
      }
    }

    const work = this.executeJsonRpc(msg, id);
    if (!cacheKey) {
      return work;
    }

    this.rpcInFlight.set(cacheKey, work);
    try {
      const resp = await work;
      this.rpcCompleted.set(cacheKey, resp);
      if (this.rpcCompleted.size > 128) {
        const oldestKey = this.rpcCompleted.keys().next().value;
        if (oldestKey !== undefined) this.rpcCompleted.delete(oldestKey);
      }
      return resp;
    } finally {
      this.rpcInFlight.delete(cacheKey);
    }
  }

  private async executeJsonRpc(
    msg: JsonRpcRequest,
    id: string | number | null,
  ): Promise<JsonRpcResponse | null> {
    try {
      if (msg.method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'myharness-workspace', version: '0.1.0' },
          },
        };
      }

      if (msg.method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (msg.method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: this.getVisibleTools().map(({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema,
            })),
          },
        };
      }

      if (msg.method === 'tools/call') {
        const params = (msg.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
        const toolName = String(params.name ?? '');
        const args = params.arguments ?? {};
        const contentBlocks = await this.executeToolBlocks(toolName, args);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: contentBlocks,
            isError: false,
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      };
    } catch (err) {
      const message = this.mapper.sanitizeOutput(err instanceof Error ? err.message : String(err));
      if (msg.method === 'tools/call') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Error: ${message}` }],
            isError: true,
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message },
      };
    }
  }

  async executeTool(toolName: string, args: Record<string, unknown>): Promise<string> {
    const blocks = await this.executeToolBlocks(toolName, args);
    return blocks
      .map((b) => (b.type === 'text' ? String(b.text ?? '') : `[${String(b.type)}]`))
      .join('\n');
  }

  async executeToolBlocks(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Array<Record<string, unknown>>> {
    const def = ALL_TOOLS.find((t) => t.name === toolName);
    if (!def) {
      throw new Error(`Unknown tool: ${toolName}`);
    }
    if (!def.readOnly && this.ctx.permission === 'read-only') {
      throw new Error(`Tool '${toolName}' is disabled in read-only mode.`);
    }

    const suppressToolEvents = toolName === 'ask_user_question' && args._fromNativeHook === true;
    const callId = `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const started = Date.now();
    if (!suppressToolEvents) {
      this.ctx.emit({
        type: 'tool.started',
        runId: this.ctx.runId,
        callId,
        toolName,
        inputSummary: this.mapper.sanitizeOutput(JSON.stringify(args).slice(0, 240)),
        ts: started,
      });
    }

    try {
      if (toolName === 'workspace_read_attachment') {
        const blocks = await this.toolReadAttachment(args);
        this.ctx.emit({
          type: 'tool.finished',
          runId: this.ctx.runId,
          callId,
          ok: true,
          outputSummary: `Loaded attachment ${String(args.filename ?? '')}`,
          durationMs: Date.now() - started,
          ts: Date.now(),
        });
        return blocks;
      }

      if (toolName === 'workspace_read') {
        const { blocks, summary } = await this.toolReadBlocks(args);
        this.ctx.emit({
          type: 'tool.finished',
          runId: this.ctx.runId,
          callId,
          ok: true,
          outputSummary: summary.slice(0, 400),
          durationMs: Date.now() - started,
          ts: Date.now(),
        });
        return blocks;
      }

      let result: string;
      switch (toolName) {
        case 'workspace_tree':
          result = await this.toolTree(args);
          break;
        case 'workspace_search':
          result = await this.toolSearch(args);
          break;
        case 'workspace_git_status':
          result = await this.toolGit(['status', '--short']);
          break;
        case 'workspace_git_diff': {
          const gitArgs = ['diff'];
          if (args.staged) gitArgs.push('--staged');
          if (typeof args.path === 'string' && args.path) {
            const host = this.mapper.toHostPath(args.path);
            gitArgs.push('--', path.relative(this.mapper.hostRoot, host));
          }
          result = await this.toolGit(gitArgs);
          break;
        }
        case 'workspace_write':
          result = await this.toolWrite(args);
          break;
        case 'workspace_edit':
          result = await this.toolEdit(args);
          break;
        case 'workspace_shell':
          result = await this.toolShell(args);
          break;
        case 'peer_consult':
          result = await this.toolPeerConsult(args);
          break;
        case 'peer_dispatch':
          result = await this.toolPeerDispatch(args);
          break;
        case 'peer_dispatch_status':
          result = this.toolPeerDispatchStatus(args);
          break;
        case 'peer_dispatch_cancel':
          result = await this.toolPeerDispatchCancel(args);
          break;
        case 'ask_user_question':
          result = await this.toolAskUserQuestion(args);
          break;
        case 'compute_status':
          if (!this.ctx.computeBridge) throw new Error('Compute nodes are not enabled for this run.');
          result = await this.ctx.computeBridge.getStatus(
            typeof args.nodeId === 'string' && args.nodeId.trim() ? args.nodeId.trim() : undefined,
          );
          break;
        case 'compute_run': {
          if (!this.ctx.computeBridge) throw new Error('Compute nodes are not enabled for this run.');
          const kindRaw = String(args.kind ?? 'shell');
          const kind: ComputeJobKind =
            kindRaw === 'matlab' || kindRaw === 'python' ? kindRaw : 'shell';
          result = await this.ctx.computeBridge.runJob({
            kind,
            command: String(args.command ?? ''),
            nodeId: typeof args.nodeId === 'string' && args.nodeId.trim() ? args.nodeId.trim() : undefined,
            label: typeof args.label === 'string' && args.label.trim() ? args.label.trim() : undefined,
            syncWorkspace: args.syncWorkspace !== false,
            waitSeconds: typeof args.waitSeconds === 'number' ? args.waitSeconds : undefined,
            pullPaths: Array.isArray(args.pullPaths) ? args.pullPaths.map((x) => String(x)) : undefined,
            onCompletePrompt:
              typeof args.onCompletePrompt === 'string' && args.onCompletePrompt.trim()
                ? args.onCompletePrompt.trim()
                : undefined,
            estimatedMinutes:
              typeof args.estimatedMinutes === 'number' && Number.isFinite(args.estimatedMinutes)
                ? args.estimatedMinutes
                : undefined,
            recommendedTarget:
              args.recommendedTarget === 'local' || args.recommendedTarget === 'remote'
                ? args.recommendedTarget
                : undefined,
            recommendationReason:
              typeof args.recommendationReason === 'string' && args.recommendationReason.trim()
                ? args.recommendationReason.trim()
                : undefined,
            colabAccelerator:
              typeof args.colabAccelerator === 'string' &&
              ['CPU', 'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1'].includes(args.colabAccelerator.toUpperCase())
                ? (args.colabAccelerator.toUpperCase() as 'CPU' | 'T4' | 'L4' | 'G4' | 'A100' | 'H100' | 'V5E1' | 'V6E1')
                : undefined,
            colabHighMem: typeof args.colabHighMem === 'boolean' ? args.colabHighMem : undefined,
          });
          break;
        }
        case 'compute_job_logs':
          if (!this.ctx.computeBridge) throw new Error('Compute nodes are not enabled for this run.');
          result = await this.ctx.computeBridge.getJobLogs({
            nodeId: typeof args.nodeId === 'string' && args.nodeId.trim() ? args.nodeId.trim() : undefined,
            jobId: String(args.jobId ?? ''),
            offset: typeof args.offset === 'number' ? args.offset : 0,
          });
          break;
        case 'compute_kill_job':
          if (!this.ctx.computeBridge) throw new Error('Compute nodes are not enabled for this run.');
          result = await this.ctx.computeBridge.killJob({
            nodeId: typeof args.nodeId === 'string' && args.nodeId.trim() ? args.nodeId.trim() : undefined,
            jobId: String(args.jobId ?? ''),
          });
          break;
        case 'compute_sync_pull':
          if (!this.ctx.computeBridge) throw new Error('Compute nodes are not enabled for this run.');
          result = await this.ctx.computeBridge.syncPull({
            nodeId: typeof args.nodeId === 'string' && args.nodeId.trim() ? args.nodeId.trim() : undefined,
            paths: Array.isArray(args.paths) ? args.paths.map((x) => String(x)) : [],
            destDir: typeof args.destDir === 'string' && args.destDir.trim() ? args.destDir.trim() : undefined,
          });
          break;
        case 'compute_nas_list':
          if (!this.ctx.computeBridge?.nasList) throw new Error('Shared storage (NAS / Google Drive) is not enabled.');
          result = await this.ctx.computeBridge.nasList({
            path: typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '/',
            storage:
              args.storage === 'auto' || args.storage === 'nas' || args.storage === 'gdrive'
                ? args.storage
                : undefined,
          });
          break;
        case 'compute_nas_push':
          if (!this.ctx.computeBridge?.nasPush) throw new Error('Shared storage (NAS / Google Drive) is not enabled.');
          result = await this.ctx.computeBridge.nasPush({
            nodeId: typeof args.nodeId === 'string' && args.nodeId.trim() ? args.nodeId.trim() : undefined,
            jobId: typeof args.jobId === 'string' && args.jobId.trim() ? args.jobId.trim() : undefined,
            storage:
              args.storage === 'auto' || args.storage === 'nas' || args.storage === 'gdrive'
                ? args.storage
                : undefined,
            paths: Array.isArray(args.paths) ? args.paths.map((x) => String(x)) : undefined,
            label: typeof args.label === 'string' && args.label.trim() ? args.label.trim() : undefined,
            remoteDir: typeof args.remoteDir === 'string' && args.remoteDir.trim() ? args.remoteDir.trim() : undefined,
            minFileSizeMb:
              typeof args.minFileSizeMb === 'number' && Number.isFinite(args.minFileSizeMb)
                ? args.minFileSizeMb
                : undefined,
            waitSeconds:
              typeof args.waitSeconds === 'number' && Number.isFinite(args.waitSeconds)
                ? args.waitSeconds
                : undefined,
            skipExisting: typeof args.skipExisting === 'boolean' ? args.skipExisting : undefined,
            onCompletePrompt:
              typeof args.onCompletePrompt === 'string' && args.onCompletePrompt.trim()
                ? args.onCompletePrompt.trim()
                : undefined,
          });
          break;
        case 'compute_nas_pull':
          if (!this.ctx.computeBridge?.nasPull) throw new Error('Shared storage (NAS / Google Drive) is not enabled.');
          result = await this.ctx.computeBridge.nasPull({
            remotePath: String(args.remotePath ?? ''),
            nodeId: typeof args.nodeId === 'string' && args.nodeId.trim() ? args.nodeId.trim() : undefined,
            storage:
              args.storage === 'auto' || args.storage === 'nas' || args.storage === 'gdrive'
                ? args.storage
                : undefined,
            destDir: typeof args.destDir === 'string' && args.destDir.trim() ? args.destDir.trim() : undefined,
            waitSeconds:
              typeof args.waitSeconds === 'number' && Number.isFinite(args.waitSeconds)
                ? args.waitSeconds
                : undefined,
            onCompletePrompt:
              typeof args.onCompletePrompt === 'string' && args.onCompletePrompt.trim()
                ? args.onCompletePrompt.trim()
                : undefined,
          });
          break;
        case 'literature_search':
          if (!this.ctx.literatureBridge) throw new Error('Literature search enhancement is disabled in Settings.');
          result = await this.ctx.literatureBridge.search({
            query: String(args.query ?? ''),
            limit: typeof args.limit === 'number' ? args.limit : undefined,
            yearFrom: typeof args.yearFrom === 'number' ? args.yearFrom : undefined,
            yearTo: typeof args.yearTo === 'number' ? args.yearTo : undefined,
            providers: Array.isArray(args.providers) ? args.providers.map((x) => String(x)) : undefined,
            openAccessOnly: Boolean(args.openAccessOnly),
            preferNonOa: typeof args.preferNonOa === 'boolean' ? args.preferNonOa : undefined,
          });
          break;
        case 'literature_resolve_doi':
          if (!this.ctx.literatureBridge) throw new Error('Literature search enhancement is disabled in Settings.');
          result = await this.ctx.literatureBridge.resolveDoi({
            doi: String(args.doi ?? ''),
          });
          break;
        case 'literature_fetch_oa':
          if (!this.ctx.literatureBridge) throw new Error('Literature search enhancement is disabled in Settings.');
          result = await this.ctx.literatureBridge.fetchFullText({
            doi: typeof args.doi === 'string' && args.doi.trim() ? args.doi.trim() : undefined,
            arxivId: typeof args.arxivId === 'string' && args.arxivId.trim() ? args.arxivId.trim() : undefined,
            subdir: typeof args.subdir === 'string' && args.subdir.trim() ? args.subdir.trim() : undefined,
            filename: typeof args.filename === 'string' && args.filename.trim() ? args.filename.trim() : undefined,
          });
          break;
        case 'connector_list_tools': {
          if (!this.ctx.connectorBridge) throw new Error('No official connectors are currently enabled.');
          const rawId = String(args.connectorId ?? '').trim().toLowerCase();
          if (!isConnectorId(rawId)) {
            throw new Error(`Unsupported connectorId: ${rawId || '(empty)'}`);
          }
          result = await this.ctx.connectorBridge.listTools({
            connectorId: rawId,
            query: typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined,
            forceRefresh: Boolean(args.forceRefresh),
          });
          break;
        }
        case 'connector_call': {
          if (!this.ctx.connectorBridge) throw new Error('No official connectors are currently enabled.');
          const rawId = String(args.connectorId ?? '').trim().toLowerCase();
          if (!isConnectorId(rawId)) {
            throw new Error(`Unsupported connectorId: ${rawId || '(empty)'}`);
          }
          const targetTool = String(args.toolName ?? '').trim();
          if (!targetTool) {
            throw new Error('toolName is required.');
          }
          if (this.ctx.permission === 'read-only' && !isReadOnlyConnectorToolName(targetTool)) {
            throw new Error(
              `Connector tool '${targetTool}' may modify external state and is blocked in read-only mode. Switch to Guided or Auto mode to execute it.`,
            );
          }
          const toolArgs =
            args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
              ? (args.arguments as Record<string, unknown>)
              : {};
          result = await this.ctx.connectorBridge.callTool({
            connectorId: rawId,
            toolName: targetTool,
            arguments: toolArgs,
          });
          break;
        }
        case 'context_search': {
          if (!this.ctx.contextMemoryBridge) {
            throw new Error('Local context index is not enabled for this run.');
          }
          result = await this.ctx.contextMemoryBridge.searchContext({
            outputId: typeof args.outputId === 'string' && args.outputId.trim() ? args.outputId.trim() : undefined,
            query: typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined,
            chunkIndex:
              typeof args.chunkIndex === 'number' && Number.isFinite(args.chunkIndex)
                ? args.chunkIndex
                : undefined,
            chunkCount:
              typeof args.chunkCount === 'number' && Number.isFinite(args.chunkCount)
                ? args.chunkCount
                : undefined,
            limit: typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined,
          });
          break;
        }
        case 'project_memory_search': {
          if (!this.ctx.contextMemoryBridge) {
            throw new Error('Local project memory search is not enabled for this run.');
          }
          const query = String(args.query ?? '').trim();
          if (!query) throw new Error('query is required for project_memory_search.');
          const rawSources = Array.isArray(args.sources)
            ? args.sources
                .map((s) => String(s))
                .filter((s): s is 'research' | 'notebook' | 'history' =>
                  s === 'research' || s === 'notebook' || s === 'history',
                )
            : undefined;
          const statusFilter =
            args.statusFilter === 'verified' || args.statusFilter === 'rejected' || args.statusFilter === 'all'
              ? args.statusFilter
              : undefined;
          result = await this.ctx.contextMemoryBridge.searchProjectMemory({
            query,
            sources: rawSources && rawSources.length > 0 ? rawSources : undefined,
            statusFilter,
            sinceDays:
              typeof args.sinceDays === 'number' && Number.isFinite(args.sinceDays)
                ? args.sinceDays
                : undefined,
            limit: typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined,
          });
          break;
        }
        default:
          throw new Error(`Unsupported tool: ${toolName}`);
      }

      let clean = this.mapper.sanitizeOutput(result, {
        redactHostname: !NO_HOSTNAME_REDACT_TOOLS.has(toolName),
      });
      if (
        this.ctx.contextMemoryBridge &&
        clean.length > 16_000 &&
        (toolName === 'workspace_search' || toolName === 'connector_call' || toolName === 'literature_search')
      ) {
        const label =
          toolName === 'workspace_search'
            ? String(args.query ?? 'search').slice(0, 80)
            : toolName === 'connector_call'
              ? `${String(args.connectorId ?? '')}:${String(args.toolName ?? '')}`
              : String(args.query ?? 'literature').slice(0, 80);
        const virt = this.ctx.contextMemoryBridge.virtualizeOutput({
          sourceTool: toolName,
          label,
          content: clean,
          thresholdChars: 16_000,
        });
        if (virt.virtualized) {
          clean = virt.summaryText;
        }
      }
      if (!suppressToolEvents) {
        this.ctx.emit({
          type: 'tool.finished',
          runId: this.ctx.runId,
          callId,
          ok: true,
          outputSummary: clean.slice(0, 400),
          durationMs: Date.now() - started,
          ts: Date.now(),
        });
      }
      return [{ type: 'text', text: clean }];
    } catch (err) {
      const msg = this.mapper.sanitizeOutput(err instanceof Error ? err.message : String(err));
      if (!suppressToolEvents) {
        this.ctx.emit({
          type: 'tool.finished',
          runId: this.ctx.runId,
          callId,
          ok: false,
          outputSummary: msg.slice(0, 400),
          durationMs: Date.now() - started,
          ts: Date.now(),
        });
      }
      throw err;
    }
  }

  private async toolAskUserQuestion(args: Record<string, unknown>): Promise<string> {
    if (!this.ctx.askUserQuestion) {
      throw new Error('ask_user_question is not enabled for this run.');
    }
    const questions = normalizeInteractiveQuestions(args.questions, { maxQuestions: 4, maxOptions: 6 });
    if (questions.length === 0) {
      throw new Error('questions must contain at least 1 valid question with 2+ options.');
    }
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 80) : undefined;
    const resolution = await this.ctx.askUserQuestion({
      runId: this.ctx.runId,
      provider: this.ctx.provider,
      title,
      questions,
    });
    if (resolution.cancelled) {
      return JSON.stringify({
        cancelled: true,
        message: '用户取消了交互选择卡片，请简洁总结当前分岔点并等待用户自由回复。',
      });
    }
    const summaryLines = resolution.answers.map((a, idx) => {
      const chosen = [...a.selectedOptions];
      if (a.otherText?.trim()) chosen.push(`其他：${a.otherText.trim()}`);
      return `Q${idx + 1} (${a.question}): ${chosen.join('；') || '未选择'}`;
    });
    return JSON.stringify(
      {
        cancelled: false,
        answers: resolution.answers,
        summary: summaryLines.join('\n'),
      },
      null,
      2,
    );
  }

  private async toolTree(args: Record<string, unknown>): Promise<string> {
    const rawPath = String(args.path ?? '').trim();
    const isDefaultRoot = !rawPath || rawPath === '/' || rawPath === '/workspace' || rawPath === '/workspace/';
    const startDir = this.mapper.toHostPath(rawPath || '/workspace');
    const maxDepth = Math.min(6, Math.max(1, Number(args.maxDepth ?? 3)));
    const lines: string[] = [];

    const walk = async (dir: string, depth: number, limitDepth = maxDepth) => {
      if (depth > limitDepth || lines.length >= 400) return;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'target') {
          continue;
        }
        const full = path.join(dir, entry.name);
        const virt = this.mapper.toVirtualPath(full);
        lines.push(`${'  '.repeat(depth - 1)}${entry.isDirectory() ? `${virt}/` : virt}`);
        if (entry.isDirectory()) {
          await walk(full, depth + 1, limitDepth);
        }
        if (lines.length >= 400) break;
      }
    };

    await walk(startDir, 1);

    if (isDefaultRoot && this.mapper.extraMounts.length > 0 && lines.length < 380) {
      lines.push('');
      lines.push('[Linked extra workspace folders — inspect with workspace_tree/workspace_read using /extra/<alias>/...]');
      for (const mount of this.mapper.extraMounts) {
        if (lines.length >= 400) break;
        lines.push(`${mount.virtualRoot}/`);
        try {
          await walk(mount.realHostRoot, 2, 2);
        } catch {
          lines.push(`  (unreadable: ${mount.virtualRoot})`);
        }
      }
    }

    return lines.length > 0 ? lines.join('\n') : '(empty directory)';
  }

  private async toolReadBlocks(
    args: Record<string, unknown>,
  ): Promise<{ blocks: Array<Record<string, unknown>>; summary: string }> {
    const hostPath = this.mapper.toHostPath(String(args.path ?? ''));
    const virtPath = this.mapper.toVirtualPath(hostPath);
    const ext = path.extname(hostPath).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    if (mimeType) {
      const stat = await fs.stat(hostPath);
      if (stat.size > MAX_WORKSPACE_IMAGE_BYTES) {
        throw new Error(
          `Image ${virtPath} is too large (${Math.round(stat.size / 1024 / 1024)} MB > 20 MB limit). Downscale or save as a smaller PNG/JPG before reading.`,
        );
      }
      const buf = await fs.readFile(hostPath);
      const summary = `Loaded workspace image ${virtPath} (${buf.length} bytes).`;
      return {
        blocks: [
          { type: 'image', data: buf.toString('base64'), mimeType },
          { type: 'text', text: summary },
        ],
        summary,
      };
    }

    if (await isActualVideoFile(hostPath)) {
      return inspectVideoWithFrames(hostPath, virtPath, {
        frameCount: typeof args.frameCount === 'number' ? args.frameCount : undefined,
        startSec: typeof args.startSec === 'number' ? args.startSec : undefined,
        endSec: typeof args.endSec === 'number' ? args.endSec : undefined,
      });
    }

    if (isExtractableDocumentPath(hostPath)) {
      const extracted = await extractDocumentTextAsync(hostPath, virtPath);
      if (extracted) {
        const lines = extracted.text.split(/\r?\n/);
        const start = Math.max(1, Number(args.startLine ?? 1));
        const end = Math.min(lines.length, Number(args.endLine ?? Math.min(lines.length, start + 399)));
        const slice = lines.slice(start - 1, end);
        const header = `[Extracted ${extracted.format.toUpperCase()} text from ${virtPath} — lines ${start}-${end} of ${lines.length}]`;
        const clean = this.mapper.sanitizeOutput(
          `${header}\n${slice.map((l, idx) => `${start + idx}: ${l}`).join('\n')}`,
        );
        return {
          blocks: [{ type: 'text', text: clean }],
          summary: clean,
        };
      }
      throw new Error(
        `Unable to extract text from ${virtPath} (PDF extractor unavailable or file exceeds 25 MB limit).`,
      );
    }

    const rawBuf = await fs.readFile(hostPath);
    if (rawBuf.includes(0)) {
      const msg = `[Binary file: ${virtPath} (${rawBuf.length} bytes) — cannot display raw binary bytes as UTF-8 text.]`;
      return { blocks: [{ type: 'text', text: msg }], summary: msg };
    }
    const rawContent = rawBuf.toString('utf8');
    const content = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
    const lines = content.split(/\r?\n/);
    const start = Math.max(1, Number(args.startLine ?? 1));
    const end = Math.min(lines.length, Number(args.endLine ?? Math.min(lines.length, start + 399)));
    const slice = lines.slice(start - 1, end);
    // Preserve verbatim file body (never rewrite MATLAB/Python local paths inside source files!).
    const numbered = slice.map((l, idx) => `${start + idx}: ${l}`).join('\n');
    const noExplicitLineRange = args.startLine === undefined && args.endLine === undefined;
    if (this.ctx.contextMemoryBridge && noExplicitLineRange && numbered.length > 32_000) {
      const virt = this.ctx.contextMemoryBridge.virtualizeOutput({
        sourceTool: 'workspace_read',
        label: virtPath,
        content: numbered,
        thresholdChars: 32_000,
      });
      if (virt.virtualized) {
        const text = `${virt.summaryText}\n\n[提示] 如需对代码精确编辑，仍可直接传 startLine / endLine 读取原样行段。`;
        return {
          blocks: [{ type: 'text', text }],
          summary: text,
        };
      }
    }
    return {
      blocks: [{ type: 'text', text: numbered }],
      summary: numbered,
    };
  }

  private async toolSearch(args: Record<string, unknown>): Promise<string> {
    const query = String(args.query ?? '').trim();
    if (!query) throw new Error('query is required');
    const explicitPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '';
    const startDirs = explicitPath
      ? [this.mapper.toHostPath(explicitPath)]
      : [this.mapper.toHostPath('/workspace'), ...this.mapper.extraMounts.map((m) => m.realHostRoot)];
    // Fail fast with a clear message if the primary workspace root is missing instead of silently returning "No matches found."
    try {
      const rootStat = await fs.stat(startDirs[0]);
      if (!rootStat.isDirectory()) {
        throw new Error(`目标路径不是有效目录：${explicitPath || '/workspace'}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(
          `工作区目录不存在（${explicitPath || '/workspace'}），请确认项目绑定的本地文件夹是否存在或在项目设置中重新定位。`,
        );
      }
      throw err;
    }
    const maxResults = Math.min(200, Math.max(1, Number(args.maxResults ?? 50)));
    const matches: string[] = [];
    const lowerQuery = query.toLowerCase();

    const walk = async (dir: string) => {
      if (matches.length >= maxResults) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (matches.length >= maxResults) break;
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'target') {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else {
          try {
            const stat = await fs.stat(full);
            if (stat.size > 512 * 1024) continue;
            const text = await fs.readFile(full, 'utf8');
            if (text.includes('\0')) continue;
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(lowerQuery)) {
                matches.push(`${this.mapper.toVirtualPath(full)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
                if (matches.length >= maxResults) break;
              }
            }
          } catch {
            // skip unreadable files
          }
        }
      }
    };

    for (const dir of startDirs) {
      if (matches.length >= maxResults) break;
      await walk(dir);
    }
    return matches.length > 0 ? matches.join('\n') : 'No matches found.';
  }

  private async atomicWriteUtf8(hostPath: string, content: string): Promise<void> {
    const dir = path.dirname(hostPath);
    await fs.mkdir(dir, { recursive: true });
    const tmpName = `.theteam-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tmpPath = path.join(dir, tmpName);
    await fs.writeFile(tmpPath, content, 'utf8');
    try {
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await fs.rename(tmpPath, hostPath);
          return;
        } catch (err) {
          lastErr = err;
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
            await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
            continue;
          }
          break;
        }
      }
      // Fallback if antivirus / file-watcher holds a transient lock preventing atomic rename on Windows
      try {
        await fs.writeFile(hostPath, content, 'utf8');
      } catch {
        throw lastErr;
      }
    } finally {
      await fs.unlink(tmpPath).catch(() => {});
    }
  }

  private async toolWrite(args: Record<string, unknown>): Promise<string> {
    const hostPath = this.mapper.toHostPath(String(args.path ?? ''));
    const rawContent = String(args.content ?? '');
    const { content, bomAdded } = ensurePowerShellUtf8Bom(hostPath, rawContent);
    await this.atomicWriteUtf8(hostPath, content);
    this.ctx.onFileTouched?.(hostPath);
    const virtPath = this.mapper.toVirtualPath(hostPath);
    const baseMsg = `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${virtPath}`;
    if (isPowerShellScriptPath(hostPath)) {
      const lint = lintPowerShellScript(content);
      const notice = formatPowerShellLintNotice(virtPath, lint, { bomAdded });
      if (notice) return `${baseMsg}\n\n${notice}`;
    }
    return baseMsg;
  }

  private async toolEdit(args: Record<string, unknown>): Promise<string> {
    const hostPath = this.mapper.toHostPath(String(args.path ?? ''));
    const oldText = String(args.oldText ?? '');
    const newText = String(args.newText ?? '');
    const replaceAll = Boolean(args.replaceAll);
    if (!oldText) throw new Error('oldText must be non-empty');
    const rawCurrent = await fs.readFile(hostPath, 'utf8');
    const hadBom = rawCurrent.startsWith('\uFEFF');
    const bodyWithoutBom = hadBom ? rawCurrent.slice(1) : rawCurrent;
    const hasCrlf = bodyWithoutBom.includes('\r\n');

    // Try exact verbatim match first; if not found and line endings differ (e.g. LF oldText
    // against a Windows CRLF file after workspace_read normalized line breaks), fall back to
    // LF-normalized matching and preserve the file's original CRLF line endings + BOM on write.
    let working = rawCurrent;
    let searchOld = oldText;
    let searchNew = newText;
    let usedNormalizedEol = false;

    if (working.indexOf(searchOld) === -1) {
      const normBody = bodyWithoutBom.replace(/\r\n/g, '\n');
      const normOld = oldText.replace(/\r\n/g, '\n');
      if (normBody.indexOf(normOld) !== -1) {
        working = normBody;
        searchOld = normOld;
        searchNew = newText.replace(/\r\n/g, '\n');
        usedNormalizedEol = true;
      }
    }

    const firstIdx = working.indexOf(searchOld);
    if (firstIdx === -1) {
      throw new Error(`oldText not found in ${this.mapper.toVirtualPath(hostPath)}`);
    }
    let updated: string;
    let count = 1;
    if (replaceAll) {
      const parts = working.split(searchOld);
      count = parts.length - 1;
      updated = parts.join(searchNew);
    } else {
      const secondIdx = working.indexOf(searchOld, firstIdx + searchOld.length);
      if (secondIdx !== -1) {
        count = 2;
        let probe = secondIdx + searchOld.length;
        while ((probe = working.indexOf(searchOld, probe)) !== -1) {
          count += 1;
          probe += searchOld.length;
        }
        throw new Error(
          `oldText matched ${count} occurrences in ${this.mapper.toVirtualPath(hostPath)}; include more surrounding context to make the match unique, or pass replaceAll: true.`,
        );
      }
      // Direct slice concatenation avoids JS String.prototype.replace special patterns ($', $&, $`, $$, $1).
      updated = `${working.slice(0, firstIdx)}${searchNew}${working.slice(firstIdx + searchOld.length)}`;
    }
    if (usedNormalizedEol) {
      if (hasCrlf) {
        updated = updated.replace(/\n/g, '\r\n');
      }
      if (hadBom && !updated.startsWith('\uFEFF')) {
        updated = `\uFEFF${updated}`;
      }
    }
    const { content: finalContent, bomAdded } = ensurePowerShellUtf8Bom(hostPath, updated);
    await this.atomicWriteUtf8(hostPath, finalContent);
    this.ctx.onFileTouched?.(hostPath);
    const virtPath = this.mapper.toVirtualPath(hostPath);
    const baseMsg =
      replaceAll && count > 1
        ? `Updated ${virtPath} (${count} occurrences)`
        : `Updated ${virtPath}`;
    if (isPowerShellScriptPath(hostPath)) {
      const lint = lintPowerShellScript(finalContent);
      const notice = formatPowerShellLintNotice(virtPath, lint, { bomAdded });
      if (notice) return `${baseMsg}\n\n${notice}`;
    }
    return baseMsg;
  }

  private async toolGit(gitArgs: string[]): Promise<string> {
    const { stdout, stderr } = await execFileAsync('git', gitArgs, {
      cwd: this.mapper.hostRoot,
      env: this.mapper.buildSanitizedEnv(),
      timeout: 15000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    const combined = (stdout || stderr).trim();
    return combined || '(clean)';
  }

  private async toolPeerConsult(args: Record<string, unknown>): Promise<string> {
    if (!this.ctx.consultPeer) {
      throw new Error('peer_consult is not enabled for this run.');
    }
    const maxCalls = this.ctx.maxPeerConsults ?? 4;
    if (this.peerConsultCount >= maxCalls) {
      throw new Error(`Peer consultation limit reached (${maxCalls} calls per run) to prevent infinite loops.`);
    }

    const peer = String(args.peer ?? '');
    if (peer !== 'codex-local' && peer !== 'gemini-local') {
      throw new Error(`Invalid peer '${peer}'. Must be 'codex-local' or 'gemini-local'.`);
    }
    const question = String(args.question ?? '').trim();
    if (!question) {
      throw new Error('question is required for peer_consult.');
    }

    const files = Array.isArray(args.files)
      ? args.files
          .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
          .map((f) => this.mapper.toVirtualPath(this.mapper.toHostPath(f)))
      : undefined;

    this.peerConsultCount += 1;
    const res = await this.ctx.consultPeer({
      peer,
      question,
      files,
      includeGitDiff: Boolean(args.includeGitDiff),
      blind: Boolean(args.blind),
    });

    const PEER_CONSULT_MAX_CHARS = 60_000;
    const body = res.response.trim() || '(no response)';
    const header = `[Peer response from ${res.peer} · status=${res.ok ? 'ok' : 'error'}]`;
    const rendered =
      body.length > PEER_CONSULT_MAX_CHARS
        ? `${body.slice(0, PEER_CONSULT_MAX_CHARS)}\n\n[...内容过长，已保留前 ${PEER_CONSULT_MAX_CHARS} 字符，原全文共 ${body.length} 字符]`
        : body;
    return `${header}\n\n${rendered}`;
  }

  private async toolPeerDispatch(args: Record<string, unknown>): Promise<string> {
    if (!this.ctx.dispatchPeer || this.ctx.permission === 'read-only') {
      throw new Error('peer_dispatch is not enabled for this run.');
    }
    const maxCalls = this.ctx.maxPeerDispatches ?? 4;
    if (this.dispatchedRunIds.size >= maxCalls) {
      throw new Error(`Peer dispatch limit reached (${maxCalls} per run). Ask the user before dispatching more work.`);
    }
    const peer = String(args.peer ?? '');
    if (peer !== 'codex-local' && peer !== 'gemini-local') {
      throw new Error(`Invalid peer '${peer}'. Must be 'codex-local' or 'gemini-local'.`);
    }
    if (peer === this.ctx.provider) {
      throw new Error('A model cannot dispatch work to itself.');
    }
    const instruction = String(args.instruction ?? '').trim();
    if (!instruction) throw new Error('instruction is required for peer_dispatch.');
    const sessionStrategy = args.sessionStrategy === 'resume' ? 'resume' : 'fresh';

    const res = await this.ctx.dispatchPeer({ peer, instruction, sessionStrategy });
    this.dispatchedRunIds.add(res.runId);
    return [
      `[Dispatched to ${res.peer} · runId=${res.runId}]`,
      'The run is now visible in the chat and executes in the background on its own lane.',
      'Call peer_dispatch_status with this runId to check progress or read the result.',
    ].join('\n');
  }

  private toolPeerDispatchStatus(args: Record<string, unknown>): string {
    if (!this.ctx.getPeerRunStatus) throw new Error('peer_dispatch_status is not enabled for this run.');
    const runId = String(args.runId ?? '').trim();
    if (!runId) throw new Error('runId is required for peer_dispatch_status.');
    // Scope (same chat only) is enforced by the orchestrator-side handler.
    const s = this.ctx.getPeerRunStatus(runId);
    if (!s) throw new Error(`Run not found in this chat: ${runId}`);
    const lines = [
      `[Dispatch status · ${s.provider} · runId=${s.runId}]`,
      `status: ${s.status}`,
      `needsUserConfirmation: ${s.needsConfirmation}`,
    ];
    if (s.errorMessage) lines.push(`error: ${s.errorMessage}`);
    const text = s.finalText.trim();
    if (text) {
      const PEER_DISPATCH_MAX_CHARS = 40_000;
      if (text.length > PEER_DISPATCH_MAX_CHARS) {
        const head = text.slice(0, 28_000);
        const tail = text.slice(-10_000);
        lines.push(
          '',
          `${head}\n\n[...中间内容过长已略去（原全文共 ${text.length} 字符，保留首 28000 字与尾 10000 字）...]\n\n${tail}`,
        );
      } else {
        lines.push('', text);
      }
    } else if (s.status === 'running') {
      lines.push('', '(still running, no final reply yet)');
    }
    return lines.join('\n');
  }

  private async toolPeerDispatchCancel(args: Record<string, unknown>): Promise<string> {
    if (!this.ctx.cancelPeerDispatch || this.ctx.permission === 'read-only') {
      throw new Error('peer_dispatch_cancel is not enabled for this run.');
    }
    const runId = String(args.runId ?? '').trim();
    if (!runId) throw new Error('runId is required for peer_dispatch_cancel.');
    if (!this.dispatchedRunIds.has(runId)) {
      throw new Error(
        `Permission denied: runId '${runId}' was not dispatched by this run. You can only cancel sub-runs you yourself started via peer_dispatch.`,
      );
    }
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, 200) : undefined;
    const res = await this.ctx.cancelPeerDispatch(runId, reason);
    return JSON.stringify(res, null, 2);
  }

  private async toolShell(args: Record<string, unknown>): Promise<string> {
    const command = String(args.command ?? '').trim();
    if (!command) throw new Error('command is required');
    const cwd = this.mapper.toHostPath(String(args.cwd ?? '/workspace'));
    const timeoutMs = Math.min(120000, Math.max(1000, Number(args.timeoutMs ?? 60000)));

    if (this.ctx.permission === 'guided') {
      const isHighRisk = HIGH_RISK_SHELL_RE.test(command);
      const isReadOnlySafe = isSafeReadOnlyShellCommand(command);
      if (!isReadOnlySafe && (!this.shellApprovedForRun || isHighRisk)) {
        const decision = await this.ctx.requestApproval({
          runId: this.ctx.runId,
          provider: this.ctx.provider,
          toolName: 'workspace_shell',
          riskLevel: isHighRisk ? 'high' : 'medium',
          summary: `执行工作区命令: ${command}`,
          payload: {
            command,
            cwd: this.mapper.toVirtualPath(cwd),
          },
        });
        if (decision === 'deny') {
          throw new Error('User denied workspace_shell execution.');
        }
        if (decision === 'allow-run' && !isHighRisk) {
          this.shellApprovedForRun = true;
        }
      }
    }

    const shellCmd = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
    const shellArgs =
      process.platform === 'win32'
        ? ['-NoProfile', '-NonInteractive', '-Command', command]
        : ['-c', command];

    return await new Promise<string>((resolve) => {
      const child = spawn(shellCmd, shellArgs, {
        cwd,
        env: this.mapper.buildSanitizedEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.activeShellChildren.add(child);

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let aborted = false;

      const timer = setTimeout(() => {
        timedOut = true;
        // Kill the entire process tree (powershell + spawned MATLAB/python children) to prevent orphan processes
        killProcessTree(child, `workspace_shell:timeout(${timeoutMs}ms)`);
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        killProcessTree(child, `workspace_shell:abort:${this.ctx.runId}`);
      };
      this.ctx.abortSignal?.addEventListener('abort', onAbort, { once: true });

      const MAX_SHELL_STDOUT = this.ctx.contextMemoryBridge ? 512_000 : 64_000;
      const MAX_SHELL_STDERR = this.ctx.contextMemoryBridge ? 128_000 : 32_000;
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');

      child.stdout?.on('data', (d: Buffer) => {
        if (stdout.length < MAX_SHELL_STDOUT) stdout += stdoutDecoder.write(d);
      });
      child.stderr?.on('data', (d: Buffer) => {
        if (stderr.length < MAX_SHELL_STDERR) stderr += stderrDecoder.write(d);
      });

      const finish = (code: number | null) => {
        clearTimeout(timer);
        this.ctx.abortSignal?.removeEventListener('abort', onAbort);
        this.activeShellChildren.delete(child);
        if (stdout.length < MAX_SHELL_STDOUT) stdout += stdoutDecoder.end();
        if (stderr.length < MAX_SHELL_STDERR) stderr += stderrDecoder.end();
        const exitCode = aborted ? 130 : timedOut ? 124 : (code ?? 1);
        const cleanStdout = this.mapper.sanitizeOutput(stdout.slice(0, MAX_SHELL_STDOUT));
        const cleanStderr = this.mapper.sanitizeOutput(stderr.slice(0, MAX_SHELL_STDERR));
        const harnessHint =
          this.ctx.computeBridge && DETACHED_LAUNCH_HINT_RE.test(command)
            ? 'Detached process launch detected in workspace_shell (invisible to activeJobs & completion watch). Local compute_run now runs fully detached with disk-file logging and survives The Team restarts — prefer compute_run for long jobs.'
            : undefined;

        if (this.ctx.contextMemoryBridge && cleanStdout.length + cleanStderr.length > 12_000) {
          const combinedParts: string[] = [];
          if (cleanStdout) combinedParts.push(`[STDOUT]\n${cleanStdout}`);
          if (cleanStderr) combinedParts.push(`[STDERR]\n${cleanStderr}`);
          const virt = this.ctx.contextMemoryBridge.virtualizeOutput({
            sourceTool: 'workspace_shell',
            label: command.slice(0, 120),
            content: combinedParts.join('\n\n'),
            thresholdChars: 12_000,
          });
          if (virt.virtualized) {
            resolve(
              JSON.stringify({
                exitCode,
                timedOut,
                virtualized: true,
                outputId: virt.outputId,
                totalChars: virt.totalChars,
                totalLines: virt.totalLines,
                chunkCount: virt.chunkCount,
                summary: virt.summaryText,
                ...(harnessHint ? { harnessHint } : {}),
              }),
            );
            return;
          }
        }

        const payload: Record<string, unknown> = {
          exitCode,
          timedOut,
          stdout: cleanStdout.slice(0, 64_000),
          stderr: cleanStderr.slice(0, 32_000),
        };
        if (harnessHint) {
          payload.harnessHint = harnessHint;
        }
        resolve(JSON.stringify(payload));
      };

      child.on('error', (err) => {
        stderr += `\n${err.message}`;
        finish(1);
      });
      child.on('close', (code) => finish(code));
    });
  }

  private async toolReadAttachment(args: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
    const rawName = String(args.filename ?? '').trim();
    if (!rawName || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
      throw new Error('Invalid attachment filename: must be a single-segment filename.');
    }

    // 1. First check current-turn explicit attachment metadata (also handles >50MB local files referenced directly without copying into attachmentsDir).
    const directAtt = (this.ctx.attachments ?? []).find(
      (a) => a.id === rawName || a.name.toLowerCase() === rawName.toLowerCase(),
    );
    let targetName = directAtt?.id ?? rawName;
    let resolved: string | null = directAtt?.localPath ? path.resolve(directAtt.localPath) : null;

    if (resolved) {
      try {
        await fs.access(resolved);
      } catch {
        resolved = null;
      }
    }

    // 2. Fall back to workspace attachmentsDir lookup
    if (!resolved) {
      if (!this.ctx.attachmentsDir) {
        throw new Error('Attachments directory is not configured for this run.');
      }
      targetName = rawName;
      const candidate = path.resolve(path.join(this.ctx.attachmentsDir, targetName));
      if (!candidate.startsWith(path.resolve(this.ctx.attachmentsDir))) {
        throw new Error('Attachment path escapes sandbox.');
      }
      try {
        await fs.access(candidate);
        resolved = candidate;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        // Fallback: if model passed the display name (e.g. "image.png") instead of "<uuid8>-image.png",
        // look up stored files in attachmentsDir so it never needs to shell out to discover filenames.
        let entries: string[] = [];
        try {
          entries = await fs.readdir(this.ctx.attachmentsDir);
        } catch {
          entries = [];
        }
        const suffix = `-${rawName}`.toLowerCase();
        const matches = entries.filter((f) => f.toLowerCase().endsWith(suffix));
        if (matches.length === 1) {
          targetName = matches[0];
          resolved = path.resolve(path.join(this.ctx.attachmentsDir, targetName));
        } else {
          const withMtime = await Promise.all(
            (matches.length > 0 ? matches : entries).map(async (name) => {
              try {
                const st = await fs.stat(path.join(this.ctx.attachmentsDir!, name));
                return { name, mtimeMs: st.mtimeMs };
              } catch {
                return { name, mtimeMs: 0 };
              }
            }),
          );
          withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
          const recent = withMtime.slice(0, 10).map((x) => x.name);
          throw new Error(
            recent.length > 0
              ? `Attachment "${rawName}" not found directly. Available stored attachment filenames (newest first): ${recent.join(', ')}. Call workspace_read_attachment with one of these exact filenames.`
              : `Attachment "${rawName}" not found (attachments directory is empty).`,
          );
        }
      }
    }

    const displayName = directAtt?.name ?? targetName;
    if (await isActualVideoFile(resolved, displayName)) {
      const { blocks } = await inspectVideoWithFrames(resolved, displayName, {
        frameCount: typeof args.frameCount === 'number' ? args.frameCount : undefined,
        startSec: typeof args.startSec === 'number' ? args.startSec : undefined,
        endSec: typeof args.endSec === 'number' ? args.endSec : undefined,
      });
      return blocks;
    }

    if (isExtractableDocumentPath(resolved) || isExtractableDocumentPath(displayName)) {
      const extracted = await extractDocumentTextAsync(resolved, displayName);
      if (extracted) {
        const lines = extracted.text.split(/\r?\n/);
        const hasLineArgs = typeof args.startLine === 'number' || typeof args.endLine === 'number';
        const start = Math.max(1, Number(args.startLine ?? 1));
        const end = hasLineArgs
          ? Math.min(lines.length, Number(args.endLine ?? Math.min(lines.length, start + 399)))
          : lines.length;
        const body = hasLineArgs
          ? lines
              .slice(start - 1, end)
              .map((l, idx) => `${start + idx}: ${l}`)
              .join('\n')
          : extracted.text.slice(0, 64000);
        const header = `[Extracted ${extracted.format.toUpperCase()} text from attachment "${displayName}" — ${lines.length} lines]`;
        return [{ type: 'text', text: this.mapper.sanitizeOutput(`${header}\n${body}`) }];
      }
      return [
        {
          type: 'text',
          text: `[Unable to extract text from document attachment "${displayName}" — file may be encrypted, corrupted, or no PDF extractor is installed locally.]`,
        },
      ];
    }

    const buf = await fs.readFile(resolved);
    const ext = path.extname(targetName).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    if (mimeType) {
      return [
        { type: 'image', data: buf.toString('base64'), mimeType },
        { type: 'text', text: `Loaded image attachment ${targetName} (${buf.length} bytes).` },
      ];
    }
    if (buf.includes(0)) {
      return [
        {
          type: 'text',
          text: `[Binary attachment: ${displayName} (${buf.length} bytes) — cannot display raw binary bytes as UTF-8 text.]`,
        },
      ];
    }
    const text = buf.toString('utf8').slice(0, 64000);
    return [{ type: 'text', text: this.mapper.sanitizeOutput(text) }];
  }
}
