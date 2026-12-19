import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  COLAB_COMPUTE_NODE_ID,
  type ColabAccelerator,
  type ComputeJobKind,
  type ComputeNode,
  type ComputeNodeMetrics,
  type NasPullInput,
  type NasPushInput,
  type NasStorageConfig,
  type RunComputeJobInput,
  type SaveComputeNodeInput,
  type SaveGDriveStorageInput,
  type SaveNasStorageInput,
  type SharedStorageSelector,
} from '@theteam/shared';
import {
  ComputeManager,
  computeWorkspaceSubdir,
  getBundledComputeAgentVersion,
} from './compute-manager.js';
import { NasStorageManager } from './nas-storage.js';
import { GDriveStorageManager } from './gdrive-storage.js';
import {
  extractReferencedPs1Paths,
  lintPowerShellScript,
  resolveWorkspacePs1Path,
} from './ps-lint.js';
import { HarnessStore } from '../storage/workspace-store.js';
import {
  checkForAppUpdate,
  getAppUpdateProgress,
  startDownloadAndInstallUpdate,
} from '../runtime/updater.js';

export const DEFAULT_COMPUTE_CLIENT_PORT = 47980;
const COMPUTE_CLIENT_SETTINGS_KEY = 'compute_client_settings';

export interface ComputeClientSettings {
  defaultWorkspaceDir?: string;
  defaultNodeId?: string;
}

export interface ComputeClientServerOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  version?: string;
  cliScriptPath?: string;
  nodeExecPath?: string;
}

export interface ComputeClientServerHandle {
  host: string;
  port: number;
  url: string;
  store: HarnessStore;
  compute: ComputeManager;
  nasStorage: NasStorageManager;
  gdriveStorage: GDriveStorageManager;
  close: () => Promise<void>;
}

function setCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, Mcp-Session-Id');
  if (req.headers['access-control-request-private-network'] === 'true') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
  });
  res.end(buf);
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > 32 * 1024 * 1024) {
      throw new Error('Request body too large');
    }
    chunks.push(b);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

function deriveSubdirFromWorkspaceDir(workspaceDir?: string, explicitSubdir?: string): string {
  if (explicitSubdir?.trim()) return explicitSubdir.trim();
  if (!workspaceDir?.trim()) return 'workspaces/default';
  const clean = path.resolve(workspaceDir.trim());
  const base = path.basename(clean) || 'project';
  const hash = createHash('sha256').update(clean.toLowerCase()).digest('hex').slice(0, 8);
  return computeWorkspaceSubdir(hash, base);
}

function resolveTargetNodeId(
  store: HarnessStore,
  requestedNodeId?: string,
  defaultNodeId?: string,
): string {
  const clean = (requestedNodeId ?? '').trim();
  if (clean === 'local') return 'local';
  if (clean === COLAB_COMPUTE_NODE_ID || clean.toLowerCase() === 'colab') return COLAB_COMPUTE_NODE_ID;
  const nodes = store.listComputeNodes();
  if (clean && clean !== 'auto') {
    const exact = nodes.find((n) => n.id === clean || n.name === clean);
    if (exact) return exact.id;
    throw new Error(`未找到算力节点: ${clean}`);
  }
  if (defaultNodeId === COLAB_COMPUTE_NODE_ID && store.getColabComputePreferences().enabled) {
    return COLAB_COMPUTE_NODE_ID;
  }
  if (defaultNodeId) {
    const pref = nodes.find((n) => n.id === defaultNodeId);
    if (pref) return pref.id;
  }
  if (nodes.length > 0) return nodes[0].id;
  if (store.getColabComputePreferences().enabled) return COLAB_COMPUTE_NODE_ID;
  return 'local';
}

export function buildAiIntegrationKit(params: {
  port: number;
  nodes: ComputeNode[];
  metricsByNode: Record<string, ComputeNodeMetrics>;
  localMetrics?: ComputeNodeMetrics;
  workspaceDir?: string;
  preferredNodeId?: string;
  cliScriptPath?: string;
  nodeExecPath?: string;
  nasConfig?: NasStorageConfig;
  colabMetrics?: ComputeNodeMetrics;
}): {
  bridgeUrl: string;
  mcpUrl: string;
  promptText: string;
  skillMarkdown: string;
  mcpConfigJson: string;
  claudeCodeMcpCommand: string;
} {
  const bridgeUrl = `http://127.0.0.1:${params.port}`;
  const mcpUrl = `${bridgeUrl}/mcp`;
  const wsDir = params.workspaceDir?.trim() || '<你的本地项目绝对路径>';
  const targetNode =
    (params.preferredNodeId && params.nodes.find((n) => n.id === params.preferredNodeId)) ||
    params.nodes[0] ||
    null;

  const nodeLines: string[] = [];
  if (params.localMetrics) {
    const lm = params.localMetrics;
    const gpuStr =
      lm.gpus.length > 0
        ? lm.gpus
            .map((g) => `${g.name} (${(g.memoryTotalMiB / 1024).toFixed(0)}GB VRAM)`)
            .join(', ')
        : '无独立 NVIDIA GPU';
    nodeLines.push(
      `- nodeId="local"（本机设备）：${lm.cpuCores ?? '?'} 核 CPU，内存 ${lm.memoryTotalMB ? (lm.memoryTotalMB / 1024).toFixed(0) : '?'}GB，GPU: ${gpuStr}`,
    );
  }
  for (const n of params.nodes) {
    const m = params.metricsByNode[n.id];
    const roleTag = n.role === 'member' && n.memberUserId ? ` · 成员隔离 @${n.memberUserId}` : '';
    if (m?.online) {
      const gpuStr =
        m.gpus.length > 0
          ? m.gpus
              .map(
                (g) =>
                  `${g.name} (${((g.memoryTotalMiB - g.memoryUsedMiB) / 1024).toFixed(1)}/${(g.memoryTotalMiB / 1024).toFixed(0)}GB 可用, 利用率 ${g.utilizationPct}%)`,
              )
              .join('; ')
          : 'CPU 多核节点';
      const runtimes = [
        m.runtimes.matlab ? 'MATLAB' : null,
        m.runtimes.python ? 'Python' : null,
      ]
        .filter(Boolean)
        .join(' / ');
      nodeLines.push(
        `- nodeId="${n.id}"（${n.name}${roleTag}，在线）：${m.cpuCores ?? '?'} 核 CPU（当前 ${m.cpuPercent ?? '?'}%），GPU: ${gpuStr}${runtimes ? `，环境: ${runtimes}` : ''}，全机运行中任务=${m.activeJobsCount}`,
      );
    } else {
      nodeLines.push(
        `- nodeId="${n.id}"（${n.name}${roleTag}，${m ? '当前离线' : '待检测'}，可先调用状态接口探测）`,
      );
    }
  }

  if (params.colabMetrics?.online) {
    const cm = params.colabMetrics;
    const bal =
      cm.colab?.balanceUnits !== undefined ? `，余额 ${cm.colab.balanceUnits.toFixed(2)} CCU` : '';
    nodeLines.push(
      `- nodeId="colab"（Google Colab 云端 GPU，在线）：默认 ${cm.colab?.defaultAccelerator ?? 'L4'}${cm.colab?.highMem ? ' 大内存' : ''}${bal}，环境: Python / CUDA / Shell（不支持商业版 MATLAB；任务完成后自动销毁云端 VM 止损；支持 \`colabAccelerator\` 参数按需选 CPU/T4/L4/A100/H100）`,
    );
  }

  const defaultNodeId =
    params.preferredNodeId === COLAB_COMPUTE_NODE_ID && params.colabMetrics?.online
      ? COLAB_COMPUTE_NODE_ID
      : targetNode?.id ?? (params.colabMetrics?.online ? COLAB_COMPUTE_NODE_ID : 'local');
  const defaultNodeLabel =
    defaultNodeId === COLAB_COMPUTE_NODE_ID
      ? 'Google Colab 云端 GPU (nodeId="colab")'
      : targetNode
        ? `${targetNode.name} (nodeId="${targetNode.id}")`
        : '本机设备 (nodeId="local")';

  const hasCli = Boolean(params.cliScriptPath && params.nodeExecPath);
  const cliInvoke = hasCli
    ? `"${params.nodeExecPath}" "${params.cliScriptPath}"`
    : null;

  const promptLines = [
    '# 实验室远程算力桥接入说明（The Team Compute）',
    '',
    `我本机正在运行 **The Team Compute 算力桥**（地址 \`${bridgeUrl}\`），已经打通实验室算力机的加密通道与增量文件同步。`,
    '当你需要执行耗时较长的 MATLAB (-batch)、Python 训练/仿真、参数扫描或 GPU 计算时，**不要阻塞在我本机命令行里死等**，请直接通过下方算力桥提交计算任务：',
    '',
    '## 可用算力设备',
    ...nodeLines,
    '',
    `- 默认优先算力节点：\`${defaultNodeLabel}\``,
    `- 当前本地项目目录：\`${wsDir}\``,
    '',
    '## 调用方式（推荐优先使用 MCP，若当前 AI 不支持 MCP 则直接用终端/HTTP 调用）',
    '',
    '### 1. 查看所有设备实时 CPU / 显存 / 忙碌状态（提交大任务前先看是否空闲）',
    ...(cliInvoke
      ? ['```powershell', `& ${cliInvoke} status`, '```']
      : ['```powershell', `Invoke-RestMethod -Uri "${bridgeUrl}/api/compute/status"`, '```']),
    '',
    '### 2. 自动增量同步代码 + 提交计算任务（≤30s 原地返回结果，>30s 自动转后台不超时）',
    ...(cliInvoke
      ? [
          '```powershell',
          `& ${cliInvoke} run --node "${defaultNodeId}" --kind matlab --dir "${wsDir}" --label "仿真任务" --cmd "disp(gpuDevice)" --wait 30`,
          '```',
          '（`--kind` 支持 `matlab` / `python` / `shell`；如需完成后自动把结果图/CSV拉回本地，可追加 `--pull "results/fig1.png,results/out.csv"`）',
        ]
      : [
          '```powershell',
          `$body = [Text.Encoding]::UTF8.GetBytes((@{ nodeId = "${defaultNodeId}"; kind = "matlab"; command = "disp(gpuDevice)"; label = "仿真任务"; workspaceDir = "${wsDir}"; syncWorkspace = $true; waitSeconds = 30; pullPaths = @() } | ConvertTo-Json -Compress))`,
          `Invoke-RestMethod -Method Post -Uri "${bridgeUrl}/api/compute/execute" -ContentType "application/json; charset=utf-8" -Body $body`,
          '```',
        ]),
    '',
    '### 3. 查看后台任务实时日志 / 终止任务 / 拉回结果文件',
    ...(cliInvoke
      ? [
          '```powershell',
          `& ${cliInvoke} logs "${defaultNodeId}" "<jobId>" --offset 0`,
          `& ${cliInvoke} pull "${defaultNodeId}" --dir "${wsDir}" --files "results/fig1.png,results/summary.csv"`,
          `& ${cliInvoke} kill "${defaultNodeId}" "<jobId>"`,
          '```',
        ]
      : [
          `- 查日志：\`GET ${bridgeUrl}/api/compute/nodes/${defaultNodeId}/jobs/<jobId>/logs?offset=0\``,
          `- 拉结果：\`POST ${bridgeUrl}/api/compute/nodes/${defaultNodeId}/sync-pull\`（JSON: \`{"workspaceDir":"${wsDir}","paths":["results/fig1.png"]}\`，自动拉到 \`compute_outputs/\`）`,
          `- 强杀进程树：\`POST ${bridgeUrl}/api/compute/nodes/${defaultNodeId}/jobs/<jobId>/kill\``,
        ]),
    '',
    '## 重要协作约束',
    '1. 代码编辑、git 与 1~5 秒轻量检查仍在我本机执行；多分钟或高显存计算提交到远程算力机。',
    '2. 提交任务前先检查 CPU / 显存占用，避免和实验室其他同学正在跑的大任务撞车。',
    '3. 若 `execute` 返回 `status: "running"`，说明任务已在算力机后台脱离运行，请告知我 `jobId` 并停止高频轮询；如需查看进展再按需查一次日志。',
    '4. 共享大型只读数据集位于算力机环境变量 `THETEAM_DATASETS_DIR` 中，切勿把大数据集复制到代码目录里同步上传。',
    ...(params.nasConfig?.enabled && params.nasConfig.host
      ? [
          '',
          `## NAS 共享中转与结果归档（${params.nasConfig.name} · SFTP ${params.nasConfig.host}:${params.nasConfig.port}）`,
          `- 本算力桥已接入实验室 NAS 中转目录（\`/_inbox\` 放跨机共享输入数据，\`/projects\` 放按项目/成员归档的计算结果，\`/_staging\` 临时中转）${params.nasConfig.smbBrowsePath ? `；Windows 文件资源管理器可直接打开 \`${params.nasConfig.smbBrowsePath}\`` : ''}。`,
          '- 可用 MCP 工具 / HTTP 接口：`compute_nas_list`（`GET /api/nas/list?path=/`）、`compute_nas_push`（`POST /api/nas/push`，支持直接从算力机直推大结果上 NAS）、`compute_nas_pull`（`POST /api/nas/pull`，支持把 NAS 数据集直接拉到本机或指定算力机）。',
        ]
      : []),
  ];

  const promptText = promptLines.join('\n');

  const skillMarkdown = [
    '---',
    'name: lab-compute-bridge',
    'description: Dispatch heavy MATLAB/Python/GPU compute jobs to the connected lab compute workstation via local The Team Compute bridge (http://127.0.0.1:' +
      params.port +
      ').',
    '---',
    '',
    promptText,
    '',
  ].join('\n');

  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        'theteam-compute': {
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );

  const claudeCodeMcpCommand = `claude mcp add --transport http theteam-compute ${mcpUrl}`;

  return {
    bridgeUrl,
    mcpUrl,
    promptText,
    skillMarkdown,
    mcpConfigJson,
    claudeCodeMcpCommand,
  };
}

const MCP_TOOLS_SPEC = [
  {
    name: 'compute_status',
    description:
      'Query live CPU, RAM, NVIDIA GPU VRAM/utilization, installed runtimes (MATLAB/Python), and active job count for local machine and connected remote compute workstations. Always check before launching heavy GPU/CPU jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: {
          type: 'string',
          description: 'Optional specific nodeId (or "local"). Omit to inspect all connected nodes.',
        },
      },
    },
  },
  {
    name: 'compute_run',
    description:
      'Incrementally sync local workspace files (SHA-256 diff, <=5MB code files) to the compute node and launch a detached MATLAB (-batch), Python, or Shell job. Returns full output inline if completed within waitSeconds (default 30s); otherwise returns jobId while continuing detached in the background.',
    inputSchema: {
      type: 'object',
      required: ['kind', 'command'],
      properties: {
        nodeId: {
          type: 'string',
          description: 'Target compute nodeId, "colab" (Google Colab Cloud GPU, Python/Shell only), "auto" (default remote node), or "local".',
        },
        colabAccelerator: {
          type: 'string',
          enum: ['CPU', 'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1'],
          description: 'Optional Google Colab accelerator override when nodeId="colab".',
        },
        colabHighMem: {
          type: 'boolean',
          description: 'Optional Google Colab high-RAM shape override when nodeId="colab".',
        },
        kind: {
          type: 'string',
          enum: ['matlab', 'python', 'shell'],
          description: 'Execution runtime.',
        },
        command: {
          type: 'string',
          description: 'MATLAB expression (for -batch), Python script/code, or shell command.',
        },
        label: {
          type: 'string',
          description: 'Short human-readable job label.',
        },
        workspaceDir: {
          type: 'string',
          description: 'Absolute local project folder to sync before running (and pull outputs into).',
        },
        subdir: {
          type: 'string',
          description: 'Optional remote workspace subdirectory override.',
        },
        syncWorkspace: {
          type: 'boolean',
          description: 'Whether to incrementally sync workspaceDir before running (default true).',
        },
        waitSeconds: {
          type: 'number',
          description: 'Seconds to wait inline for quick completion before returning running status (0..90, default 30).',
        },
        pullPaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative output file paths (plots/CSVs) to auto-pull when finished inline.',
        },
      },
    },
  },
  {
    name: 'compute_job_logs',
    description: 'Fetch incremental output logs and current status of a compute job.',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        nodeId: { type: 'string', description: 'Compute nodeId (or "local", or "auto").' },
        jobId: { type: 'string', description: 'Job ID returned by compute_run.' },
        offset: { type: 'number', description: 'Byte offset to read from (default 0).' },
      },
    },
  },
  {
    name: 'compute_kill_job',
    description: 'Terminate a running compute job and its entire child process tree cleanly.',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        nodeId: { type: 'string', description: 'Compute nodeId (or "local", or "auto").' },
        jobId: { type: 'string', description: 'Job ID to terminate.' },
      },
    },
  },
  {
    name: 'compute_sync_pull',
    description:
      'Pull result files (images, CSVs, logs, <=25MB each) from the remote compute node into <workspaceDir>/compute_outputs/.',
    inputSchema: {
      type: 'object',
      required: ['paths'],
      properties: {
        nodeId: { type: 'string', description: 'Remote compute nodeId (or "auto").' },
        workspaceDir: { type: 'string', description: 'Local project directory to receive pulled files.' },
        subdir: { type: 'string', description: 'Optional remote workspace subdirectory override.' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relative paths inside remote workspace to download.',
        },
        destDir: {
          type: 'string',
          description: 'Destination subfolder inside workspaceDir (default "compute_outputs").',
        },
      },
    },
  },
  {
    name: 'compute_nas_list',
    description:
      'List directories and files inside the configured shared storage hub (Lab NAS SFTP or Google Drive sandbox, roots: /_inbox, /projects, /_staging).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Remote path (default "/").',
        },
        storage: {
          type: 'string',
          enum: ['auto', 'nas', 'gdrive'],
          description: 'Optional storage backend ("auto", "nas", or "gdrive").',
        },
      },
    },
  },
  {
    name: 'compute_nas_push',
    description:
      'Archive compute job outputs or local/remote workspace files directly to the configured shared storage hub (Lab NAS or Google Drive) with resumable upload and manifest.json.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: 'Source node ("local" or remote compute nodeId, default "local").' },
        storage: { type: 'string', enum: ['auto', 'nas', 'gdrive'], description: 'Optional target relay ("auto", "nas", or "gdrive").' },
        jobId: { type: 'string', description: 'Optional completed jobId to archive directly from that node.' },
        workspaceDir: { type: 'string', description: 'Local project directory (when nodeId is "local").' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Optional relative paths to upload.' },
        label: { type: 'string', description: 'Short descriptive archive label.' },
        remoteDir: { type: 'string', description: 'Optional explicit destination path under /_inbox, /projects, or /_staging.' },
        minFileSizeMb: { type: 'number', description: 'Minimum file size filter in MB (default 0).' },
      },
    },
  },
  {
    name: 'compute_nas_pull',
    description:
      'Download a file or folder from the configured shared storage hub (Lab NAS or Google Drive) directly onto the local PC or a remote compute node.',
    inputSchema: {
      type: 'object',
      required: ['remotePath'],
      properties: {
        remotePath: { type: 'string', description: 'Remote shared storage file or directory path.' },
        nodeId: { type: 'string', description: 'Target node ("local" or remote compute nodeId, default "local").' },
        storage: { type: 'string', enum: ['auto', 'nas', 'gdrive'], description: 'Optional source relay ("auto", "nas", or "gdrive").' },
        destDir: { type: 'string', description: 'Optional destination folder.' },
      },
    },
  },
];

export async function startComputeClientServer(
  options: ComputeClientServerOptions = {},
): Promise<ComputeClientServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.THETEAM_COMPUTE_PORT ?? DEFAULT_COMPUTE_CLIENT_PORT);
  const store = new HarnessStore(options.dataDir);
  const compute = new ComputeManager(store);
  const nasStorage = new NasStorageManager(store, compute);
  const gdriveStorage = new GDriveStorageManager(store, compute);

  const readSettings = (): ComputeClientSettings => {
    const raw = store.getAppSetting<ComputeClientSettings>(COMPUTE_CLIENT_SETTINGS_KEY);
    return raw && typeof raw === 'object' ? raw : {};
  };

  const writeSettings = (patch: Partial<ComputeClientSettings>): ComputeClientSettings => {
    const next: ComputeClientSettings = {
      ...readSettings(),
      ...(patch.defaultWorkspaceDir !== undefined
        ? { defaultWorkspaceDir: patch.defaultWorkspaceDir?.trim() || undefined }
        : {}),
      ...(patch.defaultNodeId !== undefined
        ? { defaultNodeId: patch.defaultNodeId?.trim() || undefined }
        : {}),
    };
    store.setAppSetting(COMPUTE_CLIENT_SETTINGS_KEY, next);
    return next;
  };

  const executeUnifiedJob = async (input: {
    nodeId?: string;
    kind: ComputeJobKind;
    command: string;
    label?: string;
    workspaceDir?: string;
    subdir?: string;
    syncWorkspace?: boolean;
    waitSeconds?: number;
    pullPaths?: string[];
    colabAccelerator?: ColabAccelerator;
    colabHighMem?: boolean;
  }) => {
    const settings = readSettings();
    const effectiveWsDir = input.workspaceDir?.trim() || settings.defaultWorkspaceDir?.trim() || '';
    const targetNodeId = resolveTargetNodeId(store, input.nodeId, settings.defaultNodeId);
    const isLocal = targetNodeId === 'local';
    const isColab = targetNodeId === COLAB_COMPUTE_NODE_ID;
    const remoteSubdir = isColab
      ? '/content/workspace'
      : deriveSubdirFromWorkspaceDir(effectiveWsDir || undefined, input.subdir);

    let syncInfo:
      | { remoteSubdir: string; uploadedCount: number; skippedUnchanged: number; skippedLarge: number }
      | undefined;

    if (!isLocal && !isColab && input.syncWorkspace !== false && effectiveWsDir && fs.existsSync(effectiveWsDir)) {
      const synced = await compute.pushWorkspaceToNode(targetNodeId, effectiveWsDir, remoteSubdir);
      syncInfo = {
        remoteSubdir,
        uploadedCount: synced.uploadedFiles.length,
        skippedUnchanged: synced.skippedUnchangedCount,
        skippedLarge: synced.skippedLargeCount,
      };
    }

    const job = await compute.runNodeJob(targetNodeId, {
      kind: input.kind,
      command: input.command,
      label: input.label || input.command.slice(0, 60),
      subdir: isLocal ? effectiveWsDir || undefined : remoteSubdir,
      ...(isColab
        ? {
            workspaceRoot: effectiveWsDir || undefined,
            syncWorkspace: input.syncWorkspace !== false,
            pullPaths: input.pullPaths,
            colabAccelerator: input.colabAccelerator,
            colabHighMem: input.colabHighMem,
          }
        : {}),
    });

    const waitSec = Math.min(90, Math.max(0, Number(input.waitSeconds ?? 30) || 0));
    const deadline = Date.now() + waitSec * 1000;
    let status = job.status;
    let exitCode = job.exitCode ?? null;
    let content = '';
    let nextOffset = 0;

    if (waitSec > 0) {
      while (status === 'running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, isLocal ? 600 : 1000));
        try {
          const logRes = await compute.getNodeJobLogs(targetNodeId, job.id, nextOffset);
          if (logRes.content) {
            content += logRes.content;
            nextOffset = logRes.nextOffset;
          }
          status = logRes.job.status;
          exitCode = logRes.job.exitCode ?? null;
          if (status !== 'running') break;
        } catch {
          break;
        }
      }
    }

    let pulledFiles: Array<{ remotePath: string; localVirtualPath: string; size: number }> | undefined;
    if (
      !isLocal &&
      status === 'completed' &&
      input.pullPaths?.length &&
      effectiveWsDir &&
      fs.existsSync(effectiveWsDir)
    ) {
      try {
        const pulled = await compute.pullFilesFromNode(
          targetNodeId,
          effectiveWsDir,
          remoteSubdir,
          input.pullPaths,
          'compute_outputs',
        );
        pulledFiles = pulled.pulledFiles;
      } catch {
        // non-fatal
      }
    }

    const psLintWarnings: string[] = [];
    if (input.kind === 'shell' && effectiveWsDir && fs.existsSync(effectiveWsDir)) {
      for (const ref of extractReferencedPs1Paths(input.command)) {
        const absPs1 = resolveWorkspacePs1Path(effectiveWsDir, ref);
        if (!absPs1) continue;
        try {
          const st = fs.statSync(absPs1);
          if (!st.isFile() || st.size > 512 * 1024) continue;
          const src = fs.readFileSync(absPs1, 'utf8');
          const lint = lintPowerShellScript(src, { checkBom: true });
          for (const w of lint.warnings) {
            psLintWarnings.push(`[${ref}] ${w}`);
          }
        } catch {
          // non-fatal
        }
      }
    }

    const targetNode = isLocal || isColab ? null : store.getComputeNode(targetNodeId);
    return {
      ok: status === 'completed' || status === 'running',
      nodeId: targetNodeId,
      nodeName: isLocal ? '本机设备' : isColab ? 'Google Colab 云端 GPU' : targetNode?.name ?? targetNodeId,
      jobId: job.id,
      status,
      exitCode,
      remoteSubdir: isLocal ? undefined : remoteSubdir,
      sync: syncInfo,
      pulledFiles,
      ...(psLintWarnings.length > 0 ? { psLintWarnings } : {}),
      nextLogOffset: nextOffset,
      outputTail: content.slice(-20_000),
      hint:
        status === 'running'
          ? 'Job is running detached in the background. Use compute_job_logs to inspect progress later without busy-looping.'
          : 'Job finished.',
    };
  };

  const handleMcpToolCall = async (toolName: string, args: Record<string, unknown>) => {
    const settings = readSettings();
    if (toolName === 'compute_status') {
      const requested = typeof args.nodeId === 'string' ? args.nodeId.trim() : '';
      const local = await compute.getLocalMetrics();
      if (requested === 'local') {
        return { local, remoteNodes: [] };
      }
      if (requested === COLAB_COMPUTE_NODE_ID || requested.toLowerCase() === 'colab') {
        return { local, remoteNodes: [await compute.getNodeMetrics(COLAB_COMPUTE_NODE_ID)] };
      }
      const nodes = requested
        ? store.listComputeNodes().filter((n) => n.id === requested || n.name === requested)
        : store.listComputeNodes();
      const remoteNodes = await Promise.all(nodes.map((n) => compute.getNodeMetrics(n.id)));
      if (!requested && store.getColabComputePreferences().enabled) {
        remoteNodes.push(await compute.getNodeMetrics(COLAB_COMPUTE_NODE_ID));
      }
      return { local, remoteNodes };
    }
    if (toolName === 'compute_run') {
      const kindRaw = String(args.kind ?? 'shell');
      const kind: ComputeJobKind = kindRaw === 'matlab' || kindRaw === 'python' ? kindRaw : 'shell';
      return executeUnifiedJob({
        nodeId: typeof args.nodeId === 'string' ? args.nodeId : undefined,
        kind,
        command: String(args.command ?? ''),
        label: typeof args.label === 'string' ? args.label : undefined,
        workspaceDir: typeof args.workspaceDir === 'string' ? args.workspaceDir : undefined,
        subdir: typeof args.subdir === 'string' ? args.subdir : undefined,
        syncWorkspace: typeof args.syncWorkspace === 'boolean' ? args.syncWorkspace : true,
        waitSeconds: typeof args.waitSeconds === 'number' ? args.waitSeconds : undefined,
        pullPaths: Array.isArray(args.pullPaths) ? args.pullPaths.map(String) : undefined,
        colabAccelerator:
          typeof args.colabAccelerator === 'string'
            ? (args.colabAccelerator.toUpperCase() as ColabAccelerator)
            : undefined,
        colabHighMem: typeof args.colabHighMem === 'boolean' ? args.colabHighMem : undefined,
      });
    }
    if (toolName === 'compute_job_logs') {
      const jobId = String(args.jobId ?? '').trim();
      if (!jobId) throw new Error('jobId is required');
      const reqNode =
        typeof args.nodeId === 'string' && args.nodeId.trim()
          ? args.nodeId.trim()
          : jobId.startsWith('loc-')
            ? 'local'
            : jobId.startsWith('colab-')
              ? COLAB_COMPUTE_NODE_ID
              : 'auto';
      const targetNodeId = resolveTargetNodeId(store, reqNode, settings.defaultNodeId);
      const offset = typeof args.offset === 'number' ? args.offset : 0;
      const res = await compute.getNodeJobLogs(targetNodeId, jobId, offset);
      return {
        nodeId: targetNodeId,
        jobId: res.job.id,
        status: res.job.status,
        exitCode: res.job.exitCode ?? null,
        offset: res.offset,
        nextOffset: res.nextOffset,
        truncated: res.truncated,
        content: res.content.slice(-24_000),
      };
    }
    if (toolName === 'compute_kill_job') {
      const jobId = String(args.jobId ?? '').trim();
      if (!jobId) throw new Error('jobId is required');
      const reqNode =
        typeof args.nodeId === 'string' && args.nodeId.trim()
          ? args.nodeId.trim()
          : jobId.startsWith('loc-')
            ? 'local'
            : jobId.startsWith('colab-')
              ? COLAB_COMPUTE_NODE_ID
              : 'auto';
      const targetNodeId = resolveTargetNodeId(store, reqNode, settings.defaultNodeId);
      const job = await compute.killNodeJob(targetNodeId, jobId);
      return { nodeId: targetNodeId, job };
    }
    if (toolName === 'compute_sync_pull') {
      const targetNodeId = resolveTargetNodeId(
        store,
        typeof args.nodeId === 'string' ? args.nodeId : 'auto',
        settings.defaultNodeId,
      );
      if (targetNodeId === 'local') {
        return { nodeId: 'local', pulledFiles: [], failedFiles: [], message: 'Local files are already in workspaceDir.' };
      }
      const wsDir =
        (typeof args.workspaceDir === 'string' && args.workspaceDir.trim()) ||
        settings.defaultWorkspaceDir?.trim();
      if (!wsDir) throw new Error('workspaceDir is required (or set defaultWorkspaceDir in The Team Compute UI)');
      const remoteSubdir = deriveSubdirFromWorkspaceDir(
        wsDir,
        typeof args.subdir === 'string' ? args.subdir : undefined,
      );
      const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
      const destDir = typeof args.destDir === 'string' && args.destDir.trim() ? args.destDir.trim() : 'compute_outputs';
      return compute.pullFilesFromNode(targetNodeId, wsDir, remoteSubdir, paths, destDir);
    }
    if (toolName === 'compute_nas_list') {
      const p = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '/';
      const storageArg =
        args.storage === 'nas' || args.storage === 'gdrive' || args.storage === 'auto'
          ? (args.storage as SharedStorageSelector)
          : undefined;
      const backend = gdriveStorage.resolveBackendForNode('local', storageArg);
      if (backend === 'gdrive') {
        return { ...(await gdriveStorage.listEntries(p)), storageBackend: 'gdrive' };
      }
      return { ...(await nasStorage.listEntries(p)), storageBackend: 'nas' };
    }
    if (toolName === 'compute_nas_push') {
      const rawNode = typeof args.nodeId === 'string' && args.nodeId.trim() ? args.nodeId.trim() : 'local';
      const targetNodeId = rawNode === 'local' ? 'local' : resolveTargetNodeId(store, rawNode, settings.defaultNodeId);
      const storageArg =
        args.storage === 'nas' || args.storage === 'gdrive' || args.storage === 'auto'
          ? (args.storage as SharedStorageSelector)
          : undefined;
      const backend = gdriveStorage.resolveBackendForNode(targetNodeId, storageArg);
      const wsDir =
        (typeof args.workspaceDir === 'string' && args.workspaceDir.trim()) ||
        settings.defaultWorkspaceDir?.trim();
      const payload = {
        nodeId: targetNodeId,
        jobId: typeof args.jobId === 'string' && args.jobId.trim() ? args.jobId.trim() : undefined,
        localDir: targetNodeId === 'local' ? wsDir : undefined,
        paths: Array.isArray(args.paths) ? args.paths.map(String) : undefined,
        label: typeof args.label === 'string' && args.label.trim() ? args.label.trim() : undefined,
        remoteDir: typeof args.remoteDir === 'string' && args.remoteDir.trim() ? args.remoteDir.trim() : undefined,
        minFileSizeMb: typeof args.minFileSizeMb === 'number' ? args.minFileSizeMb : undefined,
      };
      return backend === 'gdrive' ? gdriveStorage.pushToGDrive(payload) : nasStorage.pushToNas(payload);
    }
    if (toolName === 'compute_nas_pull') {
      const rawNode = typeof args.nodeId === 'string' && args.nodeId.trim() ? args.nodeId.trim() : 'local';
      const targetNodeId = rawNode === 'local' ? 'local' : resolveTargetNodeId(store, rawNode, settings.defaultNodeId);
      const storageArg =
        args.storage === 'nas' || args.storage === 'gdrive' || args.storage === 'auto'
          ? (args.storage as SharedStorageSelector)
          : undefined;
      const backend = gdriveStorage.resolveBackendForNode(targetNodeId, storageArg);
      const payload = {
        remotePath: String(args.remotePath ?? ''),
        nodeId: targetNodeId,
        destDir: typeof args.destDir === 'string' && args.destDir.trim() ? args.destDir.trim() : undefined,
      };
      return backend === 'gdrive' ? gdriveStorage.pullFromGDrive(payload) : nasStorage.pullFromNas(payload);
    }
    throw new Error(`Unknown MCP tool: ${toolName}`);
  };

  let actualPort = port;

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(req, res);
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || `${host}:${actualPort}`}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    try {
      // ---- Streamable HTTP JSON-RPC MCP Server (/mcp) ----
      if (pathname === '/mcp') {
        if (method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            protocol: 'mcp-streamable-http',
            server: 'theteam-compute',
            version: options.version || '0.1.36',
            tools: MCP_TOOLS_SPEC.map((t) => t.name),
          });
        }
        if (method !== 'POST') {
          return sendJson(res, 405, { error: 'Method not allowed' });
        }
        const rpc = await readJsonBody<{
          jsonrpc?: string;
          id?: string | number | null;
          method?: string;
          params?: Record<string, unknown>;
        }>(req);

        // Notifications have no id
        if (rpc.id === undefined && rpc.method?.startsWith('notifications/')) {
          res.writeHead(202);
          res.end();
          return;
        }

        const id = rpc.id ?? null;
        try {
          if (rpc.method === 'initialize') {
            return sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: {
                  name: 'theteam-compute',
                  version: options.version || '0.1.36',
                },
              },
            });
          }
          if (rpc.method === 'ping') {
            return sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
          }
          if (rpc.method === 'tools/list') {
            const nasCfg = nasStorage.getConfig();
            const gdriveCfg = gdriveStorage.getConfig();
            const hasSharedStorage =
              (nasCfg.enabled && Boolean(nasCfg.host)) || (gdriveCfg.enabled && gdriveCfg.authenticated);
            const visibleTools = hasSharedStorage
              ? MCP_TOOLS_SPEC
              : MCP_TOOLS_SPEC.filter((t) => !t.name.startsWith('compute_nas_'));
            return sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              result: { tools: visibleTools },
            });
          }
          if (rpc.method === 'tools/call') {
            const p = rpc.params ?? {};
            const toolName = String(p.name ?? '');
            const toolArgs = (p.arguments && typeof p.arguments === 'object' ? p.arguments : {}) as Record<
              string,
              unknown
            >;
            const out = await handleMcpToolCall(toolName, toolArgs);
            return sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
              },
            });
          }
          return sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${rpc.method}` },
          });
        } catch (err) {
          return sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
            },
          });
        }
      }

      // ---- App Version & One-Click GitHub Releases Updater ----
      if (method === 'GET' && pathname === '/api/app/version') {
        return sendJson(res, 200, {
          version: options.version || '0.1.36',
          product: 'compute-client',
        });
      }
      if (method === 'GET' && pathname === '/api/app/check-update') {
        const info = await checkForAppUpdate({
          product: 'compute-client',
          currentVersion: options.version,
        });
        return sendJson(res, 200, info);
      }
      if (method === 'POST' && pathname === '/api/app/update/start') {
        // Resolve installer URL, size, and SHA-256 authoritatively from verified update feed
        // (with GitHub Releases transition fallback) rather than trusting client-supplied URLs.
        const latest = await checkForAppUpdate({
          product: 'compute-client',
          currentVersion: options.version,
        });
        if (!latest.downloadUrl || !latest.assetName) {
          return sendJson(res, 400, { error: '当前没有可用的算力客户端安装包（或更新清单验签未通过）' });
        }
        const progress = startDownloadAndInstallUpdate(latest.downloadUrl, latest.assetName, {
          expectedSha256: latest.sha256,
          expectedSize: latest.assetSize,
          product: 'compute-client',
        });
        return sendJson(res, 200, progress);
      }
      if (method === 'GET' && pathname === '/api/app/update/status') {
        return sendJson(res, 200, getAppUpdateProgress());
      }

      if (method === 'POST' && pathname === '/api/internal/shutdown') {
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          compute.closeAll();
          server.close(() => {
            store.close();
            process.exit(0);
          });
        }, 80);
        return;
      }

      // ---- Health & Settings ----
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          app: 'theteam-compute',
          version: options.version || '0.1.36',
          pid: process.pid,
          port: actualPort,
          bundledAgentVersion: getBundledComputeAgentVersion(),
          cliScriptPath: options.cliScriptPath ?? null,
          nodeExecPath: options.nodeExecPath ?? process.execPath,
        });
      }

      if (method === 'GET' && pathname === '/api/compute/settings') {
        return sendJson(res, 200, { settings: readSettings() });
      }
      if (method === 'PUT' && pathname === '/api/compute/settings') {
        const body = await readJsonBody<Partial<ComputeClientSettings>>(req);
        return sendJson(res, 200, { settings: writeSettings(body) });
      }

      // ---- Google Colab Cloud GPU Compute Routes (Single Personal Account) ----
      if (method === 'GET' && pathname === '/api/compute/colab/status') {
        const force = url.searchParams.get('force') === '1';
        const status = await compute.colab.getStatus({ force });
        return sendJson(res, 200, { status });
      }
      if (method === 'PATCH' && pathname === '/api/compute/colab/prefs') {
        const body = await readJsonBody<{
          enabled?: boolean;
          defaultAccelerator?: ColabAccelerator;
          highMem?: boolean;
          autoStopAfterJob?: boolean;
          colabBinPath?: string;
        }>(req);
        const prefs = compute.colab.setPreferences(body);
        return sendJson(res, 200, { prefs });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/install-cli') {
        const progress = compute.colab.startInstallCli();
        return sendJson(res, 202, { progress });
      }
      if (method === 'GET' && pathname === '/api/compute/colab/install-cli/status') {
        return sendJson(res, 200, { progress: compute.colab.getInstallCliProgress() });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/login/start') {
        const result = await compute.colab.startLogin();
        return sendJson(res, result.ok ? 200 : 500, result.ok ? { result } : { result, error: result.message });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/login/submit') {
        const body = await readJsonBody<{ loginId?: string; code?: string }>(req);
        const result = await compute.colab.submitLoginCode(String(body.loginId ?? ''), String(body.code ?? ''));
        return sendJson(res, result.ok ? 200 : 400, result.ok ? { result } : { result, error: result.message });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/login/cancel') {
        compute.colab.cancelLogin();
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/logout') {
        const result = await compute.colab.logout();
        return sendJson(res, 200, { result });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/sessions/stop') {
        const body = await readJsonBody<{ session?: string; all?: boolean }>(req).catch(() => ({}));
        const b = body as { session?: string; all?: boolean };
        const result = await compute.colab.stopSessions({
          session: b.session,
          all: b.all ?? !b.session,
        });
        return sendJson(res, result.ok ? 200 : 500, result.ok ? { result } : { result, error: result.message });
      }

      // ---- Unified AI Status / Execute / Kit ----
      if (method === 'GET' && pathname === '/api/compute/status') {
        const local = await compute.getLocalMetrics();
        const nodes = store.listComputeNodes();
        const remoteNodes = await Promise.all(nodes.map((n) => compute.getNodeMetrics(n.id)));
        if (store.getColabComputePreferences().enabled) {
          remoteNodes.push(await compute.getNodeMetrics(COLAB_COMPUTE_NODE_ID));
        }
        return sendJson(res, 200, { local, remoteNodes });
      }

      if (method === 'POST' && pathname === '/api/compute/execute') {
        const body = await readJsonBody<{
          nodeId?: string;
          kind?: ComputeJobKind;
          command?: string;
          label?: string;
          workspaceDir?: string;
          subdir?: string;
          syncWorkspace?: boolean;
          waitSeconds?: number;
          pullPaths?: string[];
          colabAccelerator?: ColabAccelerator;
          colabHighMem?: boolean;
        }>(req);
        const kind: ComputeJobKind = body.kind === 'matlab' || body.kind === 'python' ? body.kind : 'shell';
        const result = await executeUnifiedJob({
          nodeId: body.nodeId,
          kind,
          command: String(body.command ?? ''),
          label: body.label,
          workspaceDir: body.workspaceDir,
          subdir: body.subdir,
          syncWorkspace: body.syncWorkspace,
          waitSeconds: body.waitSeconds,
          pullPaths: Array.isArray(body.pullPaths) ? body.pullPaths.map(String) : undefined,
          colabAccelerator: body.colabAccelerator,
          colabHighMem: typeof body.colabHighMem === 'boolean' ? body.colabHighMem : undefined,
        });
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/compute/ai-kit') {
        const settings = readSettings();
        const wsDir = url.searchParams.get('workspaceDir') ?? settings.defaultWorkspaceDir;
        const prefNode = url.searchParams.get('nodeId') ?? settings.defaultNodeId;
        const nodes = store.listComputeNodes();
        const colabEnabled = store.getColabComputePreferences().enabled;
        const [localMetrics, colabMetrics, ...remoteMetricsList] = await Promise.all([
          compute.getLocalMetrics(),
          colabEnabled ? compute.getCachedOrFreshMetrics(COLAB_COMPUTE_NODE_ID, 30_000) : Promise.resolve(undefined),
          ...nodes.map((n) => compute.getCachedOrFreshMetrics(n.id, 30_000)),
        ]);
        const metricsByNode: Record<string, ComputeNodeMetrics> = {};
        nodes.forEach((n, idx) => {
          metricsByNode[n.id] = remoteMetricsList[idx];
        });
        const kit = buildAiIntegrationKit({
          port: actualPort,
          nodes,
          metricsByNode,
          localMetrics,
          workspaceDir: wsDir,
          preferredNodeId: prefNode,
          cliScriptPath: options.cliScriptPath,
          nodeExecPath: options.nodeExecPath ?? process.execPath,
          nasConfig: nasStorage.getConfig(),
          colabMetrics,
        });
        return sendJson(res, 200, { kit });
      }

      // ---- Compute Node CRUD, Invite Import, Members, Jobs, Sync ----
      if (method === 'GET' && pathname === '/api/compute/local-metrics') {
        return sendJson(res, 200, { metrics: await compute.getLocalMetrics() });
      }
      if (method === 'GET' && pathname === '/api/compute/nodes') {
        return sendJson(res, 200, { nodes: store.listComputeNodes() });
      }
      if (method === 'POST' && pathname === '/api/compute/nodes') {
        const body = await readJsonBody<SaveComputeNodeInput>(req);
        const node = store.saveComputeNode(body);
        compute.closeNodeTunnel(node.id);
        return sendJson(res, 200, { node });
      }
      if (method === 'POST' && pathname === '/api/compute/import-invite') {
        const body = await readJsonBody<{ inviteCode?: string; customName?: string }>(req);
        const result = await compute.importInviteCode(String(body.inviteCode ?? ''), body.customName);
        return sendJson(res, 200, result);
      }

      const nodeDeleteMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)$/);
      if (method === 'DELETE' && nodeDeleteMatch) {
        const id = decodeURIComponent(nodeDeleteMatch[1]);
        compute.closeNodeTunnel(id);
        store.deleteComputeNode(id);
        return sendJson(res, 200, { ok: true });
      }

      const nodeMetricsMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/metrics$/);
      if (method === 'GET' && nodeMetricsMatch) {
        const id = decodeURIComponent(nodeMetricsMatch[1]);
        const metrics = id === 'local' ? await compute.getLocalMetrics() : await compute.getNodeMetrics(id);
        return sendJson(res, 200, { metrics });
      }

      const nodeDeployMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/deploy-bundle$/);
      if (method === 'GET' && nodeDeployMatch) {
        const id = decodeURIComponent(nodeDeployMatch[1]);
        return sendJson(res, 200, { bundle: compute.generateDeployBundle(id) });
      }

      const nodeUpgradeMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/upgrade-agent$/);
      if (method === 'POST' && nodeUpgradeMatch) {
        const id = decodeURIComponent(nodeUpgradeMatch[1]);
        const body = await readJsonBody<{ force?: boolean }>(req).catch(() => ({}));
        const result = await compute.upgradeNodeAgent(id, Boolean((body as { force?: boolean }).force));
        return sendJson(res, 200, { result });
      }

      const nodeUsersMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/users$/);
      if (method === 'GET' && nodeUsersMatch) {
        const id = decodeURIComponent(nodeUsersMatch[1]);
        return sendJson(res, 200, { users: await compute.listNodeUsers(id) });
      }

      const nodeInviteMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/users\/invite$/);
      if (method === 'POST' && nodeInviteMatch) {
        const id = decodeURIComponent(nodeInviteMatch[1]);
        const body = await readJsonBody<{
          userId?: string;
          label?: string;
          rotate?: boolean;
          preferDirectOnly?: boolean;
          includeNas?: boolean;
          claimTtlMinutes?: number;
          accessTtlDays?: number | null;
        }>(req);
        const invite = await compute.createMemberInvite(id, {
          userId: String(body.userId ?? ''),
          label: body.label,
          rotate: Boolean(body.rotate),
          preferDirectOnly: Boolean(body.preferDirectOnly),
          includeNas: Boolean(body.includeNas),
          claimTtlMinutes: body.claimTtlMinutes,
          accessTtlDays: body.accessTtlDays,
        });
        return sendJson(res, 201, { invite });
      }

      const nodeRevokeMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/users\/([^/]+)\/revoke$/);
      if (method === 'POST' && nodeRevokeMatch) {
        const id = decodeURIComponent(nodeRevokeMatch[1]);
        const userId = decodeURIComponent(nodeRevokeMatch[2]);
        return sendJson(res, 200, await compute.revokeNodeUser(id, userId));
      }

      const nodeSyncPushMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/sync-push$/);
      if (method === 'POST' && nodeSyncPushMatch) {
        const id = decodeURIComponent(nodeSyncPushMatch[1]);
        const body = await readJsonBody<{ workspaceDir?: string; subdir?: string }>(req);
        const wsDir = body.workspaceDir?.trim() || readSettings().defaultWorkspaceDir?.trim();
        if (!wsDir) return sendJson(res, 400, { error: 'workspaceDir is required' });
        const subdir = deriveSubdirFromWorkspaceDir(wsDir, body.subdir);
        const result = await compute.pushWorkspaceToNode(id, wsDir, subdir);
        return sendJson(res, 200, result);
      }

      const nodeSyncPullMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/sync-pull$/);
      if (method === 'POST' && nodeSyncPullMatch) {
        const id = decodeURIComponent(nodeSyncPullMatch[1]);
        const body = await readJsonBody<{
          workspaceDir?: string;
          subdir?: string;
          paths?: string[];
          destDir?: string;
        }>(req);
        const wsDir = body.workspaceDir?.trim() || readSettings().defaultWorkspaceDir?.trim();
        if (!wsDir) return sendJson(res, 400, { error: 'workspaceDir is required' });
        const subdir = deriveSubdirFromWorkspaceDir(wsDir, body.subdir);
        const result = await compute.pullFilesFromNode(
          id,
          wsDir,
          subdir,
          Array.isArray(body.paths) ? body.paths.map(String) : [],
          body.destDir || 'compute_outputs',
        );
        return sendJson(res, 200, result);
      }

      const jobsListMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs$/);
      if (method === 'GET' && jobsListMatch) {
        const id = decodeURIComponent(jobsListMatch[1]);
        return sendJson(res, 200, { jobs: await compute.listNodeJobs(id) });
      }

      const jobsRunMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs\/run$/);
      if (method === 'POST' && jobsRunMatch) {
        const id = decodeURIComponent(jobsRunMatch[1]);
        const body = await readJsonBody<RunComputeJobInput>(req);
        const job = await compute.runNodeJob(id, body);
        return sendJson(res, 201, { job });
      }

      const jobLogsMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs\/([^/]+)\/logs$/);
      if (method === 'GET' && jobLogsMatch) {
        const id = decodeURIComponent(jobLogsMatch[1]);
        const jobId = decodeURIComponent(jobLogsMatch[2]);
        const offset = Number(url.searchParams.get('offset') ?? '0') || 0;
        return sendJson(res, 200, await compute.getNodeJobLogs(id, jobId, offset));
      }

      const jobKillMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs\/([^/]+)\/kill$/);
      if (method === 'POST' && jobKillMatch) {
        const id = decodeURIComponent(jobKillMatch[1]);
        const jobId = decodeURIComponent(jobKillMatch[2]);
        return sendJson(res, 200, { job: await compute.killNodeJob(id, jobId) });
      }

      const jobsCleanupMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs\/cleanup$/);
      if (method === 'POST' && jobsCleanupMatch) {
        const id = decodeURIComponent(jobsCleanupMatch[1]);
        const body = await readJsonBody<{
          statuses?: Array<'failed' | 'killed' | 'completed'>;
          jobIds?: string[];
          ownerScope?: string;
        }>(req);
        return sendJson(res, 200, await compute.cleanupNodeJobs(id, body));
      }

      const jobDeleteMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs\/([^/]+)$/);
      if (method === 'DELETE' && jobDeleteMatch) {
        const id = decodeURIComponent(jobDeleteMatch[1]);
        const jobId = decodeURIComponent(jobDeleteMatch[2]);
        return sendJson(res, 200, await compute.deleteNodeJob(id, jobId));
      }

      // ---- NAS Shared Transfer & Archive Storage Hub (SFTP datatransfer) ----
      if (method === 'GET' && pathname === '/api/nas') {
        return sendJson(res, 200, { config: nasStorage.getConfig() });
      }
      if (method === 'POST' && pathname === '/api/nas') {
        const body = await readJsonBody<SaveNasStorageInput>(req);
        return sendJson(res, 200, { config: nasStorage.saveConfig(body) });
      }
      if (method === 'POST' && pathname === '/api/nas/test') {
        const body = await readJsonBody<{ nodeId?: string }>(req).catch(() => ({}));
        const result = await nasStorage.testConnection(
          (body as { nodeId?: string }).nodeId?.trim() || 'local',
        );
        return sendJson(res, 200, { result });
      }
      if (method === 'GET' && pathname === '/api/nas/list') {
        const remotePath = url.searchParams.get('path') || '/';
        return sendJson(res, 200, await nasStorage.listEntries(remotePath));
      }
      if (method === 'GET' && pathname === '/api/nas/manifest') {
        const remotePath = url.searchParams.get('path') || '';
        return sendJson(res, 200, { manifest: await nasStorage.readManifest(remotePath) });
      }
      if (method === 'POST' && pathname === '/api/nas/push') {
        const body = await readJsonBody<NasPushInput>(req);
        const backend =
          body.storage === 'gdrive' ||
          (body.storage === 'auto' && gdriveStorage.resolveBackendForNode(body.nodeId || 'local', 'auto') === 'gdrive')
            ? 'gdrive'
            : 'nas';
        const result = backend === 'gdrive' ? await gdriveStorage.pushToGDrive(body) : await nasStorage.pushToNas(body);
        return sendJson(res, result.ok ? 200 : 500, { result });
      }
      if (method === 'POST' && pathname === '/api/nas/pull') {
        const body = await readJsonBody<NasPullInput>(req);
        const backend =
          body.storage === 'gdrive' ||
          (body.storage === 'auto' && gdriveStorage.resolveBackendForNode(body.nodeId || 'local', 'auto') === 'gdrive')
            ? 'gdrive'
            : 'nas';
        const result =
          backend === 'gdrive' ? await gdriveStorage.pullFromGDrive(body) : await nasStorage.pullFromNas(body);
        return sendJson(res, result.ok ? 200 : 500, { result });
      }

      // ---- Google Drive Shared Transfer & Archive Storage Hub ----
      if (method === 'GET' && pathname === '/api/gdrive') {
        return sendJson(res, 200, { config: gdriveStorage.getConfig() });
      }
      if (method === 'POST' && pathname === '/api/gdrive') {
        const body = await readJsonBody<SaveGDriveStorageInput>(req);
        return sendJson(res, 200, { config: gdriveStorage.saveConfig(body) });
      }
      if (method === 'POST' && pathname === '/api/gdrive/auth/start') {
        const body = await readJsonBody<{ customClientId?: string; customClientSecret?: string }>(req).catch(() => ({}));
        const auth = await gdriveStorage.startAuth(body);
        return sendJson(res, 200, { auth });
      }
      if (method === 'GET' && pathname === '/api/gdrive/auth/status') {
        return sendJson(res, 200, { auth: gdriveStorage.getAuthState() });
      }
      if (method === 'POST' && pathname === '/api/gdrive/auth/cancel') {
        return sendJson(res, 200, { auth: gdriveStorage.cancelAuth() });
      }
      if (method === 'POST' && pathname === '/api/gdrive/auth/disconnect') {
        return sendJson(res, 200, { config: gdriveStorage.disconnect() });
      }
      if (method === 'POST' && pathname === '/api/gdrive/test') {
        const body = await readJsonBody<{ nodeId?: string }>(req).catch(() => ({}));
        const result = await gdriveStorage.testConnection((body as { nodeId?: string }).nodeId?.trim() || 'local');
        return sendJson(res, 200, { result });
      }
      if (method === 'GET' && pathname === '/api/gdrive/list') {
        const remotePath = url.searchParams.get('path') || '/';
        return sendJson(res, 200, await gdriveStorage.listEntries(remotePath));
      }
      if (method === 'GET' && pathname === '/api/gdrive/manifest') {
        const remotePath = url.searchParams.get('path') || '';
        return sendJson(res, 200, { manifest: await gdriveStorage.readManifest(remotePath) });
      }
      if (method === 'POST' && pathname === '/api/gdrive/push') {
        const body = await readJsonBody<NasPushInput>(req);
        const result = await gdriveStorage.pushToGDrive(body);
        return sendJson(res, result.ok ? 200 : 500, { result });
      }
      if (method === 'POST' && pathname === '/api/gdrive/pull') {
        const body = await readJsonBody<NasPullInput>(req);
        const result = await gdriveStorage.pullFromGDrive(body);
        return sendJson(res, result.ok ? 200 : 500, { result });
      }

      return sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    store,
    compute,
    nasStorage,
    gdriveStorage,
    close: async () => {
      compute.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}
