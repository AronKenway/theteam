import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import type {
  AttachmentItem,
  BlindProposalInput,
  CreateTaskInput,
  CreateResearchNodeInput,
  CreateWorkspaceInput,
  ImportVpsSessionInput,
  InteractiveQuestionResolution,
  MiracleAskInput,
  MiracleDiaryAddInput,
  MiracleScreenWatchStartInput,
  MiracleSopUpdateInput,
  MiracleTelemetryInput,
  MiracleUpdatedEvent,
  NasPullInput,
  NasPushInput,
  NormalizedEvent,
  ParallelReviewInput,
  ProviderId,
  ResearchOrganizeMode,
  ResearchOrganizeProposal,
  UpdateResearchNodeInput,
  ResolveApprovalInput,
  RoundtableInput,
  RunComputeJobInput,
  SaveComputeNodeInput,
  SaveGDriveStorageInput,
  SaveLabEntryInput,
  SaveLiteratureConfigInput,
  SaveNasStorageInput,
  SaveSideAskNoteInput,
  SaveVpsProfileInput,
  RemoteAccessConfig,
  SideAskInput,
  StartGoalInput,
  StartMiracleSessionInput,
  StartRunInput,
  UpdateTaskDocsInput,
  UpdateWorkspaceInput,
  VpsProvisionOptions,
} from '@theteam/shared';

const execFileAsync = promisify(execFile);
import { HarnessStore, WorkspacePathError } from '../storage/workspace-store.js';
import { HarnessOrchestrator } from '../runtime/orchestrator.js';
import { MiracleSessionManager } from '../runtime/miracle-session.js';
import { VirtualPathMapper } from '../bridge/virtual-fs.js';
import { detectArtifactFromPath } from '../runtime/artifact-detector.js';
import {
  computeCodexDisabledMcpNames,
  discoverLocalMcpConfigs,
  probeMcpServer,
  readCodexConfigMcpNames,
} from '../runtime/mcp-registry.js';
import { normalizeStoredQuota, readAgyLocalQuota, readCodexLocalQuota } from '../runtime/quota-reader.js';
import { sharedCodexAppServer } from '../adapters/codex-app-server.js';
import { provisionManagedSshKey } from '../bridge/ssh-key-manager.js';
import {
  getLatestVpsProvisionForProfile,
  getVpsProvisionProgress,
  inspectVps,
  startVpsProvisionJob,
} from '../bridge/vps-provisioner.js';
import { VpsBrowserManager } from '../bridge/vps-browser.js';
import { VpsClaudeLoginManager } from '../bridge/vps-claude-login.js';
import {
  checkForAppUpdate,
  getAppUpdateProgress,
  getCurrentAppVersion,
  startDownloadAndInstallUpdate,
} from '../runtime/updater.js';
import { installOrUpdateLocalCli } from '../runtime/cli-installer.js';
import {
  deleteLabEntry,
  exportLabNotebook,
  getLocalDateKey,
  listWorkspaceImageFiles,
  mergeLabEntries,
  readLabNotebook,
  renameLabSection,
  reorderLabNotebook,
  upsertLabEntry,
} from '../storage/lab-notebook-store.js';
import { RemoteGatewayManager } from './remote-gateway.js';
import { setProcessKillLogDir } from '../process-utils.js';
import { shutdownAllMcpBridges } from '../bridge/ssh-relay.js';
import { isConnectorId } from '../bridge/connector-manager.js';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderOAuthCallbackHtml(params: { ok: boolean; connectorName?: string; message: string }): string {
  const title = params.ok
    ? `${params.connectorName ?? '连接器'} 授权成功`
    : `${params.connectorName ?? '连接器'} 授权未完成`;
  const badgeColor = params.ok ? '#10b981' : '#f43f5e';
  const badgeIcon = params.ok ? '✓' : '!';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)} · 奇迹小组 The Team</title>
  <style>
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #090d16; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
    .card { width: min(440px, 90vw); padding: 28px 26px; border-radius: 16px; background: #111827; border: 1px solid rgba(148,163,184,.2); box-shadow: 0 24px 60px rgba(0,0,0,.45); text-align: center; }
    .badge { width: 52px; height: 52px; margin: 0 auto 14px; border-radius: 999px; display: flex; align-items: center; justify-content: center; background: ${badgeColor}22; color: ${badgeColor}; border: 1px solid ${badgeColor}66; font-size: 24px; font-weight: 700; }
    h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; color: #f8fafc; }
    p { margin: 0 0 18px; font-size: 13.5px; line-height: 1.6; color: #94a3b8; word-break: break-word; }
    .hint { font-size: 12px; color: #64748b; }
    button { margin-top: 14px; padding: 8px 18px; border-radius: 9px; border: 1px solid rgba(148,163,184,.28); background: #1e293b; color: #e2e8f0; font-size: 13px; cursor: pointer; }
    button:hover { background: #334155; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${badgeIcon}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(params.message)}</p>
    <div class="hint">${params.ok ? '令牌已加密保存在你本机，你可以关闭此标签页并回到奇迹小组。' : '请回到奇迹小组重试，或改用 API Token 绑定。'}</div>
    <button onclick="window.close()">关闭窗口</button>
  </div>
  ${params.ok ? '<script>setTimeout(function(){try{window.close();}catch(e){}}, 1600);</script>' : ''}
</body>
</html>`;
}

function injectHtmlPreviewZoomBridge(html: string, artifactId: string): string {
  const zoomScript = `<script data-theteam-preview-zoom="1">(function(){
var aid=${JSON.stringify(artifactId)};
var scale=1;
function clamp(v){return Math.max(0.25,Math.min(4,Math.round(v*100)/100));}
function apply(next){
  scale=clamp(next);
  try{document.documentElement.style.zoom=String(scale);}catch(e){}
  try{window.parent.postMessage({type:'theteam-artifact-zoom',artifactId:aid,scale:scale},'*');}catch(e){}
}
window.addEventListener('wheel',function(e){
  if(!e.ctrlKey&&!e.metaKey)return;
  e.preventDefault();
  var factor=e.deltaY<0?1.12:1/1.12;
  apply(scale*factor);
},{passive:false,capture:true});
window.addEventListener('keydown',function(e){
  if(!e.ctrlKey&&!e.metaKey)return;
  if(e.key==='0'){e.preventDefault();apply(1);}
  else if(e.key==='='||e.key==='+'){e.preventDefault();apply(scale*1.15);}
  else if(e.key==='-'){e.preventDefault();apply(scale/1.15);}
});
window.addEventListener('message',function(e){
  var d=e.data;
  if(!d||d.type!=='theteam-artifact-set-zoom')return;
  if(d.artifactId&&d.artifactId!==aid)return;
  if(typeof d.scale==='number'&&isFinite(d.scale))apply(d.scale);
});
})();</script>`;
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${zoomScript}</body>`);
  }
  if (/<\/html>/i.test(html)) {
    return html.replace(/<\/html>/i, `${zoomScript}</html>`);
  }
  return `${html}\n${zoomScript}`;
}

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  orchestrator?: HarnessOrchestrator;
  webDistDir?: string | null;
  disableRemoteAutoStart?: boolean;
  onShutdownRequested?: () => void;
}

export interface RunningDaemonServer {
  port: number;
  host: string;
  url: string;
  orchestrator: HarnessOrchestrator;
  remoteGateway: RemoteGatewayManager;
  close: () => Promise<void>;
}

export async function startDaemonServer(options: DaemonServerOptions = {}): Promise<RunningDaemonServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.THETEAM_PORT ?? process.env.MYHARNESS_PORT ?? 47821);
  const orchestrator =
    options.orchestrator ??
    new HarnessOrchestrator(options.dataDir ? new HarnessStore(options.dataDir) : undefined);
  setProcessKillLogDir(orchestrator.store.dataDir);
  const vpsBrowserManager = new VpsBrowserManager();
  const vpsClaudeLoginManager = new VpsClaudeLoginManager();
  const computeManager = orchestrator.compute;
  const miracleSession = new MiracleSessionManager(orchestrator, port);
  const wsClients = new Set<WebSocket>();
  const wsAlive = new WeakMap<WebSocket, boolean>();
  let localMcpsAutoSeeded = false;

  const dropWsClient = (client: WebSocket) => {
    wsClients.delete(client);
    try {
      if (client.readyState === client.OPEN || client.readyState === client.CONNECTING) {
        client.terminate();
      }
    } catch {
      // ignore
    }
  };

  const safeWsSend = (client: WebSocket, text: string) => {
    if (client.readyState !== client.OPEN) return;
    try {
      client.send(text, (err) => {
        if (err) dropWsClient(client);
      });
    } catch {
      dropWsClient(client);
    }
  };

  const onEvent = (event: NormalizedEvent) => {
    const payload = JSON.stringify(event);
    for (const client of Array.from(wsClients)) {
      safeWsSend(client, payload);
    }
  };
  orchestrator.on('event', onEvent);
  const broadcast = (payload: Record<string, unknown>) => {
    const text = JSON.stringify(payload);
    for (const client of Array.from(wsClients)) {
      safeWsSend(client, text);
    }
  };
  const onResearch = (payload: Record<string, unknown>) => broadcast(payload);
  orchestrator.on('research', onResearch);
  const onComputeWatch = (payload: Record<string, unknown>) => broadcast(payload);
  orchestrator.on('compute-watch', onComputeWatch);
  const onGoalUpdated = (payload: Record<string, unknown>) => broadcast(payload);
  orchestrator.on('goal-updated', onGoalUpdated);
  const onMiracle = (payload: MiracleUpdatedEvent) => broadcast(payload as unknown as Record<string, unknown>);
  miracleSession.on('miracle', onMiracle);
  // Resume any unfinished long-running remote compute job watches left in SQLite across restarts
  orchestrator.computeWatchdog.resumeFromStore();

  const wss = new WebSocketServer({ noServer: true });
  const wssBrowser = new WebSocketServer({ noServer: true });
  wss.on('error', (err) => {
    console.error('[theteam-core] WebSocketServer error:', err);
  });
  wssBrowser.on('error', (err) => {
    console.error('[theteam-core] Browser WebSocketServer error:', err);
  });

  wss.on('connection', (socket) => {
    wsClients.add(socket);
    wsAlive.set(socket, true);
    socket.on('pong', () => {
      wsAlive.set(socket, true);
    });
    socket.on('error', () => {
      dropWsClient(socket);
    });
    socket.on('close', () => {
      wsClients.delete(socket);
    });
  });

  // Sweep half-open zombie TCP sockets (e.g. locked phones / Wi-Fi drops) every 30s
  const wsHeartbeatTimer = setInterval(() => {
    for (const client of Array.from(wsClients)) {
      if (wsAlive.get(client) === false) {
        dropWsClient(client);
        continue;
      }
      wsAlive.set(client, false);
      try {
        client.ping();
      } catch {
        dropWsClient(client);
      }
    }
  }, 30_000);
  wsHeartbeatTimer.unref?.();

  const handleWsUpgrade = (
    req: http.IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
    onConnected?: (ws: WebSocket) => void,
    isRemote = false,
  ) => {
    socket.on('error', () => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });
    // Reject cross-origin WebSocket hijacking (external webpages / null-origin iframes) and DNS rebinding on loopback
    if (!isRemote) {
      const origin = req.headers.origin;
      if (origin && !isAllowedLocalOrigin(origin)) {
        try {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        } catch {
          // ignore
        }
        socket.destroy();
        return;
      }
      if (!isAllowedLoopbackHost(req.headers.host)) {
        try {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        } catch {
          // ignore
        }
        socket.destroy();
        return;
      }
    }
    try {
      const reqUrl = new URL(req.url || '/', `http://${host}`);
      if (reqUrl.pathname === '/ws') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req);
          onConnected?.(ws);
        });
        return;
      }
      const browserMatch = reqUrl.pathname.match(/^\/ws\/vps-browser\/([^/]+)$/);
      if (browserMatch) {
        const sessionId = decodeURIComponent(browserMatch[1]);
        wssBrowser.handleUpgrade(req, socket, head, (ws) => {
          ws.on('error', () => {
            try {
              ws.terminate();
            } catch {
              // ignore
            }
          });
          vpsBrowserManager.attachWebSocket(sessionId, ws);
          onConnected?.(ws);
        });
        return;
      }
    } catch {
      // fall through and destroy invalid upgrade
    }
    socket.destroy();
  };

  let remoteGateway!: RemoteGatewayManager;
  let resolvedPort = port;

  const handleApiRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: { isRemote: boolean },
  ) => {
    const sendJson = (targetRes: http.ServerResponse, status: number, data: unknown) =>
      sendJsonMaybeGzip(req, targetRes, status, data, opts.isRemote);
    if (!opts.isRemote) {
      if (!isAllowedLoopbackHost(req.headers.host)) {
        return sendJson(res, 403, { error: 'Forbidden host header' });
      }
      const origin = req.headers.origin;
      if (origin && !isAllowedLocalOrigin(origin)) {
        return sendJson(res, 403, { error: 'Forbidden origin' });
      }
      setCorsHeaders(req, res);
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    // Block browser-originated simple-request CSRF (e.g. text/plain POST from arbitrary pages/iframes)
    if (
      !opts.isRemote &&
      req.headers.origin &&
      (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE')
    ) {
      const ct = String(req.headers['content-type'] ?? '').toLowerCase();
      const contentLen = Number(req.headers['content-length'] ?? '0');
      const hasBody = contentLen > 0 || Boolean(req.headers['transfer-encoding']);
      const allowedCt =
        ct.startsWith('application/json') ||
        ct.startsWith('multipart/form-data') ||
        ct.startsWith('application/octet-stream');
      if (hasBody && !allowedCt) {
        return sendJson(res, 415, { error: 'Unsupported Content-Type: expected application/json' });
      }
    }

    try {
      const url = new URL(req.url || '/', `http://${host}`);
      const pathname = url.pathname;
      const method = req.method || 'GET';

      // Health
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, pid: process.pid, dataDir: orchestrator.store.dataDir });
      }

      // Loopback-only graceful shutdown hook invoked by desktop shell before exit/upgrade
      if (method === 'POST' && pathname === '/api/internal/shutdown') {
        if (opts.isRemote) {
          return sendJson(res, 403, { error: 'Remote clients cannot shut down the local daemon.' });
        }
        await shutdownAllMcpBridges('harness-restarting');
        sendJson(res, 200, { ok: true, shuttingDown: true });
        if (options.onShutdownRequested) {
          setImmediate(() => options.onShutdownRequested?.());
        }
        return;
      }

      // Remote auth status (loopback always trusted local mode)
      if (method === 'GET' && pathname === '/api/remote-auth/me') {
        return sendJson(res, 200, { authenticated: true, mode: 'local' });
      }

      // Remote / Multi-Device Gateway Admin (loopback desktop ONLY)
      if (pathname.startsWith('/api/remote-access')) {
        if (opts.isRemote) {
          return sendJson(res, 403, { error: '远程设备不可修改宿主机远程访问配置，请在电脑桌面端操作。' });
        }
        if (method === 'GET' && pathname === '/api/remote-access/status') {
          const preferredHost = url.searchParams.get('host')?.trim() || undefined;
          return sendJson(res, 200, { status: remoteGateway.getStatus(true, preferredHost) });
        }
        if (method === 'PUT' && pathname === '/api/remote-access/config') {
          const body = await readJsonBody<Partial<RemoteAccessConfig>>(req);
          const status = await remoteGateway.updateConfig(body);
          return sendJson(res, 200, { status });
        }
        if (method === 'POST' && pathname === '/api/remote-access/pairing-code') {
          const pairingCode = remoteGateway.generatePairingCode();
          return sendJson(res, 200, { pairingCode, status: remoteGateway.getStatus(true) });
        }
        if (method === 'POST' && pathname === '/api/remote-access/rotate') {
          const status = remoteGateway.rotateSecretAndRevokeAll();
          return sendJson(res, 200, { status });
        }
        const revokeSessionMatch = pathname.match(/^\/api\/remote-access\/sessions\/([^/]+)$/);
        if (method === 'DELETE' && revokeSessionMatch) {
          const status = remoteGateway.revokeSingleSession(decodeURIComponent(revokeSessionMatch[1]));
          return sendJson(res, 200, { status });
        }
      }

      // App version & one-click GitHub Releases updater
      if (method === 'GET' && pathname === '/api/app/version') {
        return sendJson(res, 200, { version: getCurrentAppVersion() });
      }
      if (method === 'GET' && pathname === '/api/app/update-check') {
        const info = await checkForAppUpdate();
        return sendJson(res, 200, info);
      }
      if (method === 'GET' && pathname === '/api/app/update-status') {
        return sendJson(res, 200, getAppUpdateProgress());
      }
      if (method === 'POST' && pathname === '/api/app/update-install') {
        if (opts.isRemote) {
          return sendJson(res, 403, { error: '远程设备不可触发宿主机安装包下载与升级，请在电脑桌面端操作。' });
        }
        // Always resolve the official installer URL, size, and SHA-256 authoritatively on the server
        // from the verified update manifest (or GitHub transition fallback) rather than trusting client input.
        const latest = await checkForAppUpdate({ product: 'desktop' });
        if (!latest.downloadUrl || !latest.assetName) {
          return sendJson(res, 400, { error: '当前没有可用的官方 Windows 安装包（或更新清单验签未通过）' });
        }
        const progress = startDownloadAndInstallUpdate(latest.downloadUrl, latest.assetName, {
          expectedSha256: latest.sha256,
          expectedSize: latest.assetSize,
          product: 'desktop',
        });
        return sendJson(res, 202, progress);
      }

      // Native OS folder picker fallback (works in browser preview as well as Tauri)
      if (method === 'POST' && pathname === '/api/system/pick-folder') {
        const picked = await pickNativeFolder();
        return sendJson(res, 200, { path: picked });
      }

      if (method === 'GET' && pathname === '/api/providers/health') {
        const workspaceId = url.searchParams.get('workspaceId') ?? undefined;
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('refresh') === '1';
        const providers = await orchestrator.checkProvidersHealth(workspaceId, { force });
        return sendJson(res, 200, { providers });
      }

      if (method === 'GET' && pathname === '/api/providers/quotas') {
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const stored = orchestrator.store.listProviderQuotas();
        const byId = new Map(stored.map((q) => [q.provider, normalizeStoredQuota(q)]));
        const getCodexDisabledMcpNames = () => {
          const enabledNames = orchestrator.store
            .listMcpServers()
            .filter((s) => s.enabled)
            .map((s) => s.name);
          return computeCodexDisabledMcpNames(readCodexConfigMcpNames(), enabledNames);
        };

        // Fast local Codex baseline from ~/.codex/sessions (preserving any stored reset credits)
        const existingCodex = byId.get('codex-local');
        const codexLocal = readCodexLocalQuota();
        if (codexLocal) {
          const merged =
            existingCodex?.resetCreditsAvailable !== undefined || existingCodex?.resetCredits !== undefined
              ? {
                  ...codexLocal,
                  resetCreditsAvailable: existingCodex.resetCreditsAvailable,
                  resetCredits: existingCodex.resetCredits,
                }
              : codexLocal;
          byId.set('codex-local', merged);
          orchestrator.store.saveProviderQuota(merged);
        }

        // Refresh Codex live account rate limits & reset credits via warm app-server (cached 60s)
        const needCodexLiveNow = forceRefresh || existingCodex?.resetCreditsAvailable === undefined;
        if (needCodexLiveNow) {
          try {
            const codexAccountQuota = await sharedCodexAppServer.readAccountRateLimits(getCodexDisabledMcpNames(), {
              force: forceRefresh,
            });
            if (codexAccountQuota) {
              byId.set('codex-local', codexAccountQuota);
              orchestrator.store.saveProviderQuota(codexAccountQuota);
            }
          } catch {
            // Keep fast local rollout quota fallback if codex CLI is unavailable
          }
        } else {
          void sharedCodexAppServer
            .readAccountRateLimits(getCodexDisabledMcpNames())
            .then((codexAccountQuota) => {
              if (codexAccountQuota) {
                orchestrator.store.saveProviderQuota(codexAccountQuota);
              }
            })
            .catch(() => {});
        }

        // Refresh Antigravity/Gemini real 5h/7d quota via official `agy -p "/quota"` (cached 90s)
        const existingGemini = byId.get('gemini-local');
        const hasLiveGemini = Boolean(existingGemini && existingGemini.source === 'live' && existingGemini.remainingPct !== null);
        if (!hasLiveGemini || forceRefresh) {
          const geminiLive = await readAgyLocalQuota({ force: forceRefresh });
          if (geminiLive) {
            byId.set('gemini-local', geminiLive);
            orchestrator.store.saveProviderQuota(geminiLive);
          }
        } else {
          // Background refresh if TTL expired without blocking HTTP response
          void readAgyLocalQuota().then((geminiLive) => {
            if (geminiLive) {
              orchestrator.store.saveProviderQuota(geminiLive);
            }
          });
        }
        const now = new Date().toISOString();
        const quotas = (['claude-vps', 'gemini-local', 'codex-local'] as const).map(
          (provider) =>
            byId.get(provider) ?? {
              provider,
              remainingPct: null,
              source: 'unavailable' as const,
              updatedAt: now,
            },
        );
        return sendJson(res, 200, { quotas });
      }

      if (method === 'POST' && pathname === '/api/providers/codex-local/reset-credit') {
        const body = await readJsonBody<{ creditId?: string }>(req);
        const enabledNames = orchestrator.store
          .listMcpServers()
          .filter((s) => s.enabled)
          .map((s) => s.name);
        const disabledMcpNames = computeCodexDisabledMcpNames(readCodexConfigMcpNames(), enabledNames);
        const result = await sharedCodexAppServer.consumeRateLimitResetCredit(disabledMcpNames, body.creditId);
        if (result.quota) {
          orchestrator.store.saveProviderQuota(result.quota);
        }
        return sendJson(res, 200, result);
      }

      // VPS Profiles
      if (method === 'GET' && pathname === '/api/vps-profiles') {
        return sendJson(res, 200, { profiles: orchestrator.store.listVpsProfiles() });
      }
      if (method === 'POST' && pathname === '/api/vps-profiles') {
        const body = await readJsonBody<SaveVpsProfileInput>(req);
        let profile = orchestrator.store.saveVpsProfile(body);
        let keyProvisioned: boolean | undefined;
        let keyNotice: string | undefined;

        // Whenever the user provides a password (new VPS or password changed), automatically
        // generate/rotate a managed local Ed25519 key, install it into VPS authorized_keys,
        // and verify passwordless login. Falls back gracefully to password auth if unsupported.
        if (body.password && body.password.trim().length > 0 && body.authMethod !== 'agent') {
          const prov = await provisionManagedSshKey({
            dataDir: orchestrator.store.dataDir,
            profile,
            password: body.password,
          });
          if (prov.ok && prov.privateKeyPath) {
            profile = orchestrator.store.saveVpsProfile({
              ...profile,
              authMethod: 'key',
              privateKeyPath: prov.privateKeyPath,
            });
            keyProvisioned = true;
            keyNotice = '已自动生成并验证 Ed25519 密钥，后续将使用免密密钥极速连接（修改密码时自动轮换）。';
          } else {
            profile = orchestrator.store.saveVpsProfile({
              ...profile,
              authMethod: 'password',
              privateKeyPath: undefined,
            });
            keyProvisioned = false;
            keyNotice = prov.reason;
          }
        }
        orchestrator.invalidateProviderHealthCache(profile.id);
        return sendJson(res, 200, { profile, keyProvisioned, keyNotice });
      }
      const vpsRotateKeyMatch = pathname.match(/^\/api\/vps-profiles\/([^/]+)\/rotate-key$/);
      if (method === 'POST' && vpsRotateKeyMatch) {
        const id = decodeURIComponent(vpsRotateKeyMatch[1]);
        const existing = orchestrator.store.getVpsProfile(id);
        if (!existing) return sendJson(res, 404, { error: 'VPS profile not found' });
        const body = await readJsonBody<{ password?: string }>(req);
        const password = body.password?.trim() || orchestrator.store.getVpsProfilePassword(id) || '';
        if (!password) {
          return sendJson(res, 400, { error: '未找到已保存的 SSH 密码，请点击编辑重新输入密码后再升级/轮换密钥' });
        }
        const prov = await provisionManagedSshKey({
          dataDir: orchestrator.store.dataDir,
          profile: existing,
          password,
        });
        if (!prov.ok || !prov.privateKeyPath) {
          return sendJson(res, 200, { profile: existing, keyProvisioned: false, keyNotice: prov.reason });
        }
        const upgraded = orchestrator.store.saveVpsProfile({
          ...existing,
          authMethod: 'key',
          privateKeyPath: prov.privateKeyPath,
        });
        orchestrator.invalidateProviderHealthCache(upgraded.id);
        return sendJson(res, 200, {
          profile: upgraded,
          keyProvisioned: true,
          keyNotice:
            existing.authMethod === 'key'
              ? '已重新生成并轮换本机 Ed25519 密钥（旧公钥已从 VPS 自动替换）。'
              : '已成功升级为 Ed25519 免密密钥登录！',
        });
      }
      const vpsDeleteMatch = pathname.match(/^\/api\/vps-profiles\/([^/]+)$/);
      if (method === 'DELETE' && vpsDeleteMatch) {
        const deletedId = decodeURIComponent(vpsDeleteMatch[1]);
        orchestrator.store.deleteVpsProfile(deletedId);
        orchestrator.invalidateProviderHealthCache(deletedId);
        return sendJson(res, 200, { ok: true });
      }

      // VPS Smart Inspection (read-only) & Idempotent One-Click Provisioning
      const vpsInspectMatch = pathname.match(/^\/api\/vps-profiles\/([^/]+)\/inspect$/);
      if (method === 'POST' && vpsInspectMatch) {
        const id = decodeURIComponent(vpsInspectMatch[1]);
        const profile = orchestrator.store.getVpsProfile(id);
        if (!profile) return sendJson(res, 404, { error: 'VPS profile not found' });
        const password = orchestrator.store.getVpsProfilePassword(id);
        const inspection = await inspectVps(profile, password);
        return sendJson(res, 200, { inspection });
      }

      const vpsProvisionMatch = pathname.match(/^\/api\/vps-profiles\/([^/]+)\/provision$/);
      if (method === 'POST' && vpsProvisionMatch) {
        const id = decodeURIComponent(vpsProvisionMatch[1]);
        const profile = orchestrator.store.getVpsProfile(id);
        if (!profile) return sendJson(res, 404, { error: 'VPS profile not found' });
        const password = orchestrator.store.getVpsProfilePassword(id);
        const body = await readJsonBody<VpsProvisionOptions>(req);
        const progress = startVpsProvisionJob({
          profile,
          password,
          options: body,
          onAdoptRunAsUser: (runAsUser) => {
            orchestrator.store.saveVpsProfile({
              id: profile.id,
              name: profile.name,
              host: profile.host,
              port: profile.port,
              username: profile.username,
              authMethod: profile.authMethod,
              privateKeyPath: profile.privateKeyPath,
              runAsUser,
              claudeBinPath: profile.claudeBinPath,
            });
          },
        });
        return sendJson(res, 202, { progress });
      }

      const vpsProvisionStatusMatch = pathname.match(/^\/api\/vps-provision\/([^/]+)$/);
      if (method === 'GET' && vpsProvisionStatusMatch) {
        const jobId = decodeURIComponent(vpsProvisionStatusMatch[1]);
        const progress = getVpsProvisionProgress(jobId);
        if (!progress) return sendJson(res, 404, { error: 'Provision job not found' });
        return sendJson(res, 200, { progress });
      }

      const vpsProvisionLatestMatch = pathname.match(/^\/api\/vps-profiles\/([^/]+)\/provision-latest$/);
      if (method === 'GET' && vpsProvisionLatestMatch) {
        const id = decodeURIComponent(vpsProvisionLatestMatch[1]);
        return sendJson(res, 200, { progress: getLatestVpsProvisionForProfile(id) });
      }

      // Built-in VPS Remote Browser (human-only, SSH-tunneled Xtigervnc + Chrome/Chromium)
      if (method === 'GET' && pathname === '/api/vps-browser/sessions') {
        return sendJson(res, 200, { sessions: vpsBrowserManager.listSessions() });
      }

      if (method === 'POST' && pathname === '/api/vps-browser/start') {
        const body = await readJsonBody<{
          vpsProfileId: string;
          url?: string;
          width?: number;
          height?: number;
          restart?: boolean;
        }>(req);
        const profile = body.vpsProfileId ? orchestrator.store.getVpsProfile(body.vpsProfileId) : null;
        if (!profile) return sendJson(res, 404, { error: 'VPS profile not found' });
        const password = orchestrator.store.getVpsProfilePassword(profile.id);
        const session = await vpsBrowserManager.startOrReuseSession({
          profile,
          password,
          url: body.url,
          width: body.width,
          height: body.height,
          restart: body.restart,
        });
        return sendJson(res, 200, { session });
      }

      const vpsBrowserUrlMatch = pathname.match(/^\/api\/vps-browser\/([^/]+)\/open-url$/);
      if (method === 'POST' && vpsBrowserUrlMatch) {
        const sid = decodeURIComponent(vpsBrowserUrlMatch[1]);
        const body = await readJsonBody<{ url?: string }>(req);
        const ok = body.url ? vpsBrowserManager.openUrl(sid, body.url) : false;
        return sendJson(res, ok ? 200 : 404, { ok });
      }

      const vpsBrowserCloseMatch = pathname.match(/^\/api\/vps-browser\/([^/]+)\/close$/);
      if (method === 'POST' && vpsBrowserCloseMatch) {
        const sid = decodeURIComponent(vpsBrowserCloseMatch[1]);
        return sendJson(res, 200, { ok: vpsBrowserManager.closeSession(sid) });
      }

      // One-Click Claude OAuth Login on VPS (auto-opens OAuth link inside built-in VPS browser)
      const vpsLoginStartMatch = pathname.match(/^\/api\/vps-profiles\/([^/]+)\/claude-login\/start$/);
      if (method === 'POST' && vpsLoginStartMatch) {
        const id = decodeURIComponent(vpsLoginStartMatch[1]);
        const profile = orchestrator.store.getVpsProfile(id);
        if (!profile) return sendJson(res, 404, { error: 'VPS profile not found' });
        const password = orchestrator.store.getVpsProfilePassword(id);
        const login = vpsClaudeLoginManager.startLogin({
          profile,
          password,
          onAuthUrl: (authUrl) => {
            const existing = vpsBrowserManager.getSessionForProfile(profile.id);
            if (existing && existing.status === 'ready') {
              vpsBrowserManager.openUrl(existing.sessionId, authUrl);
            }
          },
        });
        return sendJson(res, 202, { login });
      }

      const vpsLoginStatusMatch = pathname.match(/^\/api\/vps-claude-login\/([^/]+)$/);
      if (method === 'GET' && vpsLoginStatusMatch) {
        const loginId = decodeURIComponent(vpsLoginStatusMatch[1]);
        const login = vpsClaudeLoginManager.getState(loginId);
        if (!login) return sendJson(res, 404, { error: 'Login session not found' });
        return sendJson(res, 200, { login });
      }

      const vpsLoginCodeMatch = pathname.match(/^\/api\/vps-claude-login\/([^/]+)\/code$/);
      if (method === 'POST' && vpsLoginCodeMatch) {
        const loginId = decodeURIComponent(vpsLoginCodeMatch[1]);
        const body = await readJsonBody<{ code?: string }>(req);
        const ok = body.code ? vpsClaudeLoginManager.submitCode(loginId, body.code) : false;
        return sendJson(res, ok ? 200 : 400, { ok });
      }

      const vpsLoginCancelMatch = pathname.match(/^\/api\/vps-claude-login\/([^/]+)\/cancel$/);
      if (method === 'POST' && vpsLoginCancelMatch) {
        const loginId = decodeURIComponent(vpsLoginCancelMatch[1]);
        return sendJson(res, 200, { ok: vpsClaudeLoginManager.cancelLogin(loginId) });
      }

      // Read-only ClaudeWeb VPS Session Listing & Local Import
      if (method === 'GET' && pathname === '/api/vps/claudeweb-sessions') {
        const workspaceId = url.searchParams.get('workspaceId') ?? undefined;
        const vpsProfileId = url.searchParams.get('vpsProfileId') ?? undefined;
        const sessions = await orchestrator.listVpsClaudeWebSessions({ workspaceId, vpsProfileId });
        return sendJson(res, 200, { sessions });
      }
      if (method === 'POST' && pathname === '/api/vps/claudeweb-import') {
        const body = await readJsonBody<ImportVpsSessionInput>(req);
        const result = await orchestrator.importVpsClaudeWebSession(body);
        return sendJson(res, 200, result);
      }

      // User Profile (global display name, preferred salutation, bio, avatar)
      if (method === 'GET' && pathname === '/api/user-profile') {
        return sendJson(res, 200, { profile: orchestrator.store.getUserProfile() });
      }
      if (method === 'PUT' && pathname === '/api/user-profile') {
        const body = await readJsonBody<Partial<import('@theteam/shared').UserProfile>>(req);
        const profile = orchestrator.store.saveUserProfile(body);
        return sendJson(res, 200, { profile });
      }

      // Workspaces
      if (method === 'GET' && pathname === '/api/workspaces') {
        return sendJson(res, 200, { workspaces: orchestrator.store.listWorkspaces() });
      }
      if (method === 'POST' && pathname === '/api/workspaces') {
        try {
          const body = await readJsonBody<CreateWorkspaceInput>(req);
          const workspace = orchestrator.store.createWorkspace(body);
          return sendJson(res, 201, { workspace });
        } catch (err) {
          if (err instanceof WorkspacePathError) {
            return sendJson(res, 400, { error: err.message });
          }
          throw err;
        }
      }
      if (method === 'POST' && pathname === '/api/workspaces/reorder') {
        const body = await readJsonBody<{ orderedIds?: string[]; reset?: boolean }>(req);
        const workspaces = body.reset
          ? orchestrator.store.resetWorkspaceOrder()
          : orchestrator.store.reorderWorkspaces(Array.isArray(body.orderedIds) ? body.orderedIds.map(String) : []);
        return sendJson(res, 200, { workspaces });
      }
      const wsMatch = pathname.match(/^\/api\/workspaces\/([^/]+)$/);
      if (method === 'PATCH' && wsMatch) {
        try {
          const body = await readJsonBody<UpdateWorkspaceInput>(req);
          const workspace = orchestrator.store.updateWorkspace(decodeURIComponent(wsMatch[1]), body);
          if (!workspace) return sendJson(res, 404, { error: 'Workspace not found' });
          return sendJson(res, 200, { workspace });
        } catch (err) {
          if (err instanceof WorkspacePathError) {
            return sendJson(res, 400, { error: err.message });
          }
          throw err;
        }
      }
      if (method === 'DELETE' && wsMatch) {
        orchestrator.store.deleteWorkspace(decodeURIComponent(wsMatch[1]));
        return sendJson(res, 200, { ok: true });
      }

      // Workspace Attachments (local-only storage for dragged/pasted files & screenshots)
      const wsAttachMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/attachments$/);
      if (method === 'POST' && wsAttachMatch) {
        const wsId = decodeURIComponent(wsAttachMatch[1]);
        const ws = orchestrator.store.getWorkspace(wsId);
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const body = await readJsonBody<{
          name?: string;
          mimeType?: string;
          dataBase64?: string;
          sourcePath?: string;
        }>(req);
        const attDir = orchestrator.store.getWorkspaceAttachmentsDir(wsId);
        let buf: Buffer | null = null;
        let origName = body.name?.trim() || 'attachment';
        let directLocalPath: string | null = null;
        let fileSize = 0;

        const cleanSourcePath = body.sourcePath
          ?.trim()
          .replace(/^\\\\\?\\UNC\\/, '\\\\')
          .replace(/^\\\\\?\\/, '');

        if (cleanSourcePath && fs.existsSync(cleanSourcePath)) {
          const stat = fs.statSync(cleanSourcePath);
          if (stat.isDirectory()) {
            return sendJson(res, 400, {
              error: 'IS_DIRECTORY',
              isDirectory: true,
              path: cleanSourcePath,
            });
          }
          origName = body.name?.trim() || path.basename(cleanSourcePath);
          fileSize = stat.size;
          if (stat.size <= 50 * 1024 * 1024) {
            buf = fs.readFileSync(cleanSourcePath);
          } else {
            // Large local file (>50MB): reference directly without duplicating into AppData
            directLocalPath = cleanSourcePath;
          }
        } else if (body.dataBase64) {
          const cleanB64 = body.dataBase64.includes(',') ? body.dataBase64.split(',').pop()! : body.dataBase64;
          buf = Buffer.from(cleanB64, 'base64');
          fileSize = buf.length;
          if (fileSize > 50 * 1024 * 1024) {
            return sendJson(res, 413, { error: '单个附件不能超过 50MB' });
          }
        } else {
          return sendJson(res, 400, { error: 'Missing attachment content or sourcePath' });
        }

        const safeBase = origName.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(0, 80) || 'file';
        const storedId = `${randomUUID().slice(0, 8)}-${safeBase}`;
        let localPath: string;
        let previewUrl: string | undefined;
        if (buf) {
          localPath = path.join(attDir, storedId);
          fs.writeFileSync(localPath, buf);
          previewUrl = `/api/workspaces/${encodeURIComponent(wsId)}/attachments/${encodeURIComponent(storedId)}`;
        } else {
          localPath = directLocalPath!;
        }

        const mimeType = body.mimeType || guessMimeFromExt(path.extname(safeBase));
        const isImage = mimeType.startsWith('image/');
        const attachment: AttachmentItem = {
          id: storedId,
          name: origName,
          localPath,
          mimeType,
          size: fileSize,
          isImage,
          previewUrl,
        };
        return sendJson(res, 201, { attachment });
      }

      const wsAttachRawMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/attachments\/([^/]+)$/);
      if (method === 'GET' && wsAttachRawMatch) {
        const wsId = decodeURIComponent(wsAttachRawMatch[1]);
        const filename = decodeURIComponent(wsAttachRawMatch[2]);
        if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
          return sendJson(res, 400, { error: 'Invalid filename' });
        }
        const attDir = orchestrator.store.getWorkspaceAttachmentsDir(wsId);
        const full = path.join(attDir, filename);
        if (!fs.existsSync(full)) return sendJson(res, 404, { error: 'Attachment not found' });
        return streamFileWithRange(req, res, full, guessMimeFromExt(path.extname(filename)));
      }

      const wsFilesMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/files$/);
      if (method === 'GET' && wsFilesMatch) {
        const ws = orchestrator.store.getWorkspace(decodeURIComponent(wsFilesMatch[1]));
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const files = await orchestrator.context.listWorkspaceFiles(ws.rootPath, 250, ws.extraRootPaths);
        return sendJson(res, 200, { files });
      }

      const wsDiffMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/git-diff$/);
      if (method === 'GET' && wsDiffMatch) {
        const ws = orchestrator.store.getWorkspace(decodeURIComponent(wsDiffMatch[1]));
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const diff = await orchestrator.context.getWorkspaceGitDiff(ws.rootPath);
        return sendJson(res, 200, { diff });
      }

      const wsArtifactsMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/artifacts$/);
      if (method === 'GET' && wsArtifactsMatch) {
        const wsId = decodeURIComponent(wsArtifactsMatch[1]);
        return sendJson(res, 200, { artifacts: orchestrator.store.listArtifacts(wsId) });
      }
      if (method === 'POST' && wsArtifactsMatch) {
        const wsId = decodeURIComponent(wsArtifactsMatch[1]);
        const ws = orchestrator.store.getWorkspace(wsId);
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const body = await readJsonBody<{ localPath: string }>(req);
        const mapper = new VirtualPathMapper(ws.rootPath, ws.extraRootPaths);
        const resolved = path.isAbsolute(body.localPath)
          ? body.localPath
          : mapper.toHostPath(body.localPath);
        const item = detectArtifactFromPath(resolved, 'manual', wsId);
        if (!item) return sendJson(res, 400, { error: 'Unsupported or missing artifact file' });
        const saved = orchestrator.store.saveArtifact(item);
        return sendJson(res, 201, { artifact: saved });
      }

      // Tasks
      const wsTasksReorderMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/tasks\/reorder$/);
      if (method === 'POST' && wsTasksReorderMatch) {
        const wsId = decodeURIComponent(wsTasksReorderMatch[1]);
        const body = await readJsonBody<{ orderedIds?: string[]; reset?: boolean }>(req);
        const tasks = body.reset
          ? orchestrator.store.resetTaskOrder(wsId)
          : orchestrator.store.reorderTasks(wsId, Array.isArray(body.orderedIds) ? body.orderedIds.map(String) : []);
        return sendJson(res, 200, { tasks });
      }
      const wsTasksMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/tasks$/);
      if (method === 'GET' && wsTasksMatch) {
        return sendJson(res, 200, { tasks: orchestrator.store.listTasks(decodeURIComponent(wsTasksMatch[1])) });
      }
      if (method === 'POST' && wsTasksMatch) {
        const body = await readJsonBody<CreateTaskInput>(req);
        const task = orchestrator.store.createTask(decodeURIComponent(wsTasksMatch[1]), body.title, body.initialSpec);
        return sendJson(res, 201, { task });
      }

      // Recycle Bin (soft-deleted conversations)
      if (pathname === '/api/tasks/trash' && method === 'GET') {
        return sendJson(res, 200, { tasks: orchestrator.store.listTrashedTasks() });
      }
      if (pathname === '/api/tasks/trash' && method === 'DELETE') {
        const deleted = orchestrator.store.emptyTrash();
        return sendJson(res, 200, { ok: true, deleted });
      }
      const taskRestoreMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/restore$/);
      if (method === 'POST' && taskRestoreMatch) {
        const taskId = decodeURIComponent(taskRestoreMatch[1]);
        const task = orchestrator.store.restoreTask(taskId);
        if (!task) return sendJson(res, 404, { error: 'Task not found' });
        if (task.nodeId) {
          broadcast({ type: 'research.updated', workspaceId: task.workspaceId });
        }
        return sendJson(res, 200, { task });
      }

      const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (method === 'PATCH' && taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        const body = await readJsonBody<{
          title?: string;
          status?: 'active' | 'archived';
          pinned?: boolean;
          workspaceId?: string;
          nodeId?: string | null;
        }>(req);
        let task = orchestrator.store.getTask(taskId);
        if (!task) return sendJson(res, 404, { error: 'Task not found' });
        if (body.title !== undefined) {
          task = orchestrator.store.renameTask(taskId, body.title);
        }
        if (body.status === 'active' || body.status === 'archived') {
          task = orchestrator.store.setTaskStatus(taskId, body.status);
        }
        if (typeof body.pinned === 'boolean') {
          task = orchestrator.store.setTaskPinned(taskId, body.pinned);
        }
        if (body.workspaceId && body.workspaceId !== task?.workspaceId) {
          task = orchestrator.store.moveTaskToWorkspace(taskId, body.workspaceId);
        }
        if (body.nodeId !== undefined && task) {
          task = orchestrator.store.setTaskNode(taskId, body.nodeId || null);
          broadcast({ type: 'research.updated', workspaceId: task?.workspaceId });
        }
        if (!task) return sendJson(res, 404, { error: 'Task not found' });
        return sendJson(res, 200, { task });
      }
      if (method === 'DELETE' && taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        const permanent = url.searchParams.get('permanent') === 'true';
        const existing = orchestrator.store.getTask(taskId);
        if (permanent) {
          orchestrator.store.permanentlyDeleteTask(taskId);
        } else {
          orchestrator.store.trashTask(taskId);
        }
        if (existing?.nodeId) {
          broadcast({ type: 'research.updated', workspaceId: existing.workspaceId });
        }
        return sendJson(res, 200, { ok: true, permanent });
      }

      // ---- Research DAG (科研进度树) ----
      const researchWsMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/research$/);
      if (researchWsMatch) {
        const wsId = decodeURIComponent(researchWsMatch[1]);
        if (!orchestrator.store.getWorkspace(wsId)) return sendJson(res, 404, { error: 'Workspace not found' });
        if (method === 'GET') {
          return sendJson(res, 200, { graph: orchestrator.store.getResearchGraph(wsId) });
        }
        if (method === 'PATCH') {
          const body = await readJsonBody<{ enabled?: boolean }>(req);
          if (body.enabled !== undefined) orchestrator.store.setResearchEnabled(wsId, Boolean(body.enabled));
          broadcast({ type: 'research.updated', workspaceId: wsId });
          return sendJson(res, 200, { graph: orchestrator.store.getResearchGraph(wsId) });
        }
      }

      const researchStagesReorderMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/research\/stages\/reorder$/);
      if (method === 'POST' && researchStagesReorderMatch) {
        const wsId = decodeURIComponent(researchStagesReorderMatch[1]);
        const body = await readJsonBody<{ orderedIds?: string[] }>(req);
        const stages = orchestrator.store.reorderResearchStages(wsId, Array.isArray(body.orderedIds) ? body.orderedIds : []);
        broadcast({ type: 'research.updated', workspaceId: wsId });
        return sendJson(res, 200, { stages });
      }

      const researchOrganizeMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/research\/organize\/(propose|apply)$/);
      if (method === 'POST' && researchOrganizeMatch) {
        const wsId = decodeURIComponent(researchOrganizeMatch[1]);
        const sub = researchOrganizeMatch[2];
        if (!orchestrator.store.getWorkspace(wsId)) return sendJson(res, 404, { error: 'Workspace not found' });
        if (sub === 'propose') {
          const body = await readJsonBody<{
            mode?: ResearchOrganizeMode;
            taskId?: string;
            provider?: ProviderId;
            model?: string;
            userHint?: string;
          }>(req);
          try {
            const proposal = await orchestrator.proposeResearchOrganization({
              workspaceId: wsId,
              mode: body.mode === 'simplify' || body.mode === 'incremental' ? body.mode : 'auto',
              taskId: body.taskId?.trim() || undefined,
              provider: body.provider,
              model: body.model,
              userHint: body.userHint,
            });
            return sendJson(res, 200, { proposal });
          } catch (err) {
            return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
          }
        }
        if (sub === 'apply') {
          const body = await readJsonBody<{ proposal: ResearchOrganizeProposal; applyStages?: boolean }>(req);
          if (!body?.proposal) return sendJson(res, 400, { error: 'Missing proposal' });
          try {
            const graph = orchestrator.store.applyResearchProposal(wsId, body.proposal, {
              applyStages: body.applyStages,
            });
            broadcast({ type: 'research.updated', workspaceId: wsId });
            return sendJson(res, 200, { graph });
          } catch (err) {
            return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          }
        }
      }

      const researchStagesMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/research\/stages$/);
      if (method === 'POST' && researchStagesMatch) {
        const wsId = decodeURIComponent(researchStagesMatch[1]);
        const body = await readJsonBody<{ title: string; orderIndex?: number; color?: string }>(req);
        const stage = orchestrator.store.createResearchStage(wsId, body.title ?? '', body.orderIndex, body.color);
        broadcast({ type: 'research.updated', workspaceId: wsId });
        return sendJson(res, 201, { stage });
      }
      const researchStageMatch = pathname.match(/^\/api\/research\/stages\/([^/]+)$/);
      if (researchStageMatch) {
        const id = decodeURIComponent(researchStageMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody<{ title?: string; orderIndex?: number; color?: string | null }>(req);
          const stage = orchestrator.store.updateResearchStage(id, body);
          if (!stage) return sendJson(res, 404, { error: 'Stage not found' });
          broadcast({ type: 'research.updated', workspaceId: stage.workspaceId });
          return sendJson(res, 200, { stage });
        }
        if (method === 'DELETE') {
          orchestrator.store.deleteResearchStage(id);
          broadcast({ type: 'research.updated' });
          return sendJson(res, 200, { ok: true });
        }
      }

      const researchNodesMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/research\/nodes$/);
      if (method === 'POST' && researchNodesMatch) {
        const wsId = decodeURIComponent(researchNodesMatch[1]);
        const body = await readJsonBody<CreateResearchNodeInput>(req);
        try {
          const node = orchestrator.store.createResearchNode(wsId, body);
          broadcast({ type: 'research.updated', workspaceId: wsId, nodeId: node.id });
          return sendJson(res, 201, { node });
        } catch (err) {
          return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
      }

      const researchNodeActionMatch = pathname.match(/^\/api\/research\/nodes\/([^/]+)(?:\/(publish|open-task|draft))?$/);
      if (researchNodeActionMatch) {
        const id = decodeURIComponent(researchNodeActionMatch[1]);
        const action = researchNodeActionMatch[2];
        const existing = orchestrator.store.getResearchNode(id);
        if (!existing) return sendJson(res, 404, { error: 'Node not found' });
        const done = (status: number, payload: unknown) => {
          broadcast({ type: 'research.updated', workspaceId: existing.workspaceId, nodeId: id });
          return sendJson(res, status, payload);
        };

        if (!action && method === 'PATCH') {
          const body = await readJsonBody<UpdateResearchNodeInput>(req);
          try {
            return done(200, { node: orchestrator.store.updateResearchNode(id, body) });
          } catch (err) {
            return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          }
        }
        if (!action && method === 'DELETE') {
          try {
            orchestrator.store.deleteResearchNode(id);
            return done(200, { ok: true });
          } catch (err) {
            return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
          }
        }
        if (action === 'publish' && method === 'POST') {
          return done(200, { node: orchestrator.store.publishResearchCard(id) });
        }
        if (action === 'open-task' && method === 'POST') {
          // Lazy binding: a node becomes a conversation the first time you step into it.
          const graph = orchestrator.store.getResearchGraph(existing.workspaceId);
          const existingTaskId = graph.nodeTasks[id]?.[0];
          let task = existingTaskId ? orchestrator.store.getTask(existingTaskId) : null;
          if (!task) {
            task = orchestrator.store.createTask(existing.workspaceId, existing.title);
            task = orchestrator.store.setTaskNode(task.id, id);
          }
          return done(200, { task });
        }
        if (action === 'draft' && method === 'POST') {
          const body = await readJsonBody<{ kind?: 'card' | 'tombstone'; provider?: ProviderId }>(req);
          try {
            const run = await orchestrator.draftResearchNode(
              id,
              body.kind === 'card' ? 'card' : 'tombstone',
              body.provider,
            );
            return sendJson(res, 202, { run });
          } catch (err) {
            return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          }
        }
      }

      if (pathname === '/api/research/edges' && (method === 'POST' || method === 'DELETE')) {
        const body = await readJsonBody<{ fromId: string; toId: string }>(req);
        const from = orchestrator.store.getResearchNode(body.fromId);
        try {
          if (method === 'POST') orchestrator.store.addResearchEdge(body.fromId, body.toId);
          else orchestrator.store.removeResearchEdge(body.fromId, body.toId);
        } catch (err) {
          return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        broadcast({ type: 'research.updated', workspaceId: from?.workspaceId });
        return sendJson(res, 200, { ok: true });
      }

      // Skills Registry (MyHarness custom + Antigravity + Codex auto-discovery)
      if (method === 'GET' && pathname === '/api/skills') {
        const wsId = url.searchParams.get('workspaceId') ?? undefined;
        const ws = wsId ? orchestrator.store.getWorkspace(wsId) : null;
        const skills = orchestrator.skills.listSkills(ws?.rootPath, false);
        return sendJson(res, 200, { skills });
      }
      if (method === 'POST' && pathname === '/api/skills') {
        const body = await readJsonBody<{ name: string; description: string; body: string }>(req);
        const skill = orchestrator.skills.saveCustomSkill(body);
        return sendJson(res, 201, { skill });
      }
      const skillMatch = pathname.match(/^\/api\/skills\/([^/]+)$/);
      if (method === 'GET' && skillMatch) {
        const id = decodeURIComponent(skillMatch[1]);
        const wsId = url.searchParams.get('workspaceId') ?? undefined;
        const ws = wsId ? orchestrator.store.getWorkspace(wsId) : null;
        const skill = orchestrator.skills.getSkillContent(id, ws?.rootPath);
        if (!skill) return sendJson(res, 404, { error: 'Skill not found' });
        return sendJson(res, 200, { skill });
      }
      if (method === 'PATCH' && skillMatch) {
        const id = decodeURIComponent(skillMatch[1]);
        const body = await readJsonBody<{ enabled?: boolean }>(req);
        if (body.enabled !== undefined) {
          orchestrator.store.setSkillEnabled(id, Boolean(body.enabled));
          orchestrator.skills.invalidateCache();
        }
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'DELETE' && skillMatch) {
        orchestrator.skills.deleteCustomSkill(decodeURIComponent(skillMatch[1]));
        return sendJson(res, 200, { ok: true });
      }

      // MCP Servers Management & Live Probe
      if (method === 'GET' && pathname === '/api/mcp-servers') {
        let servers = orchestrator.store.listMcpServers();
        if (!localMcpsAutoSeeded && servers.length === 0) {
          localMcpsAutoSeeded = true;
          const discovered = discoverLocalMcpConfigs();
          for (const item of discovered) {
            orchestrator.store.saveMcpServer({ ...item, enabled: false });
          }
          servers = orchestrator.store.listMcpServers();
        }
        return sendJson(res, 200, { servers });
      }
      if (method === 'POST' && pathname === '/api/mcp-servers') {
        const body = await readJsonBody<Partial<import('@theteam/shared').McpServerConfig> & { name: string }>(req);
        const serverCfg = orchestrator.store.saveMcpServer(body);
        return sendJson(res, 200, { server: serverCfg });
      }
      if (method === 'POST' && pathname === '/api/mcp-servers/import-local') {
        const existing = orchestrator.store.listMcpServers();
        const existingNames = new Set(existing.map((s) => s.name.toLowerCase()));
        const discovered = discoverLocalMcpConfigs();
        const imported = [];
        for (const item of discovered) {
          if (existingNames.has(item.name.toLowerCase())) continue;
          existingNames.add(item.name.toLowerCase());
          imported.push(orchestrator.store.saveMcpServer(item));
        }
        return sendJson(res, 200, {
          imported,
          totalDiscovered: discovered.length,
          servers: orchestrator.store.listMcpServers(),
        });
      }
      const mcpProbeMatch = pathname.match(/^\/api\/mcp-servers\/([^/]+)\/probe$/);
      if (method === 'POST' && mcpProbeMatch) {
        const id = decodeURIComponent(mcpProbeMatch[1]);
        const serverCfg = orchestrator.store.listMcpServers().find((s) => s.id === id);
        if (!serverCfg) return sendJson(res, 404, { error: 'MCP server not found' });
        const result = await probeMcpServer(serverCfg);
        return sendJson(res, 200, result);
      }
      const mcpDeleteMatch = pathname.match(/^\/api\/mcp-servers\/([^/]+)$/);
      if (method === 'DELETE' && mcpDeleteMatch) {
        orchestrator.store.deleteMcpServer(decodeURIComponent(mcpDeleteMatch[1]));
        return sendJson(res, 200, { ok: true });
      }

      const taskDocsMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/docs$/);
      if (method === 'GET' && taskDocsMatch) {
        const docs = orchestrator.store.readTaskDocs(decodeURIComponent(taskDocsMatch[1]));
        return sendJson(res, 200, { docs });
      }
      if (method === 'PUT' && taskDocsMatch) {
        const body = await readJsonBody<UpdateTaskDocsInput>(req);
        orchestrator.store.writeTaskDocs(decodeURIComponent(taskDocsMatch[1]), body);
        return sendJson(res, 200, { ok: true });
      }

      const taskPackMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/context-pack$/);
      if (method === 'POST' && taskPackMatch) {
        const taskId = decodeURIComponent(taskPackMatch[1]);
        const task = orchestrator.store.getTask(taskId);
        if (!task) return sendJson(res, 404, { error: 'Task not found' });
        const body = await readJsonBody<{
          overrides?: Array<{ id: string; enabled?: boolean }>;
          extraFilePaths?: string[];
          includeGitDiff?: boolean;
        }>(req);
        const pack = await orchestrator.context.buildPack(task.workspaceId, taskId, body);
        return sendJson(res, 200, { pack });
      }

      const taskRunsMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/runs$/);
      if (method === 'GET' && taskRunsMatch) {
        const taskId = decodeURIComponent(taskRunsMatch[1]);
        const limitParam = url.searchParams.get('limit');
        const beforeParam = url.searchParams.get('beforeSeq');
        if (limitParam) {
          const limit = Number(limitParam) || 12;
          const beforeSeq = beforeParam ? Number(beforeParam) : undefined;
          const page = orchestrator.store.listRunsPaginated(taskId, {
            limit,
            beforeSeq: Number.isFinite(beforeSeq) ? beforeSeq : undefined,
          });
          return sendJson(res, 200, page);
        }
        const runs = orchestrator.store.listRuns(taskId);
        return sendJson(res, 200, { runs, totalCount: runs.length, hasMore: false });
      }

      const taskRedistillMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/redistill-handoff$/);
      if (method === 'POST' && taskRedistillMatch) {
        const taskId = decodeURIComponent(taskRedistillMatch[1]);
        const task = orchestrator.store.getTask(taskId);
        if (!task) return sendJson(res, 404, { error: 'Task not found' });
        const run = await orchestrator.redistillHandoff(task.workspaceId, taskId);
        return sendJson(res, 202, { run });
      }

      const taskSyncDocMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/sync-doc$/);
      if (method === 'POST' && taskSyncDocMatch) {
        const taskId = decodeURIComponent(taskSyncDocMatch[1]);
        const task = orchestrator.store.getTask(taskId);
        if (!task) return sendJson(res, 404, { error: 'Task not found' });
        const body = await readJsonBody<{ target?: 'spec' | 'memory' | 'both'; provider?: ProviderId }>(req);
        const target: 'spec' | 'memory' | 'both' =
          body.target === 'both' ? 'both' : body.target === 'memory' ? 'memory' : 'spec';
        const result = await orchestrator.syncTaskDoc(task.workspaceId, taskId, target, body.provider);
        return sendJson(res, 200, result);
      }

      // Conversation Rewind (Edit & Re-send), Branch From Here, and Single-Run Retract
      const taskRewindPreviewMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/rewind-preview$/);
      if (method === 'GET' && taskRewindPreviewMatch) {
        const taskId = decodeURIComponent(taskRewindPreviewMatch[1]);
        const runId = url.searchParams.get('runId') || '';
        if (!runId) return sendJson(res, 400, { error: 'Missing runId' });
        const preview = orchestrator.previewRewind(taskId, runId);
        return sendJson(res, 200, preview);
      }

      const taskRewindMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/rewind$/);
      if (method === 'POST' && taskRewindMatch) {
        const taskId = decodeURIComponent(taskRewindMatch[1]);
        const body = await readJsonBody<{ runId: string; revertFiles?: boolean }>(req);
        if (!body.runId) return sendJson(res, 400, { error: 'Missing runId' });
        const result = orchestrator.rewindTask(taskId, body.runId, {
          revertFiles: Boolean(body.revertFiles),
        });
        return sendJson(res, 200, result);
      }

      const taskBranchMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/branch$/);
      if (method === 'POST' && taskBranchMatch) {
        const taskId = decodeURIComponent(taskBranchMatch[1]);
        const body = await readJsonBody<{
          upToRunId: string;
          includeTargetRun?: boolean;
          title?: string;
        }>(req);
        if (!body.upToRunId) return sendJson(res, 400, { error: 'Missing upToRunId' });
        const result = orchestrator.store.branchTaskFromRun(taskId, body.upToRunId, {
          includeTargetRun: body.includeTargetRun,
          title: body.title,
        });
        return sendJson(res, 201, result);
      }

      const taskRunDeleteMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/runs\/([^/]+)$/);
      if (method === 'DELETE' && taskRunDeleteMatch) {
        const taskId = decodeURIComponent(taskRunDeleteMatch[1]);
        const runId = decodeURIComponent(taskRunDeleteMatch[2]);
        orchestrator.abortRun(runId);
        const ok = orchestrator.store.deleteSingleRun(taskId, runId);
        return sendJson(res, ok ? 200 : 404, { ok });
      }

      // Runs, Parallel Review & Roundtable
      if (method === 'POST' && pathname === '/api/runs') {
        const body = await readJsonBody<StartRunInput>(req);
        const run = await orchestrator.startRun(body);
        return sendJson(res, 202, { run });
      }
      if (method === 'POST' && pathname === '/api/runs/parallel-review') {
        const body = await readJsonBody<ParallelReviewInput>(req);
        const runs = await orchestrator.startParallelReview(body);
        return sendJson(res, 202, { runs });
      }
      if (method === 'POST' && pathname === '/api/runs/roundtable') {
        const body = await readJsonBody<RoundtableInput>(req);
        const result = await orchestrator.startRoundtable(body);
        return sendJson(res, 202, result);
      }

      // Anti-Anchoring Blind Dual/Multi Proposal
      if (method === 'POST' && pathname === '/api/runs/blind-proposal') {
        const body = await readJsonBody<BlindProposalInput>(req);
        const runs = await orchestrator.startBlindProposal(body);
        return sendJson(res, 202, { runs });
      }

      // Ephemeral Isolated Side-Ask (SSE streaming, zero main-lane lock, zero session pollution)
      if (method === 'POST' && pathname === '/api/side-ask') {
        const body = await readJsonBody<SideAskInput>(req);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();
        const ac = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) ac.abort();
        });
        const writeSse = (payload: Record<string, unknown>) => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
          }
        };
        writeSse({ type: 'status', status: '正在准备主对话上下文并连接模型...' });
        const keepalive = setInterval(() => {
          if (!res.writableEnded) {
            res.write(': keepalive\n\n');
          }
        }, 10_000);
        try {
          const out = await orchestrator.sideAsk(body, {
            signal: ac.signal,
            onDelta: (delta) => writeSse({ type: 'delta', delta }),
            onStatus: (status) => writeSse({ type: 'status', status }),
          });
          writeSse({ type: 'done', text: out.text });
        } catch (err) {
          if (!ac.signal.aborted) {
            writeSse({ type: 'error', message: err instanceof Error ? err.message : String(err) });
          }
        } finally {
          clearInterval(keepalive);
          if (!res.writableEnded) res.end();
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/runs/active') {
        return sendJson(res, 200, { runs: orchestrator.listActiveRuns() });
      }

      if (method === 'POST' && pathname === '/api/runs/events-batch') {
        const body = await readJsonBody<{ runIds?: string[] }>(req);
        const runIds = Array.isArray(body.runIds) ? body.runIds.map(String) : [];
        const eventsByRunId = orchestrator.getRunEventsBatchWithLiveSnapshots(runIds);
        return sendJson(res, 200, { eventsByRunId });
      }

      const runEventsMatch = pathname.match(/^\/api\/runs\/([^/]+)\/events$/);
      if (method === 'GET' && runEventsMatch) {
        const events = orchestrator.getRunEventsWithLiveSnapshot(decodeURIComponent(runEventsMatch[1]));
        return sendJson(res, 200, { events });
      }

      const confirmDispatchMatch = pathname.match(/^\/api\/runs\/([^/]+)\/confirm-dispatch$/);
      if (method === 'POST' && confirmDispatchMatch) {
        const run = await orchestrator.confirmDispatch(decodeURIComponent(confirmDispatchMatch[1]));
        return sendJson(res, 202, { run });
      }

      const runAbortMatch = pathname.match(/^\/api\/runs\/([^/]+)\/abort$/);
      if (method === 'POST' && runAbortMatch) {
        const aborted = orchestrator.abortRun(decodeURIComponent(runAbortMatch[1]));
        return sendJson(res, 200, { aborted });
      }

      const runPromoteMatch = pathname.match(/^\/api\/runs\/([^/]+)\/promote$/);
      if (method === 'POST' && runPromoteMatch) {
        const body = await readJsonBody<{ interruptActive?: boolean }>(req).catch(() => ({
          interruptActive: true,
        }));
        const result = orchestrator.promoteQueuedRun(decodeURIComponent(runPromoteMatch[1]), {
          interruptActive: body.interruptActive,
        });
        return sendJson(res, result.ok ? 200 : 404, result);
      }

      const runCancelQueuedMatch = pathname.match(/^\/api\/runs\/([^/]+)\/cancel-queued$/);
      if (method === 'POST' && runCancelQueuedMatch) {
        const result = orchestrator.cancelQueuedRun(decodeURIComponent(runCancelQueuedMatch[1]));
        return sendJson(res, result.ok ? 200 : 404, result);
      }

      // Approvals
      if (method === 'GET' && pathname === '/api/approvals') {
        return sendJson(res, 200, { pending: orchestrator.approvals.listPending() });
      }
      const approvalResolveMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/resolve$/);
      if (method === 'POST' && approvalResolveMatch) {
        const body = await readJsonBody<ResolveApprovalInput>(req);
        const ok = orchestrator.resolveApproval(decodeURIComponent(approvalResolveMatch[1]), body.decision);
        return sendJson(res, ok ? 200 : 404, { ok });
      }
      const approvalPauseMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/pause$/);
      if (method === 'POST' && approvalPauseMatch) {
        const request = orchestrator.pauseApprovalAutoResolve(decodeURIComponent(approvalPauseMatch[1]));
        return sendJson(res, request ? 200 : 404, { ok: Boolean(request), request });
      }

      // Interactive Questions (mid-turn ask_user_question)
      if (method === 'GET' && pathname === '/api/questions') {
        return sendJson(res, 200, { pending: orchestrator.questions.listPending() });
      }
      const questionAnswerMatch = pathname.match(/^\/api\/questions\/([^/]+)\/answer$/);
      if (method === 'POST' && questionAnswerMatch) {
        const body = await readJsonBody<InteractiveQuestionResolution>(req);
        const ok = orchestrator.answerQuestion(decodeURIComponent(questionAnswerMatch[1]), {
          cancelled: Boolean(body.cancelled),
          answers: Array.isArray(body.answers) ? body.answers : [],
        });
        return sendJson(res, ok ? 200 : 404, { ok });
      }

      // Goal Mode (Long-Running Autonomous Verification Loop)
      if (method === 'GET' && pathname === '/api/goals') {
        const taskId = url.searchParams.get('taskId') ?? undefined;
        const goals = orchestrator.store.listGoalSessions(taskId, 20);
        const active = taskId ? orchestrator.store.getActiveGoalForTask(taskId) : null;
        return sendJson(res, 200, { goals, active });
      }
      if (method === 'POST' && pathname === '/api/goals') {
        const body = await readJsonBody<StartGoalInput>(req);
        const resGoal = await orchestrator.startGoal(body);
        return sendJson(res, 202, resGoal);
      }
      const goalPauseMatch = pathname.match(/^\/api\/goals\/([^/]+)\/pause$/);
      if (method === 'POST' && goalPauseMatch) {
        const goal = orchestrator.pauseGoal(decodeURIComponent(goalPauseMatch[1]));
        return sendJson(res, goal ? 200 : 404, { ok: Boolean(goal), goal });
      }
      const goalResumeMatch = pathname.match(/^\/api\/goals\/([^/]+)\/resume$/);
      if (method === 'POST' && goalResumeMatch) {
        const body = await readJsonBody<{ addIterations?: number; note?: string }>(req).catch(
          () => ({} as { addIterations?: number; note?: string }),
        );
        const resumed = await orchestrator.resumeGoal(decodeURIComponent(goalResumeMatch[1]), body);
        return sendJson(res, resumed ? 200 : 404, { ok: Boolean(resumed), ...(resumed ?? {}) });
      }
      const goalStopMatch = pathname.match(/^\/api\/goals\/([^/]+)\/stop$/);
      if (method === 'POST' && goalStopMatch) {
        const goal = orchestrator.stopGoal(decodeURIComponent(goalStopMatch[1]));
        return sendJson(res, goal ? 200 : 404, { ok: Boolean(goal), goal });
      }

      // Raw Workspace File Streaming (for inline Markdown images / HTML / SVG / PDF inside chat bubbles)
      const wsFileRawMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/file-raw$/);
      if (method === 'GET' && wsFileRawMatch) {
        const wsId = decodeURIComponent(wsFileRawMatch[1]);
        const ws = orchestrator.store.getWorkspace(wsId);
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const rawPathParam = (url.searchParams.get('path') || '').trim();
        if (!rawPathParam) return sendJson(res, 400, { error: 'Missing path query parameter' });
        let normalizedParam = rawPathParam;
        if (/^file:\/\//i.test(normalizedParam)) {
          normalizedParam = decodeURIComponent(normalizedParam.replace(/^file:\/\/\/?/i, ''));
        }
        const mapper = new VirtualPathMapper(ws.rootPath, ws.extraRootPaths);
        let hostPath: string;
        try {
          if (path.isAbsolute(normalizedParam) && !normalizedParam.startsWith('/workspace') && !normalizedParam.startsWith('/extra/')) {
            const virt = mapper.toVirtualPath(normalizedParam);
            if (virt === '<outside-workspace>') {
              return sendJson(res, 403, { error: 'Path escapes workspace sandbox' });
            }
            hostPath = mapper.toHostPath(virt);
          } else {
            hostPath = mapper.toHostPath(normalizedParam);
          }
        } catch {
          return sendJson(res, 403, { error: 'Path escapes workspace sandbox' });
        }
        if (!fs.existsSync(hostPath) || !fs.statSync(hostPath).isFile()) {
          return sendJson(res, 404, { error: 'Workspace file not found' });
        }
        const mimeType = guessMimeFromExt(path.extname(hostPath).toLowerCase());
        return streamFileWithRange(req, res, hostPath, mimeType);
      }

      // Raw Artifact Streaming (supports video Range requests, HTML, PDF, images)
      const artifactRawMatch = pathname.match(/^\/api\/artifacts\/([^/]+)\/raw$/);
      if (method === 'GET' && artifactRawMatch) {
        const id = decodeURIComponent(artifactRawMatch[1]);
        const wsId = url.searchParams.get('workspaceId') || '';
        const artifacts = wsId ? orchestrator.store.listArtifacts(wsId) : [];
        const item = artifacts.find((a) => a.id === id);
        if (!item || !fs.existsSync(item.localPath)) {
          return sendJson(res, 404, { error: 'Artifact not found' });
        }
        if (url.searchParams.get('previewZoom') === '1' && item.kind === 'html') {
          try {
            const st = fs.statSync(item.localPath);
            if (st.size <= 10 * 1024 * 1024) {
              const rawHtml = fs.readFileSync(item.localPath, 'utf8');
              const withZoom = injectHtmlPreviewZoomBridge(rawHtml, item.id);
              const buf = Buffer.from(withZoom, 'utf8');
              res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Content-Length': buf.length,
                'Cache-Control': 'no-cache',
              });
              res.end(buf);
              return;
            }
          } catch {
            // fall through to standard streaming
          }
        }
        return streamFileWithRange(req, res, item.localPath, item.mimeType);
      }

      // ---- Pinned Side-Ask Margin Notes (侧边提问原文常驻批注) ----
      const taskNotesMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/side-ask-notes$/);
      if (taskNotesMatch) {
        const taskId = decodeURIComponent(taskNotesMatch[1]);
        if (method === 'GET') {
          const notes = orchestrator.store.listSideAskNotes(taskId);
          return sendJson(res, 200, { notes });
        }
        if (method === 'POST') {
          const body = await readJsonBody<SaveSideAskNoteInput>(req);
          if (!body.runId?.trim() || !body.selectedText?.trim()) {
            return sendJson(res, 400, { error: 'runId and selectedText are required' });
          }
          const note = orchestrator.store.saveSideAskNote({
            ...body,
            taskId,
          });
          return sendJson(res, 200, { note });
        }
      }

      const singleNoteMatch = pathname.match(/^\/api\/side-ask-notes\/([^/]+)$/);
      if (method === 'DELETE' && singleNoteMatch) {
        const noteId = decodeURIComponent(singleNoteMatch[1]);
        const ok = orchestrator.store.deleteSideAskNote(noteId);
        return sendJson(res, 200, { ok });
      }

      // ---- Compute Nodes (Local + Remote GPU / Lab Workstations) ----
      if (method === 'POST' && pathname === '/api/compute/ai-dispatch') {
        const body = await readJsonBody<{
          runId?: string;
          workspaceId?: string;
          nodeId?: string;
          kind?: 'matlab' | 'python' | 'shell';
          command?: string;
          label?: string;
          syncWorkspace?: boolean;
          waitSeconds?: number;
          pullPaths?: string[];
          onCompletePrompt?: string;
          estimatedMinutes?: number;
          recommendedTarget?: 'local' | 'remote';
          recommendationReason?: string;
          colabAccelerator?: 'CPU' | 'T4' | 'L4' | 'G4' | 'A100' | 'H100' | 'V5E1' | 'V6E1';
          colabHighMem?: boolean;
        }>(req);
        const resultText = await orchestrator.handleAiComputeDispatch({
          runId: body.runId,
          workspaceId: body.workspaceId,
          nodeId: body.nodeId,
          kind: body.kind === 'matlab' || body.kind === 'python' ? body.kind : 'shell',
          command: String(body.command ?? ''),
          label: body.label,
          syncWorkspace: body.syncWorkspace,
          waitSeconds: body.waitSeconds,
          pullPaths: Array.isArray(body.pullPaths) ? body.pullPaths.map(String) : undefined,
          onCompletePrompt: typeof body.onCompletePrompt === 'string' ? body.onCompletePrompt : undefined,
          estimatedMinutes: typeof body.estimatedMinutes === 'number' ? body.estimatedMinutes : undefined,
          recommendedTarget:
            body.recommendedTarget === 'local' || body.recommendedTarget === 'remote'
              ? body.recommendedTarget
              : undefined,
          recommendationReason: typeof body.recommendationReason === 'string' ? body.recommendationReason : undefined,
          colabAccelerator: body.colabAccelerator,
          colabHighMem: typeof body.colabHighMem === 'boolean' ? body.colabHighMem : undefined,
        });
        return sendJson(res, 200, { ok: true, output: resultText });
      }
      // ---- Google Colab Cloud GPU Compute Routes (Single Personal Account via official google-colab-cli) ----
      if (method === 'GET' && pathname === '/api/compute/colab/status') {
        const force = url.searchParams.get('force') === '1';
        const status = await computeManager.colab.getStatus({ force });
        return sendJson(res, 200, { status });
      }
      if (method === 'PATCH' && pathname === '/api/compute/colab/prefs') {
        const body = await readJsonBody<{
          enabled?: boolean;
          defaultAccelerator?: 'CPU' | 'T4' | 'L4' | 'G4' | 'A100' | 'H100' | 'V5E1' | 'V6E1';
          highMem?: boolean;
          autoStopAfterJob?: boolean;
          colabBinPath?: string;
        }>(req);
        const prefs = computeManager.colab.setPreferences(body);
        return sendJson(res, 200, { prefs });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/install-cli') {
        const progress = computeManager.colab.startInstallCli();
        return sendJson(res, 202, { progress });
      }
      if (method === 'GET' && pathname === '/api/compute/colab/install-cli/status') {
        return sendJson(res, 200, { progress: computeManager.colab.getInstallCliProgress() });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/login/start') {
        const result = await computeManager.colab.startLogin();
        return sendJson(res, result.ok ? 200 : 500, result.ok ? { result } : { result, error: result.message });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/login/submit') {
        const body = await readJsonBody<{ loginId?: string; code?: string }>(req);
        const result = await computeManager.colab.submitLoginCode(String(body.loginId ?? ''), String(body.code ?? ''));
        return sendJson(res, result.ok ? 200 : 400, result.ok ? { result } : { result, error: result.message });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/login/cancel') {
        computeManager.colab.cancelLogin();
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/logout') {
        const result = await computeManager.colab.logout();
        return sendJson(res, 200, { result });
      }
      if (method === 'POST' && pathname === '/api/compute/colab/sessions/stop') {
        const body = await readJsonBody<{ session?: string; all?: boolean }>(req).catch(() => ({}));
        const b = body as { session?: string; all?: boolean };
        const result = await computeManager.colab.stopSessions({
          session: b.session,
          all: b.all ?? !b.session,
        });
        return sendJson(res, result.ok ? 200 : 500, result.ok ? { result } : { result, error: result.message });
      }
      if (method === 'GET' && pathname === '/api/compute/local-prefs') {
        return sendJson(res, 200, { prefs: orchestrator.store.getLocalComputePreferences() });
      }
      if (method === 'PATCH' && pathname === '/api/compute/local-prefs') {
        const body = await readJsonBody<{
          defaultNotifyMode?: 'notify' | 'wake-ai';
          syncWaitSeconds?: number;
        }>(req);
        const prefs = orchestrator.store.setLocalComputePreferences(body);
        return sendJson(res, 200, { prefs });
      }
      if (method === 'GET' && pathname === '/api/compute/local-metrics') {
        const metrics = await computeManager.getLocalMetrics();
        return sendJson(res, 200, { metrics });
      }
      if (method === 'GET' && pathname === '/api/compute/nodes') {
        return sendJson(res, 200, { nodes: orchestrator.store.listComputeNodes() });
      }
      if (method === 'POST' && pathname === '/api/compute/nodes') {
        const body = await readJsonBody<SaveComputeNodeInput>(req);
        const node = orchestrator.store.saveComputeNode(body);
        computeManager.closeNodeTunnel(node.id);
        return sendJson(res, 200, { node });
      }
      if (method === 'POST' && pathname === '/api/compute/import-invite') {
        const body = await readJsonBody<{ inviteCode?: string; customName?: string }>(req);
        const result = await computeManager.importInviteCode(String(body.inviteCode ?? ''), body.customName);
        return sendJson(res, 200, result);
      }
      const computeNodeUsersMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/users$/);
      if (method === 'GET' && computeNodeUsersMatch) {
        const id = decodeURIComponent(computeNodeUsersMatch[1]);
        const users = await computeManager.listNodeUsers(id);
        return sendJson(res, 200, { users });
      }
      const computeNodeInviteMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/users\/invite$/);
      if (method === 'POST' && computeNodeInviteMatch) {
        const id = decodeURIComponent(computeNodeInviteMatch[1]);
        const body = await readJsonBody<{
          userId?: string;
          label?: string;
          rotate?: boolean;
          preferDirectOnly?: boolean;
          includeNas?: boolean;
          claimTtlMinutes?: number;
          accessTtlDays?: number | null;
        }>(req);
        const invite = await computeManager.createMemberInvite(id, {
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
      const computeNodeExtendUserMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/users\/([^/]+)\/extend$/);
      if (method === 'POST' && computeNodeExtendUserMatch) {
        const id = decodeURIComponent(computeNodeExtendUserMatch[1]);
        const userId = decodeURIComponent(computeNodeExtendUserMatch[2]);
        const body = await readJsonBody<{ accessTtlDays?: number | null }>(req);
        const result = await computeManager.extendNodeUser(
          id,
          userId,
          body.accessTtlDays === null || body.accessTtlDays === undefined ? null : Number(body.accessTtlDays),
        );
        return sendJson(res, 200, result);
      }
      const computeNodeRevokeUserMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/users\/([^/]+)\/revoke$/);
      if (method === 'POST' && computeNodeRevokeUserMatch) {
        const id = decodeURIComponent(computeNodeRevokeUserMatch[1]);
        const userId = decodeURIComponent(computeNodeRevokeUserMatch[2]);
        const result = await computeManager.revokeNodeUser(id, userId);
        return sendJson(res, 200, result);
      }
      const computeNodeDeleteMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)$/);
      if (method === 'DELETE' && computeNodeDeleteMatch) {
        const id = decodeURIComponent(computeNodeDeleteMatch[1]);
        computeManager.closeNodeTunnel(id);
        orchestrator.store.deleteComputeNode(id);
        return sendJson(res, 200, { ok: true });
      }
      const computeProvisionMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/provision-relay$/);
      if (method === 'POST' && computeProvisionMatch) {
        const id = decodeURIComponent(computeProvisionMatch[1]);
        const result = await computeManager.provisionVpsRelay(id);
        return sendJson(res, 200, { result, node: orchestrator.store.getComputeNode(id) });
      }
      const computeDeployMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/deploy-bundle$/);
      if (method === 'GET' && computeDeployMatch) {
        const id = decodeURIComponent(computeDeployMatch[1]);
        const bundle = computeManager.generateDeployBundle(id);
        return sendJson(res, 200, { bundle });
      }
      const computeUpgradeMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/upgrade-agent$/);
      if (method === 'POST' && computeUpgradeMatch) {
        const id = decodeURIComponent(computeUpgradeMatch[1]);
        const body = await readJsonBody<{ force?: boolean }>(req).catch(() => ({}));
        const result = await computeManager.upgradeNodeAgent(id, Boolean((body as { force?: boolean }).force));
        return sendJson(res, 200, { result });
      }
      const computeMetricsMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/metrics$/);
      if (method === 'GET' && computeMetricsMatch) {
        const id = decodeURIComponent(computeMetricsMatch[1]);
        const metrics = await computeManager.getNodeMetrics(id);
        return sendJson(res, 200, { metrics });
      }
      const computeJobsListMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs$/);
      if (method === 'GET' && computeJobsListMatch) {
        const id = decodeURIComponent(computeJobsListMatch[1]);
        const jobs = await computeManager.listNodeJobs(id);
        return sendJson(res, 200, { jobs });
      }
      const computeJobsRunMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs\/run$/);
      if (method === 'POST' && computeJobsRunMatch) {
        const id = decodeURIComponent(computeJobsRunMatch[1]);
        const body = await readJsonBody<RunComputeJobInput>(req);
        const job = await computeManager.runNodeJob(id, body);
        return sendJson(res, 201, { job });
      }
      const computeJobLogsMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs\/([^/]+)\/logs$/);
      if (method === 'GET' && computeJobLogsMatch) {
        const id = decodeURIComponent(computeJobLogsMatch[1]);
        const jobId = decodeURIComponent(computeJobLogsMatch[2]);
        const offset = Number(url.searchParams.get('offset') ?? '0') || 0;
        const result = await computeManager.getNodeJobLogs(id, jobId, offset);
        return sendJson(res, 200, result);
      }
      const computeJobKillMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs\/([^/]+)\/kill$/);
      if (method === 'POST' && computeJobKillMatch) {
        const id = decodeURIComponent(computeJobKillMatch[1]);
        const jobId = decodeURIComponent(computeJobKillMatch[2]);
        const job = await computeManager.killNodeJob(id, jobId);
        return sendJson(res, 200, { job });
      }
      const computeJobsCleanupMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs\/cleanup$/);
      if (method === 'POST' && computeJobsCleanupMatch) {
        const id = decodeURIComponent(computeJobsCleanupMatch[1]);
        const body = await readJsonBody<{
          statuses?: Array<'failed' | 'killed' | 'completed'>;
          jobIds?: string[];
          ownerScope?: string;
        }>(req);
        const result = await computeManager.cleanupNodeJobs(id, body);
        return sendJson(res, 200, result);
      }
      const computeJobDeleteMatch = pathname.match(/^\/api\/compute\/nodes\/([^/]+)\/jobs\/([^/]+)$/);
      if (method === 'DELETE' && computeJobDeleteMatch) {
        const id = decodeURIComponent(computeJobDeleteMatch[1]);
        const jobId = decodeURIComponent(computeJobDeleteMatch[2]);
        const result = await computeManager.deleteNodeJob(id, jobId);
        return sendJson(res, 200, result);
      }
      if (method === 'GET' && pathname === '/api/compute/watches') {
        return sendJson(res, 200, { watches: orchestrator.store.listComputeWatches(30) });
      }
      const computeWatchAnalyzeMatch = pathname.match(/^\/api\/compute\/watches\/([^/]+)\/analyze$/);
      if (method === 'POST' && computeWatchAnalyzeMatch) {
        const id = decodeURIComponent(computeWatchAnalyzeMatch[1]);
        const run = await orchestrator.triggerWatchAiAnalysis(id);
        return sendJson(res, 200, { run });
      }
      const computeWatchDismissMatch = pathname.match(/^\/api\/compute\/watches\/([^/]+)\/dismiss$/);
      if (method === 'POST' && computeWatchDismissMatch) {
        const id = decodeURIComponent(computeWatchDismissMatch[1]);
        const watch = orchestrator.computeWatchdog.dismissWatch(id);
        return sendJson(res, watch ? 200 : 404, { ok: Boolean(watch), watch });
      }
      const computeWatchNotifyMatch = pathname.match(/^\/api\/compute\/watches\/([^/]+)\/notify-mode$/);
      if (method === 'PATCH' && computeWatchNotifyMatch) {
        const id = decodeURIComponent(computeWatchNotifyMatch[1]);
        const body = await readJsonBody<{ notifyMode?: 'notify' | 'wake-ai' }>(req);
        const mode = body.notifyMode === 'wake-ai' ? 'wake-ai' : 'notify';
        const watch = orchestrator.computeWatchdog.updateWatchNotifyMode(id, mode);
        return sendJson(res, watch ? 200 : 404, { ok: Boolean(watch), watch });
      }

      // ---- NAS Shared Transfer & Archive Storage Hub (SFTP datatransfer) ----
      if (method === 'GET' && pathname === '/api/nas') {
        return sendJson(res, 200, { config: orchestrator.nasStorage.getConfig() });
      }
      if (method === 'POST' && pathname === '/api/nas') {
        const body = await readJsonBody<SaveNasStorageInput>(req);
        const config = orchestrator.nasStorage.saveConfig(body);
        return sendJson(res, 200, { config });
      }
      if (method === 'POST' && pathname === '/api/nas/test') {
        const body = await readJsonBody<{ nodeId?: string }>(req).catch(() => ({}));
        const result = await orchestrator.nasStorage.testConnection(
          (body as { nodeId?: string }).nodeId?.trim() || 'local',
        );
        return sendJson(res, 200, { result });
      }
      if (method === 'GET' && pathname === '/api/nas/list') {
        const remotePath = url.searchParams.get('path') || '/';
        const listing = await orchestrator.nasStorage.listEntries(remotePath);
        return sendJson(res, 200, listing);
      }
      if (method === 'GET' && pathname === '/api/nas/manifest') {
        const remotePath = url.searchParams.get('path') || '';
        const manifest = await orchestrator.nasStorage.readManifest(remotePath);
        return sendJson(res, 200, { manifest });
      }
      if (method === 'POST' && pathname === '/api/nas/push') {
        const body = await readJsonBody<NasPushInput>(req);
        const backend =
          body.storage === 'gdrive' ||
          (body.storage === 'auto' &&
            orchestrator.gdriveStorage.resolveBackendForNode(body.nodeId || 'local', 'auto') === 'gdrive')
            ? 'gdrive'
            : 'nas';
        const result =
          backend === 'gdrive'
            ? await orchestrator.gdriveStorage.pushToGDrive(body)
            : await orchestrator.nasStorage.pushToNas(body);
        return sendJson(res, result.ok ? 200 : 500, { result });
      }
      if (method === 'POST' && pathname === '/api/nas/pull') {
        const body = await readJsonBody<NasPullInput>(req);
        const backend =
          body.storage === 'gdrive' ||
          (body.storage === 'auto' &&
            orchestrator.gdriveStorage.resolveBackendForNode(body.nodeId || 'local', 'auto') === 'gdrive')
            ? 'gdrive'
            : 'nas';
        const result =
          backend === 'gdrive'
            ? await orchestrator.gdriveStorage.pullFromGDrive(body)
            : await orchestrator.nasStorage.pullFromNas(body);
        return sendJson(res, result.ok ? 200 : 500, { result });
      }

      // ---- Google Drive Shared Transfer & Archive Storage Hub ----
      if (method === 'GET' && pathname === '/api/gdrive') {
        return sendJson(res, 200, { config: orchestrator.gdriveStorage.getConfig() });
      }
      if (method === 'POST' && pathname === '/api/gdrive') {
        const body = await readJsonBody<SaveGDriveStorageInput>(req);
        const config = orchestrator.gdriveStorage.saveConfig(body);
        return sendJson(res, 200, { config });
      }
      if (method === 'POST' && pathname === '/api/gdrive/auth/start') {
        const body = await readJsonBody<{ customClientId?: string; customClientSecret?: string }>(req).catch(() => ({}));
        const auth = await orchestrator.gdriveStorage.startAuth(body);
        return sendJson(res, 200, { auth });
      }
      if (method === 'GET' && pathname === '/api/gdrive/auth/status') {
        return sendJson(res, 200, { auth: orchestrator.gdriveStorage.getAuthState() });
      }
      if (method === 'POST' && pathname === '/api/gdrive/auth/cancel') {
        return sendJson(res, 200, { auth: orchestrator.gdriveStorage.cancelAuth() });
      }
      if (method === 'POST' && pathname === '/api/gdrive/auth/disconnect') {
        return sendJson(res, 200, { config: orchestrator.gdriveStorage.disconnect() });
      }
      if (method === 'POST' && pathname === '/api/gdrive/test') {
        const body = await readJsonBody<{ nodeId?: string }>(req).catch(() => ({}));
        const result = await orchestrator.gdriveStorage.testConnection(
          (body as { nodeId?: string }).nodeId?.trim() || 'local',
        );
        return sendJson(res, 200, { result });
      }
      if (method === 'GET' && pathname === '/api/gdrive/list') {
        const remotePath = url.searchParams.get('path') || '/';
        const listing = await orchestrator.gdriveStorage.listEntries(remotePath);
        return sendJson(res, 200, listing);
      }
      if (method === 'GET' && pathname === '/api/gdrive/manifest') {
        const remotePath = url.searchParams.get('path') || '';
        const manifest = await orchestrator.gdriveStorage.readManifest(remotePath);
        return sendJson(res, 200, { manifest });
      }
      if (method === 'POST' && pathname === '/api/gdrive/push') {
        const body = await readJsonBody<NasPushInput>(req);
        const result = await orchestrator.gdriveStorage.pushToGDrive(body);
        return sendJson(res, result.ok ? 200 : 500, { result });
      }
      if (method === 'POST' && pathname === '/api/gdrive/pull') {
        const body = await readJsonBody<NasPullInput>(req);
        const result = await orchestrator.gdriveStorage.pullFromGDrive(body);
        return sendJson(res, result.ok ? 200 : 500, { result });
      }

      // ---- Local CLI 1-Click Install / Update (agy / codex) ----
      if (method === 'POST' && pathname === '/api/cli/install-or-update') {
        const body = await readJsonBody<{ target?: 'agy' | 'codex' }>(req);
        if (body.target !== 'agy' && body.target !== 'codex') {
          return sendJson(res, 400, { error: 'target must be "agy" or "codex"' });
        }
        const result = await installOrUpdateLocalCli(body.target);
        return sendJson(res, result.ok ? 200 : 500, { result });
      }

      // ---- Three-Way Local Peer Collaboration Bridge (Gemini & Codex <-> All Teammates) ----
      const peerConsultMatch = pathname.match(/^\/api\/runs\/([^/]+)\/peer-consult$/);
      if (method === 'POST' && peerConsultMatch) {
        const runId = decodeURIComponent(peerConsultMatch[1]);
        const authHeader = String(req.headers.authorization ?? '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const body = await readJsonBody<{
          peer?: ProviderId;
          question?: string;
          files?: string[];
          includeGitDiff?: boolean;
          blind?: boolean;
        }>(req);
        if (!body.peer || !body.question?.trim()) {
          return sendJson(res, 400, { error: 'peer and question are required' });
        }
        const result = await orchestrator.handleLocalPeerConsult(runId, token, {
          peer: body.peer,
          question: body.question.trim(),
          files: body.files,
          includeGitDiff: body.includeGitDiff,
          blind: body.blind,
        });
        return sendJson(res, 200, result);
      }

      const peerDispatchMatch = pathname.match(/^\/api\/runs\/([^/]+)\/peer-dispatch$/);
      if (method === 'POST' && peerDispatchMatch) {
        const runId = decodeURIComponent(peerDispatchMatch[1]);
        const authHeader = String(req.headers.authorization ?? '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const body = await readJsonBody<{
          peer?: ProviderId;
          instruction?: string;
          sessionStrategy?: 'fresh' | 'resume';
        }>(req);
        if (!body.peer || !body.instruction?.trim()) {
          return sendJson(res, 400, { error: 'peer and instruction are required' });
        }
        const result = await orchestrator.handleLocalPeerDispatch(runId, token, {
          peer: body.peer,
          instruction: body.instruction.trim(),
          sessionStrategy: body.sessionStrategy,
        });
        return sendJson(res, 200, result);
      }

      const peerStatusMatch = pathname.match(/^\/api\/runs\/([^/]+)\/peer-status\/([^/]+)$/);
      if (method === 'GET' && peerStatusMatch) {
        const runId = decodeURIComponent(peerStatusMatch[1]);
        const peerRunId = decodeURIComponent(peerStatusMatch[2]);
        const authHeader = String(req.headers.authorization ?? '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const status = orchestrator.handleLocalPeerStatus(runId, token, peerRunId);
        return sendJson(res, status ? 200 : 404, status ?? { error: 'Peer run not found' });
      }

      const peerCancelMatch = pathname.match(/^\/api\/runs\/([^/]+)\/peer-cancel$/);
      if (method === 'POST' && peerCancelMatch) {
        const runId = decodeURIComponent(peerCancelMatch[1]);
        const authHeader = String(req.headers.authorization ?? '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const body = await readJsonBody<{ peerRunId?: string; runId?: string; reason?: string }>(req);
        const targetId = String(body.peerRunId ?? body.runId ?? '').trim();
        if (!targetId) {
          return sendJson(res, 400, { error: 'peerRunId is required' });
        }
        const result = await orchestrator.handleLocalPeerCancel(runId, token, targetId, body.reason);
        return sendJson(res, 200, result);
      }

      const askQuestionMatch = pathname.match(/^\/api\/runs\/([^/]+)\/ask-question$/);
      if (method === 'POST' && askQuestionMatch) {
        const runId = decodeURIComponent(askQuestionMatch[1]);
        const authHeader = String(req.headers.authorization ?? '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const body = await readJsonBody<{
          title?: string;
          questions?: Array<{
            question?: string;
            options?: unknown[];
            isMultiSelect?: boolean;
            is_multi_select?: boolean;
          }>;
        }>(req);
        // Disable default 5-min HTTP socket timeout so mid-turn interactive questions wait patiently for the user.
        req.setTimeout(0);
        res.setTimeout(0);
        const result = await orchestrator.handleLocalAskQuestion(runId, token, body);
        return sendJson(res, 200, result);
      }

      // ---- Literature Search Enhancement (文献检索增强：官方学术 API 与自定义入口) ----
      if (pathname === '/api/literature/config') {
        if (method === 'GET') {
          return sendJson(res, 200, { config: orchestrator.store.getLiteratureConfig() });
        }
        if (method === 'PUT') {
          if (opts.isRemote) {
            return sendJson(res, 403, { error: '远程设备不可修改宿主机文献检索密钥配置，请在电脑桌面端操作。' });
          }
          const body = await readJsonBody<SaveLiteratureConfigInput>(req);
          const config = orchestrator.store.saveLiteratureConfig(body);
          return sendJson(res, 200, { config });
        }
      }

      if (method === 'POST' && pathname === '/api/literature/test') {
        const results = await orchestrator.literature.testConnections();
        return sendJson(res, 200, { results });
      }

      if (method === 'POST' && pathname === '/api/literature/search') {
        const body = await readJsonBody<{
          query?: string;
          limit?: number;
          yearFrom?: number;
          yearTo?: number;
          providers?: Array<
            'openalex' | 'crossref' | 'semantic-scholar' | 'arxiv' | 'unpaywall' | 'elsevier' | 'springer' | 'ieee'
          >;
          openAccessOnly?: boolean;
          preferNonOa?: boolean;
        }>(req);
        if (!body.query?.trim()) {
          return sendJson(res, 400, { error: 'query is required' });
        }
        const result = await orchestrator.literature.search({
          query: body.query.trim(),
          limit: body.limit,
          yearFrom: body.yearFrom,
          yearTo: body.yearTo,
          providers: body.providers,
          openAccessOnly: body.openAccessOnly,
          preferNonOa: body.preferNonOa,
        });
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/literature/resolve-doi') {
        const body = await readJsonBody<{ doi?: string }>(req);
        if (!body.doi?.trim()) {
          return sendJson(res, 400, { error: 'doi is required' });
        }
        const result = await orchestrator.literature.resolveDoi(body.doi.trim());
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/literature/fetch') {
        const body = await readJsonBody<{
          workspaceId?: string;
          doi?: string;
          arxivId?: string;
          subdir?: string;
          filename?: string;
        }>(req);
        const ws = body.workspaceId ? orchestrator.store.getWorkspace(body.workspaceId) : undefined;
        if (!ws) {
          return sendJson(res, 400, { error: '请先选择有效的工作区 (workspaceId)' });
        }
        const result = await orchestrator.literature.fetchFullText({
          doi: body.doi,
          arxivId: body.arxivId,
          workspaceRoot: ws.rootPath,
          subdir: body.subdir,
          filename: body.filename,
        });
        if (result.ok && result.localPath) {
          const art = detectArtifactFromPath(result.localPath, 'literature-manual', ws.id);
          if (art) {
            orchestrator.store.saveArtifact(art);
          }
        }
        return sendJson(res, 200, result);
      }

      // ---- Local SQLite FTS5 Context & Cross-Session Memory Search ----
      if (method === 'GET' && pathname === '/api/context/outputs') {
        const workspaceId = url.searchParams.get('workspaceId')?.trim();
        if (!workspaceId) {
          return sendJson(res, 400, { error: 'workspaceId is required' });
        }
        const limit = Number(url.searchParams.get('limit') ?? 15);
        const outputs = orchestrator.contextMemory.listRecentOutputs(
          workspaceId,
          Number.isFinite(limit) ? limit : 15,
        );
        return sendJson(res, 200, { workspaceId, outputs });
      }

      if (method === 'POST' && pathname === '/api/context/search') {
        const body = await readJsonBody<{
          workspaceId?: string;
          outputId?: string;
          query?: string;
          chunkIndex?: number;
          chunkCount?: number;
          limit?: number;
        }>(req);
        const workspaceId = body.workspaceId?.trim();
        if (!workspaceId) {
          return sendJson(res, 400, { error: 'workspaceId is required' });
        }
        const result = orchestrator.contextMemory.searchOutputs({
          workspaceId,
          outputId: body.outputId,
          query: body.query,
          chunkIndex: body.chunkIndex,
          chunkCount: body.chunkCount,
          limit: body.limit,
        });
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/context/memory-search') {
        const body = await readJsonBody<{
          workspaceId?: string;
          query?: string;
          sources?: Array<'research' | 'notebook' | 'history'>;
          statusFilter?: 'all' | 'verified' | 'rejected';
          sinceDays?: number;
          limit?: number;
          excludeRunId?: string;
          forceSync?: boolean;
        }>(req);
        const workspaceId = body.workspaceId?.trim();
        const query = body.query?.trim();
        if (!workspaceId) {
          return sendJson(res, 400, { error: 'workspaceId is required' });
        }
        if (!query) {
          return sendJson(res, 400, { error: 'query is required' });
        }
        const result = orchestrator.contextMemory.searchProjectMemory({
          workspaceId,
          query,
          sources: body.sources,
          statusFilter: body.statusFilter,
          sinceDays: body.sinceDays,
          limit: body.limit,
          excludeRunId: body.excludeRunId,
          forceSync: body.forceSync,
        });
        return sendJson(res, 200, result);
      }

      // ---- Official Connectors Hub (GitHub / Cloudflare 一键授权连接器) ----
      if (method === 'GET' && pathname === '/api/connectors') {
        const probeCli = url.searchParams.get('probeCli') === '1' || url.searchParams.get('probeCli') === 'true';
        const connectors = await orchestrator.connectors.listConnectors({ probeLocalCli: probeCli });
        return sendJson(res, 200, { connectors });
      }

      if (method === 'GET' && pathname === '/api/connectors/oauth/callback') {
        if (opts.isRemote) {
          return sendJson(res, 403, { error: 'OAuth callback is loopback-only.' });
        }
        const cbResult = await orchestrator.connectors.handleOAuthCallback({
          code: url.searchParams.get('code'),
          state: url.searchParams.get('state'),
          error: url.searchParams.get('error'),
          errorDescription: url.searchParams.get('error_description'),
        });
        const html = renderOAuthCallbackHtml(cbResult);
        res.writeHead(cbResult.ok ? 200 : 400, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      const connectorRouteMatch = pathname.match(
        /^\/api\/connectors\/([^/]+)(?:\/(connect-cli|connect-token|oauth\/start|oauth\/cancel|test|tools|call))?$/,
      );
      if (connectorRouteMatch) {
        const rawConnectorId = decodeURIComponent(connectorRouteMatch[1]).toLowerCase();
        const subRoute = connectorRouteMatch[2];
        if (!isConnectorId(rawConnectorId)) {
          return sendJson(res, 404, { error: `Unknown connector: ${rawConnectorId}` });
        }

        if (!subRoute && method === 'PATCH') {
          const body = await readJsonBody<{ enabled?: boolean }>(req);
          if (typeof body.enabled !== 'boolean') {
            return sendJson(res, 400, { error: 'enabled (boolean) is required' });
          }
          orchestrator.connectors.setEnabled(rawConnectorId, body.enabled);
          const connectors = await orchestrator.connectors.listConnectors();
          return sendJson(res, 200, {
            ok: true,
            connector: connectors.find((c) => c.id === rawConnectorId),
            connectors,
          });
        }

        if (!subRoute && method === 'DELETE') {
          if (opts.isRemote) {
            return sendJson(res, 403, { error: '远程设备不可解除宿主机连接器授权，请在电脑桌面端操作。' });
          }
          orchestrator.connectors.disconnect(rawConnectorId);
          const connectors = await orchestrator.connectors.listConnectors({ probeLocalCli: true });
          return sendJson(res, 200, { ok: true, connectors });
        }

        if (subRoute === 'connect-cli' && method === 'POST') {
          if (opts.isRemote) {
            return sendJson(res, 403, { error: '远程设备不可直接授权宿主机连接器，请在电脑桌面端操作。' });
          }
          const result = await orchestrator.connectors.connectViaLocalCli(rawConnectorId);
          const connectors = await orchestrator.connectors.listConnectors({ probeLocalCli: true });
          return sendJson(res, 200, {
            result,
            connector: connectors.find((c) => c.id === rawConnectorId),
            connectors,
          });
        }

        if (subRoute === 'connect-token' && method === 'POST') {
          if (opts.isRemote) {
            return sendJson(res, 403, { error: '远程设备不可配置宿主机连接器密钥，请在电脑桌面端操作。' });
          }
          const body = await readJsonBody<{ token?: string }>(req);
          const result = await orchestrator.connectors.connectWithToken(rawConnectorId, body.token ?? '');
          const connectors = await orchestrator.connectors.listConnectors();
          return sendJson(res, 200, {
            result,
            connector: connectors.find((c) => c.id === rawConnectorId),
            connectors,
          });
        }

        if (subRoute === 'oauth/start' && method === 'POST') {
          if (opts.isRemote) {
            return sendJson(res, 403, { error: '远程设备不可发起宿主机 OAuth 授权，请在电脑桌面端操作。' });
          }
          const daemonBaseUrl = `http://127.0.0.1:${resolvedPort}`;
          const startRes = await orchestrator.connectors.startOAuthFlow(rawConnectorId, daemonBaseUrl);
          return sendJson(res, 200, startRes);
        }

        if (subRoute === 'oauth/cancel' && method === 'POST') {
          if (opts.isRemote) {
            return sendJson(res, 403, { error: '远程设备不可取消宿主机 OAuth 授权。' });
          }
          orchestrator.connectors.cancelOAuthFlow(rawConnectorId);
          return sendJson(res, 200, { ok: true });
        }

        if (subRoute === 'test' && method === 'POST') {
          const result = await orchestrator.connectors.testConnector(rawConnectorId);
          const connectors = await orchestrator.connectors.listConnectors();
          return sendJson(res, 200, {
            result,
            connector: connectors.find((c) => c.id === rawConnectorId),
            connectors,
          });
        }

        if (subRoute === 'tools' && method === 'GET') {
          const query = url.searchParams.get('query') ?? undefined;
          const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
          const tools = await orchestrator.connectors.listTools(rawConnectorId, {
            query,
            forceRefresh: refresh,
          });
          return sendJson(res, 200, { connectorId: rawConnectorId, count: tools.length, tools });
        }

        if (subRoute === 'call' && method === 'POST') {
          const body = await readJsonBody<{ toolName?: string; arguments?: Record<string, unknown> }>(req);
          if (!body.toolName?.trim()) {
            return sendJson(res, 400, { error: 'toolName is required' });
          }
          const args =
            body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
              ? body.arguments
              : {};
          const result = await orchestrator.connectors.callTool(rawConnectorId, body.toolName.trim(), args);
          return sendJson(res, result.ok ? 200 : 400, result);
        }
      }

      // ---- Activity Heatmap (多模型协作真实热图) ----
      if (method === 'GET' && pathname === '/api/activity/heatmap') {
        const daysRaw = Number(url.searchParams.get('days') ?? 84);
        const workspaceId = url.searchParams.get('workspaceId')?.trim() || undefined;
        const endDateKey = url.searchParams.get('endDate')?.trim() || undefined;
        return sendJson(res, 200, {
          heatmap: orchestrator.store.getActivityHeatmap({
            days: Number.isFinite(daysRaw) ? daysRaw : 84,
            workspaceId,
            endDateKey,
          }),
        });
      }

      // ---- Daily Work Digest (今日工作总结) ----
      if (method === 'GET' && pathname === '/api/daily-digests') {
        const limit = Number(url.searchParams.get('limit') ?? 60);
        const todayKey = url.searchParams.get('date')?.trim() || getLocalDateKey();
        return sendJson(res, 200, {
          digests: orchestrator.store.listDailyDigests(Number.isFinite(limit) ? limit : 60),
          todayOverview: orchestrator.store.getDailyActivityOverview(todayKey),
        });
      }

      if (method === 'GET' && pathname === '/api/daily-digests/overview') {
        const dateKey = url.searchParams.get('date')?.trim() || getLocalDateKey();
        return sendJson(res, 200, {
          overview: orchestrator.store.getDailyActivityOverview(dateKey),
        });
      }

      if (method === 'POST' && pathname === '/api/daily-digests/generate') {
        const body = await readJsonBody<{
          dateKey?: string;
          kind?: 'daily' | 'weekly';
          provider?: ProviderId;
          model?: string;
        }>(req).catch(() => ({} as { dateKey?: string; kind?: 'daily' | 'weekly'; provider?: ProviderId; model?: string }));
        const result = await orchestrator.generateDailyDigest({
          dateKey: body.dateKey,
          kind: body.kind,
          provider: body.provider,
          model: body.model,
        });
        return sendJson(res, 200, result);
      }

      const dailyDigestItemMatch = pathname.match(/^\/api\/daily-digests\/([^/]+)$/);
      if (dailyDigestItemMatch) {
        const dateKey = decodeURIComponent(dailyDigestItemMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody<{ title?: string; markdown?: string }>(req);
          const digest = orchestrator.store.updateDailyDigestContent(dateKey, body);
          if (!digest) return sendJson(res, 404, { error: '工作总结不存在' });
          return sendJson(res, 200, { digest });
        }
        if (method === 'DELETE') {
          const ok = orchestrator.store.deleteDailyDigest(dateKey);
          return sendJson(res, 200, { ok });
        }
      }

      // ---- Project-Local Research Lab Notebook (科研实验记录本) ----
      const labBaseMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/lab-notebook$/);
      if (method === 'GET' && labBaseMatch) {
        const ws = orchestrator.store.getWorkspace(decodeURIComponent(labBaseMatch[1]));
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        return sendJson(res, 200, { notebook: readLabNotebook(ws) });
      }

      const labImagesMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/lab-notebook\/images$/);
      if (method === 'GET' && labImagesMatch) {
        const ws = orchestrator.store.getWorkspace(decodeURIComponent(labImagesMatch[1]));
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        return sendJson(res, 200, { images: listWorkspaceImageFiles(ws, 80) });
      }

      const labEntriesMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/lab-notebook\/entries$/);
      if (method === 'POST' && labEntriesMatch) {
        const ws = orchestrator.store.getWorkspace(decodeURIComponent(labEntriesMatch[1]));
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const body = await readJsonBody<SaveLabEntryInput>(req);
        if (!body.title?.trim()) return sendJson(res, 400, { error: '实验记录标题不能为空' });
        const result = upsertLabEntry(ws, body);
        return sendJson(res, 200, result);
      }

      const labEntryPolishMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/lab-notebook\/entries\/([^/]+)\/polish$/);
      if (method === 'POST' && labEntryPolishMatch) {
        const wsId = decodeURIComponent(labEntryPolishMatch[1]);
        const entryId = decodeURIComponent(labEntryPolishMatch[2]);
        const body = await readJsonBody<{
          instruction?: string;
          provider?: ProviderId;
          model?: string;
        }>(req).catch(() => ({} as { instruction?: string; provider?: ProviderId; model?: string }));
        const result = await orchestrator.polishLabNotebookEntry({
          workspaceId: wsId,
          entryId,
          instruction: body.instruction,
          provider: body.provider,
          model: body.model,
        });
        return sendJson(res, 200, result);
      }

      const labEntryItemMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/lab-notebook\/entries\/([^/]+)$/);
      if (labEntryItemMatch) {
        const ws = orchestrator.store.getWorkspace(decodeURIComponent(labEntryItemMatch[1]));
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const entryId = decodeURIComponent(labEntryItemMatch[2]);
        if (method === 'PATCH') {
          const body = await readJsonBody<Partial<SaveLabEntryInput>>(req);
          const cur = readLabNotebook(ws).entries.find((e) => e.id === entryId);
          if (!cur) return sendJson(res, 404, { error: '实验记录不存在' });
          const result = upsertLabEntry(ws, {
            id: entryId,
            title: body.title ?? cur.title,
            date: body.date ?? cur.date,
            section: body.section ?? cur.section,
            status: body.status ?? cur.status,
            tags: body.tags ?? cur.tags,
            bodyMd: body.bodyMd ?? cur.bodyMd,
            figures: body.figures ?? cur.figures,
            sourceTaskId: body.sourceTaskId !== undefined ? body.sourceTaskId : cur.sourceTaskId,
            sourceTaskTitle: body.sourceTaskTitle !== undefined ? body.sourceTaskTitle : cur.sourceTaskTitle,
          });
          return sendJson(res, 200, result);
        }
        if (method === 'DELETE') {
          const result = deleteLabEntry(ws, entryId);
          return sendJson(res, 200, result);
        }
      }

      const labReorderMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/lab-notebook\/reorder$/);
      if (method === 'POST' && labReorderMatch) {
        const ws = orchestrator.store.getWorkspace(decodeURIComponent(labReorderMatch[1]));
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const body = await readJsonBody<{
          orderedIds?: string[];
          sectionOrder?: string[];
          entrySectionUpdates?: Record<string, string>;
        }>(req);
        const notebook = reorderLabNotebook(ws, body);
        return sendJson(res, 200, { notebook });
      }

      const labRenameSecMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/lab-notebook\/sections\/rename$/);
      if (method === 'POST' && labRenameSecMatch) {
        const ws = orchestrator.store.getWorkspace(decodeURIComponent(labRenameSecMatch[1]));
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const body = await readJsonBody<{ oldName?: string; newName?: string }>(req);
        if (!body.oldName?.trim() || !body.newName?.trim()) {
          return sendJson(res, 400, { error: '原专题名与新专题名不能为空' });
        }
        const notebook = renameLabSection(ws, body.oldName, body.newName);
        return sendJson(res, 200, { notebook });
      }

      const labMergeMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/lab-notebook\/merge$/);
      if (method === 'POST' && labMergeMatch) {
        const ws = orchestrator.store.getWorkspace(decodeURIComponent(labMergeMatch[1]));
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const body = await readJsonBody<{ entryIds?: string[]; title?: string; section?: string }>(req);
        const result = mergeLabEntries(ws, {
          entryIds: Array.isArray(body.entryIds) ? body.entryIds : [],
          title: body.title,
          section: body.section,
        });
        return sendJson(res, 200, result);
      }

      const labExtractMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/lab-notebook\/extract$/);
      if (method === 'POST' && labExtractMatch) {
        const wsId = decodeURIComponent(labExtractMatch[1]);
        const body = await readJsonBody<{
          dateKey?: string;
          days?: number;
          taskId?: string;
          provider?: ProviderId;
          model?: string;
        }>(req).catch(() => ({} as { dateKey?: string; days?: number; taskId?: string; provider?: ProviderId; model?: string }));
        const result = await orchestrator.extractLabNotebookEntries({
          workspaceId: wsId,
          dateKey: body.dateKey,
          days: body.days,
          taskId: body.taskId,
          provider: body.provider,
          model: body.model,
        });
        return sendJson(res, 200, result);
      }

      const labExportMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/lab-notebook\/export$/);
      if (method === 'POST' && labExportMatch) {
        const ws = orchestrator.store.getWorkspace(decodeURIComponent(labExportMatch[1]));
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const body = await readJsonBody<{
          format?: 'html' | 'markdown';
          entryIds?: string[];
          sections?: string[];
          title?: string;
        }>(req).catch(() => ({} as { format?: 'html' | 'markdown'; entryIds?: string[]; sections?: string[]; title?: string }));
        const exported = exportLabNotebook(
          ws,
          body.format === 'markdown' ? 'markdown' : 'html',
          {
            entryIds: body.entryIds,
            sections: body.sections,
            title: body.title,
          },
        );
        return sendJson(res, 200, { exported });
      }

      // ---- Miracle Time (奇迹时间 · RayNeo iO AR Glasses Copilot) ----
      if (method === 'GET' && pathname === '/api/miracle/state') {
        const snapshot = await miracleSession.getFreshSnapshot();
        return sendJson(res, 200, { snapshot });
      }

      if (method === 'POST' && pathname === '/api/miracle/session/start') {
        const body = await readJsonBody<StartMiracleSessionInput>(req).catch(() => ({} as StartMiracleSessionInput));
        const snapshot = await miracleSession.startSession(body);
        return sendJson(res, 200, { snapshot });
      }

      if (method === 'POST' && pathname === '/api/miracle/session/stop') {
        const body = await readJsonBody<{ archiveToNotebook?: boolean }>(req).catch(
          () => ({ archiveToNotebook: true }),
        );
        const result = miracleSession.stopSession(body.archiveToNotebook !== false);
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/miracle/sop/extract') {
        const body = await readJsonBody<{ taskId?: string; markdown?: string }>(req).catch(
          () => ({} as { taskId?: string; markdown?: string }),
        );
        const steps = miracleSession.extractSopFromTask(body.taskId, body.markdown);
        return sendJson(res, 200, { steps });
      }

      if (method === 'PATCH' && pathname === '/api/miracle/sop') {
        const body = await readJsonBody<MiracleSopUpdateInput>(req);
        const snapshot = miracleSession.updateSop(body);
        return sendJson(res, 200, { snapshot });
      }

      if (method === 'POST' && pathname === '/api/miracle/telemetry') {
        const body = await readJsonBody<MiracleTelemetryInput>(req);
        const snapshot = miracleSession.pushTelemetry(body);
        return sendJson(res, 200, { ok: true, snapshot });
      }

      if (method === 'GET' && pathname === '/api/miracle/screen-watch/windows') {
        const windows = await miracleSession.listDesktopWindows();
        return sendJson(res, 200, { windows });
      }

      if (method === 'POST' && pathname === '/api/miracle/screen-watch/start') {
        const body = await readJsonBody<MiracleScreenWatchStartInput>(req);
        const snapshot = miracleSession.startScreenWatch(body);
        return sendJson(res, 200, { snapshot });
      }

      if (method === 'POST' && pathname === '/api/miracle/screen-watch/stop') {
        const snapshot = miracleSession.stopScreenWatch();
        return sendJson(res, 200, { snapshot });
      }

      if (method === 'POST' && pathname === '/api/miracle/screen-watch/snap') {
        const body = await readJsonBody<{ goal?: string }>(req).catch(() => ({} as { goal?: string }));
        const snapshot = await miracleSession.snapScreenWatchNow(body.goal);
        return sendJson(res, 200, { snapshot });
      }

      if (method === 'POST' && pathname === '/api/miracle/ask') {
        const body = await readJsonBody<MiracleAskInput>(req);
        const result = await miracleSession.askTeam(body);
        return sendJson(res, 202, result);
      }

      if (method === 'POST' && pathname === '/api/miracle/diary') {
        const body = await readJsonBody<MiracleDiaryAddInput>(req);
        const result = miracleSession.addDiaryNote(body);
        return sendJson(res, 200, result);
      }

      const miracleApprovalMatch = pathname.match(/^\/api\/miracle\/approval\/([^/]+)$/);
      if (method === 'POST' && miracleApprovalMatch) {
        const approvalId = decodeURIComponent(miracleApprovalMatch[1]);
        const body = await readJsonBody<{ decision: 'allow' | 'deny' | 'pause' }>(req);
        if (body.decision === 'pause') {
          const reqObj = orchestrator.pauseApprovalAutoResolve(approvalId);
          return sendJson(res, reqObj ? 200 : 404, {
            ok: Boolean(reqObj),
            snapshot: miracleSession.getSnapshot(),
          });
        }
        const pendingItem = orchestrator.approvals.listPending().find((p) => p.approvalId === approvalId);
        const mappedDecision =
          body.decision === 'allow'
            ? (pendingItem?.autoResolveDecision ?? 'allow-once')
            : 'deny';
        const ok = orchestrator.resolveApproval(approvalId, mappedDecision);
        return sendJson(res, ok ? 200 : 404, {
          ok,
          snapshot: miracleSession.getSnapshot(),
        });
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  };

  remoteGateway = new RemoteGatewayManager(
    orchestrator.store,
    {
      handleApiRequest: (req, res) => handleApiRequest(req, res, { isRemote: true }),
      handleWsUpgrade: (req, socket, head, onConnected) => handleWsUpgrade(req, socket, head, onConnected, true),
    },
    { webDistDir: options.webDistDir },
  );

  const server = http.createServer((req, res) => {
    void handleApiRequest(req, res, { isRemote: false });
  });

  server.on('clientError', (_err, socket) => {
    try {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
    } catch {
      // ignore
    }
  });

  server.on('upgrade', (req, socket, head) => {
    handleWsUpgrade(req, socket, head);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      server.on('error', (err) => {
        console.error('[theteam-core] HTTP server error:', err);
      });
      resolve();
    });
  });

  if (!options.disableRemoteAutoStart) {
    await remoteGateway.autoStartIfEnabled();
  }

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  resolvedPort = actualPort;

  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    orchestrator,
    remoteGateway,
    close: async () => {
      await shutdownAllMcpBridges('harness-restarting');
      clearInterval(wsHeartbeatTimer);
      orchestrator.off('event', onEvent);
      orchestrator.off('research', onResearch);
      orchestrator.off('compute-watch', onComputeWatch);
      orchestrator.off('goal-updated', onGoalUpdated);
      miracleSession.off('miracle', onMiracle);
      miracleSession.close();
      await remoteGateway.stop();
      vpsClaudeLoginManager.closeAll();
      vpsBrowserManager.closeAll();
      orchestrator.computeWatchdog.close();
      computeManager.closeAll();
      for (const client of wsClients) client.close();
      wsClients.clear();
      await new Promise<void>((resolve) => wssBrowser.close(() => resolve()));
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      orchestrator.contextMemory.close();
      orchestrator.store.close();
    },
  };
}

export function isAllowedLocalOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  const trimmed = origin.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  if (trimmed === 'tauri://localhost' || trimmed === 'http://tauri.localhost' || trimmed === 'https://tauri.localhost') {
    return true;
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

export function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return true;
  // Strip IPv6 brackets + optional :port
  const hostOnly = trimmed.startsWith('[')
    ? trimmed.slice(0, trimmed.indexOf(']') + 1)
    : trimmed.split(':')[0];
  return hostOnly === 'localhost' || hostOnly === '127.0.0.1' || hostOnly === '[::1]';
}

function setCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
  const origin = req.headers.origin;
  if (origin && isAllowedLocalOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.headers['access-control-request-private-network'] === 'true') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
}

function sendJsonMaybeGzip(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  data: unknown,
  compress: boolean,
): void {
  const buf = Buffer.from(JSON.stringify(data), 'utf8');
  const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
  if (compress && buf.length >= 1024 && /\bgzip\b/i.test(acceptEncoding)) {
    const gz = zlib.gzipSync(buf, { level: 6 });
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Content-Length': gz.length,
      Vary: 'Accept-Encoding',
    });
    res.end(gz);
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
  });
  res.end(buf);
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

function streamFileWithRange(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  mimeType: string,
): void {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const range = req.headers.range;

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    const start = match?.[1] ? Number(match[1]) : 0;
    const end = match?.[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': mimeType,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
    'Content-Type': mimeType,
  });
  fs.createReadStream(filePath).pipe(res);
}

function guessMimeFromExt(ext: string): string {
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.py': 'text/x-python',
    '.ts': 'text/typescript',
    '.tsx': 'text/typescript',
    '.js': 'text/javascript',
  };
  return map[ext.toLowerCase()] ?? 'application/octet-stream';
}

async function pickNativeFolder(): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  const script = `
$code = @'
using System;
using System.Runtime.InteropServices;
public static class TheTeamFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialog {}
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex();
    void Advise(); void Unadvise();
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(); void SetFolder(); void GetFolder();
    void GetCurrentSelection(); void SetFileName(); void GetFileName();
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel(); void SetFileNameLabel();
    void GetResult(out IShellItem ppsi);
  }
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(); void GetParent();
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
  }
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  public static string Pick(string title) {
    var dlg = (IFileDialog)new FileOpenDialog();
    try {
      uint opts; dlg.GetOptions(out opts);
      dlg.SetOptions(opts | 0x20u | 0x40u | 0x800u);
      dlg.SetTitle(title);
      int hr = dlg.Show(GetForegroundWindow());
      if (hr != 0) return "";
      IShellItem item; dlg.GetResult(out item);
      string path; item.GetDisplayName(0x80058000u, out path);
      Marshal.ReleaseComObject(item);
      return path ?? "";
    } finally {
      Marshal.ReleaseComObject(dlg);
    }
  }
}
'@
Add-Type -TypeDefinition $code -Language CSharp
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$p = [TheTeamFolderPicker]::Pick('选择本地或 NAS 项目文件夹')
if ($p) { Write-Output $p }
`;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', script],
      { timeout: 120000, windowsHide: true },
    );
    const chosen = stdout.trim();
    return chosen || null;
  } catch {
    return null;
  }
}
