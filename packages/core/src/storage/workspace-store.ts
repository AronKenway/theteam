import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  ActivityHeatmapDay,
  ActivityHeatmapResponse,
  ArtifactItem,
  ColabAccelerator,
  ColabComputePreferences,
  ComputeConnectionMode,
  ComputeJobKind,
  ComputeNode,
  ComputeOsHint,
  ComputePolicy,
  ComputeWatchNotifyMode,
  ComputeWatchRecord,
  ComputeWatchStatus,
  CreateResearchNodeInput,
  DailyActivityOverview,
  DailyDigestRecord,
  DailyDigestStats,
  GDriveStorageConfig,
  GoalSession,
  GoalStatus,
  GoalStepItem,
  LiteratureConfig,
  LiteratureCustomPortal,
  LocalComputePreferences,
  NasAuthMethod,
  NasAutoSyncMode,
  NasStorageConfig,
  NormalizedEvent,
  PermissionTier,
  ProviderId,
  ProviderQuota,
  ReasoningEffort,
  ResearchEdge,
  ResearchGraph,
  ResearchNode,
  ResearchNodeStatus,
  ResearchOrganizeProposal,
  ResearchStage,
  RunRecord,
  SaveComputeNodeInput,
  SaveGDriveStorageInput,
  SaveLiteratureConfigInput,
  SaveNasStorageInput,
  SaveSideAskNoteInput,
  SaveVpsProfileInput,
  SharedStorageSelector,
  SideAskNoteRecord,
  SideAskNoteTurn,
  StorageMode,
  TaskState,
  UpdateResearchNodeInput,
  VpsProfile,
  WorkspaceConfig,
} from '@theteam/shared';
import { DEFAULT_RESEARCH_STAGES, RESEARCH_STAGE_PALETTE, wouldCreateCycle } from '../research/research-graph.js';
import { removeManagedSshKey } from '../bridge/ssh-key-manager.js';
import { normalizeArtifactPathKey } from '../runtime/artifact-detector.js';

export class WorkspacePathError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'WorkspacePathError';
  }
}

/**
 * Validates a user-supplied local workspace root path, rejects bare relative names
 * (which would otherwise resolve into the daemon's own install directory), and
 * auto-creates a missing directory when its drive/root already exists.
 */
export function validateAndPrepareWorkspaceRoot(
  rawInput: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const cleaned = rawInput.trim().replace(/^["']+|["']+$/g, '').trim();
  if (!cleaned) {
    throw new WorkspacePathError('请输入本地项目文件夹的完整路径，或点击「浏览...」选择文件夹。');
  }

  const isWinAbsolute = /^[A-Za-z]:[\\/]/.test(cleaned) || /^\\\\[^\\]+[\\/][^\\]+/.test(cleaned);
  const isPosixAbsolute = cleaned.startsWith('/');
  const looksAbsolute = platform === 'win32' ? isWinAbsolute : isPosixAbsolute || path.isAbsolute(cleaned);

  if (!looksAbsolute) {
    throw new WorkspacePathError(
      platform === 'win32'
        ? `项目目录必须是带盘符的完整路径（例如 D:\\Works\\${cleaned}），不能只填文件夹名；请点击「浏览...」选择或补全完整路径。`
        : `项目目录必须是绝对路径（例如 /path/to/${cleaned}），不能只填相对名称。`,
    );
  }

  const resolved = path.resolve(cleaned);
  if (fs.existsSync(resolved)) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new WorkspacePathError(`无法访问项目目录：${resolved}`);
    }
    if (!stat.isDirectory()) {
      throw new WorkspacePathError(`该路径指向的是文件而不是文件夹：${resolved}`);
    }
    return resolved;
  }

  const root = path.parse(resolved).root;
  if (root && !fs.existsSync(root)) {
    throw new WorkspacePathError(`目标盘符或根目录不存在：${root}，请检查路径是否正确。`);
  }

  try {
    fs.mkdirSync(resolved, { recursive: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new WorkspacePathError(`无法创建项目目录 ${resolved}：${msg}`);
  }
  return resolved;
}
import { SecretBox } from './secret-box.js';

export function getDefaultAppDataDir(): string {
  if (process.env.THETEAM_DATA_DIR) {
    return path.resolve(process.env.THETEAM_DATA_DIR);
  }
  if (process.env.MYHARNESS_DATA_DIR) {
    return path.resolve(process.env.MYHARNESS_DATA_DIR);
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    const legacyDir = path.join(process.env.APPDATA, 'myharness');
    const nextDir = path.join(process.env.APPDATA, 'theteam');
    if (!fs.existsSync(nextDir) && fs.existsSync(path.join(legacyDir, 'myharness.db'))) {
      return legacyDir;
    }
    return nextDir;
  }
  const legacyHome = path.join(os.homedir(), '.myharness');
  const nextHome = path.join(os.homedir(), '.theteam');
  if (!fs.existsSync(nextHome) && fs.existsSync(path.join(legacyHome, 'myharness.db'))) {
    return legacyHome;
  }
  return nextHome;
}

export class HarnessStore {
  readonly dataDir: string;
  private readonly db: DatabaseSync;
  private readonly secrets: SecretBox;
  private readonly closeListeners: Array<() => void> = [];

  constructor(dataDir?: string) {
    if (!dataDir && (process.env.VITEST || process.env.NODE_ENV === 'test')) {
      throw new Error(
        'HarnessStore requires an explicit temporary dataDir inside test runs (refusing to open live user database).',
      );
    }
    this.dataDir = path.resolve(dataDir ?? getDefaultAppDataDir());
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.secrets = new SecretBox(this.dataDir);
    const legacyDb = path.join(this.dataDir, 'myharness.db');
    const nextDb = path.join(this.dataDir, 'theteam.db');
    this.db = new DatabaseSync(fs.existsSync(legacyDb) ? legacyDb : nextDb);
    this.initSchema();
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  close(): void {
    for (const listener of this.closeListeners.splice(0)) {
      try {
        listener();
      } catch {
        // ignore listener cleanup errors
      }
    }
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS vps_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL DEFAULT 22,
        username TEXT NOT NULL,
        auth_method TEXT NOT NULL DEFAULT 'password',
        encrypted_password TEXT,
        private_key_path TEXT,
        run_as_user TEXT,
        claude_bin_path TEXT
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        storage_mode TEXT NOT NULL DEFAULT 'external',
        vps_profile_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        spec_path TEXT NOT NULL,
        memory_path TEXT NOT NULL,
        handoff_path TEXT NOT NULL,
        provider_sessions TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        permission TEXT NOT NULL,
        session_strategy TEXT NOT NULL,
        session_id TEXT,
        user_message TEXT NOT NULL,
        final_text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        error_message TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        local_path TEXT NOT NULL,
        path_key TEXT,
        mime_type TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_quotas (
        provider TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        transport TEXT NOT NULL DEFAULT 'stdio',
        payload_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS compute_nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        connection_mode TEXT NOT NULL DEFAULT 'vps-relay',
        vps_profile_id TEXT,
        relay_port INTEGER NOT NULL DEFAULT 17921,
        tunnel_user TEXT NOT NULL DEFAULT 'theteam-tunnel',
        direct_host TEXT,
        agent_port INTEGER NOT NULL DEFAULT 47921,
        work_root TEXT NOT NULL DEFAULT 'D:\\TheTeamCompute',
        os_hint TEXT NOT NULL DEFAULT 'windows',
        encrypted_auth_token TEXT NOT NULL,
        encrypted_tunnel_private_key TEXT,
        tunnel_public_key TEXT,
        relay_provisioned_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS compute_watches (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        node_name TEXT NOT NULL,
        job_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        label TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'shell',
        remote_subdir TEXT NOT NULL,
        pull_paths_json TEXT NOT NULL DEFAULT '[]',
        notify_mode TEXT NOT NULL DEFAULT 'notify',
        on_complete_prompt TEXT,
        status TEXT NOT NULL DEFAULT 'watching',
        exit_code INTEGER,
        log_tail TEXT,
        pulled_files_json TEXT NOT NULL DEFAULT '[]',
        last_checked_at TEXT,
        last_error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        dismissed INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS skill_prefs (
        skill_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS daily_digests (
        date_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'daily',
        title TEXT NOT NULL,
        markdown TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        stats_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS goal_sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        permission TEXT NOT NULL DEFAULT 'full-auto',
        goal_text TEXT NOT NULL,
        max_iterations INTEGER NOT NULL DEFAULT 8,
        current_iteration INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'running',
        steps_json TEXT NOT NULL DEFAULT '[]',
        verify_peer_provider TEXT,
        verify_done INTEGER NOT NULL DEFAULT 0,
        compute_policy TEXT,
        preferred_compute_node_id TEXT,
        active_run_id TEXT,
        waiting_watch_id TEXT,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        last_summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_goal_sessions_task ON goal_sessions(task_id, updated_at);

      CREATE TABLE IF NOT EXISTS side_ask_notes (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        selected_text TEXT NOT NULL,
        source_provider TEXT,
        provider TEXT NOT NULL,
        turns_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_side_ask_notes_task ON side_ask_notes(task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_side_ask_notes_run ON side_ask_notes(run_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id);
      CREATE INDEX IF NOT EXISTS idx_runs_workspace ON runs(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_run_events_run_id ON run_events(run_id, id);
      CREATE INDEX IF NOT EXISTS idx_run_events_type ON run_events(event_type);
      CREATE INDEX IF NOT EXISTS idx_artifacts_workspace ON artifacts(workspace_id, created_at);
    `);

    const CURRENT_DB_SCHEMA_VERSION = 2;
    const schemaVerRow = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const currentSchemaVersion = Number(schemaVerRow?.user_version ?? 0);

    // Safe additive migrations gated by PRAGMA user_version so normal daemon restarts skip
    // 24+ PRAGMA table_info probes and full-table artifact scans.
    if (currentSchemaVersion < CURRENT_DB_SCHEMA_VERSION) {
      const cols = this.db.prepare('PRAGMA table_info(vps_profiles)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'encrypted_password')) {
        this.db.exec('ALTER TABLE vps_profiles ADD COLUMN encrypted_password TEXT');
      }
      const runCols = this.db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
      if (!runCols.some((c) => c.name === 'effort')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN effort TEXT');
      }
      if (!runCols.some((c) => c.name === 'cached_tokens')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN cached_tokens INTEGER');
      }
      if (!runCols.some((c) => c.name === 'context_tokens')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN context_tokens INTEGER');
      }
      if (!runCols.some((c) => c.name === 'attachments_json')) {
        this.db.exec('ALTER TABLE runs ADD COLUMN attachments_json TEXT');
      }

      // ---- Research DAG (科研进度树) — purely additive; linear projects never touch these ----
      const wsCols = this.db.prepare('PRAGMA table_info(workspaces)').all() as Array<{ name: string }>;
      if (!wsCols.some((c) => c.name === 'research_enabled')) {
        this.db.exec('ALTER TABLE workspaces ADD COLUMN research_enabled INTEGER NOT NULL DEFAULT 0');
      }
      if (!wsCols.some((c) => c.name === 'sort_order')) {
        this.db.exec('ALTER TABLE workspaces ADD COLUMN sort_order INTEGER');
      }
      if (!wsCols.some((c) => c.name === 'extra_root_paths_json')) {
        this.db.exec('ALTER TABLE workspaces ADD COLUMN extra_root_paths_json TEXT');
      }
      const taskCols = this.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
      if (!taskCols.some((c) => c.name === 'node_id')) {
        this.db.exec('ALTER TABLE tasks ADD COLUMN node_id TEXT');
      }
      if (!taskCols.some((c) => c.name === 'provider_context_hashes')) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN provider_context_hashes TEXT NOT NULL DEFAULT '{}'");
      }
      if (!taskCols.some((c) => c.name === 'deleted_at')) {
        this.db.exec('ALTER TABLE tasks ADD COLUMN deleted_at TEXT');
      }
      if (!taskCols.some((c) => c.name === 'pinned')) {
        this.db.exec('ALTER TABLE tasks ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
      }
      if (!taskCols.some((c) => c.name === 'sort_order')) {
        this.db.exec('ALTER TABLE tasks ADD COLUMN sort_order INTEGER');
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS research_stages (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          title TEXT NOT NULL,
          order_index INTEGER NOT NULL,
          color TEXT
        );
        CREATE TABLE IF NOT EXISTS research_nodes (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          stage_id TEXT,
          title TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'exploring'
            CHECK (status IN ('exploring','active','verified','rejected')),
          card_md TEXT NOT NULL DEFAULT '',
          published_card_md TEXT NOT NULL DEFAULT '',
          card_version INTEGER NOT NULL DEFAULT 0,
          metrics_json TEXT NOT NULL DEFAULT '{}',
          reject_reason TEXT NOT NULL DEFAULT '',
          reject_evidence TEXT NOT NULL DEFAULT '',
          reconsider_when TEXT NOT NULL DEFAULT '',
          tombstone_confirmed INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS research_edges (
          workspace_id TEXT NOT NULL,
          from_id TEXT NOT NULL,
          to_id TEXT NOT NULL,
          PRIMARY KEY (from_id, to_id)
        );
        CREATE INDEX IF NOT EXISTS idx_research_nodes_ws ON research_nodes(workspace_id);
        CREATE INDEX IF NOT EXISTS idx_research_edges_ws ON research_edges(workspace_id);
        CREATE INDEX IF NOT EXISTS idx_tasks_node ON tasks(node_id);
      `);
      const researchNodeCols = this.db.prepare('PRAGMA table_info(research_nodes)').all() as Array<{ name: string }>;
      if (!researchNodeCols.some((c) => c.name === 'summary')) {
        this.db.exec("ALTER TABLE research_nodes ADD COLUMN summary TEXT NOT NULL DEFAULT ''");
      }
      const watchCols = this.db.prepare('PRAGMA table_info(compute_watches)').all() as Array<{ name: string }>;
      if (!watchCols.some((c) => c.name === 'permission')) {
        this.db.exec('ALTER TABLE compute_watches ADD COLUMN permission TEXT');
      }
      if (!watchCols.some((c) => c.name === 'compute_policy')) {
        this.db.exec('ALTER TABLE compute_watches ADD COLUMN compute_policy TEXT');
      }
      if (!watchCols.some((c) => c.name === 'silent')) {
        this.db.exec('ALTER TABLE compute_watches ADD COLUMN silent INTEGER NOT NULL DEFAULT 0');
      }
      const computeNodeCols = this.db.prepare('PRAGMA table_info(compute_nodes)').all() as Array<{ name: string }>;
      if (!computeNodeCols.some((c) => c.name === 'role')) {
        this.db.exec("ALTER TABLE compute_nodes ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'");
      }
      if (!computeNodeCols.some((c) => c.name === 'member_user_id')) {
        this.db.exec('ALTER TABLE compute_nodes ADD COLUMN member_user_id TEXT');
      }
      if (!computeNodeCols.some((c) => c.name === 'relay_host')) {
        this.db.exec('ALTER TABLE compute_nodes ADD COLUMN relay_host TEXT');
      }
      if (!computeNodeCols.some((c) => c.name === 'relay_ssh_port')) {
        this.db.exec('ALTER TABLE compute_nodes ADD COLUMN relay_ssh_port INTEGER');
      }
      if (!computeNodeCols.some((c) => c.name === 'encrypted_inline_relay_key')) {
        this.db.exec('ALTER TABLE compute_nodes ADD COLUMN encrypted_inline_relay_key TEXT');
      }
      if (!computeNodeCols.some((c) => c.name === 'encrypted_client_relay_private_key')) {
        this.db.exec('ALTER TABLE compute_nodes ADD COLUMN encrypted_client_relay_private_key TEXT');
      }
      if (!computeNodeCols.some((c) => c.name === 'client_relay_public_key')) {
        this.db.exec('ALTER TABLE compute_nodes ADD COLUMN client_relay_public_key TEXT');
      }

      // Migrate artifacts to unique (workspace_id, path_key): backfill & prune legacy duplicates once
      const artCols = this.db.prepare('PRAGMA table_info(artifacts)').all() as Array<{ name: string }>;
      if (!artCols.some((c) => c.name === 'path_key')) {
        this.db.exec('ALTER TABLE artifacts ADD COLUMN path_key TEXT');
      }
      const existingArts = this.db
        .prepare('SELECT id, workspace_id, local_path, path_key FROM artifacts ORDER BY created_at DESC')
        .all() as Array<{ id: string; workspace_id: string; local_path: string; path_key: string | null }>;
      const seenArtKeys = new Set<string>();
      const updateKeyStmt = this.db.prepare('UPDATE artifacts SET path_key = ? WHERE id = ?');
      const deleteDupStmt = this.db.prepare('DELETE FROM artifacts WHERE id = ?');
      for (const row of existingArts) {
        const key = normalizeArtifactPathKey(row.local_path);
        const composite = `${row.workspace_id}::${key}`;
        if (seenArtKeys.has(composite)) {
          deleteDupStmt.run(row.id);
        } else {
          seenArtKeys.add(composite);
          if (row.path_key !== key) {
            updateKeyStmt.run(key, row.id);
          }
        }
      }
      this.db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_ws_path_key ON artifacts(workspace_id, path_key)',
      );
      this.db.exec(`PRAGMA user_version = ${CURRENT_DB_SCHEMA_VERSION}`);
    }
    this.pruneLegacyStreamingDeltaEvents();
  }

  /**
   * One-time / periodic maintenance that prunes high-volume transient rows from `run_events`
   * (completed text already lives in `runs.final_text`, token usage in `runs.*_tokens`, quotas in
   * `provider_quotas`), reclaiming tens of MB and keeping task-switch queries sub-millisecond.
   */
  private pruneLegacyStreamingDeltaEvents(): void {
    try {
      const res = this.db
        .prepare(
          "DELETE FROM run_events WHERE event_type IN ('text.delta', 'thinking.delta', 'message.delta', 'quota.updated', 'status.updated', 'usage.updated')",
        )
        .run() as { changes?: number | bigint };
      const deleted = Number(res.changes ?? 0);
      if (deleted >= 10_000) {
        this.db.exec('VACUUM');
      }
    } catch {
      // non-fatal maintenance
    }
  }

  // ---- VPS Profiles ----

  listVpsProfiles(): VpsProfile[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM vps_profiles
         ORDER BY CASE WHEN run_as_user IS NOT NULL AND trim(run_as_user) != '' THEN 0 ELSE 1 END ASC,
                  name ASC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map(rowToVpsProfile);
  }

  getVpsProfile(id: string): VpsProfile | null {
    const row = this.db.prepare('SELECT * FROM vps_profiles WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToVpsProfile(row) : null;
  }

  saveVpsProfile(input: SaveVpsProfileInput): VpsProfile {
    const id = input.id || randomUUID();
    const existingRow = input.id
      ? (this.db
          .prepare('SELECT encrypted_password, auth_method, private_key_path FROM vps_profiles WHERE id = ?')
          .get(id) as
          | { encrypted_password: string | null; auth_method: string | null; private_key_path: string | null }
          | undefined)
      : undefined;

    const encryptedPassword =
      input.password && input.password.length > 0
        ? this.secrets.encrypt(input.password)
        : (existingRow?.encrypted_password ?? null);

    const authMethod = input.authMethod ?? (existingRow?.auth_method as VpsProfile['authMethod'] | null) ?? 'password';
    const privateKeyPath =
      input.privateKeyPath !== undefined
        ? input.privateKeyPath
        : authMethod === 'key'
          ? (existingRow?.private_key_path ?? null)
          : null;

    this.db
      .prepare(
        `INSERT INTO vps_profiles (id, name, host, port, username, auth_method, encrypted_password, private_key_path, run_as_user, claude_bin_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           host = excluded.host,
           port = excluded.port,
           username = excluded.username,
           auth_method = excluded.auth_method,
           encrypted_password = excluded.encrypted_password,
           private_key_path = excluded.private_key_path,
           run_as_user = excluded.run_as_user,
           claude_bin_path = excluded.claude_bin_path`,
      )
      .run(
        id,
        input.name,
        input.host,
        input.port || 22,
        input.username,
        authMethod,
        encryptedPassword,
        privateKeyPath,
        input.runAsUser ?? null,
        input.claudeBinPath ?? null,
      );
    return this.getVpsProfile(id)!;
  }

  getVpsProfilePassword(id: string): string | null {
    const row = this.db
      .prepare('SELECT encrypted_password FROM vps_profiles WHERE id = ?')
      .get(id) as { encrypted_password: string | null } | undefined;
    if (!row?.encrypted_password) return null;
    return this.secrets.decrypt(row.encrypted_password);
  }

  deleteVpsProfile(id: string): void {
    this.db.prepare('DELETE FROM vps_profiles WHERE id = ?').run(id);
    this.db.prepare('UPDATE workspaces SET vps_profile_id = NULL WHERE vps_profile_id = ?').run(id);
    this.db.prepare('UPDATE compute_nodes SET vps_profile_id = NULL WHERE vps_profile_id = ?').run(id);
    removeManagedSshKey(this.dataDir, id);
  }

  // ---- Compute Nodes ----

  listComputeNodes(): ComputeNode[] {
    const rows = this.db
      .prepare('SELECT * FROM compute_nodes ORDER BY updated_at DESC, name ASC')
      .all() as Record<string, unknown>[];
    return rows.map(rowToComputeNode);
  }

  getComputeNode(id: string): ComputeNode | null {
    const row = this.db
      .prepare('SELECT * FROM compute_nodes WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? rowToComputeNode(row) : null;
  }

  private pickNextFreeRelayPort(excludeNodeId?: string): number {
    const rows = this.db
      .prepare('SELECT id, relay_port FROM compute_nodes')
      .all() as Array<{ id: string; relay_port: number }>;
    const used = new Set(
      rows
        .filter((r) => r.id !== excludeNodeId)
        .map((r) => Number(r.relay_port)),
    );
    for (let port = 17921; port <= 17999; port++) {
      if (!used.has(port)) return port;
    }
    return 17921 + Math.floor(Math.random() * 500);
  }

  saveComputeNode(input: SaveComputeNodeInput): ComputeNode {
    const id = input.id?.trim() || randomUUID();
    const existingRow = this.db
      .prepare('SELECT * FROM compute_nodes WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    const now = new Date().toISOString();

    const osHint: ComputeOsHint =
      input.osHint === 'linux' || input.osHint === 'macos' ? input.osHint : 'windows';
    const connectionMode: ComputeConnectionMode =
      input.connectionMode === 'direct' ? 'direct' : 'vps-relay';
    const name = input.name.trim() || '算力节点';
    const vpsProfileId =
      input.vpsProfileId === undefined
        ? (existingRow?.vps_profile_id ? String(existingRow.vps_profile_id) : null)
        : input.vpsProfileId || null;
    const relayPort =
      typeof input.relayPort === 'number' && input.relayPort >= 1024 && input.relayPort <= 65535
        ? Math.round(input.relayPort)
        : existingRow?.relay_port
          ? Number(existingRow.relay_port)
          : this.pickNextFreeRelayPort(id);
    const tunnelUser =
      (input.tunnelUser?.trim() ||
        (existingRow?.tunnel_user ? String(existingRow.tunnel_user) : 'theteam-tunnel'))
        .replace(/[^a-zA-Z0-9_-]/g, '') || 'theteam-tunnel';
    const directHost = input.directHost?.trim() || null;
    const agentPort =
      typeof input.agentPort === 'number' && input.agentPort >= 1024 && input.agentPort <= 65535
        ? Math.round(input.agentPort)
        : existingRow?.agent_port
          ? Number(existingRow.agent_port)
          : 47921;
    const defaultWorkRoot = osHint === 'windows' ? 'D:\\TheTeamCompute' : '~/theteam_compute';
    const workRoot = input.workRoot?.trim() || (existingRow?.work_root ? String(existingRow.work_root) : defaultWorkRoot);

    const encryptedAuthToken = input.authToken?.trim()
      ? this.secrets.encrypt(input.authToken.trim())
      : existingRow?.encrypted_auth_token
        ? String(existingRow.encrypted_auth_token)
        : this.secrets.encrypt(randomBytes(24).toString('hex'));

    const createdAt = existingRow?.created_at ? String(existingRow.created_at) : now;
    const encryptedTunnelKey = existingRow?.encrypted_tunnel_private_key
      ? String(existingRow.encrypted_tunnel_private_key)
      : null;
    const tunnelPublicKey = existingRow?.tunnel_public_key
      ? String(existingRow.tunnel_public_key)
      : null;
    const relayProvisionedAt = existingRow?.relay_provisioned_at
      ? String(existingRow.relay_provisioned_at)
      : null;
    const role: 'admin' | 'member' =
      input.role === 'member'
        ? 'member'
        : input.role === 'admin'
          ? 'admin'
          : existingRow?.role === 'member'
            ? 'member'
            : 'admin';
    const memberUserId =
      input.memberUserId !== undefined
        ? input.memberUserId?.trim() || null
        : existingRow?.member_user_id
          ? String(existingRow.member_user_id)
          : null;
    const relayHost =
      input.relayHost !== undefined
        ? input.relayHost?.trim() || null
        : existingRow?.relay_host
          ? String(existingRow.relay_host)
          : null;
    const relaySshPort =
      typeof input.relaySshPort === 'number' && input.relaySshPort >= 1 && input.relaySshPort <= 65535
        ? Math.round(input.relaySshPort)
        : existingRow?.relay_ssh_port
          ? Number(existingRow.relay_ssh_port)
          : null;
    const encryptedInlineRelayKey =
      input.inlineRelayPrivateKey !== undefined
        ? input.inlineRelayPrivateKey.trim()
          ? this.secrets.encrypt(input.inlineRelayPrivateKey)
          : null
        : existingRow?.encrypted_inline_relay_key
          ? String(existingRow.encrypted_inline_relay_key)
          : null;

    this.db
      .prepare(
        `INSERT INTO compute_nodes (
           id, name, connection_mode, vps_profile_id, relay_port, tunnel_user,
           relay_host, relay_ssh_port, direct_host, agent_port, work_root, os_hint,
           role, member_user_id, encrypted_auth_token,
           encrypted_tunnel_private_key, tunnel_public_key, encrypted_inline_relay_key,
           relay_provisioned_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           connection_mode = excluded.connection_mode,
           vps_profile_id = excluded.vps_profile_id,
           relay_port = excluded.relay_port,
           tunnel_user = excluded.tunnel_user,
           relay_host = excluded.relay_host,
           relay_ssh_port = excluded.relay_ssh_port,
           direct_host = excluded.direct_host,
           agent_port = excluded.agent_port,
           work_root = excluded.work_root,
           os_hint = excluded.os_hint,
           role = excluded.role,
           member_user_id = excluded.member_user_id,
           encrypted_auth_token = excluded.encrypted_auth_token,
           encrypted_inline_relay_key = excluded.encrypted_inline_relay_key,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        name,
        connectionMode,
        vpsProfileId,
        relayPort,
        tunnelUser,
        relayHost,
        relaySshPort,
        directHost,
        agentPort,
        workRoot,
        osHint,
        role,
        memberUserId,
        encryptedAuthToken,
        encryptedTunnelKey,
        tunnelPublicKey,
        encryptedInlineRelayKey,
        relayProvisionedAt,
        createdAt,
        now,
      );

    return this.getComputeNode(id)!;
  }

  saveComputeNodeTunnelKeys(
    id: string,
    params: { privateKeyPem: string; publicKeyLine: string; provisionedAt?: string },
  ): ComputeNode | null {
    const existing = this.getComputeNode(id);
    if (!existing) return null;
    const now = params.provisionedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE compute_nodes
         SET encrypted_tunnel_private_key = ?,
             tunnel_public_key = ?,
             relay_provisioned_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(this.secrets.encrypt(params.privateKeyPem), params.publicKeyLine, now, now, id);
    return this.getComputeNode(id);
  }

  saveComputeNodeClientRelayKeys(
    id: string,
    params: { privateKeyPem: string; publicKeyLine: string },
  ): ComputeNode | null {
    const existing = this.getComputeNode(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE compute_nodes
         SET encrypted_client_relay_private_key = ?,
             client_relay_public_key = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(this.secrets.encrypt(params.privateKeyPem), params.publicKeyLine, now, id);
    return this.getComputeNode(id);
  }

  getComputeNodeSecrets(id: string): {
    authToken: string;
    tunnelPrivateKey: string | null;
    tunnelPublicKey: string | null;
    inlineRelayPrivateKey: string | null;
    clientRelayPrivateKey: string | null;
    clientRelayPublicKey: string | null;
  } | null {
    const row = this.db
      .prepare(
        `SELECT encrypted_auth_token, encrypted_tunnel_private_key, tunnel_public_key,
                encrypted_inline_relay_key, encrypted_client_relay_private_key, client_relay_public_key
         FROM compute_nodes WHERE id = ?`,
      )
      .get(id) as
      | {
          encrypted_auth_token: string;
          encrypted_tunnel_private_key: string | null;
          tunnel_public_key: string | null;
          encrypted_inline_relay_key: string | null;
          encrypted_client_relay_private_key: string | null;
          client_relay_public_key: string | null;
        }
      | undefined;
    if (!row) return null;
    const authToken = this.secrets.decrypt(row.encrypted_auth_token);
    if (!authToken) return null;
    return {
      authToken,
      tunnelPrivateKey: row.encrypted_tunnel_private_key
        ? this.secrets.decrypt(row.encrypted_tunnel_private_key)
        : null,
      tunnelPublicKey: row.tunnel_public_key ?? null,
      inlineRelayPrivateKey: row.encrypted_inline_relay_key
        ? this.secrets.decrypt(row.encrypted_inline_relay_key)
        : null,
      clientRelayPrivateKey: row.encrypted_client_relay_private_key
        ? this.secrets.decrypt(row.encrypted_client_relay_private_key)
        : null,
      clientRelayPublicKey: row.client_relay_public_key ?? null,
    };
  }

  deleteComputeNode(id: string): void {
    this.db.prepare('DELETE FROM compute_nodes WHERE id = ?').run(id);
  }

  // ---- Compute Job Watches (Persistent Background Watchdog) ----

  createComputeWatch(input: {
    nodeId: string;
    nodeName: string;
    jobId: string;
    workspaceId: string;
    taskId: string;
    provider: ProviderId;
    label: string;
    kind: ComputeJobKind;
    remoteSubdir: string;
    pullPaths?: string[];
    notifyMode?: ComputeWatchNotifyMode;
    onCompletePrompt?: string;
    permission?: PermissionTier;
    computePolicy?: ComputePolicy;
    startedAt?: string;
    silent?: boolean;
  }): ComputeWatchRecord {
    const id = randomUUID();
    const startedAt = input.startedAt ?? new Date().toISOString();
    const notifyMode: ComputeWatchNotifyMode = input.notifyMode === 'wake-ai' ? 'wake-ai' : 'notify';
    this.db
      .prepare(
        `INSERT INTO compute_watches (
           id, node_id, node_name, job_id, workspace_id, task_id, provider,
           label, kind, remote_subdir, pull_paths_json, notify_mode, on_complete_prompt,
           permission, compute_policy, status, started_at, dismissed, silent
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'watching', ?, 0, ?)`,
      )
      .run(
        id,
        input.nodeId,
        input.nodeName,
        input.jobId,
        input.workspaceId,
        input.taskId,
        input.provider,
        input.label,
        input.kind,
        input.remoteSubdir,
        JSON.stringify(input.pullPaths ?? []),
        notifyMode,
        input.onCompletePrompt ?? null,
        input.permission ?? null,
        input.computePolicy ?? null,
        startedAt,
        input.silent ? 1 : 0,
      );
    return this.getComputeWatch(id)!;
  }

  getComputeWatch(id: string): ComputeWatchRecord | null {
    const row = this.db
      .prepare('SELECT * FROM compute_watches WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? rowToComputeWatch(row) : null;
  }

  listActiveComputeWatches(): ComputeWatchRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM compute_watches WHERE status = 'watching' ORDER BY started_at ASC`)
      .all() as Record<string, unknown>[];
    return rows.map(rowToComputeWatch);
  }

  listComputeWatches(limit = 30): ComputeWatchRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM compute_watches WHERE dismissed = 0 ORDER BY started_at DESC LIMIT ?`)
      .all(limit) as Record<string, unknown>[];
    return rows.map(rowToComputeWatch);
  }

  updateComputeWatch(
    id: string,
    patch: {
      status?: ComputeWatchStatus;
      notifyMode?: ComputeWatchNotifyMode;
      exitCode?: number | null;
      logTail?: string;
      pulledFiles?: string[];
      lastCheckedAt?: string;
      lastError?: string | null;
      finishedAt?: string;
      dismissed?: boolean;
    },
  ): ComputeWatchRecord | null {
    const existing = this.getComputeWatch(id);
    if (!existing) return null;
    const nextStatus = patch.status ?? existing.status;
    const nextNotifyMode: ComputeWatchNotifyMode =
      patch.notifyMode === 'wake-ai' || patch.notifyMode === 'notify' ? patch.notifyMode : existing.notifyMode;
    const nextExitCode = patch.exitCode !== undefined ? patch.exitCode : existing.exitCode ?? null;
    const nextLogTail = patch.logTail !== undefined ? patch.logTail : existing.logTail ?? null;
    const nextPulled = patch.pulledFiles ?? existing.pulledFiles;
    const nextChecked = patch.lastCheckedAt ?? existing.lastCheckedAt ?? null;
    const nextError = patch.lastError === undefined ? existing.lastError ?? null : patch.lastError;
    const nextFinished = patch.finishedAt ?? existing.finishedAt ?? null;
    const nextDismissed = patch.dismissed !== undefined ? (patch.dismissed ? 1 : 0) : existing.dismissed ? 1 : 0;

    this.db
      .prepare(
        `UPDATE compute_watches
         SET status = ?, notify_mode = ?, exit_code = ?, log_tail = ?, pulled_files_json = ?,
             last_checked_at = ?, last_error = ?, finished_at = ?, dismissed = ?
         WHERE id = ?`,
      )
      .run(
        nextStatus,
        nextNotifyMode,
        nextExitCode,
        nextLogTail,
        JSON.stringify(nextPulled),
        nextChecked,
        nextError,
        nextFinished,
        nextDismissed,
        id,
      );
    return this.getComputeWatch(id);
  }

  getLocalComputePreferences(): LocalComputePreferences {
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get('local_compute_prefs') as { value_json: string } | undefined;
    if (!row) {
      return { defaultNotifyMode: 'notify', syncWaitSeconds: 60 };
    }
    try {
      const parsed = JSON.parse(row.value_json) as Partial<LocalComputePreferences>;
      const defaultNotifyMode: ComputeWatchNotifyMode =
        parsed.defaultNotifyMode === 'wake-ai' ? 'wake-ai' : 'notify';
      const rawWait = Number(parsed.syncWaitSeconds);
      const syncWaitSeconds = Number.isFinite(rawWait) ? Math.min(120, Math.max(5, Math.round(rawWait))) : 60;
      return { defaultNotifyMode, syncWaitSeconds };
    } catch {
      return { defaultNotifyMode: 'notify', syncWaitSeconds: 60 };
    }
  }

  setLocalComputePreferences(patch: Partial<LocalComputePreferences>): LocalComputePreferences {
    const cur = this.getLocalComputePreferences();
    const next: LocalComputePreferences = {
      defaultNotifyMode:
        patch.defaultNotifyMode === 'wake-ai' || patch.defaultNotifyMode === 'notify'
          ? patch.defaultNotifyMode
          : cur.defaultNotifyMode,
      syncWaitSeconds:
        patch.syncWaitSeconds !== undefined && Number.isFinite(Number(patch.syncWaitSeconds))
          ? Math.min(120, Math.max(5, Math.round(Number(patch.syncWaitSeconds))))
          : cur.syncWaitSeconds,
    };
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run('local_compute_prefs', JSON.stringify(next), new Date().toISOString());
    return next;
  }

  getColabComputePreferences(): ColabComputePreferences {
    const defaults: ColabComputePreferences = {
      enabled: false,
      defaultAccelerator: 'L4',
      highMem: false,
      autoStopAfterJob: true,
    };
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get('colab_compute_prefs') as { value_json: string } | undefined;
    if (!row) return defaults;
    try {
      const parsed = JSON.parse(row.value_json) as Partial<ColabComputePreferences>;
      const validAcc = new Set<ColabAccelerator>(['CPU', 'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1']);
      const defaultAccelerator: ColabAccelerator =
        parsed.defaultAccelerator && validAcc.has(parsed.defaultAccelerator)
          ? parsed.defaultAccelerator
          : defaults.defaultAccelerator;
      return {
        enabled: Boolean(parsed.enabled),
        defaultAccelerator,
        highMem: Boolean(parsed.highMem),
        autoStopAfterJob: parsed.autoStopAfterJob !== false,
        colabBinPath:
          typeof parsed.colabBinPath === 'string' && parsed.colabBinPath.trim()
            ? parsed.colabBinPath.trim()
            : undefined,
      };
    } catch {
      return defaults;
    }
  }

  setColabComputePreferences(patch: Partial<ColabComputePreferences>): ColabComputePreferences {
    const cur = this.getColabComputePreferences();
    const validAcc = new Set<ColabAccelerator>(['CPU', 'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1']);
    const next: ColabComputePreferences = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
      defaultAccelerator:
        patch.defaultAccelerator && validAcc.has(patch.defaultAccelerator)
          ? patch.defaultAccelerator
          : cur.defaultAccelerator,
      highMem: patch.highMem !== undefined ? Boolean(patch.highMem) : cur.highMem,
      autoStopAfterJob:
        patch.autoStopAfterJob !== undefined ? Boolean(patch.autoStopAfterJob) : cur.autoStopAfterJob,
      colabBinPath:
        patch.colabBinPath !== undefined
          ? patch.colabBinPath.trim() || undefined
          : cur.colabBinPath,
    };
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run('colab_compute_prefs', JSON.stringify(next), new Date().toISOString());
    return next;
  }

  private readRawNasRecord(): {
    enabled: boolean;
    name: string;
    host: string;
    fallbackHost?: string;
    port: number;
    username: string;
    authMethod: NasAuthMethod;
    privateKeyPath?: string;
    encryptedPrivateKeyPem?: string;
    encryptedPassword?: string;
    smbBrowsePath?: string;
    defaultMemberSlug?: string;
    largeFileThresholdMb: number;
    autoSyncMode: NasAutoSyncMode;
    nodeSyncModes: Record<string, NasAutoSyncMode>;
    updatedAt?: string;
  } {
    const row = this.db
      .prepare('SELECT value_json, updated_at FROM app_settings WHERE key = ?')
      .get('nas_storage_config') as { value_json: string; updated_at: string } | undefined;
    const defaults = {
      enabled: false,
      name: '实验室 NAS (datatransfer)',
      host: '',
      port: 2222,
      username: 'datatransfer',
      authMethod: 'key' as NasAuthMethod,
      largeFileThresholdMb: 5,
      autoSyncMode: 'off' as NasAutoSyncMode,
      nodeSyncModes: {} as Record<string, NasAutoSyncMode>,
    };
    if (!row) return defaults;
    try {
      const p = JSON.parse(row.value_json) as Record<string, unknown>;
      const authMethod: NasAuthMethod = p.authMethod === 'password' ? 'password' : 'key';
      const autoSyncMode: NasAutoSyncMode =
        p.autoSyncMode === 'all' || p.autoSyncMode === 'large-only' ? p.autoSyncMode : 'off';
      const nodeSyncModes: Record<string, NasAutoSyncMode> = {};
      if (p.nodeSyncModes && typeof p.nodeSyncModes === 'object') {
        for (const [k, v] of Object.entries(p.nodeSyncModes as Record<string, unknown>)) {
          if (v === 'off' || v === 'large-only' || v === 'all') {
            nodeSyncModes[k] = v;
          }
        }
      }
      const rawPort = Number(p.port);
      const rawThresh = Number(p.largeFileThresholdMb);
      return {
        enabled: Boolean(p.enabled),
        name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : defaults.name,
        host: typeof p.host === 'string' ? p.host.trim() : '',
        fallbackHost:
          typeof p.fallbackHost === 'string' && p.fallbackHost.trim() ? p.fallbackHost.trim() : undefined,
        port: Number.isFinite(rawPort) && rawPort > 0 && rawPort <= 65535 ? Math.round(rawPort) : 2222,
        username: typeof p.username === 'string' && p.username.trim() ? p.username.trim() : 'datatransfer',
        authMethod,
        privateKeyPath:
          typeof p.privateKeyPath === 'string' && p.privateKeyPath.trim() ? p.privateKeyPath.trim() : undefined,
        encryptedPrivateKeyPem: typeof p.encryptedPrivateKeyPem === 'string' ? p.encryptedPrivateKeyPem : undefined,
        encryptedPassword: typeof p.encryptedPassword === 'string' ? p.encryptedPassword : undefined,
        smbBrowsePath:
          typeof p.smbBrowsePath === 'string' && p.smbBrowsePath.trim() ? p.smbBrowsePath.trim() : undefined,
        defaultMemberSlug:
          typeof p.defaultMemberSlug === 'string' && p.defaultMemberSlug.trim()
            ? p.defaultMemberSlug.trim()
            : undefined,
        largeFileThresholdMb: Number.isFinite(rawThresh) && rawThresh >= 0 ? Math.min(2000, Math.round(rawThresh)) : 5,
        autoSyncMode,
        nodeSyncModes,
        updatedAt: row.updated_at,
      };
    } catch {
      return defaults;
    }
  }

  getNasStorageConfig(): NasStorageConfig {
    const rec = this.readRawNasRecord();
    const hasKeyFile = Boolean(rec.privateKeyPath && fs.existsSync(rec.privateKeyPath));
    return {
      enabled: rec.enabled,
      name: rec.name,
      host: rec.host,
      fallbackHost: rec.fallbackHost,
      port: rec.port,
      username: rec.username,
      authMethod: rec.authMethod,
      privateKeyPath: rec.privateKeyPath,
      hasPrivateKey: Boolean(rec.encryptedPrivateKeyPem) || hasKeyFile,
      hasPassword: Boolean(rec.encryptedPassword),
      smbBrowsePath: rec.smbBrowsePath,
      defaultMemberSlug: rec.defaultMemberSlug,
      largeFileThresholdMb: rec.largeFileThresholdMb,
      autoSyncMode: rec.autoSyncMode,
      nodeSyncModes: rec.nodeSyncModes,
      updatedAt: rec.updatedAt,
    };
  }

  getNasStorageSecrets(): {
    privateKeyPath?: string;
    privateKeyPem?: string;
    password?: string;
  } {
    const rec = this.readRawNasRecord();
    let privateKeyPem = rec.encryptedPrivateKeyPem
      ? this.secrets.decrypt(rec.encryptedPrivateKeyPem) ?? undefined
      : undefined;
    if (!privateKeyPem && rec.privateKeyPath && fs.existsSync(rec.privateKeyPath)) {
      try {
        privateKeyPem = fs.readFileSync(rec.privateKeyPath, 'utf8');
      } catch {
        // fallback to path only
      }
    }
    const password = rec.encryptedPassword ? this.secrets.decrypt(rec.encryptedPassword) ?? undefined : undefined;
    return {
      privateKeyPath: rec.privateKeyPath,
      privateKeyPem,
      password,
    };
  }

  saveNasStorageConfig(input: SaveNasStorageInput): NasStorageConfig {
    const cur = this.readRawNasRecord();
    const host = input.host !== undefined ? input.host.trim() : cur.host;
    if (host && !/^[A-Za-z0-9._-]+$/.test(host)) {
      throw new Error(`无效的 NAS 主机地址：${host}`);
    }
    const fallbackHost =
      input.fallbackHost !== undefined ? input.fallbackHost.trim() || undefined : cur.fallbackHost;
    if (fallbackHost && !/^[A-Za-z0-9._-]+$/.test(fallbackHost)) {
      throw new Error(`无效的 NAS 备用主机地址：${fallbackHost}`);
    }
    const username = input.username !== undefined ? input.username.trim() || 'datatransfer' : cur.username;
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(username)) {
      throw new Error(`无效的 SFTP 用户名：${username}`);
    }
    const port =
      input.port !== undefined && Number.isFinite(Number(input.port))
        ? Math.min(65535, Math.max(1, Math.round(Number(input.port))))
        : cur.port;
    const authMethod: NasAuthMethod =
      input.authMethod === 'password' || input.authMethod === 'key' ? input.authMethod : cur.authMethod;
    const privateKeyPath =
      input.privateKeyPath !== undefined
        ? input.privateKeyPath.trim().replace(/^["']+|["']+$/g, '') || undefined
        : cur.privateKeyPath;

    let encryptedPrivateKeyPem = cur.encryptedPrivateKeyPem;
    if (input.privateKeyPem !== undefined) {
      const cleanPem = input.privateKeyPem.trim();
      encryptedPrivateKeyPem = cleanPem ? this.secrets.encrypt(`${cleanPem}\n`) : undefined;
    } else if (privateKeyPath && fs.existsSync(privateKeyPath)) {
      try {
        const rawPem = fs.readFileSync(privateKeyPath, 'utf8').trim();
        if (rawPem.includes('PRIVATE KEY')) {
          encryptedPrivateKeyPem = this.secrets.encrypt(`${rawPem}\n`);
        }
      } catch {
        // ignore if unreadable
      }
    }

    let encryptedPassword = cur.encryptedPassword;
    if (input.password !== undefined) {
      const cleanPw = input.password;
      encryptedPassword = cleanPw ? this.secrets.encrypt(cleanPw) : undefined;
    }

    const nodeSyncModes: Record<string, NasAutoSyncMode> = { ...cur.nodeSyncModes };
    if (input.nodeSyncModes && typeof input.nodeSyncModes === 'object') {
      for (const [k, v] of Object.entries(input.nodeSyncModes)) {
        if (v === 'off' || v === 'large-only' || v === 'all') {
          nodeSyncModes[k] = v;
        }
      }
    }

    const next = {
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : cur.enabled,
      name: input.name !== undefined ? input.name.trim() || '实验室 NAS (datatransfer)' : cur.name,
      host,
      fallbackHost,
      port,
      username,
      authMethod,
      privateKeyPath,
      encryptedPrivateKeyPem,
      encryptedPassword,
      smbBrowsePath:
        input.smbBrowsePath !== undefined
          ? input.smbBrowsePath.trim().replace(/^["']+|["']+$/g, '') || undefined
          : cur.smbBrowsePath,
      defaultMemberSlug:
        input.defaultMemberSlug !== undefined
          ? input.defaultMemberSlug.trim().replace(/[^a-zA-Z0-9._-]/g, '') || undefined
          : cur.defaultMemberSlug,
      largeFileThresholdMb:
        input.largeFileThresholdMb !== undefined && Number.isFinite(Number(input.largeFileThresholdMb))
          ? Math.min(2000, Math.max(0, Math.round(Number(input.largeFileThresholdMb))))
          : cur.largeFileThresholdMb,
      autoSyncMode:
        input.autoSyncMode === 'all' || input.autoSyncMode === 'large-only' || input.autoSyncMode === 'off'
          ? input.autoSyncMode
          : cur.autoSyncMode,
      nodeSyncModes,
    };

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run('nas_storage_config', JSON.stringify(next), now);
    return this.getNasStorageConfig();
  }

  // ---- Google Drive Shared Storage Config (OAuth Token Encrypted at Rest) ----

  private readRawGDriveRecord(): {
    enabled: boolean;
    name: string;
    accountEmail?: string;
    accountName?: string;
    rootFolderName: string;
    rootFolderId?: string;
    storageTotalBytes?: number;
    storageUsedBytes?: number;
    defaultMemberSlug?: string;
    largeFileThresholdMb: number;
    autoSyncMode: NasAutoSyncMode;
    nodeSyncModes: Record<string, NasAutoSyncMode>;
    nodePreferredStorage: Record<string, SharedStorageSelector>;
    proxyUrl?: string;
    nodeProxyUrls: Record<string, string>;
    customClientId?: string;
    encryptedCustomClientSecret?: string;
    encryptedTokenJson?: string;
    tokenUpdatedAt?: string;
    updatedAt?: string;
  } {
    const row = this.db
      .prepare('SELECT value_json, updated_at FROM app_settings WHERE key = ?')
      .get('gdrive_storage_config') as { value_json: string; updated_at: string } | undefined;
    const defaults = {
      enabled: false,
      name: 'Google Drive 中转',
      rootFolderName: 'TheTeamTransfer',
      largeFileThresholdMb: 5,
      autoSyncMode: 'off' as NasAutoSyncMode,
      nodeSyncModes: {} as Record<string, NasAutoSyncMode>,
      nodePreferredStorage: {} as Record<string, SharedStorageSelector>,
      nodeProxyUrls: {} as Record<string, string>,
    };
    if (!row) return defaults;
    try {
      const p = JSON.parse(row.value_json) as Record<string, unknown>;
      const autoSyncMode: NasAutoSyncMode =
        p.autoSyncMode === 'all' || p.autoSyncMode === 'large-only' ? p.autoSyncMode : 'off';
      const nodeSyncModes: Record<string, NasAutoSyncMode> = {};
      if (p.nodeSyncModes && typeof p.nodeSyncModes === 'object') {
        for (const [k, v] of Object.entries(p.nodeSyncModes as Record<string, unknown>)) {
          if (v === 'off' || v === 'large-only' || v === 'all') nodeSyncModes[k] = v;
        }
      }
      const nodePreferredStorage: Record<string, SharedStorageSelector> = {};
      if (p.nodePreferredStorage && typeof p.nodePreferredStorage === 'object') {
        for (const [k, v] of Object.entries(p.nodePreferredStorage as Record<string, unknown>)) {
          if (v === 'auto' || v === 'nas' || v === 'gdrive') nodePreferredStorage[k] = v;
        }
      }
      const nodeProxyUrls: Record<string, string> = {};
      if (p.nodeProxyUrls && typeof p.nodeProxyUrls === 'object') {
        for (const [k, v] of Object.entries(p.nodeProxyUrls as Record<string, unknown>)) {
          if (typeof v === 'string' && v.trim()) nodeProxyUrls[k] = v.trim();
        }
      }
      return {
        enabled: Boolean(p.enabled),
        name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : defaults.name,
        accountEmail: typeof p.accountEmail === 'string' && p.accountEmail.trim() ? p.accountEmail.trim() : undefined,
        accountName: typeof p.accountName === 'string' && p.accountName.trim() ? p.accountName.trim() : undefined,
        rootFolderName:
          typeof p.rootFolderName === 'string' && p.rootFolderName.trim()
            ? p.rootFolderName.trim()
            : defaults.rootFolderName,
        rootFolderId: typeof p.rootFolderId === 'string' && p.rootFolderId.trim() ? p.rootFolderId.trim() : undefined,
        storageTotalBytes:
          typeof p.storageTotalBytes === 'number' && Number.isFinite(p.storageTotalBytes)
            ? p.storageTotalBytes
            : undefined,
        storageUsedBytes:
          typeof p.storageUsedBytes === 'number' && Number.isFinite(p.storageUsedBytes)
            ? p.storageUsedBytes
            : undefined,
        defaultMemberSlug:
          typeof p.defaultMemberSlug === 'string' && p.defaultMemberSlug.trim()
            ? p.defaultMemberSlug.trim()
            : undefined,
        largeFileThresholdMb:
          typeof p.largeFileThresholdMb === 'number' && Number.isFinite(p.largeFileThresholdMb) && p.largeFileThresholdMb >= 0
            ? p.largeFileThresholdMb
            : defaults.largeFileThresholdMb,
        autoSyncMode,
        nodeSyncModes,
        nodePreferredStorage,
        proxyUrl: typeof p.proxyUrl === 'string' && p.proxyUrl.trim() ? p.proxyUrl.trim() : undefined,
        nodeProxyUrls,
        customClientId:
          typeof p.customClientId === 'string' && p.customClientId.trim() ? p.customClientId.trim() : undefined,
        encryptedCustomClientSecret:
          typeof p.encryptedCustomClientSecret === 'string' && p.encryptedCustomClientSecret
            ? p.encryptedCustomClientSecret
            : undefined,
        encryptedTokenJson:
          typeof p.encryptedTokenJson === 'string' && p.encryptedTokenJson ? p.encryptedTokenJson : undefined,
        tokenUpdatedAt: typeof p.tokenUpdatedAt === 'string' ? p.tokenUpdatedAt : undefined,
        updatedAt: row.updated_at,
      };
    } catch {
      return defaults;
    }
  }

  getGDriveStorageConfig(): GDriveStorageConfig {
    const rec = this.readRawGDriveRecord();
    const hasToken = Boolean(rec.encryptedTokenJson && this.secrets.decrypt(rec.encryptedTokenJson));
    return {
      enabled: rec.enabled,
      name: rec.name,
      authenticated: hasToken,
      accountEmail: rec.accountEmail,
      accountName: rec.accountName,
      rootFolderName: rec.rootFolderName,
      rootFolderId: rec.rootFolderId,
      webUrl: rec.rootFolderId ? `https://drive.google.com/drive/folders/${rec.rootFolderId}` : undefined,
      storageTotalBytes: rec.storageTotalBytes,
      storageUsedBytes: rec.storageUsedBytes,
      defaultMemberSlug: rec.defaultMemberSlug,
      largeFileThresholdMb: rec.largeFileThresholdMb,
      autoSyncMode: rec.autoSyncMode,
      nodeSyncModes: rec.nodeSyncModes,
      nodePreferredStorage: rec.nodePreferredStorage,
      proxyUrl: rec.proxyUrl,
      nodeProxyUrls: rec.nodeProxyUrls,
      customClientId: rec.customClientId,
      hasCustomClientSecret: Boolean(rec.encryptedCustomClientSecret),
      tokenUpdatedAt: rec.tokenUpdatedAt,
      updatedAt: rec.updatedAt,
    };
  }

  getGDriveStorageSecrets(): {
    tokenJson?: string;
    customClientId?: string;
    customClientSecret?: string;
  } {
    const rec = this.readRawGDriveRecord();
    return {
      tokenJson: rec.encryptedTokenJson ? this.secrets.decrypt(rec.encryptedTokenJson) ?? undefined : undefined,
      customClientId: rec.customClientId,
      customClientSecret: rec.encryptedCustomClientSecret
        ? this.secrets.decrypt(rec.encryptedCustomClientSecret) ?? undefined
        : undefined,
    };
  }

  saveGDriveStorageConfig(input: SaveGDriveStorageInput): GDriveStorageConfig {
    const cur = this.readRawGDriveRecord();
    const rootFolderName =
      input.rootFolderName !== undefined
        ? input.rootFolderName.trim().replace(/[\\/:"*?<>|]+/g, '_') || 'TheTeamTransfer'
        : cur.rootFolderName;
    const rootFolderChanged = rootFolderName !== cur.rootFolderName;

    const autoSyncMode: NasAutoSyncMode =
      input.autoSyncMode === 'all' || input.autoSyncMode === 'large-only' || input.autoSyncMode === 'off'
        ? input.autoSyncMode
        : cur.autoSyncMode;
    const nodeSyncModes: Record<string, NasAutoSyncMode> = { ...cur.nodeSyncModes };
    if (input.nodeSyncModes && typeof input.nodeSyncModes === 'object') {
      for (const [k, v] of Object.entries(input.nodeSyncModes)) {
        if (v === 'off' || v === 'large-only' || v === 'all') {
          nodeSyncModes[k] = v;
        }
      }
    }
    const nodePreferredStorage: Record<string, SharedStorageSelector> = { ...cur.nodePreferredStorage };
    if (input.nodePreferredStorage && typeof input.nodePreferredStorage === 'object') {
      for (const [k, v] of Object.entries(input.nodePreferredStorage)) {
        if (v === 'auto' || v === 'nas' || v === 'gdrive') {
          nodePreferredStorage[k] = v;
        }
      }
    }
    const nodeProxyUrls: Record<string, string> = { ...cur.nodeProxyUrls };
    if (input.nodeProxyUrls && typeof input.nodeProxyUrls === 'object') {
      for (const [k, v] of Object.entries(input.nodeProxyUrls)) {
        const clean = typeof v === 'string' ? v.trim() : '';
        if (clean) nodeProxyUrls[k] = clean;
        else delete nodeProxyUrls[k];
      }
    }

    let encryptedCustomClientSecret = cur.encryptedCustomClientSecret;
    if (input.customClientSecret !== undefined) {
      const cleanSecret = input.customClientSecret.trim();
      encryptedCustomClientSecret = cleanSecret ? this.secrets.encrypt(cleanSecret) : undefined;
    }

    const next = {
      ...cur,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : cur.enabled,
      name: input.name !== undefined ? input.name.trim() || 'Google Drive 中转' : cur.name,
      rootFolderName,
      rootFolderId: rootFolderChanged ? undefined : cur.rootFolderId,
      defaultMemberSlug:
        input.defaultMemberSlug !== undefined ? input.defaultMemberSlug.trim() || undefined : cur.defaultMemberSlug,
      largeFileThresholdMb:
        input.largeFileThresholdMb !== undefined &&
        Number.isFinite(Number(input.largeFileThresholdMb)) &&
        Number(input.largeFileThresholdMb) >= 0
          ? Number(input.largeFileThresholdMb)
          : cur.largeFileThresholdMb,
      autoSyncMode,
      nodeSyncModes,
      nodePreferredStorage,
      proxyUrl: input.proxyUrl !== undefined ? input.proxyUrl.trim() || undefined : cur.proxyUrl,
      nodeProxyUrls,
      customClientId:
        input.customClientId !== undefined ? input.customClientId.trim() || undefined : cur.customClientId,
      encryptedCustomClientSecret,
    };
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run('gdrive_storage_config', JSON.stringify(next), now);
    return this.getGDriveStorageConfig();
  }

  saveGDriveAuthState(patch: {
    tokenJson?: string;
    accountEmail?: string;
    accountName?: string;
    rootFolderId?: string;
    storageTotalBytes?: number;
    storageUsedBytes?: number;
    enabled?: boolean;
  }): GDriveStorageConfig {
    const cur = this.readRawGDriveRecord();
    const now = new Date().toISOString();
    const next = {
      ...cur,
      enabled: patch.enabled !== undefined ? patch.enabled : cur.enabled,
      accountEmail: patch.accountEmail !== undefined ? patch.accountEmail : cur.accountEmail,
      accountName: patch.accountName !== undefined ? patch.accountName : cur.accountName,
      rootFolderId: patch.rootFolderId !== undefined ? patch.rootFolderId : cur.rootFolderId,
      storageTotalBytes: patch.storageTotalBytes !== undefined ? patch.storageTotalBytes : cur.storageTotalBytes,
      storageUsedBytes: patch.storageUsedBytes !== undefined ? patch.storageUsedBytes : cur.storageUsedBytes,
      encryptedTokenJson:
        patch.tokenJson !== undefined ? this.secrets.encrypt(patch.tokenJson) : cur.encryptedTokenJson,
      tokenUpdatedAt: patch.tokenJson !== undefined ? now : cur.tokenUpdatedAt,
    };
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run('gdrive_storage_config', JSON.stringify(next), now);
    return this.getGDriveStorageConfig();
  }

  clearGDriveAuthToken(): GDriveStorageConfig {
    const cur = this.readRawGDriveRecord();
    const now = new Date().toISOString();
    const next = {
      ...cur,
      enabled: false,
      accountEmail: undefined,
      accountName: undefined,
      rootFolderId: undefined,
      storageTotalBytes: undefined,
      storageUsedBytes: undefined,
      encryptedTokenJson: undefined,
      tokenUpdatedAt: undefined,
    };
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run('gdrive_storage_config', JSON.stringify(next), now);
    return this.getGDriveStorageConfig();
  }

  // ---- Literature Search Enhancement Config (文献检索增强，密钥本地加密存储) ----

  private readRawLiteratureRecord(): {
    enabled: boolean;
    preferNonOa: boolean;
    contactEmail?: string;
    downloadSubdir: string;
    encryptedElsevierApiKey?: string;
    encryptedElsevierInstToken?: string;
    encryptedSemanticScholarApiKey?: string;
    encryptedOpenAlexApiKey?: string;
    encryptedSpringerApiKey?: string;
    encryptedSpringerOpenAccessApiKey?: string;
    encryptedIeeeApiKey?: string;
    customPortals: LiteratureCustomPortal[];
    updatedAt?: string;
  } {
    const row = this.db
      .prepare('SELECT value_json, updated_at FROM app_settings WHERE key = ?')
      .get('literature_config') as { value_json: string; updated_at: string } | undefined;
    const defaults = {
      enabled: true,
      preferNonOa: false,
      contactEmail: undefined as string | undefined,
      downloadSubdir: 'literature',
      encryptedElsevierApiKey: undefined as string | undefined,
      encryptedElsevierInstToken: undefined as string | undefined,
      encryptedSemanticScholarApiKey: undefined as string | undefined,
      encryptedOpenAlexApiKey: undefined as string | undefined,
      encryptedSpringerApiKey: undefined as string | undefined,
      encryptedSpringerOpenAccessApiKey: undefined as string | undefined,
      encryptedIeeeApiKey: undefined as string | undefined,
      customPortals: [] as LiteratureCustomPortal[],
      updatedAt: row?.updated_at,
    };
    if (!row?.value_json) return defaults;
    try {
      const parsed = JSON.parse(row.value_json) as Record<string, unknown>;
      const rawPortals = Array.isArray(parsed.customPortals) ? parsed.customPortals : [];
      const customPortals: LiteratureCustomPortal[] = rawPortals
        .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
        .map((p, idx) => ({
          id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `portal-${idx + 1}`,
          name: typeof p.name === 'string' ? p.name.trim() : '',
          url: typeof p.url === 'string' ? p.url.trim() : '',
          note: typeof p.note === 'string' && p.note.trim() ? p.note.trim() : undefined,
        }))
        .filter((p) => Boolean(p.name && /^https?:\/\//i.test(p.url)));
      return {
        enabled: parsed.enabled !== false,
        preferNonOa: parsed.preferNonOa === true,
        contactEmail:
          typeof parsed.contactEmail === 'string' && parsed.contactEmail.trim()
            ? parsed.contactEmail.trim()
            : undefined,
        downloadSubdir:
          typeof parsed.downloadSubdir === 'string' && parsed.downloadSubdir.trim()
            ? parsed.downloadSubdir.trim()
            : 'literature',
        encryptedElsevierApiKey:
          typeof parsed.encryptedElsevierApiKey === 'string' ? parsed.encryptedElsevierApiKey : undefined,
        encryptedElsevierInstToken:
          typeof parsed.encryptedElsevierInstToken === 'string' ? parsed.encryptedElsevierInstToken : undefined,
        encryptedSemanticScholarApiKey:
          typeof parsed.encryptedSemanticScholarApiKey === 'string' ? parsed.encryptedSemanticScholarApiKey : undefined,
        encryptedOpenAlexApiKey:
          typeof parsed.encryptedOpenAlexApiKey === 'string' ? parsed.encryptedOpenAlexApiKey : undefined,
        encryptedSpringerApiKey:
          typeof parsed.encryptedSpringerApiKey === 'string' ? parsed.encryptedSpringerApiKey : undefined,
        encryptedSpringerOpenAccessApiKey:
          typeof parsed.encryptedSpringerOpenAccessApiKey === 'string'
            ? parsed.encryptedSpringerOpenAccessApiKey
            : undefined,
        encryptedIeeeApiKey:
          typeof parsed.encryptedIeeeApiKey === 'string' ? parsed.encryptedIeeeApiKey : undefined,
        customPortals,
        updatedAt: row.updated_at,
      };
    } catch {
      return defaults;
    }
  }

  getLiteratureConfig(): LiteratureConfig {
    const rec = this.readRawLiteratureRecord();
    return {
      enabled: rec.enabled,
      preferNonOa: rec.preferNonOa,
      contactEmail: rec.contactEmail,
      downloadSubdir: rec.downloadSubdir,
      hasElsevierApiKey: Boolean(rec.encryptedElsevierApiKey),
      hasElsevierInstToken: Boolean(rec.encryptedElsevierInstToken),
      hasSemanticScholarApiKey: Boolean(rec.encryptedSemanticScholarApiKey),
      hasOpenAlexApiKey: Boolean(rec.encryptedOpenAlexApiKey),
      hasSpringerApiKey: Boolean(rec.encryptedSpringerApiKey),
      hasSpringerOpenAccessApiKey: Boolean(rec.encryptedSpringerOpenAccessApiKey),
      hasIeeeApiKey: Boolean(rec.encryptedIeeeApiKey),
      customPortals: rec.customPortals,
      updatedAt: rec.updatedAt,
    };
  }

  getLiteratureSecrets(): {
    elsevierApiKey?: string;
    elsevierInstToken?: string;
    semanticScholarApiKey?: string;
    openAlexApiKey?: string;
    springerApiKey?: string;
    springerOpenAccessApiKey?: string;
    ieeeApiKey?: string;
  } {
    const rec = this.readRawLiteratureRecord();
    return {
      elsevierApiKey: rec.encryptedElsevierApiKey
        ? this.secrets.decrypt(rec.encryptedElsevierApiKey) ?? undefined
        : undefined,
      elsevierInstToken: rec.encryptedElsevierInstToken
        ? this.secrets.decrypt(rec.encryptedElsevierInstToken) ?? undefined
        : undefined,
      semanticScholarApiKey: rec.encryptedSemanticScholarApiKey
        ? this.secrets.decrypt(rec.encryptedSemanticScholarApiKey) ?? undefined
        : undefined,
      openAlexApiKey: rec.encryptedOpenAlexApiKey
        ? this.secrets.decrypt(rec.encryptedOpenAlexApiKey) ?? undefined
        : undefined,
      springerApiKey: rec.encryptedSpringerApiKey
        ? this.secrets.decrypt(rec.encryptedSpringerApiKey) ?? undefined
        : undefined,
      springerOpenAccessApiKey: rec.encryptedSpringerOpenAccessApiKey
        ? this.secrets.decrypt(rec.encryptedSpringerOpenAccessApiKey) ?? undefined
        : undefined,
      ieeeApiKey: rec.encryptedIeeeApiKey
        ? this.secrets.decrypt(rec.encryptedIeeeApiKey) ?? undefined
        : undefined,
    };
  }

  saveLiteratureConfig(input: SaveLiteratureConfigInput): LiteratureConfig {
    const cur = this.readRawLiteratureRecord();

    let contactEmail = cur.contactEmail;
    if (input.contactEmail !== undefined) {
      const clean = input.contactEmail.trim();
      if (clean && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
        throw new Error(`无效的邮箱格式：${clean}`);
      }
      contactEmail = clean || undefined;
    }

    let downloadSubdir = cur.downloadSubdir;
    if (input.downloadSubdir !== undefined) {
      const clean = input.downloadSubdir
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');
      if (clean.includes('..')) {
        throw new Error('下载子目录不能包含 .. 路径跳转');
      }
      downloadSubdir = clean || 'literature';
    }

    const updateEnc = (
      current: string | undefined,
      nextPlain: string | undefined,
      clearFlag: boolean | undefined,
    ): string | undefined => {
      if (clearFlag) return undefined;
      if (nextPlain === undefined) return current;
      const trimmed = nextPlain.trim();
      return trimmed ? this.secrets.encrypt(trimmed) : current;
    };

    let customPortals = cur.customPortals;
    if (input.customPortals !== undefined) {
      customPortals = [];
      for (const raw of input.customPortals.slice(0, 30)) {
        const name = String(raw.name ?? '').trim();
        const url = String(raw.url ?? '').trim();
        const note = typeof raw.note === 'string' && raw.note.trim() ? raw.note.trim().slice(0, 200) : undefined;
        if (!name || !url) continue;
        if (!/^https?:\/\//i.test(url)) {
          throw new Error(`文献入口 URL 必须以 http:// 或 https:// 开头：${url}`);
        }
        customPortals.push({
          id: raw.id?.trim() || `portal-${randomUUID().slice(0, 8)}`,
          name: name.slice(0, 80),
          url: url.slice(0, 600),
          note,
        });
      }
    }

    const next = {
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : cur.enabled,
      preferNonOa: input.preferNonOa !== undefined ? Boolean(input.preferNonOa) : cur.preferNonOa,
      contactEmail,
      downloadSubdir,
      encryptedElsevierApiKey: updateEnc(
        cur.encryptedElsevierApiKey,
        input.elsevierApiKey,
        input.clearElsevierApiKey,
      ),
      encryptedElsevierInstToken: updateEnc(
        cur.encryptedElsevierInstToken,
        input.elsevierInstToken,
        input.clearElsevierInstToken,
      ),
      encryptedSemanticScholarApiKey: updateEnc(
        cur.encryptedSemanticScholarApiKey,
        input.semanticScholarApiKey,
        input.clearSemanticScholarApiKey,
      ),
      encryptedOpenAlexApiKey: updateEnc(
        cur.encryptedOpenAlexApiKey,
        input.openAlexApiKey,
        input.clearOpenAlexApiKey,
      ),
      encryptedSpringerApiKey: updateEnc(
        cur.encryptedSpringerApiKey,
        input.springerApiKey,
        input.clearSpringerApiKey,
      ),
      encryptedSpringerOpenAccessApiKey: updateEnc(
        cur.encryptedSpringerOpenAccessApiKey,
        input.springerOpenAccessApiKey,
        input.clearSpringerOpenAccessApiKey,
      ),
      encryptedIeeeApiKey: updateEnc(
        cur.encryptedIeeeApiKey,
        input.ieeeApiKey,
        input.clearIeeeApiKey,
      ),
      customPortals,
    };

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run('literature_config', JSON.stringify(next), now);
    return this.getLiteratureConfig();
  }

  // ---- Official Connectors (Encrypted OAuth2 / Token Credentials) ----

  getConnectorRecord(connectorId: string): {
    connected: boolean;
    enabled: boolean;
    authMode?: 'oauth2' | 'local-cli' | 'token';
    accountLabel?: string;
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: string;
    oauthClientId?: string;
    oauthClientSecret?: string;
    oauthRedirectUri?: string;
    toolsCount?: number;
    lastVerifiedAt?: string;
    lastError?: string;
    updatedAt?: string;
  } | null {
    const all = this.getAppSetting<Record<string, Record<string, unknown>>>('connectors_state_v1') ?? {};
    const raw = all[connectorId];
    if (!raw || typeof raw !== 'object') return null;
    const dec = (v: unknown): string | undefined => {
      if (typeof v !== 'string' || !v) return undefined;
      try {
        return this.secrets.decrypt(v) ?? undefined;
      } catch {
        return undefined;
      }
    };
    return {
      connected: Boolean(raw.connected),
      enabled: Boolean(raw.enabled),
      authMode:
        raw.authMode === 'oauth2' || raw.authMode === 'local-cli' || raw.authMode === 'token'
          ? raw.authMode
          : undefined,
      accountLabel: typeof raw.accountLabel === 'string' ? raw.accountLabel : undefined,
      accessToken: dec(raw.encryptedAccessToken),
      refreshToken: dec(raw.encryptedRefreshToken),
      expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : undefined,
      oauthClientId: typeof raw.oauthClientId === 'string' ? raw.oauthClientId : undefined,
      oauthClientSecret: dec(raw.encryptedOAuthClientSecret),
      oauthRedirectUri: typeof raw.oauthRedirectUri === 'string' ? raw.oauthRedirectUri : undefined,
      toolsCount: typeof raw.toolsCount === 'number' ? raw.toolsCount : undefined,
      lastVerifiedAt: typeof raw.lastVerifiedAt === 'string' ? raw.lastVerifiedAt : undefined,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : undefined,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
    };
  }

  saveConnectorRecord(
    connectorId: string,
    patch: {
      connected?: boolean;
      enabled?: boolean;
      authMode?: 'oauth2' | 'local-cli' | 'token';
      accountLabel?: string | null;
      accessToken?: string | null;
      refreshToken?: string | null;
      expiresAt?: string | null;
      oauthClientId?: string | null;
      oauthClientSecret?: string | null;
      oauthRedirectUri?: string | null;
      toolsCount?: number | null;
      lastVerifiedAt?: string | null;
      lastError?: string | null;
    },
  ): void {
    const all = this.getAppSetting<Record<string, Record<string, unknown>>>('connectors_state_v1') ?? {};
    const prev = (all[connectorId] && typeof all[connectorId] === 'object' ? { ...all[connectorId] } : {}) as Record<
      string,
      unknown
    >;
    if (patch.connected !== undefined) prev.connected = patch.connected;
    if (patch.enabled !== undefined) prev.enabled = patch.enabled;
    if (patch.authMode !== undefined) prev.authMode = patch.authMode;
    if (patch.accountLabel !== undefined) {
      if (patch.accountLabel === null) delete prev.accountLabel;
      else prev.accountLabel = patch.accountLabel;
    }
    if (patch.accessToken !== undefined) {
      if (!patch.accessToken) delete prev.encryptedAccessToken;
      else prev.encryptedAccessToken = this.secrets.encrypt(patch.accessToken);
    }
    if (patch.refreshToken !== undefined) {
      if (!patch.refreshToken) delete prev.encryptedRefreshToken;
      else prev.encryptedRefreshToken = this.secrets.encrypt(patch.refreshToken);
    }
    if (patch.expiresAt !== undefined) {
      if (patch.expiresAt === null) delete prev.expiresAt;
      else prev.expiresAt = patch.expiresAt;
    }
    if (patch.oauthClientId !== undefined) {
      if (patch.oauthClientId === null) delete prev.oauthClientId;
      else prev.oauthClientId = patch.oauthClientId;
    }
    if (patch.oauthClientSecret !== undefined) {
      if (!patch.oauthClientSecret) delete prev.encryptedOAuthClientSecret;
      else prev.encryptedOAuthClientSecret = this.secrets.encrypt(patch.oauthClientSecret);
    }
    if (patch.oauthRedirectUri !== undefined) {
      if (patch.oauthRedirectUri === null) delete prev.oauthRedirectUri;
      else prev.oauthRedirectUri = patch.oauthRedirectUri;
    }
    if (patch.toolsCount !== undefined) {
      if (patch.toolsCount === null) delete prev.toolsCount;
      else prev.toolsCount = patch.toolsCount;
    }
    if (patch.lastVerifiedAt !== undefined) {
      if (patch.lastVerifiedAt === null) delete prev.lastVerifiedAt;
      else prev.lastVerifiedAt = patch.lastVerifiedAt;
    }
    if (patch.lastError !== undefined) {
      if (patch.lastError === null) delete prev.lastError;
      else prev.lastError = patch.lastError;
    }
    prev.updatedAt = new Date().toISOString();
    all[connectorId] = prev;
    this.setAppSetting('connectors_state_v1', all);
  }

  deleteConnectorRecord(connectorId: string): void {
    const all = this.getAppSetting<Record<string, Record<string, unknown>>>('connectors_state_v1') ?? {};
    if (connectorId in all) {
      delete all[connectorId];
      this.setAppSetting('connectors_state_v1', all);
    }
  }

  // ---- Workspaces ----

  listWorkspaces(): WorkspaceConfig[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM workspaces ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC, sort_order ASC, updated_at DESC',
      )
      .all() as Record<string, unknown>[];
    return rows.map(rowToWorkspace);
  }

  reorderWorkspaces(orderedIds: string[]): WorkspaceConfig[] {
    const existing = this.listWorkspaces();
    const existingIds = new Set(existing.map((w) => w.id));
    const seen = new Set<string>();
    const finalOrder: string[] = [];
    for (const id of orderedIds) {
      if (existingIds.has(id) && !seen.has(id)) {
        seen.add(id);
        finalOrder.push(id);
      }
    }
    for (const w of existing) {
      if (!seen.has(w.id)) finalOrder.push(w.id);
    }
    const stmt = this.db.prepare('UPDATE workspaces SET sort_order = ? WHERE id = ?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      finalOrder.forEach((id, idx) => stmt.run(idx, id));
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.listWorkspaces();
  }

  resetWorkspaceOrder(): WorkspaceConfig[] {
    this.db.prepare('UPDATE workspaces SET sort_order = NULL').run();
    return this.listWorkspaces();
  }

  getWorkspace(id: string): WorkspaceConfig | null {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToWorkspace(row) : null;
  }

  createWorkspace(input: {
    name: string;
    rootPath: string;
    extraRootPaths?: string[];
    storageMode?: StorageMode;
    vpsProfileId?: string;
  }): WorkspaceConfig {
    const id = randomUUID();
    const now = new Date().toISOString();
    const rootPath = validateAndPrepareWorkspaceRoot(input.rootPath);
    const extraRootPaths = normalizeExtraRootPaths(rootPath, input.extraRootPaths);
    const storageMode: StorageMode = input.storageMode ?? 'external';

    const minOrderRow = this.db
      .prepare('SELECT MIN(sort_order) AS min_order FROM workspaces WHERE sort_order IS NOT NULL')
      .get() as { min_order: number | null } | undefined;
    const nextOrder =
      minOrderRow && minOrderRow.min_order !== null && minOrderRow.min_order !== undefined
        ? Number(minOrderRow.min_order) - 1
        : null;

    this.db
      .prepare(
        `INSERT INTO workspaces (id, name, root_path, extra_root_paths_json, storage_mode, vps_profile_id, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        rootPath,
        extraRootPaths.length > 0 ? JSON.stringify(extraRootPaths) : null,
        storageMode,
        input.vpsProfileId ?? null,
        nextOrder,
        now,
        now,
      );

    const ws = this.getWorkspace(id)!;
    this.ensureWorkspaceMetaDir(ws);
    return ws;
  }

  updateWorkspace(
    id: string,
    patch: {
      name?: string;
      rootPath?: string;
      extraRootPaths?: string[];
      storageMode?: StorageMode;
      vpsProfileId?: string | null;
    },
  ): WorkspaceConfig | null {
    const existing = this.getWorkspace(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const trimmedName = patch.name?.trim();
    const nextName = trimmedName ? trimmedName.slice(0, 80) : existing.name;
    const trimmedRoot = patch.rootPath?.trim();
    const nextRootPath = trimmedRoot ? validateAndPrepareWorkspaceRoot(trimmedRoot) : existing.rootPath;
    const rawExtras = patch.extraRootPaths !== undefined ? patch.extraRootPaths : existing.extraRootPaths;
    const nextExtras = normalizeExtraRootPaths(nextRootPath, rawExtras);
    const nextMode = patch.storageMode ?? existing.storageMode;
    const nextVps = patch.vpsProfileId === undefined ? existing.vpsProfileId : patch.vpsProfileId ?? undefined;

    this.db
      .prepare(
        `UPDATE workspaces
         SET name = ?, root_path = ?, extra_root_paths_json = ?, storage_mode = ?, vps_profile_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextName,
        nextRootPath,
        nextExtras.length > 0 ? JSON.stringify(nextExtras) : null,
        nextMode,
        nextVps ?? null,
        now,
        id,
      );

    const updated = this.getWorkspace(id)!;
    if (
      nextMode !== existing.storageMode ||
      (nextMode === 'project-local' && nextRootPath !== existing.rootPath)
    ) {
      this.migrateWorkspaceDocs(existing, updated);
    }
    return updated;
  }

  getWorkspaceMetaDir(ws: WorkspaceConfig): string {
    if (ws.storageMode === 'project-local') {
      return path.join(ws.rootPath, '.myharness');
    }
    return path.join(this.dataDir, 'workspaces', ws.id);
  }

  ensureWorkspaceMetaDir(ws: WorkspaceConfig): string {
    const dir = this.getWorkspaceMetaDir(ws);
    fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
    const memoryPath = path.join(dir, 'memory.md');
    if (!fs.existsSync(memoryPath)) {
      fs.writeFileSync(
        memoryPath,
        `# Project Memory — ${ws.name}\n\n- 技术栈与关键约定：\n- 架构决策记录：\n`,
        'utf8',
      );
    }
    return dir;
  }

  private migrateWorkspaceDocs(oldWs: WorkspaceConfig, newWs: WorkspaceConfig): void {
    const oldDir = this.getWorkspaceMetaDir(oldWs);
    const newDir = this.ensureWorkspaceMetaDir(newWs);
    const oldMem = path.join(oldDir, 'memory.md');
    const newMem = path.join(newDir, 'memory.md');
    if (fs.existsSync(oldMem)) {
      fs.copyFileSync(oldMem, newMem);
    }

    const tasks = this.listTasks(newWs.id);
    for (const task of tasks) {
      const nextTaskDir = path.join(newDir, 'tasks', task.id);
      fs.mkdirSync(nextTaskDir, { recursive: true });
      const oldTaskDir = path.dirname(task.specPath);
      if (fs.existsSync(oldTaskDir) && path.resolve(oldTaskDir) !== path.resolve(nextTaskDir)) {
        for (const file of fs.readdirSync(oldTaskDir)) {
          const src = path.join(oldTaskDir, file);
          const dst = path.join(nextTaskDir, file);
          try {
            if (fs.statSync(src).isFile()) {
              fs.copyFileSync(src, dst);
            }
          } catch {
            // ignore individual copy errors
          }
        }
      }
      const nextSpec = path.join(nextTaskDir, 'spec.md');
      const nextHandoff = path.join(nextTaskDir, 'handoff.md');
      if (fs.existsSync(task.specPath) && !fs.existsSync(nextSpec)) fs.copyFileSync(task.specPath, nextSpec);
      if (fs.existsSync(task.handoffPath) && !fs.existsSync(nextHandoff)) fs.copyFileSync(task.handoffPath, nextHandoff);
      this.db
        .prepare('UPDATE tasks SET spec_path = ?, memory_path = ?, handoff_path = ? WHERE id = ?')
        .run(nextSpec, newMem, nextHandoff, task.id);
    }
  }

  getWorkspaceAttachmentsDir(workspaceId: string): string {
    const dir = path.join(this.dataDir, 'workspaces', workspaceId, 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  deleteWorkspace(workspaceId: string): void {
    this.db.prepare('DELETE FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE workspace_id = ?)').run(workspaceId);
    this.db.prepare('DELETE FROM runs WHERE workspace_id = ?').run(workspaceId);
    this.db.prepare('DELETE FROM artifacts WHERE workspace_id = ?').run(workspaceId);
    this.db.prepare('DELETE FROM compute_watches WHERE workspace_id = ?').run(workspaceId);
    this.db.prepare('DELETE FROM goal_sessions WHERE workspace_id = ?').run(workspaceId);
    this.db.prepare('DELETE FROM side_ask_notes WHERE workspace_id = ?').run(workspaceId);
    this.db.prepare('DELETE FROM tasks WHERE workspace_id = ?').run(workspaceId);
    this.db.prepare('DELETE FROM research_edges WHERE workspace_id = ?').run(workspaceId);
    this.db.prepare('DELETE FROM research_nodes WHERE workspace_id = ?').run(workspaceId);
    this.db.prepare('DELETE FROM research_stages WHERE workspace_id = ?').run(workspaceId);
    this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(workspaceId);
  }

  // ---- Research DAG ----

  setResearchEnabled(workspaceId: string, enabled: boolean): WorkspaceConfig | null {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) return null;
    this.db.prepare('UPDATE workspaces SET research_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, workspaceId);
    if (enabled && this.listResearchStages(workspaceId).length === 0) {
      DEFAULT_RESEARCH_STAGES.forEach((title, i) =>
        this.createResearchStage(workspaceId, title, i, RESEARCH_STAGE_PALETTE[i % RESEARCH_STAGE_PALETTE.length]),
      );
    }
    return this.getWorkspace(workspaceId);
  }

  listResearchStages(workspaceId: string): ResearchStage[] {
    const rows = this.db
      .prepare('SELECT * FROM research_stages WHERE workspace_id = ? ORDER BY order_index ASC, id ASC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map(rowToStage);
  }

  createResearchStage(workspaceId: string, title: string, orderIndex?: number, color?: string): ResearchStage {
    const id = randomUUID();
    const idx =
      orderIndex ??
      Number(
        (this.db
          .prepare('SELECT COALESCE(MAX(order_index), -1) + 1 AS n FROM research_stages WHERE workspace_id = ?')
          .get(workspaceId) as { n: number }).n,
      );
    this.db
      .prepare('INSERT INTO research_stages (id, workspace_id, title, order_index, color) VALUES (?, ?, ?, ?, ?)')
      .run(id, workspaceId, title.trim().slice(0, 40) || '未命名阶段', idx, color ?? null);
    return rowToStage(this.db.prepare('SELECT * FROM research_stages WHERE id = ?').get(id) as Record<string, unknown>);
  }

  updateResearchStage(id: string, patch: { title?: string; orderIndex?: number; color?: string | null }): ResearchStage | null {
    const row = this.db.prepare('SELECT * FROM research_stages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const cur = rowToStage(row);
    this.db
      .prepare('UPDATE research_stages SET title = ?, order_index = ?, color = ? WHERE id = ?')
      .run(
        patch.title?.trim().slice(0, 40) || cur.title,
        patch.orderIndex ?? cur.orderIndex,
        patch.color === undefined ? cur.color ?? null : patch.color,
        id,
      );
    return rowToStage(this.db.prepare('SELECT * FROM research_stages WHERE id = ?').get(id) as Record<string, unknown>);
  }

  /** Deleting a stage keeps its nodes (they just become stage-less). */
  deleteResearchStage(id: string): void {
    this.db.prepare('UPDATE research_nodes SET stage_id = NULL WHERE stage_id = ?').run(id);
    this.db.prepare('DELETE FROM research_stages WHERE id = ?').run(id);
  }

  reorderResearchStages(workspaceId: string, orderedIds: string[]): ResearchStage[] {
    const existing = this.listResearchStages(workspaceId);
    const byId = new Map(existing.map((s) => [s.id, s]));
    const finalOrder: string[] = [];
    const seen = new Set<string>();
    for (const id of orderedIds) {
      if (byId.has(id) && !seen.has(id)) {
        seen.add(id);
        finalOrder.push(id);
      }
    }
    for (const s of existing) {
      if (!seen.has(s.id)) finalOrder.push(s.id);
    }
    this.db.exec('BEGIN');
    try {
      const stmt = this.db.prepare('UPDATE research_stages SET order_index = ? WHERE id = ? AND workspace_id = ?');
      finalOrder.forEach((id, idx) => stmt.run(idx, id, workspaceId));
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.listResearchStages(workspaceId);
  }

  listResearchNodes(workspaceId: string): ResearchNode[] {
    const rows = this.db
      .prepare('SELECT * FROM research_nodes WHERE workspace_id = ? ORDER BY created_at ASC, id ASC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map(rowToResearchNode);
  }

  getResearchNode(id: string): ResearchNode | null {
    const row = this.db.prepare('SELECT * FROM research_nodes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToResearchNode(row) : null;
  }

  listResearchEdges(workspaceId: string): ResearchEdge[] {
    const rows = this.db
      .prepare('SELECT * FROM research_edges WHERE workspace_id = ? ORDER BY from_id ASC, to_id ASC')
      .all(workspaceId) as Array<{ workspace_id: string; from_id: string; to_id: string }>;
    return rows.map((r) => ({ workspaceId: r.workspace_id, fromId: r.from_id, toId: r.to_id }));
  }

  getResearchGraph(workspaceId: string): ResearchGraph {
    const ws = this.getWorkspace(workspaceId);
    const taskRows = this.db
      .prepare("SELECT id, node_id FROM tasks WHERE workspace_id = ? AND node_id IS NOT NULL AND status != 'trashed' ORDER BY created_at ASC, id ASC")
      .all(workspaceId) as Array<{ id: string; node_id: string }>;
    const nodeTasks: Record<string, string[]> = {};
    for (const r of taskRows) (nodeTasks[r.node_id] ??= []).push(r.id);
    return {
      workspaceId,
      enabled: Boolean(ws?.researchEnabled),
      stages: this.listResearchStages(workspaceId),
      nodes: this.listResearchNodes(workspaceId),
      edges: this.listResearchEdges(workspaceId),
      nodeTasks,
    };
  }

  createResearchNode(workspaceId: string, input: CreateResearchNodeInput): ResearchNode {
    if (!this.getWorkspace(workspaceId)) throw new Error(`Workspace not found: ${workspaceId}`);
    const title = input.title.trim().slice(0, 60);
    if (!title) throw new Error('节点标题不能为空');
    const summary = (input.summary ?? '').trim().slice(0, 80);
    const parentIds = Array.from(new Set(input.parentIds ?? []));
    for (const pid of parentIds) {
      const p = this.getResearchNode(pid);
      if (!p || p.workspaceId !== workspaceId) throw new Error(`父节点不存在或不属于当前项目: ${pid}`);
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO research_nodes (id, workspace_id, stage_id, title, summary, status, card_md, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, workspaceId, input.stageId ?? null, title, summary, input.status ?? 'exploring', input.cardMd ?? '', now, now);
      const ins = this.db.prepare('INSERT INTO research_edges (workspace_id, from_id, to_id) VALUES (?, ?, ?)');
      for (const pid of parentIds) ins.run(workspaceId, pid, id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getResearchNode(id)!;
  }

  updateResearchNode(id: string, patch: UpdateResearchNodeInput): ResearchNode | null {
    const cur = this.getResearchNode(id);
    if (!cur) return null;
    const next = {
      title: patch.title !== undefined ? patch.title.trim().slice(0, 60) || cur.title : cur.title,
      summary: patch.summary !== undefined ? patch.summary.trim().slice(0, 80) : cur.summary ?? '',
      stageId: patch.stageId === undefined ? cur.stageId ?? null : patch.stageId,
      status: patch.status ?? cur.status,
      cardMd: patch.cardMd ?? cur.cardMd,
      metrics: patch.metrics ?? cur.metrics,
      rejectReason: patch.rejectReason ?? cur.rejectReason,
      rejectEvidence: patch.rejectEvidence ?? cur.rejectEvidence,
      reconsiderWhen: patch.reconsiderWhen ?? cur.reconsiderWhen,
      tombstoneConfirmed: patch.tombstoneConfirmed ?? cur.tombstoneConfirmed,
    };
    if (!RESEARCH_STATUSES.includes(next.status)) throw new Error(`非法节点状态: ${next.status}`);
    // Reviving a rejected node clears its confirmation flag (tombstone text is kept for history).
    if (cur.status === 'rejected' && next.status !== 'rejected' && patch.tombstoneConfirmed === undefined) {
      next.tombstoneConfirmed = false;
    }
    this.db
      .prepare(
        `UPDATE research_nodes SET title = ?, summary = ?, stage_id = ?, status = ?, card_md = ?, metrics_json = ?,
           reject_reason = ?, reject_evidence = ?, reconsider_when = ?, tombstone_confirmed = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.title,
        next.summary,
        next.stageId,
        next.status,
        next.cardMd,
        JSON.stringify(sortObject(next.metrics)),
        next.rejectReason,
        next.rejectEvidence,
        next.reconsiderWhen,
        next.tombstoneConfirmed ? 1 : 0,
        new Date().toISOString(),
        id,
      );
    // Verified / rejected = conclusion reached -> auto-publish the card for descendants.
    if (next.status !== cur.status && (next.status === 'verified' || next.status === 'rejected')) {
      return this.publishResearchCard(id);
    }
    return this.getResearchNode(id);
  }

  /** Freeze the current working card as the version descendants see. No-op if unchanged. */
  publishResearchCard(id: string): ResearchNode | null {
    const cur = this.getResearchNode(id);
    if (!cur) return null;
    if (cur.publishedCardMd === cur.cardMd && cur.cardVersion > 0) return cur;
    this.db
      .prepare(
        'UPDATE research_nodes SET published_card_md = card_md, card_version = card_version + 1, updated_at = ? WHERE id = ?',
      )
      .run(new Date().toISOString(), id);
    return this.getResearchNode(id);
  }

  /** Nodes with children cannot be deleted — reject them instead so the branch history survives. */
  deleteResearchNode(id: string): void {
    const hasChildren = this.db.prepare('SELECT 1 FROM research_edges WHERE from_id = ? LIMIT 1').get(id);
    if (hasChildren) throw new Error('该节点还有子节点，不能删除；如方向已放弃，请改为「标记淘汰」。');
    this.db.prepare('DELETE FROM research_edges WHERE to_id = ?').run(id);
    this.db.prepare('UPDATE tasks SET node_id = NULL WHERE node_id = ?').run(id);
    this.db.prepare('DELETE FROM research_nodes WHERE id = ?').run(id);
  }

  addResearchEdge(fromId: string, toId: string): ResearchEdge {
    const from = this.getResearchNode(fromId);
    const to = this.getResearchNode(toId);
    if (!from || !to) throw new Error('节点不存在');
    if (from.workspaceId !== to.workspaceId) throw new Error('不能跨项目连接节点');
    const edges = this.listResearchEdges(from.workspaceId);
    if (edges.some((e) => e.fromId === fromId && e.toId === toId)) {
      return { workspaceId: from.workspaceId, fromId, toId };
    }
    if (wouldCreateCycle(edges, fromId, toId)) throw new Error('该连线会形成环，研究树必须是有向无环图。');
    this.db
      .prepare('INSERT INTO research_edges (workspace_id, from_id, to_id) VALUES (?, ?, ?)')
      .run(from.workspaceId, fromId, toId);
    return { workspaceId: from.workspaceId, fromId, toId };
  }

  removeResearchEdge(fromId: string, toId: string): void {
    this.db.prepare('DELETE FROM research_edges WHERE from_id = ? AND to_id = ?').run(fromId, toId);
  }

  /**
   * Transactionally applies an AI-generated (and user-reviewed) ResearchOrganizeProposal.
   * Never deletes existing nodes or wipes detailed cardMd content; guarantees DAG acyclicity.
   */
  applyResearchProposal(
    workspaceId: string,
    proposal: ResearchOrganizeProposal,
    options?: { applyStages?: boolean },
  ): ResearchGraph {
    if (!this.getWorkspace(workspaceId)) throw new Error(`Workspace not found: ${workspaceId}`);
    const applyStages = options?.applyStages !== false;
    const now = new Date().toISOString();

    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE workspaces SET research_enabled = 1 WHERE id = ?').run(workspaceId);

      const existingStages = this.listResearchStages(workspaceId);
      const existingStageById = new Map(existingStages.map((s) => [s.id, s]));
      const stageTitleToId = new Map<string, string>();
      for (const s of existingStages) {
        stageTitleToId.set(s.title.trim().toLowerCase(), s.id);
      }

      if (applyStages && Array.isArray(proposal.stages) && proposal.stages.length > 0) {
        const sortedStageProps = [...proposal.stages].sort((a, b) => a.orderIndex - b.orderIndex);
        let orderCursor = 0;
        for (const sp of sortedStageProps) {
          const cleanTitle = (sp.title ?? '').trim().slice(0, 40);
          if (sp.action === 'remove') {
            if (sp.id && existingStageById.has(sp.id)) {
              this.db.prepare('UPDATE research_nodes SET stage_id = NULL WHERE stage_id = ?').run(sp.id);
              this.db.prepare('DELETE FROM research_stages WHERE id = ? AND workspace_id = ?').run(sp.id, workspaceId);
              stageTitleToId.delete(existingStageById.get(sp.id)!.title.trim().toLowerCase());
            }
            continue;
          }
          if (!cleanTitle) continue;
          const color = sp.color || RESEARCH_STAGE_PALETTE[orderCursor % RESEARCH_STAGE_PALETTE.length];
          if ((sp.action === 'keep' || sp.action === 'rename') && sp.id && existingStageById.has(sp.id)) {
            const oldStage = existingStageById.get(sp.id)!;
            this.db
              .prepare('UPDATE research_stages SET title = ?, order_index = ?, color = COALESCE(color, ?) WHERE id = ? AND workspace_id = ?')
              .run(cleanTitle, orderCursor, color, sp.id, workspaceId);
            stageTitleToId.set(oldStage.title.trim().toLowerCase(), sp.id);
            stageTitleToId.set(cleanTitle.toLowerCase(), sp.id);
            orderCursor += 1;
          } else {
            const existingByName = stageTitleToId.get(cleanTitle.toLowerCase());
            if (existingByName) {
              this.db
                .prepare('UPDATE research_stages SET order_index = ? WHERE id = ? AND workspace_id = ?')
                .run(orderCursor, existingByName, workspaceId);
              orderCursor += 1;
            } else {
              const newId = randomUUID();
              this.db
                .prepare('INSERT INTO research_stages (id, workspace_id, title, order_index, color) VALUES (?, ?, ?, ?, ?)')
                .run(newId, workspaceId, cleanTitle, orderCursor, color);
              stageTitleToId.set(cleanTitle.toLowerCase(), newId);
              orderCursor += 1;
            }
          }
        }
      }

      // Refresh stage map after stage operations
      const finalStages = this.listResearchStages(workspaceId);
      const finalStageIdSet = new Set(finalStages.map((s) => s.id));
      for (const s of finalStages) {
        stageTitleToId.set(s.title.trim().toLowerCase(), s.id);
      }

      const existingNodes = this.listResearchNodes(workspaceId);
      const existingNodeById = new Map(existingNodes.map((n) => [n.id, n]));
      const refToId = new Map<string, string>();
      for (const n of existingNodes) refToId.set(n.id, n.id);

      const pendingEdges: Array<{ fromRef: string; toRef: string }> = [];

      for (const np of proposal.nodes ?? []) {
        const cleanTitle = (np.title ?? '').trim().slice(0, 60);
        if (!cleanTitle) continue;
        const cleanSummary = (np.summary ?? '').trim().slice(0, 80);
        const mappedStageId = np.stageTitle ? stageTitleToId.get(np.stageTitle.trim().toLowerCase()) ?? null : null;
        const validStatus: ResearchNodeStatus = RESEARCH_STATUSES.includes(np.status) ? np.status : 'exploring';

        if (np.action === 'update' && np.id && existingNodeById.has(np.id)) {
          const cur = existingNodeById.get(np.id)!;
          // Preserve rich existing cardMd; if original detailed title is being shortened and cardMd lacks it, preserve it gracefully.
          let nextCardMd = cur.cardMd;
          const incomingCard = (np.cardMd ?? '').trim();
          if (!nextCardMd.trim() && incomingCard) {
            nextCardMd = incomingCard;
          } else if (cur.title.length > cleanTitle.length + 4 && !nextCardMd.includes(cur.title)) {
            nextCardMd = nextCardMd.trim()
              ? `> 原详细名称：${cur.title}\n\n${nextCardMd.trim()}`
              : `原详细名称：${cur.title}${incomingCard ? `\n\n${incomingCard}` : ''}`;
          } else if (incomingCard && incomingCard.length > nextCardMd.length && proposal.mode === 'incremental') {
            nextCardMd = incomingCard;
          }
          const nextStageId =
            mappedStageId ?? (cur.stageId && finalStageIdSet.has(cur.stageId) ? cur.stageId : null);
          const mergedMetrics = np.metrics ? { ...cur.metrics, ...np.metrics } : cur.metrics;
          const nextRejectReason = np.rejectReason?.trim() || cur.rejectReason;
          const nextReconsiderWhen = np.reconsiderWhen?.trim() || cur.reconsiderWhen;
          const nextStatus = np.status && RESEARCH_STATUSES.includes(np.status) ? np.status : cur.status;

          this.db
            .prepare(
              `UPDATE research_nodes
               SET title = ?, summary = ?, stage_id = ?, status = ?, card_md = ?, metrics_json = ?,
                   reject_reason = ?, reconsider_when = ?, updated_at = ?
               WHERE id = ? AND workspace_id = ?`,
            )
            .run(
              cleanTitle,
              cleanSummary || cur.summary || '',
              nextStageId,
              nextStatus,
              nextCardMd,
              JSON.stringify(sortObject(mergedMetrics)),
              nextRejectReason,
              nextReconsiderWhen,
              now,
              cur.id,
              workspaceId,
            );
          refToId.set(np.refKey || cur.id, cur.id);
          refToId.set(cur.id, cur.id);
          for (const pRef of np.parentRefs ?? []) {
            pendingEdges.push({ fromRef: pRef, toRef: cur.id });
          }
        } else {
          const newId = randomUUID();
          const cardMd = (np.cardMd ?? '').trim();
          const autoPublish = validStatus === 'verified' || validStatus === 'rejected';
          const metricsObj = np.metrics ? sortObject(np.metrics) : {};
          this.db
            .prepare(
              `INSERT INTO research_nodes
                 (id, workspace_id, stage_id, title, summary, status, card_md, published_card_md, card_version,
                  metrics_json, reject_reason, reject_evidence, reconsider_when, tombstone_confirmed, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 0, ?, ?)`,
            )
            .run(
              newId,
              workspaceId,
              mappedStageId,
              cleanTitle,
              cleanSummary,
              validStatus,
              cardMd,
              autoPublish ? cardMd : '',
              autoPublish && cardMd ? 1 : 0,
              JSON.stringify(metricsObj),
              (np.rejectReason ?? '').trim(),
              (np.reconsiderWhen ?? '').trim(),
              now,
              now,
            );
          refToId.set(newId, newId);
          if (np.refKey) refToId.set(np.refKey, newId);
          for (const pRef of np.parentRefs ?? []) {
            pendingEdges.push({ fromRef: pRef, toRef: newId });
          }
        }
      }

      for (const e of proposal.edges ?? []) {
        pendingEdges.push(e);
      }

      const currentEdges = this.listResearchEdges(workspaceId);
      const edgeKeySet = new Set(currentEdges.map((e) => `${e.fromId}->${e.toId}`));
      const insEdge = this.db.prepare('INSERT INTO research_edges (workspace_id, from_id, to_id) VALUES (?, ?, ?)');
      for (const pe of pendingEdges) {
        const fromId = refToId.get(pe.fromRef);
        const toId = refToId.get(pe.toRef);
        if (!fromId || !toId || fromId === toId) continue;
        const key = `${fromId}->${toId}`;
        if (edgeKeySet.has(key)) continue;
        if (wouldCreateCycle(currentEdges, fromId, toId)) continue;
        insEdge.run(workspaceId, fromId, toId);
        edgeKeySet.add(key);
        currentEdges.push({ workspaceId, fromId, toId });
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getResearchGraph(workspaceId);
  }

  setTaskNode(taskId: string, nodeId: string | null): TaskState | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    if (nodeId) {
      const node = this.getResearchNode(nodeId);
      if (!node || node.workspaceId !== task.workspaceId) throw new Error('节点不存在或不属于该对话所在项目');
    }
    this.db
      .prepare('UPDATE tasks SET node_id = ?, updated_at = ? WHERE id = ?')
      .run(nodeId, new Date().toISOString(), taskId);
    return this.getTask(taskId);
  }

  getTaskContextHashes(taskId: string): Partial<Record<ProviderId, string>> {
    const row = this.db.prepare('SELECT provider_context_hashes FROM tasks WHERE id = ?').get(taskId) as
      | { provider_context_hashes: string }
      | undefined;
    try {
      return JSON.parse(row?.provider_context_hashes || '{}');
    } catch {
      return {};
    }
  }

  setTaskContextHash(taskId: string, provider: ProviderId, hash: string | null): void {
    const next = { ...this.getTaskContextHashes(taskId) } as Record<string, string>;
    if (hash) next[provider] = hash;
    else delete next[provider];
    this.db.prepare('UPDATE tasks SET provider_context_hashes = ? WHERE id = ?').run(JSON.stringify(next), taskId);
  }

  // ---- Tasks ----

  listTasks(workspaceId: string): TaskState[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE workspace_id = ? AND status != 'trashed'
         ORDER BY pinned DESC,
                  CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC,
                  sort_order ASC,
                  updated_at DESC`,
      )
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map(rowToTask);
  }

  listTrashedTasks(): import('@theteam/shared').TrashedTaskItem[] {
    const rows = this.db
      .prepare(
        `SELECT t.*,
                COALESCE(w.name, '未知项目') AS workspace_name,
                (SELECT COUNT(*) FROM runs r WHERE r.task_id = t.id) AS run_count
         FROM tasks t
         LEFT JOIN workspaces w ON w.id = t.workspace_id
         WHERE t.status = 'trashed'
         ORDER BY COALESCE(t.deleted_at, t.updated_at) DESC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      ...rowToTask(row),
      workspaceName: String(row.workspace_name ?? '未知项目'),
      runCount: Number(row.run_count ?? 0),
    }));
  }

  getTask(taskId: string): TaskState | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Record<string, unknown> | undefined;
    return row ? rowToTask(row) : null;
  }

  createTask(workspaceId: string, title: string, initialSpec?: string): TaskState {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) throw new Error(`Workspace not found: ${workspaceId}`);
    const baseDir = this.ensureWorkspaceMetaDir(ws);

    const id = randomUUID();
    const now = new Date().toISOString();
    const taskDir = path.join(baseDir, 'tasks', id);
    fs.mkdirSync(taskDir, { recursive: true });

    const specPath = path.join(taskDir, 'spec.md');
    const memoryPath = path.join(baseDir, 'memory.md');
    const handoffPath = path.join(taskDir, 'handoff.md');

    fs.writeFileSync(
      specPath,
      initialSpec?.trim()
        ? initialSpec
        : `# Task Spec: ${title}\n\n## 目标\n\n## 约束与边界\n\n## 验收标准\n`,
      'utf8',
    );
    fs.writeFileSync(
      handoffPath,
      `# Handoff — ${title}\n\n尚无交接记录。首次执行后将自动汇总进展与下一步。\n`,
      'utf8',
    );

    const minOrderRow = this.db
      .prepare(
        `SELECT MIN(sort_order) AS min_order FROM tasks
         WHERE workspace_id = ? AND status = 'active' AND pinned = 0 AND sort_order IS NOT NULL`,
      )
      .get(workspaceId) as { min_order: number | null } | undefined;
    const nextOrder =
      minOrderRow && minOrderRow.min_order !== null && minOrderRow.min_order !== undefined
        ? Number(minOrderRow.min_order) - 1
        : null;

    this.db
      .prepare(
        `INSERT INTO tasks (id, workspace_id, title, status, spec_path, memory_path, handoff_path, provider_sessions, pinned, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, 'active', ?, ?, ?, '{}', 0, ?, ?, ?)`,
      )
      .run(id, workspaceId, title, specPath, memoryPath, handoffPath, nextOrder, now, now);

    return this.getTask(id)!;
  }

  readTaskDocs(taskId: string): { spec: string; memory: string; handoff: string } {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    return {
      spec: safeReadFile(task.specPath),
      memory: safeReadFile(task.memoryPath),
      handoff: safeReadFile(task.handoffPath),
    };
  }

  getTaskImportedPaths(taskId: string): { recentPath: string; transcriptPath: string } {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const dir = path.dirname(task.specPath);
    return {
      recentPath: path.join(dir, 'imported-recent.md'),
      transcriptPath: path.join(dir, 'imported-transcript.md'),
    };
  }

  readTaskImportedDocs(taskId: string): {
    recentPath: string;
    transcriptPath: string;
    recent: string;
    transcript: string;
  } {
    const { recentPath, transcriptPath } = this.getTaskImportedPaths(taskId);
    return {
      recentPath,
      transcriptPath,
      recent: safeReadFile(recentPath),
      transcript: safeReadFile(transcriptPath),
    };
  }

  writeTaskDocs(taskId: string, docs: { spec?: string; memory?: string; handoff?: string }): void {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (docs.spec !== undefined) {
      fs.mkdirSync(path.dirname(task.specPath), { recursive: true });
      fs.writeFileSync(task.specPath, docs.spec, 'utf8');
    }
    if (docs.memory !== undefined) {
      fs.mkdirSync(path.dirname(task.memoryPath), { recursive: true });
      fs.writeFileSync(task.memoryPath, docs.memory, 'utf8');
    }
    if (docs.handoff !== undefined) {
      fs.mkdirSync(path.dirname(task.handoffPath), { recursive: true });
      fs.writeFileSync(task.handoffPath, docs.handoff, 'utf8');
    }
    this.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), taskId);
  }

  updateTaskProviderSession(taskId: string, provider: ProviderId, sessionId: string): void {
    const task = this.getTask(taskId);
    if (!task) return;
    const next = { ...task.providerSessions, [provider]: sessionId };
    this.db
      .prepare('UPDATE tasks SET provider_sessions = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(next), new Date().toISOString(), taskId);
  }

  renameTask(taskId: string, title: string): TaskState | null {
    const clean = title.trim().slice(0, 80);
    if (!clean) return this.getTask(taskId);
    this.db
      .prepare('UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?')
      .run(clean, new Date().toISOString(), taskId);
    return this.getTask(taskId);
  }

  setTaskStatus(taskId: string, status: 'active' | 'archived'): TaskState | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    this.db
      .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, new Date().toISOString(), taskId);
    return this.getTask(taskId);
  }

  setTaskPinned(taskId: string, pinned: boolean): TaskState | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    const pinnedInt = pinned ? 1 : 0;
    const minRow = this.db
      .prepare(
        `SELECT MIN(sort_order) AS min_order FROM tasks
         WHERE workspace_id = ? AND status = ? AND pinned = ? AND sort_order IS NOT NULL`,
      )
      .get(task.workspaceId, task.status, pinnedInt) as { min_order: number | null } | undefined;
    const nextOrder =
      minRow && minRow.min_order !== null && minRow.min_order !== undefined
        ? Number(minRow.min_order) - 1
        : null;
    this.db
      .prepare('UPDATE tasks SET pinned = ?, sort_order = ? WHERE id = ?')
      .run(pinnedInt, nextOrder, taskId);
    return this.getTask(taskId);
  }

  reorderTasks(workspaceId: string, orderedIds: string[]): TaskState[] {
    const existing = this.listTasks(workspaceId);
    const byId = new Map(existing.map((t) => [t.id, t]));
    const stmt = this.db.prepare('UPDATE tasks SET sort_order = ? WHERE id = ? AND workspace_id = ?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let idx = 0;
      for (const id of orderedIds) {
        if (byId.has(id)) {
          stmt.run(idx++, id, workspaceId);
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.listTasks(workspaceId);
  }

  resetTaskOrder(workspaceId: string): TaskState[] {
    this.db.prepare('UPDATE tasks SET sort_order = NULL WHERE workspace_id = ?').run(workspaceId);
    return this.listTasks(workspaceId);
  }

  moveTaskToWorkspace(taskId: string, targetWorkspaceId: string): TaskState | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    if (task.workspaceId === targetWorkspaceId) return task;
    const targetWs = this.getWorkspace(targetWorkspaceId);
    if (!targetWs) throw new Error(`Target workspace not found: ${targetWorkspaceId}`);

    const targetMetaDir = this.ensureWorkspaceMetaDir(targetWs);
    const newTaskDir = path.join(targetMetaDir, 'tasks', task.id);
    fs.mkdirSync(newTaskDir, { recursive: true });

    const oldTaskDir = path.dirname(task.specPath);
    if (fs.existsSync(oldTaskDir) && path.resolve(oldTaskDir) !== path.resolve(newTaskDir)) {
      for (const file of fs.readdirSync(oldTaskDir)) {
        const src = path.join(oldTaskDir, file);
        const dst = path.join(newTaskDir, file);
        try {
          if (fs.statSync(src).isFile()) {
            fs.copyFileSync(src, dst);
          }
        } catch {
          // ignore individual copy errors
        }
      }
    }

    const newSpecPath = path.join(newTaskDir, 'spec.md');
    const newMemoryPath = path.join(targetMetaDir, 'memory.md');
    const newHandoffPath = path.join(newTaskDir, 'handoff.md');
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE tasks
         SET workspace_id = ?, spec_path = ?, memory_path = ?, handoff_path = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(targetWorkspaceId, newSpecPath, newMemoryPath, newHandoffPath, now, taskId);
    // Research nodes are workspace-scoped: a moved conversation is cleanly unbound (no dangling refs).
    this.db
      .prepare("UPDATE tasks SET node_id = NULL, provider_context_hashes = '{}' WHERE id = ?")
      .run(taskId);
    this.db
      .prepare('UPDATE runs SET workspace_id = ? WHERE task_id = ?')
      .run(targetWorkspaceId, taskId);
    this.db
      .prepare('UPDATE compute_watches SET workspace_id = ? WHERE task_id = ?')
      .run(targetWorkspaceId, taskId);
    this.db
      .prepare('UPDATE goal_sessions SET workspace_id = ? WHERE task_id = ?')
      .run(targetWorkspaceId, taskId);
    this.db
      .prepare('UPDATE side_ask_notes SET workspace_id = ? WHERE task_id = ?')
      .run(targetWorkspaceId, taskId);

    return this.getTask(taskId);
  }

  /** Soft-delete: moves conversation to Recycle Bin while keeping all runs, sessions, and docs intact. */
  trashTask(taskId: string): TaskState | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE tasks SET status = 'trashed', deleted_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, taskId);
    return this.getTask(taskId);
  }

  /** Restore a soft-deleted conversation from Recycle Bin back to active status. */
  restoreTask(taskId: string): TaskState | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE tasks SET status = 'active', deleted_at = NULL, updated_at = ? WHERE id = ?")
      .run(now, taskId);
    return this.getTask(taskId);
  }

  /** Soft-delete alias so default deletion always goes to Recycle Bin. */
  deleteTask(taskId: string): void {
    this.trashTask(taskId);
  }

  /** Hard-delete: permanently removes DB rows and local task docs folder (only called after explicit confirmation). */
  permanentlyDeleteTask(taskId: string): void {
    const task = this.getTask(taskId);
    this.db.prepare('DELETE FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE task_id = ?)').run(taskId);
    this.db.prepare('DELETE FROM runs WHERE task_id = ?').run(taskId);
    this.db.prepare('DELETE FROM compute_watches WHERE task_id = ?').run(taskId);
    this.db.prepare('DELETE FROM goal_sessions WHERE task_id = ?').run(taskId);
    this.db.prepare('DELETE FROM side_ask_notes WHERE task_id = ?').run(taskId);
    this.db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
    if (task?.specPath) {
      try {
        const taskDir = path.resolve(path.dirname(task.specPath));
        const expectedRoot = path.resolve(path.join(this.dataDir, 'workspaces'));
        if (taskDir.startsWith(expectedRoot + path.sep) && path.basename(taskDir) === taskId) {
          fs.rmSync(taskDir, { recursive: true, force: true });
        }
      } catch {
        // ignore disk cleanup errors
      }
    }
  }

  emptyTrash(): number {
    const trashed = this.listTrashedTasks();
    for (const t of trashed) {
      this.permanentlyDeleteTask(t.id);
    }
    return trashed.length;
  }

  // ---- MCP Servers & Skill Prefs ----

  listMcpServers(): import('@theteam/shared').McpServerConfig[] {
    const rows = this.db
      .prepare('SELECT payload_json, enabled FROM mcp_servers ORDER BY name ASC')
      .all() as Array<{ payload_json: string; enabled: number }>;
    const out: import('@theteam/shared').McpServerConfig[] = [];
    for (const r of rows) {
      try {
        const cfg = JSON.parse(r.payload_json) as import('@theteam/shared').McpServerConfig;
        out.push({ ...cfg, enabled: Boolean(r.enabled) });
      } catch {
        // ignore malformed row
      }
    }
    return out;
  }

  saveMcpServer(input: Partial<import('@theteam/shared').McpServerConfig> & { name: string }): import('@theteam/shared').McpServerConfig {
    const id = input.id?.trim() || randomUUID();
    const cfg: import('@theteam/shared').McpServerConfig = {
      id,
      name: input.name.trim(),
      transport: input.transport === 'http' ? 'http' : 'stdio',
      command: input.command?.trim() || undefined,
      args: Array.isArray(input.args) ? input.args.map(String) : undefined,
      cwd: input.cwd?.trim() || undefined,
      env: input.env && typeof input.env === 'object' ? input.env : undefined,
      url: input.url?.trim() || undefined,
      enabled: input.enabled ?? true,
      description: input.description?.trim() || undefined,
      source: input.source ?? 'myharness',
    };
    this.db
      .prepare(
        `INSERT INTO mcp_servers (id, name, transport, payload_json, enabled, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           transport = excluded.transport,
           payload_json = excluded.payload_json,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run(id, cfg.name, cfg.transport, JSON.stringify(cfg), cfg.enabled ? 1 : 0, new Date().toISOString());
    return cfg;
  }

  deleteMcpServer(id: string): void {
    this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
  }

  getSkillPrefs(): Map<string, boolean> {
    const rows = this.db
      .prepare('SELECT skill_id, enabled FROM skill_prefs')
      .all() as Array<{ skill_id: string; enabled: number }>;
    return new Map(rows.map((r) => [r.skill_id, Boolean(r.enabled)]));
  }

  setSkillEnabled(skillId: string, enabled: boolean): void {
    this.db
      .prepare(
        `INSERT INTO skill_prefs (skill_id, enabled, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(skill_id) DO UPDATE SET
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run(skillId, enabled ? 1 : 0, new Date().toISOString());
  }

  // ---- Generic App Settings ----

  getAppSetting<T = unknown>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row?.value_json) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setAppSetting(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  // ---- User Profile (shared across all 3 AI models & desktop UI) ----

  getUserProfile(): import('@theteam/shared').UserProfile {
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get('user_profile') as { value_json: string } | undefined;
    if (!row) {
      return { displayName: '', avatarPreset: 'prism-blue' };
    }
    try {
      const parsed = JSON.parse(row.value_json) as Partial<import('@theteam/shared').UserProfile>;
      return {
        displayName: typeof parsed.displayName === 'string' ? parsed.displayName : '',
        preferredTitle: typeof parsed.preferredTitle === 'string' ? parsed.preferredTitle : undefined,
        bio: typeof parsed.bio === 'string' ? parsed.bio : undefined,
        avatarPreset: typeof parsed.avatarPreset === 'string' ? parsed.avatarPreset : 'prism-blue',
        avatarEmoji: typeof parsed.avatarEmoji === 'string' ? parsed.avatarEmoji : undefined,
        avatarDataUrl: typeof parsed.avatarDataUrl === 'string' ? parsed.avatarDataUrl : undefined,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
      };
    } catch {
      return { displayName: '', avatarPreset: 'prism-blue' };
    }
  }

  saveUserProfile(
    patch: Partial<import('@theteam/shared').UserProfile>,
  ): import('@theteam/shared').UserProfile {
    const cur = this.getUserProfile();
    const avatarRaw =
      patch.avatarDataUrl !== undefined ? patch.avatarDataUrl : cur.avatarDataUrl;
    if (avatarRaw && avatarRaw.length > 512 * 1024) {
      throw new Error('头像图片过大，请选择较小的图片（压缩后需小于 512KB）');
    }
    const next: import('@theteam/shared').UserProfile = {
      displayName: (patch.displayName !== undefined ? patch.displayName : cur.displayName).trim().slice(0, 48),
      preferredTitle:
        (patch.preferredTitle !== undefined ? patch.preferredTitle : cur.preferredTitle)?.trim().slice(0, 48) ||
        undefined,
      bio: (patch.bio !== undefined ? patch.bio : cur.bio)?.trim().slice(0, 1200) || undefined,
      avatarPreset: (patch.avatarPreset !== undefined ? patch.avatarPreset : cur.avatarPreset)?.trim() || 'prism-blue',
      avatarEmoji:
        (patch.avatarEmoji !== undefined ? patch.avatarEmoji : cur.avatarEmoji)?.trim().slice(0, 8) || undefined,
      avatarDataUrl: avatarRaw ? avatarRaw.trim() : undefined,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run('user_profile', JSON.stringify(next), next.updatedAt!);
    return next;
  }

  // ---- Remote / Mobile Multi-Device Gateway State ----

  private writeRemoteAccessState(state: {
    enabled: boolean;
    port: number;
    customPublicUrl?: string;
    relayProfileId?: string;
    relayRemotePort: number;
    secretKey: string;
    sessions: import('@theteam/shared').RemoteDeviceSession[];
  }): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run('remote_access_state', JSON.stringify(state), new Date().toISOString());
  }

  getRemoteAccessState(): {
    enabled: boolean;
    port: number;
    customPublicUrl?: string;
    relayProfileId?: string;
    relayRemotePort: number;
    secretKey: string;
    sessions: import('@theteam/shared').RemoteDeviceSession[];
  } {
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get('remote_access_state') as { value_json: string } | undefined;
    const cutoffMs = Date.now() - 30 * 24 * 3600 * 1000;
    if (row) {
      try {
        const parsed = JSON.parse(row.value_json) as Partial<{
          enabled: boolean;
          port: number;
          customPublicUrl?: string;
          relayProfileId?: string;
          relayRemotePort?: number;
          secretKey: string;
          sessions: import('@theteam/shared').RemoteDeviceSession[];
        }>;
        const secretKey =
          typeof parsed.secretKey === 'string' && parsed.secretKey.length >= 32
            ? parsed.secretKey
            : randomBytes(32).toString('hex');
        const portNum = Number(parsed.port);
        const port =
          Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535 && portNum !== 47821
            ? portNum
            : 47822;
        const relayPortNum = Number(parsed.relayRemotePort);
        const relayRemotePort =
          Number.isInteger(relayPortNum) && relayPortNum >= 1024 && relayPortNum <= 65535
            ? relayPortNum
            : 47822;
        const sessions = Array.isArray(parsed.sessions)
          ? parsed.sessions
              .filter(
                (s) =>
                  s &&
                  typeof s.id === 'string' &&
                  Date.parse(s.lastSeenAt || s.createdAt || '') >= cutoffMs,
              )
              .slice(0, 20)
          : [];
        return {
          enabled: Boolean(parsed.enabled),
          port,
          customPublicUrl:
            typeof parsed.customPublicUrl === 'string' && parsed.customPublicUrl.trim()
              ? parsed.customPublicUrl.trim().replace(/\/+$/, '')
              : undefined,
          relayProfileId:
            typeof parsed.relayProfileId === 'string' && parsed.relayProfileId.trim()
              ? parsed.relayProfileId.trim()
              : undefined,
          relayRemotePort,
          secretKey,
          sessions,
        };
      } catch {
        // fall through to fresh defaults
      }
    }
    const fresh = {
      enabled: false,
      port: 47822,
      customPublicUrl: undefined,
      relayProfileId: undefined,
      relayRemotePort: 47822,
      secretKey: randomBytes(32).toString('hex'),
      sessions: [] as import('@theteam/shared').RemoteDeviceSession[],
    };
    this.writeRemoteAccessState(fresh);
    return fresh;
  }

  saveRemoteAccessConfig(
    patch: Partial<import('@theteam/shared').RemoteAccessConfig>,
  ): ReturnType<HarnessStore['getRemoteAccessState']> {
    const cur = this.getRemoteAccessState();
    let nextPort = cur.port;
    if (patch.port !== undefined) {
      const n = Number(patch.port);
      if (!Number.isInteger(n) || n < 1024 || n > 65535) {
        throw new Error('远程访问端口必须在 1024 ~ 65535 之间');
      }
      if (n === 47821) {
        throw new Error('端口 47821 为本机桌面端专用，请使用其他端口（例如默认 47822）');
      }
      nextPort = n;
    }
    let nextRelayPort = cur.relayRemotePort;
    if (patch.relayRemotePort !== undefined) {
      const n = Number(patch.relayRemotePort);
      if (!Number.isInteger(n) || n < 1024 || n > 65535) {
        throw new Error('跳板远端端口必须在 1024 ~ 65535 之间');
      }
      nextRelayPort = n;
    }
    let nextPublicUrl = cur.customPublicUrl;
    if (patch.customPublicUrl !== undefined) {
      const cleaned = patch.customPublicUrl.trim().replace(/\/+$/, '');
      if (!cleaned) {
        nextPublicUrl = undefined;
      } else if (!/^https?:\/\/[^\s]+$/i.test(cleaned)) {
        throw new Error('自定义公网地址需以 http:// 或 https:// 开头');
      } else {
        nextPublicUrl = cleaned;
      }
    }
    let nextRelayProfileId = cur.relayProfileId;
    if (patch.relayProfileId !== undefined) {
      const cleaned = String(patch.relayProfileId ?? '').trim();
      nextRelayProfileId = cleaned || undefined;
    }
    const next = {
      ...cur,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
      port: nextPort,
      customPublicUrl: nextPublicUrl,
      relayProfileId: nextRelayProfileId,
      relayRemotePort: nextRelayPort,
    };
    this.writeRemoteAccessState(next);
    return next;
  }

  rotateRemoteAccessSecret(): ReturnType<HarnessStore['getRemoteAccessState']> {
    const cur = this.getRemoteAccessState();
    const next = {
      ...cur,
      secretKey: randomBytes(32).toString('hex'),
      sessions: [],
    };
    this.writeRemoteAccessState(next);
    return next;
  }

  addRemoteSession(
    session: import('@theteam/shared').RemoteDeviceSession,
  ): ReturnType<HarnessStore['getRemoteAccessState']> {
    const cur = this.getRemoteAccessState();
    const nextSessions = [
      session,
      ...cur.sessions.filter((s) => s.id !== session.id),
    ].slice(0, 20);
    const next = { ...cur, sessions: nextSessions };
    this.writeRemoteAccessState(next);
    return next;
  }

  touchRemoteSession(sessionId: string): void {
    const cur = this.getRemoteAccessState();
    const idx = cur.sessions.findIndex((s) => s.id === sessionId);
    if (idx === -1) return;
    const target = cur.sessions[idx];
    // Avoid excessive disk writes: touch at most once every 5 minutes
    if (Date.now() - Date.parse(target.lastSeenAt || target.createdAt) < 5 * 60 * 1000) return;
    const nextSessions = cur.sessions.map((s) =>
      s.id === sessionId ? { ...s, lastSeenAt: new Date().toISOString() } : s,
    );
    this.writeRemoteAccessState({ ...cur, sessions: nextSessions });
  }

  deleteRemoteSession(sessionId: string): boolean {
    const cur = this.getRemoteAccessState();
    const nextSessions = cur.sessions.filter((s) => s.id !== sessionId);
    if (nextSessions.length === cur.sessions.length) return false;
    this.writeRemoteAccessState({ ...cur, sessions: nextSessions });
    return true;
  }

  // ---- Runs & Events ----

  createRunRecord(rec: RunRecord): void {
    this.db
      .prepare(
        `INSERT INTO runs (id, workspace_id, task_id, provider, model, effort, permission, session_strategy, session_id, user_message, attachments_json, final_text, status, error_message, input_tokens, output_tokens, cached_tokens, context_tokens, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.workspaceId,
        rec.taskId,
        rec.provider,
        rec.model ?? null,
        rec.effort ?? null,
        rec.permission,
        rec.sessionStrategy,
        rec.sessionId ?? null,
        rec.userMessage,
        rec.attachments && rec.attachments.length > 0 ? JSON.stringify(rec.attachments) : null,
        rec.finalText,
        rec.status,
        rec.errorMessage ?? null,
        rec.inputTokens ?? null,
        rec.outputTokens ?? null,
        rec.cachedTokens ?? null,
        rec.contextTokens ?? null,
        rec.startedAt,
        rec.finishedAt ?? null,
      );
  }

  finishRunRecord(
    runId: string,
    patch: {
      status: RunRecord['status'];
      finalText: string;
      sessionId?: string;
      errorMessage?: string;
      inputTokens?: number;
      outputTokens?: number;
      cachedTokens?: number;
      contextTokens?: number;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE runs
         SET status = ?, final_text = ?, session_id = COALESCE(?, session_id),
             error_message = ?, input_tokens = COALESCE(?, input_tokens),
             output_tokens = COALESCE(?, output_tokens),
             cached_tokens = COALESCE(?, cached_tokens),
             context_tokens = COALESCE(?, context_tokens),
             finished_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.finalText,
        patch.sessionId ?? null,
        patch.errorMessage ?? null,
        patch.inputTokens ?? null,
        patch.outputTokens ?? null,
        patch.cachedTokens ?? null,
        patch.contextTokens ?? null,
        new Date().toISOString(),
        runId,
      );
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Record<string, unknown> | undefined;
    return row ? rowToRun(row) : null;
  }

  setRunStatus(runId: string, status: RunRecord['status']): void {
    this.db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, runId);
  }

  /** Marks any leftover `running` or `queued` rows from a crashed/restarted daemon instance as `aborted`. */
  markStaleRunningRunsAborted(): number {
    const res = this.db
      .prepare("UPDATE runs SET status = ?, finished_at = ? WHERE status IN ('running', 'queued')")
      .run('aborted', new Date().toISOString());
    return Number(res.changes ?? 0);
  }

  listRuns(taskId: string): RunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY started_at ASC, rowid ASC')
      .all(taskId) as Record<string, unknown>[];
    return rows.map(rowToRun);
  }

  listRunsPaginated(
    taskId: string,
    options: { limit: number; beforeSeq?: number },
  ): { runs: RunRecord[]; totalCount: number; hasMore: boolean; oldestSeq?: number } {
    const limit = Math.min(100, Math.max(1, options.limit));
    const countRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM runs WHERE task_id = ?')
      .get(taskId) as { cnt: number };
    const totalCount = Number(countRow?.cnt ?? 0);

    const rows =
      options.beforeSeq !== undefined
        ? (this.db
            .prepare(
              `SELECT rowid AS _seq, * FROM runs
               WHERE task_id = ? AND rowid < ?
               ORDER BY rowid DESC
               LIMIT ?`,
            )
            .all(taskId, options.beforeSeq, limit + 1) as Array<Record<string, unknown> & { _seq: number }>)
        : (this.db
            .prepare(
              `SELECT rowid AS _seq, * FROM runs
               WHERE task_id = ?
               ORDER BY rowid DESC
               LIMIT ?`,
            )
            .all(taskId, limit + 1) as Array<Record<string, unknown> & { _seq: number }>);

    const hasMore = rows.length > limit;
    const pageDesc = hasMore ? rows.slice(0, limit) : rows;
    const pageAsc = pageDesc.reverse();
    const oldestSeq = pageAsc.length > 0 ? Number(pageAsc[0]._seq) : undefined;

    return {
      runs: pageAsc.map(rowToRun),
      totalCount,
      hasMore,
      oldestSeq,
    };
  }

  listRecentCompletedRuns(
    taskId: string,
    limit: number,
  ): { runs: RunRecord[]; totalCompletedCount: number } {
    const safeLimit = Math.min(100, Math.max(1, limit));
    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM runs
         WHERE task_id = ? AND status = 'completed'
           AND (trim(user_message) != '' OR trim(final_text) != '')`,
      )
      .get(taskId) as { cnt: number };
    const totalCompletedCount = Number(countRow?.cnt ?? 0);
    if (totalCompletedCount === 0) {
      return { runs: [], totalCompletedCount: 0 };
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM runs
         WHERE task_id = ? AND status = 'completed'
           AND (trim(user_message) != '' OR trim(final_text) != '')
         ORDER BY rowid DESC
         LIMIT ?`,
      )
      .all(taskId, safeLimit) as Record<string, unknown>[];
    return {
      runs: rows.reverse().map(rowToRun),
      totalCompletedCount,
    };
  }

  /**
   * Lists recent completed runs across all non-trashed tasks in a workspace
   * for incremental local SQLite FTS5 cross-session memory indexing.
   */
  listWorkspaceCompletedRunsForIndex(
    workspaceId: string,
    limit = 250,
  ): Array<{
    runId: string;
    taskId: string;
    taskTitle: string;
    provider: ProviderId;
    model?: string;
    userMessage: string;
    finalText: string;
    startedAt: string;
    finishedAt?: string;
  }> {
    const safeLimit = Math.min(500, Math.max(1, limit));
    const rows = this.db
      .prepare(
        `SELECT r.id AS run_id, r.task_id, t.title AS task_title, r.provider, r.model,
                r.user_message, r.final_text, r.started_at, r.finished_at
         FROM runs r
         JOIN tasks t ON t.id = r.task_id
         WHERE r.workspace_id = ?
           AND r.status = 'completed'
           AND t.status != 'trashed'
           AND (trim(r.user_message) != '' OR trim(r.final_text) != '')
         ORDER BY r.rowid DESC
         LIMIT ?`,
      )
      .all(workspaceId, safeLimit) as Array<{
      run_id: string;
      task_id: string;
      task_title: string;
      provider: ProviderId;
      model: string | null;
      user_message: string;
      final_text: string;
      started_at: string;
      finished_at: string | null;
    }>;

    return rows.map((r) => ({
      runId: r.run_id,
      taskId: r.task_id,
      taskTitle: r.task_title || '未命名会话',
      provider: r.provider,
      model: r.model ?? undefined,
      userMessage: r.user_message ?? '',
      finalText: r.final_text ?? '',
      startedAt: r.started_at,
      finishedAt: r.finished_at ?? undefined,
    }));
  }

  appendRunEvent(event: NormalizedEvent): void {
    this.db
      .prepare('INSERT INTO run_events (run_id, event_type, payload_json, ts) VALUES (?, ?, ?, ?)')
      .run(event.runId, event.type, JSON.stringify(event), event.ts);
  }

  listRunEvents(runId: string): NormalizedEvent[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM run_events WHERE run_id = ? ORDER BY id ASC')
      .all(runId) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as NormalizedEvent);
  }

  listRunEventsBatch(runIds: string[]): Record<string, NormalizedEvent[]> {
    const out: Record<string, NormalizedEvent[]> = {};
    const unique = Array.from(new Set(runIds.map((id) => id.trim()).filter(Boolean))).slice(0, 32);
    for (const id of unique) out[id] = [];
    if (unique.length === 0) return out;
    const placeholders = unique.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT run_id, payload_json FROM run_events WHERE run_id IN (${placeholders}) ORDER BY id ASC`)
      .all(...unique) as Array<{ run_id: string; payload_json: string }>;
    for (const row of rows) {
      const bucket = out[row.run_id];
      if (bucket) {
        bucket.push(JSON.parse(row.payload_json) as NormalizedEvent);
      }
    }
    return out;
  }

  private syncRecentTranscriptFromRuns(taskId: string, runs: RunRecord[], headerLabel: string): void {
    const completed = runs.filter((r) => r.status === 'completed' && (r.userMessage.trim() || r.finalText.trim()));
    const { recentPath } = this.getTaskImportedPaths(taskId);
    if (completed.length === 0) return;

    const stripHandoff = (text: string): string =>
      text
        .replace(/<!--\s*MYHARNESS_HANDOFF_START\s*-->[\s\S]*?<!--\s*MYHARNESS_HANDOFF_END\s*-->/g, '')
        .trim();
    const clip = (text: string, maxChars: number): string => {
      const t = text.trim();
      if (t.length <= maxChars) return t;
      return `${t.slice(0, maxChars).trimEnd()}\n…（已精简，完整内容保留在历史记录中）`;
    };

    const MAX_TOTAL_CHARS = 24_000;
    const candidates = completed.slice(-8);
    const baseIdx = Math.max(1, completed.length - candidates.length + 1);
    const picked: string[] = [];
    let usedChars = 0;

    // Walk newest -> oldest so the latest turns always survive within the strict 24k char budget
    for (let i = candidates.length - 1; i >= 0; i--) {
      const r = candidates[i];
      const rankFromEnd = candidates.length - 1 - i;
      const idx = baseIdx + i;
      const maxUser = rankFromEnd < 2 ? 1600 : 900;
      const maxAssistant = rankFromEnd < 2 ? 4800 : 2400;
      const userTxt = clip(r.userMessage, maxUser);
      const replyTxt = clip(stripHandoff(r.finalText), maxAssistant);
      const block = [
        `## Turn ${idx} (${r.provider})`,
        '',
        `### User`,
        userTxt,
        '',
        `### Assistant`,
        replyTxt,
        '',
      ].join('\n');
      if (picked.length > 0 && usedChars + block.length > MAX_TOTAL_CHARS) {
        break;
      }
      picked.push(block);
      usedChars += block.length + 8;
    }

    picked.reverse();
    const md = `# ${headerLabel}（最近 ${picked.length} 轮）\n\n${picked.join('\n---\n\n')}`;
    fs.mkdirSync(path.dirname(recentPath), { recursive: true });
    fs.writeFileSync(recentPath, md, 'utf8');
  }

  /** Returns chronological run IDs starting at `runId` (inclusive) through the end of `taskId`. */
  listRewindRunIds(taskId: string, runId: string): string[] {
    const target = this.db
      .prepare('SELECT rowid AS _seq FROM runs WHERE id = ? AND task_id = ?')
      .get(runId, taskId) as { _seq: number } | undefined;
    if (!target) return [];
    const rows = this.db
      .prepare('SELECT id FROM runs WHERE task_id = ? AND rowid >= ? ORDER BY rowid ASC')
      .all(taskId, target._seq) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /**
   * Rewinds a conversation starting from `runId` (inclusive), deleting `runId` and all subsequent runs
   * (Claude Desktop-style Edit & Rewind). Clears providerSessions so resumed CLIs never hallucinate
   * retracted turns, and snapshots the remaining recent history into `imported-recent.md`.
   */
  rewindTaskFromRun(
    taskId: string,
    runId: string,
  ): { deletedRunIds: string[]; remainingCount: number } {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    const target = this.db
      .prepare('SELECT rowid AS _seq FROM runs WHERE id = ? AND task_id = ?')
      .get(runId, taskId) as { _seq: number } | undefined;
    if (!target) throw new Error(`Run not found in task: ${runId}`);

    const toDelete = this.db
      .prepare('SELECT id FROM runs WHERE task_id = ? AND rowid >= ? ORDER BY rowid ASC')
      .all(taskId, target._seq) as Array<{ id: string }>;
    const deletedRunIds = toDelete.map((r) => r.id);

    for (const delId of deletedRunIds) {
      this.db.prepare('DELETE FROM run_events WHERE run_id = ?').run(delId);
      this.db.prepare('DELETE FROM artifacts WHERE run_id = ?').run(delId);
    }
    this.db.prepare('DELETE FROM runs WHERE task_id = ? AND rowid >= ?').run(taskId, target._seq);

    // Clear provider CLI session pointers so models re-sync cleanly from the rewound history
    this.db
      .prepare(
        "UPDATE tasks SET provider_sessions = '{}', provider_context_hashes = '{}', updated_at = ? WHERE id = ?",
      )
      .run(new Date().toISOString(), taskId);

    const remaining = this.listRuns(taskId);
    this.syncRecentTranscriptFromRuns(taskId, remaining, `撤回后保留的上下文记录`);

    return { deletedRunIds, remainingCount: remaining.length };
  }

  /** Removes a single run record (e.g. cleaning up an aborted/empty bubble) without touching later turns. */
  deleteSingleRun(taskId: string, runId: string): boolean {
    const target = this.db
      .prepare('SELECT id FROM runs WHERE id = ? AND task_id = ?')
      .get(runId, taskId);
    if (!target) return false;
    this.db.prepare('DELETE FROM run_events WHERE run_id = ?').run(runId);
    this.db.prepare('DELETE FROM artifacts WHERE run_id = ?').run(runId);
    this.db.prepare('DELETE FROM runs WHERE id = ? AND task_id = ?').run(runId, taskId);
    return true;
  }

  /**
   * Creates an independent branched conversation from `upToRunId` (Claude Desktop-style "Branch from here"):
   * - Copies all runs up to (and optionally including) `upToRunId` into a new task in the same workspace.
   * - Copies task docs (`spec.md`, `handoff.md`, `handoff-log.md`, `imported-transcript.md`) and freezes
   *   the branched conversation's recent turns into `imported-recent.md` so all 3 models seamlessly inherit
   *   context up to the exact branch point.
   */
  branchTaskFromRun(
    taskId: string,
    upToRunId: string,
    options?: { includeTargetRun?: boolean; title?: string },
  ): { task: TaskState; copiedTurns: number } {
    const sourceTask = this.getTask(taskId);
    if (!sourceTask) throw new Error(`Task not found: ${taskId}`);

    const target = this.db
      .prepare('SELECT rowid AS _seq FROM runs WHERE id = ? AND task_id = ?')
      .get(upToRunId, taskId) as { _seq: number } | undefined;
    if (!target) throw new Error(`Run not found in task: ${upToRunId}`);

    const includeTarget = options?.includeTargetRun !== false;
    const op = includeTarget ? '<=' : '<';
    const rows = this.db
      .prepare(`SELECT * FROM runs WHERE task_id = ? AND rowid ${op} ? ORDER BY rowid ASC`)
      .all(taskId, target._seq) as Record<string, unknown>[];
    const sourceRuns = rows.map(rowToRun);

    const baseTitle = sourceTask.title.replace(/\s*·\s*分支(?:\s*\d+)?$/, '').trim();
    const branchTitle = (options?.title?.trim() || `${baseTitle} · 分支`).slice(0, 64);
    const newTask = this.createTask(sourceTask.workspaceId, branchTitle);
    if (sourceTask.nodeId) {
      this.setTaskNode(newTask.id, sourceTask.nodeId);
    }

    // Copy task-local documents (spec, handoff, logs) into the new branch directory
    const oldDir = path.dirname(sourceTask.specPath);
    const newDir = path.dirname(newTask.specPath);
    fs.mkdirSync(newDir, { recursive: true });
    for (const file of ['spec.md', 'handoff.md', 'handoff-log.md', 'imported-transcript.md']) {
      const src = path.join(oldDir, file);
      const dst = path.join(newDir, file);
      if (fs.existsSync(src)) {
        try {
          fs.copyFileSync(src, dst);
        } catch {
          // ignore
        }
      }
    }

    for (const r of sourceRuns) {
      this.createRunRecord({
        ...r,
        id: randomUUID(),
        taskId: newTask.id,
        sessionId: undefined,
      });
    }

    this.syncRecentTranscriptFromRuns(newTask.id, sourceRuns, `分支起点前对话记忆：${branchTitle}`);

    return {
      task: this.getTask(newTask.id)!,
      copiedTurns: sourceRuns.length,
    };
  }

  // ---- Artifacts ----

  saveArtifact(item: ArtifactItem): ArtifactItem {
    const targetKey = normalizeArtifactPathKey(item.localPath);
    const existing = this.db
      .prepare('SELECT id FROM artifacts WHERE workspace_id = ? AND path_key = ? LIMIT 1')
      .get(item.workspaceId, targetKey) as { id: string } | undefined;

    const canonicalId = existing?.id ?? item.id;
    const saved: ArtifactItem = {
      ...item,
      id: canonicalId,
      localPath: path.resolve(item.localPath),
    };

    this.db
      .prepare(
        `INSERT OR REPLACE INTO artifacts (id, run_id, workspace_id, kind, title, local_path, path_key, mime_type, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        saved.id,
        saved.runId,
        saved.workspaceId,
        saved.kind,
        saved.title,
        saved.localPath,
        targetKey,
        saved.mimeType,
        saved.createdAt,
      );

    return saved;
  }

  listArtifacts(workspaceId: string): ArtifactItem[] {
    const rows = this.db
      .prepare('SELECT * FROM artifacts WHERE workspace_id = ? ORDER BY created_at DESC')
      .all(workspaceId) as Record<string, unknown>[];
    return rows.map(rowToArtifact);
  }

  // ---- Daily Work Digests (今日工作总结) ----

  listDailyDigests(limit = 45): DailyDigestRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM daily_digests ORDER BY date_key DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, limit))) as Record<string, unknown>[];
    return rows.map(rowToDailyDigest);
  }

  getDailyDigest(dateKey: string): DailyDigestRecord | null {
    const row = this.db
      .prepare('SELECT * FROM daily_digests WHERE date_key = ?')
      .get(dateKey) as Record<string, unknown> | undefined;
    return row ? rowToDailyDigest(row) : null;
  }

  saveDailyDigest(input: {
    dateKey: string;
    kind: 'daily' | 'weekly';
    title: string;
    markdown: string;
    provider: ProviderId;
    model?: string;
    stats: DailyDigestStats;
  }): DailyDigestRecord {
    const existing = this.getDailyDigest(input.dateKey);
    const now = new Date().toISOString();
    const createdAt = existing?.createdAt ?? now;
    this.db
      .prepare(
        `INSERT INTO daily_digests (date_key, kind, title, markdown, provider, model, stats_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(date_key) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           markdown = excluded.markdown,
           provider = excluded.provider,
           model = excluded.model,
           stats_json = excluded.stats_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.dateKey,
        input.kind,
        input.title.trim() || input.dateKey,
        input.markdown,
        input.provider,
        input.model ?? null,
        JSON.stringify(input.stats),
        createdAt,
        now,
      );
    return this.getDailyDigest(input.dateKey)!;
  }

  updateDailyDigestContent(dateKey: string, patch: { title?: string; markdown?: string }): DailyDigestRecord | null {
    const existing = this.getDailyDigest(dateKey);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextTitle = patch.title !== undefined && patch.title.trim() ? patch.title.trim() : existing.title;
    const nextMd = patch.markdown !== undefined ? patch.markdown : existing.markdown;
    this.db
      .prepare('UPDATE daily_digests SET title = ?, markdown = ?, updated_at = ? WHERE date_key = ?')
      .run(nextTitle, nextMd, now, dateKey);
    return this.getDailyDigest(dateKey);
  }

  deleteDailyDigest(dateKey: string): boolean {
    const res = this.db.prepare('DELETE FROM daily_digests WHERE date_key = ?').run(dateKey);
    return Number(res.changes ?? 0) > 0;
  }

  getDailyActivityOverview(dateKey: string): DailyActivityOverview {
    const { startIso, endIso } = localDateWindowToUtcIso(dateKey, 1);
    const runRows = this.db
      .prepare(
        `SELECT r.workspace_id, r.task_id, w.name AS ws_name
         FROM runs r
         JOIN tasks t ON t.id = r.task_id
         JOIN workspaces w ON w.id = r.workspace_id
         WHERE r.status = 'completed'
           AND t.status != 'trashed'
           AND COALESCE(r.finished_at, r.started_at) >= ?
           AND COALESCE(r.finished_at, r.started_at) <= ?`,
      )
      .all(startIso, endIso) as Array<{ workspace_id: string; task_id: string; ws_name: string }>;

    const byWs = new Map<string, { name: string; runCount: number; taskIds: Set<string> }>();
    for (const row of runRows) {
      const cur = byWs.get(row.workspace_id) ?? {
        name: row.ws_name,
        runCount: 0,
        taskIds: new Set<string>(),
      };
      cur.runCount += 1;
      cur.taskIds.add(row.task_id);
      byWs.set(row.workspace_id, cur);
    }

    const computeCountRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM compute_watches
         WHERE COALESCE(finished_at, started_at) >= ? AND COALESCE(finished_at, started_at) <= ?`,
      )
      .get(startIso, endIso) as { cnt: number };

    const artifactCountRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM artifacts WHERE created_at >= ? AND created_at <= ?')
      .get(startIso, endIso) as { cnt: number };

    return {
      dateKey,
      hasDigest: Boolean(this.getDailyDigest(dateKey)),
      runsCount: runRows.length,
      workspacesActive: Array.from(byWs.entries())
        .map(([workspaceId, info]) => ({
          workspaceId,
          name: info.name,
          runCount: info.runCount,
          taskCount: info.taskIds.size,
        }))
        .sort((a, b) => b.runCount - a.runCount),
      computeCount: Number(computeCountRow?.cnt ?? 0),
      artifactCount: Number(artifactCountRow?.cnt ?? 0),
    };
  }

  getActivityHeatmap(options?: {
    days?: number;
    workspaceId?: string;
    endDateKey?: string;
  }): ActivityHeatmapResponse {
    const rangeDays = Math.min(365, Math.max(7, Math.floor(options?.days ?? 84)));
    const workspaceId = options?.workspaceId?.trim() || undefined;
    const rawEndKey = options?.endDateKey?.trim();
    const endMatch = rawEndKey?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const now = new Date();
    const endYear = endMatch ? Number(endMatch[1]) : now.getFullYear();
    const endMonth = endMatch ? Number(endMatch[2]) - 1 : now.getMonth();
    const endDay = endMatch ? Number(endMatch[3]) : now.getDate();
    const endDate = new Date(endYear, endMonth, endDay);
    const resolvedEndDateKey = formatLocalDateKey(endDate);

    const days: ActivityHeatmapDay[] = [];
    const byKey = new Map<string, ActivityHeatmapDay>();
    for (let offset = rangeDays - 1; offset >= 0; offset -= 1) {
      const dt = new Date(endYear, endMonth, endDay - offset);
      const dateKey = formatLocalDateKey(dt);
      const bucket: ActivityHeatmapDay = {
        dateKey,
        total: 0,
        claude: 0,
        gemini: 0,
        codex: 0,
      };
      days.push(bucket);
      byKey.set(dateKey, bucket);
    }

    const { startIso, endIso } = localDateWindowToUtcIso(resolvedEndDateKey, rangeDays);
    const sql = workspaceId
      ? `SELECT r.provider, COALESCE(r.finished_at, r.started_at) AS ts
         FROM runs r
         JOIN tasks t ON t.id = r.task_id
         WHERE r.status IN ('completed', 'running')
           AND t.status != 'trashed'
           AND COALESCE(r.finished_at, r.started_at) >= ?
           AND COALESCE(r.finished_at, r.started_at) <= ?
           AND r.workspace_id = ?`
      : `SELECT r.provider, COALESCE(r.finished_at, r.started_at) AS ts
         FROM runs r
         JOIN tasks t ON t.id = r.task_id
         WHERE r.status IN ('completed', 'running')
           AND t.status != 'trashed'
           AND COALESCE(r.finished_at, r.started_at) >= ?
           AND COALESCE(r.finished_at, r.started_at) <= ?`;

    const rows = (
      workspaceId
        ? this.db.prepare(sql).all(startIso, endIso, workspaceId)
        : this.db.prepare(sql).all(startIso, endIso)
    ) as Array<{ provider: string; ts: string }>;

    const providerTotals = { claude: 0, gemini: 0, codex: 0 };
    for (const row of rows) {
      const dt = new Date(row.ts);
      if (Number.isNaN(dt.getTime())) continue;
      const bucket = byKey.get(formatLocalDateKey(dt));
      if (!bucket) continue;
      bucket.total += 1;
      if (row.provider === 'claude-vps') {
        bucket.claude += 1;
        providerTotals.claude += 1;
      } else if (row.provider === 'gemini-local') {
        bucket.gemini += 1;
        providerTotals.gemini += 1;
      } else if (row.provider === 'codex-local') {
        bucket.codex += 1;
        providerTotals.codex += 1;
      }
    }

    let totalRuns = 0;
    let activeDays = 0;
    let maxDayRuns = 0;
    for (const d of days) {
      totalRuns += d.total;
      if (d.total > 0) activeDays += 1;
      if (d.total > maxDayRuns) maxDayRuns = d.total;
    }
    const todayRuns = days[days.length - 1]?.total ?? 0;

    let streakDays = 0;
    let idx = days.length - 1;
    if (idx >= 0 && days[idx].total === 0) {
      idx -= 1;
    }
    while (idx >= 0 && days[idx].total > 0) {
      streakDays += 1;
      idx -= 1;
    }

    return {
      rangeDays,
      days,
      totalRuns,
      todayRuns,
      activeDays,
      streakDays,
      maxDayRuns,
      providerTotals,
      ...(workspaceId ? { workspaceId } : {}),
    };
  }

  collectDigestMaterial(params: {
    dateKey: string;
    days?: number;
    workspaceId?: string;
    taskId?: string;
  }): {
    startIso: string;
    endIso: string;
    stats: DailyDigestStats;
    workspaces: Array<{
      workspace: WorkspaceConfig;
      memorySnippet: string;
      tasks: Array<{
        taskId: string;
        taskTitle: string;
        handoffSnippet: string;
        runs: Array<{
          id: string;
          provider: ProviderId;
          startedAt: string;
          userMessage: string;
          finalText: string;
          artifactPaths: string[];
        }>;
      }>;
      computeWatches: Array<{
        label: string;
        kind: string;
        status: string;
        nodeName: string;
        exitCode?: number | null;
        pulledFiles: string[];
      }>;
      artifacts: Array<{
        runId?: string;
        title: string;
        kind: string;
        localPath: string;
        createdAt: string;
      }>;
      researchNodes: Array<{
        title: string;
        status: string;
        cardMd: string;
        rejectReason: string;
      }>;
    }>;
  } {
    const days = Math.max(1, Math.min(30, params.days ?? 1));
    const { startIso, endIso } = localDateWindowToUtcIso(params.dateKey, days);

    const runSqlParts = [
      `SELECT r.id, r.workspace_id, r.task_id, r.provider, r.user_message, r.final_text, r.started_at, r.finished_at,
              t.title AS task_title, t.handoff_path
       FROM runs r
       JOIN tasks t ON t.id = r.task_id
       WHERE r.status = 'completed'
         AND t.status != 'trashed'`,
    ];
    const runBindings: Array<string> = [];
    if (params.taskId) {
      runSqlParts.push('AND r.task_id = ?');
      runBindings.push(params.taskId);
    } else {
      runSqlParts.push('AND COALESCE(r.finished_at, r.started_at) >= ? AND COALESCE(r.finished_at, r.started_at) <= ?');
      runBindings.push(startIso, endIso);
    }
    if (params.workspaceId) {
      runSqlParts.push('AND r.workspace_id = ?');
      runBindings.push(params.workspaceId);
    }
    runSqlParts.push('ORDER BY r.started_at ASC LIMIT 120');

    const runRows = this.db.prepare(runSqlParts.join(' ')).all(...runBindings) as Array<{
      id: string;
      workspace_id: string;
      task_id: string;
      provider: string;
      user_message: string;
      final_text: string;
      started_at: string;
      finished_at: string | null;
      task_title: string;
      handoff_path: string;
    }>;

    const watchRows = (params.taskId
      ? this.db
          .prepare(
            `SELECT workspace_id, label, kind, status, node_name, exit_code, pulled_files_json
             FROM compute_watches
             WHERE task_id = ?
             ORDER BY started_at ASC LIMIT 40`,
          )
          .all(params.taskId)
      : this.db
          .prepare(
            `SELECT workspace_id, label, kind, status, node_name, exit_code, pulled_files_json
             FROM compute_watches
             WHERE COALESCE(finished_at, started_at) >= ? AND COALESCE(finished_at, started_at) <= ?
             ${params.workspaceId ? 'AND workspace_id = ?' : ''}
             ORDER BY started_at ASC LIMIT 40`,
          )
          .all(...(params.workspaceId ? [startIso, endIso, params.workspaceId] : [startIso, endIso]))) as Array<{
      workspace_id: string;
      label: string;
      kind: string;
      status: string;
      node_name: string;
      exit_code: number | null;
      pulled_files_json: string;
    }>;

    const artRows = (params.taskId
      ? this.db
          .prepare(
            `SELECT a.workspace_id, a.run_id, a.title, a.kind, a.local_path, a.created_at
             FROM artifacts a
             JOIN runs r ON r.id = a.run_id
             WHERE r.task_id = ?
             ORDER BY a.created_at ASC LIMIT 100`,
          )
          .all(params.taskId)
      : this.db
          .prepare(
            `SELECT workspace_id, run_id, title, kind, local_path, created_at
             FROM artifacts
             WHERE created_at >= ? AND created_at <= ?
             ${params.workspaceId ? 'AND workspace_id = ?' : ''}
             ORDER BY created_at ASC LIMIT 100`,
          )
          .all(...(params.workspaceId ? [startIso, endIso, params.workspaceId] : [startIso, endIso]))) as Array<{
      workspace_id: string;
      run_id: string;
      title: string;
      kind: string;
      local_path: string;
      created_at: string;
    }>;

    const nodeRows = this.db
      .prepare(
        `SELECT workspace_id, title, status, card_md, reject_reason
         FROM research_nodes
         WHERE updated_at >= ? AND updated_at <= ?
         ${params.workspaceId ? 'AND workspace_id = ?' : ''}
         ORDER BY updated_at ASC LIMIT 30`,
      )
      .all(...(params.workspaceId ? [startIso, endIso, params.workspaceId] : [startIso, endIso])) as Array<{
      workspace_id: string;
      title: string;
      status: string;
      card_md: string;
      reject_reason: string;
    }>;

    const wsIds = new Set<string>();
    for (const r of runRows) wsIds.add(r.workspace_id);
    for (const w of watchRows) wsIds.add(w.workspace_id);
    for (const a of artRows) wsIds.add(a.workspace_id);
    for (const n of nodeRows) wsIds.add(n.workspace_id);
    if (params.workspaceId) wsIds.add(params.workspaceId);

    const taskSet = new Set<string>();
    const workspacesOut: ReturnType<HarnessStore['collectDigestMaterial']>['workspaces'] = [];

    for (const wsId of wsIds) {
      const ws = this.getWorkspace(wsId);
      if (!ws) continue;
      let memorySnippet = '';
      try {
        const memPath = path.join(this.getWorkspaceMetaDir(ws), 'memory.md');
        if (fs.existsSync(memPath)) {
          memorySnippet = fs.readFileSync(memPath, 'utf8').trim().slice(0, 1400);
        }
      } catch {
        // ignore
      }

      const artifactsByRun = new Map<string, string[]>();
      for (const a of artRows) {
        if (a.workspace_id !== wsId || !a.run_id) continue;
        const arr = artifactsByRun.get(a.run_id) ?? [];
        arr.push(a.local_path);
        artifactsByRun.set(a.run_id, arr);
      }

      const taskMap = new Map<
        string,
        {
          taskId: string;
          taskTitle: string;
          handoffPath: string;
          runs: Array<{
            id: string;
            provider: ProviderId;
            startedAt: string;
            userMessage: string;
            finalText: string;
            artifactPaths: string[];
          }>;
        }
      >();
      for (const r of runRows) {
        if (r.workspace_id !== wsId) continue;
        taskSet.add(r.task_id);
        const cur = taskMap.get(r.task_id) ?? {
          taskId: r.task_id,
          taskTitle: r.task_title,
          handoffPath: r.handoff_path,
          runs: [],
        };
        cur.runs.push({
          id: r.id,
          provider: r.provider as ProviderId,
          startedAt: r.started_at,
          userMessage: r.user_message,
          finalText: r.final_text,
          artifactPaths: artifactsByRun.get(r.id) ?? [],
        });
        taskMap.set(r.task_id, cur);
      }

      const tasks = Array.from(taskMap.values()).map((t) => {
        let handoffSnippet = '';
        try {
          if (t.handoffPath && fs.existsSync(t.handoffPath)) {
            handoffSnippet = fs.readFileSync(t.handoffPath, 'utf8').trim().slice(0, 1600);
          }
        } catch {
          // ignore
        }
        return {
          taskId: t.taskId,
          taskTitle: t.taskTitle,
          handoffSnippet,
          runs: t.runs,
        };
      });

      const computeWatches = watchRows
        .filter((w) => w.workspace_id === wsId)
        .map((w) => {
          let pulledFiles: string[] = [];
          try {
            const p = JSON.parse(w.pulled_files_json || '[]');
            if (Array.isArray(p)) pulledFiles = p.map(String);
          } catch {
            pulledFiles = [];
          }
          return {
            label: w.label,
            kind: w.kind,
            status: w.status,
            nodeName: w.node_name,
            exitCode: w.exit_code,
            pulledFiles,
          };
        });

      const artifacts = artRows
        .filter((a) => a.workspace_id === wsId)
        .map((a) => ({
          runId: a.run_id,
          title: a.title,
          kind: a.kind,
          localPath: a.local_path,
          createdAt: a.created_at,
        }));

      const researchNodes = nodeRows
        .filter((n) => n.workspace_id === wsId)
        .map((n) => ({
          title: n.title,
          status: n.status,
          cardMd: (n.card_md || '').slice(0, 600),
          rejectReason: (n.reject_reason || '').slice(0, 260),
        }));

      workspacesOut.push({
        workspace: ws,
        memorySnippet,
        tasks,
        computeWatches,
        artifacts,
        researchNodes,
      });
    }

    return {
      startIso,
      endIso,
      stats: {
        workspaceCount: workspacesOut.length,
        taskCount: taskSet.size,
        runCount: runRows.length,
        computeJobCount: watchRows.length,
        artifactCount: artRows.length,
      },
      workspaces: workspacesOut,
    };
  }

  // ---- Provider Quotas ----

  saveProviderQuota(quota: ProviderQuota): void {
    let toSave = quota;
    if (quota.resetCreditsAvailable === undefined && quota.resetCredits === undefined) {
      try {
        const existingRow = this.db
          .prepare('SELECT payload_json FROM provider_quotas WHERE provider = ?')
          .get(quota.provider) as { payload_json: string } | undefined;
        if (existingRow?.payload_json) {
          const prev = JSON.parse(existingRow.payload_json) as ProviderQuota;
          if (prev.resetCreditsAvailable !== undefined || prev.resetCredits !== undefined) {
            toSave = {
              ...quota,
              resetCreditsAvailable: prev.resetCreditsAvailable,
              resetCredits: prev.resetCredits,
            };
          }
        }
      } catch {
        // ignore parse errors
      }
    }
    this.db
      .prepare(
        `INSERT INTO provider_quotas (provider, payload_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(provider) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(toSave.provider, JSON.stringify(toSave), toSave.updatedAt);
  }

  listProviderQuotas(): ProviderQuota[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM provider_quotas')
      .all() as Array<{ payload_json: string }>;
    return rows
      .map((r) => {
        try {
          return JSON.parse(r.payload_json) as ProviderQuota;
        } catch {
          return null;
        }
      })
      .filter((q): q is ProviderQuota => q !== null);
  }

  // ---- Goal Mode Sessions ----

  createGoalSession(goal: GoalSession): GoalSession {
    this.db
      .prepare(
        `INSERT INTO goal_sessions (
          id, workspace_id, task_id, provider, model, effort, permission,
          goal_text, max_iterations, current_iteration, status, steps_json,
          verify_peer_provider, verify_done, compute_policy, preferred_compute_node_id,
          active_run_id, waiting_watch_id, consecutive_errors, last_summary,
          created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        goal.id,
        goal.workspaceId,
        goal.taskId,
        goal.provider,
        goal.model ?? null,
        goal.effort ?? null,
        goal.permission,
        goal.goalText,
        goal.maxIterations,
        goal.currentIteration,
        goal.status,
        JSON.stringify(goal.steps ?? []),
        goal.verifyPeerProvider ?? null,
        goal.verifyDone ? 1 : 0,
        goal.computePolicy ?? null,
        goal.preferredComputeNodeId ?? null,
        goal.activeRunId ?? null,
        goal.waitingWatchId ?? null,
        goal.consecutiveErrors ?? 0,
        goal.lastSummary ?? null,
        goal.createdAt,
        goal.updatedAt,
        goal.finishedAt ?? null,
      );
    return this.getGoalSession(goal.id)!;
  }

  getGoalSession(goalId: string): GoalSession | null {
    const row = this.db.prepare('SELECT * FROM goal_sessions WHERE id = ?').get(goalId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToGoalSession(row) : null;
  }

  getActiveGoalForTask(taskId: string): GoalSession | null {
    const row = this.db
      .prepare(
        `SELECT * FROM goal_sessions
         WHERE task_id = ? AND status IN ('running', 'waiting-compute', 'waiting-user', 'paused')
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? rowToGoalSession(row) : null;
  }

  getLatestGoalForTask(taskId: string): GoalSession | null {
    const row = this.db
      .prepare('SELECT * FROM goal_sessions WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? rowToGoalSession(row) : null;
  }

  listGoalSessions(taskId?: string, limit = 20): GoalSession[] {
    const rows = taskId
      ? (this.db
          .prepare('SELECT * FROM goal_sessions WHERE task_id = ? ORDER BY updated_at DESC LIMIT ?')
          .all(taskId, limit) as Record<string, unknown>[])
      : (this.db
          .prepare('SELECT * FROM goal_sessions ORDER BY updated_at DESC LIMIT ?')
          .all(limit) as Record<string, unknown>[]);
    return rows.map(rowToGoalSession);
  }

  updateGoalSession(
    goalId: string,
    patch: Partial<{
      maxIterations: number;
      currentIteration: number;
      status: GoalStatus;
      steps: GoalStepItem[];
      verifyDone: boolean;
      activeRunId: string | null;
      waitingWatchId: string | null;
      consecutiveErrors: number;
      lastSummary: string | null;
      finishedAt: string | null;
    }>,
  ): GoalSession | null {
    const cur = this.getGoalSession(goalId);
    if (!cur) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE goal_sessions SET
          max_iterations = ?,
          current_iteration = ?,
          status = ?,
          steps_json = ?,
          verify_done = ?,
          active_run_id = ?,
          waiting_watch_id = ?,
          consecutive_errors = ?,
          last_summary = ?,
          updated_at = ?,
          finished_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.maxIterations ?? cur.maxIterations,
        patch.currentIteration ?? cur.currentIteration,
        patch.status ?? cur.status,
        JSON.stringify(patch.steps ?? cur.steps),
        (patch.verifyDone ?? cur.verifyDone) ? 1 : 0,
        patch.activeRunId === null ? null : (patch.activeRunId ?? cur.activeRunId ?? null),
        patch.waitingWatchId === null ? null : (patch.waitingWatchId ?? cur.waitingWatchId ?? null),
        patch.consecutiveErrors ?? cur.consecutiveErrors,
        patch.lastSummary === null ? null : (patch.lastSummary ?? cur.lastSummary ?? null),
        now,
        patch.finishedAt === null ? null : (patch.finishedAt ?? cur.finishedAt ?? null),
        goalId,
      );
    return this.getGoalSession(goalId);
  }

  pauseOrphanedRunningGoals(): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE goal_sessions
         SET status = 'paused', active_run_id = NULL, updated_at = ?, last_summary = COALESCE(last_summary, '应用重启前未结束，已安全暂停，可点击继续')
         WHERE status = 'running'`,
      )
      .run(now);
  }

  // ---- Pinned Side-Ask Margin Notes (侧边提问原文常驻批注) ----

  listSideAskNotes(taskId: string): SideAskNoteRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM side_ask_notes
         WHERE task_id = ?
         ORDER BY created_at ASC`,
      )
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map(rowToSideAskNote);
  }

  getSideAskNote(noteId: string): SideAskNoteRecord | null {
    const row = this.db
      .prepare('SELECT * FROM side_ask_notes WHERE id = ?')
      .get(noteId) as Record<string, unknown> | undefined;
    return row ? rowToSideAskNote(row) : null;
  }

  saveSideAskNote(input: SaveSideAskNoteInput): SideAskNoteRecord {
    const now = new Date().toISOString();
    const cleanTurns: SideAskNoteTurn[] = (Array.isArray(input.turns) ? input.turns : [])
      .filter((t) => t && (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string' && t.content.trim())
      .map((t) => ({
        id: String(t.id || randomUUID().slice(0, 10)),
        role: t.role,
        content: t.content,
        ...(t.provider ? { provider: t.provider } : {}),
        ...(t.createdAt ? { createdAt: t.createdAt } : {}),
      }));
    const existing = input.id ? this.getSideAskNote(input.id) : null;
    if (existing) {
      this.db
        .prepare(
          `UPDATE side_ask_notes
           SET selected_text = ?,
               source_provider = ?,
               provider = ?,
               turns_json = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.selectedText.trim() || existing.selectedText,
          input.sourceProvider ?? existing.sourceProvider ?? null,
          input.provider || existing.provider,
          JSON.stringify(cleanTurns),
          now,
          existing.id,
        );
      return this.getSideAskNote(existing.id)!;
    }

    const id = `note-${randomUUID().slice(0, 12)}`;
    this.db
      .prepare(
        `INSERT INTO side_ask_notes (
           id, workspace_id, task_id, run_id, selected_text,
           source_provider, provider, turns_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.taskId,
        input.runId,
        input.selectedText.trim(),
        input.sourceProvider ?? null,
        input.provider,
        JSON.stringify(cleanTurns),
        now,
        now,
      );
    return this.getSideAskNote(id)!;
  }

  deleteSideAskNote(noteId: string): boolean {
    const res = this.db.prepare('DELETE FROM side_ask_notes WHERE id = ?').run(noteId);
    return Number(res.changes ?? 0) > 0;
  }
}

function safeReadFile(p: string): string {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

function rowToVpsProfile(row: Record<string, unknown>): VpsProfile {
  const rawMethod = String(row.auth_method ?? 'password');
  const authMethod: VpsProfile['authMethod'] =
    rawMethod === 'key' ? 'key' : rawMethod === 'agent' ? 'agent' : 'password';
  return {
    id: String(row.id),
    name: String(row.name),
    host: String(row.host),
    port: Number(row.port ?? 22),
    username: String(row.username),
    authMethod,
    hasPassword: Boolean(row.encrypted_password),
    privateKeyPath: row.private_key_path ? String(row.private_key_path) : undefined,
    runAsUser: row.run_as_user ? String(row.run_as_user) : undefined,
    claudeBinPath: row.claude_bin_path ? String(row.claude_bin_path) : undefined,
  };
}

function formatLocalDateKey(d = new Date()): string {
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${day}`;
}

function localDateWindowToUtcIso(dateKey: string, days = 1): { startIso: string; endIso: string } {
  const m = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const now = new Date();
  const y = m ? Number(m[1]) : now.getFullYear();
  const mo = m ? Number(m[2]) - 1 : now.getMonth();
  const d = m ? Number(m[3]) : now.getDate();
  const start = new Date(y, mo, d - Math.max(0, days - 1), 0, 0, 0, 0);
  const end = new Date(y, mo, d, 23, 59, 59, 999);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

function rowToDailyDigest(row: Record<string, unknown>): DailyDigestRecord {
  let stats: DailyDigestStats = {
    workspaceCount: 0,
    taskCount: 0,
    runCount: 0,
    computeJobCount: 0,
    artifactCount: 0,
  };
  try {
    const parsed = JSON.parse(String(row.stats_json || '{}')) as Partial<DailyDigestStats>;
    stats = {
      workspaceCount: Number(parsed.workspaceCount ?? 0),
      taskCount: Number(parsed.taskCount ?? 0),
      runCount: Number(parsed.runCount ?? 0),
      computeJobCount: Number(parsed.computeJobCount ?? 0),
      artifactCount: Number(parsed.artifactCount ?? 0),
    };
  } catch {
    // default zeros
  }
  return {
    dateKey: String(row.date_key),
    kind: row.kind === 'weekly' ? 'weekly' : 'daily',
    title: String(row.title),
    markdown: String(row.markdown ?? ''),
    provider: (row.provider ? String(row.provider) : 'gemini-local') as ProviderId,
    model: row.model ? String(row.model) : undefined,
    stats,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function normalizeExtraRootPaths(primaryRoot: string, extras?: string[]): string[] {
  if (!Array.isArray(extras) || extras.length === 0) return [];
  const keyOf = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const seen = new Set<string>([keyOf(path.resolve(primaryRoot))]);
  const out: string[] = [];
  for (const raw of extras) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    const key = keyOf(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

function rowToWorkspace(row: Record<string, unknown>): WorkspaceConfig {
  let extraRootPaths: string[] | undefined;
  if (row.extra_root_paths_json) {
    try {
      const parsed = JSON.parse(String(row.extra_root_paths_json));
      if (Array.isArray(parsed)) {
        const cleaned = normalizeExtraRootPaths(String(row.root_path), parsed.map(String));
        if (cleaned.length > 0) extraRootPaths = cleaned;
      }
    } catch {
      extraRootPaths = undefined;
    }
  }
  return {
    id: String(row.id),
    name: String(row.name),
    rootPath: String(row.root_path),
    ...(extraRootPaths ? { extraRootPaths } : {}),
    storageMode: row.storage_mode === 'project-local' ? 'project-local' : 'external',
    vpsProfileId: row.vps_profile_id ? String(row.vps_profile_id) : undefined,
    researchEnabled: Boolean(row.research_enabled),
    sortOrder: row.sort_order !== null && row.sort_order !== undefined ? Number(row.sort_order) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToTask(row: Record<string, unknown>): TaskState {
  let providerSessions: Partial<Record<ProviderId, string>> = {};
  try {
    providerSessions = JSON.parse(String(row.provider_sessions || '{}'));
  } catch {
    providerSessions = {};
  }
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    title: String(row.title),
    status: row.status === 'trashed' ? 'trashed' : row.status === 'archived' ? 'archived' : 'active',
    specPath: String(row.spec_path),
    memoryPath: String(row.memory_path),
    handoffPath: String(row.handoff_path),
    providerSessions,
    nodeId: row.node_id ? String(row.node_id) : undefined,
    pinned: Boolean(row.pinned),
    sortOrder: row.sort_order !== null && row.sort_order !== undefined ? Number(row.sort_order) : undefined,
    deletedAt: row.deleted_at ? String(row.deleted_at) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

const RESEARCH_STATUSES: ResearchNodeStatus[] = ['exploring', 'active', 'verified', 'rejected'];

function sortObject<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj ?? {}).sort()) out[k] = obj[k];
  return out as T;
}

function rowToStage(row: Record<string, unknown>): ResearchStage {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    title: String(row.title),
    orderIndex: Number(row.order_index ?? 0),
    color: row.color ? String(row.color) : undefined,
  };
}

function rowToResearchNode(row: Record<string, unknown>): ResearchNode {
  let metrics: ResearchNode['metrics'] = {};
  try {
    const parsed = JSON.parse(String(row.metrics_json || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metrics = parsed;
  } catch {
    metrics = {};
  }
  const status = String(row.status) as ResearchNodeStatus;
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    stageId: row.stage_id ? String(row.stage_id) : undefined,
    title: String(row.title),
    summary: String(row.summary ?? ''),
    status: RESEARCH_STATUSES.includes(status) ? status : 'exploring',
    cardMd: String(row.card_md ?? ''),
    publishedCardMd: String(row.published_card_md ?? ''),
    cardVersion: Number(row.card_version ?? 0),
    metrics,
    rejectReason: String(row.reject_reason ?? ''),
    rejectEvidence: String(row.reject_evidence ?? ''),
    reconsiderWhen: String(row.reconsider_when ?? ''),
    tombstoneConfirmed: Boolean(row.tombstone_confirmed),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToRun(row: Record<string, unknown>): RunRecord {
  let attachments: RunRecord['attachments'];
  if (typeof row.attachments_json === 'string' && row.attachments_json.trim()) {
    try {
      const parsed = JSON.parse(row.attachments_json);
      if (Array.isArray(parsed) && parsed.length > 0) attachments = parsed;
    } catch {
      // ignore malformed JSON
    }
  }
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    taskId: String(row.task_id),
    provider: String(row.provider) as ProviderId,
    model: row.model ? String(row.model) : undefined,
    effort: row.effort ? (String(row.effort) as ReasoningEffort) : undefined,
    permission: String(row.permission) as RunRecord['permission'],
    sessionStrategy: String(row.session_strategy) as RunRecord['sessionStrategy'],
    sessionId: row.session_id ? String(row.session_id) : undefined,
    userMessage: String(row.user_message),
    attachments,
    finalText: String(row.final_text ?? ''),
    status: String(row.status) as RunRecord['status'],
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    inputTokens: row.input_tokens !== null && row.input_tokens !== undefined ? Number(row.input_tokens) : undefined,
    outputTokens: row.output_tokens !== null && row.output_tokens !== undefined ? Number(row.output_tokens) : undefined,
    cachedTokens: row.cached_tokens !== null && row.cached_tokens !== undefined ? Number(row.cached_tokens) : undefined,
    contextTokens: row.context_tokens !== null && row.context_tokens !== undefined ? Number(row.context_tokens) : undefined,
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : undefined,
  };
}

function rowToArtifact(row: Record<string, unknown>): ArtifactItem {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    workspaceId: String(row.workspace_id),
    kind: String(row.kind) as ArtifactItem['kind'],
    title: String(row.title),
    localPath: String(row.local_path),
    mimeType: String(row.mime_type),
    createdAt: String(row.created_at),
  };
}

function rowToComputeNode(row: Record<string, unknown>): ComputeNode {
  const modeRaw = String(row.connection_mode ?? 'vps-relay');
  const osRaw = String(row.os_hint ?? 'windows');
  const roleRaw = String(row.role ?? 'admin');
  return {
    id: String(row.id),
    name: String(row.name),
    connectionMode: modeRaw === 'direct' ? 'direct' : 'vps-relay',
    vpsProfileId: row.vps_profile_id ? String(row.vps_profile_id) : null,
    relayPort: Number(row.relay_port ?? 17921),
    tunnelUser: String(row.tunnel_user ?? 'theteam-tunnel'),
    relayHost: row.relay_host ? String(row.relay_host) : undefined,
    relaySshPort: row.relay_ssh_port !== null && row.relay_ssh_port !== undefined ? Number(row.relay_ssh_port) : undefined,
    directHost: row.direct_host ? String(row.direct_host) : undefined,
    agentPort: Number(row.agent_port ?? 47921),
    workRoot: String(row.work_root ?? 'D:\\TheTeamCompute'),
    osHint: osRaw === 'linux' || osRaw === 'macos' ? osRaw : 'windows',
    role: roleRaw === 'member' ? 'member' : 'admin',
    memberUserId: row.member_user_id ? String(row.member_user_id) : undefined,
    hasAuthToken: Boolean(row.encrypted_auth_token),
    hasTunnelKey: Boolean(row.encrypted_tunnel_private_key),
    hasInlineRelayKey: Boolean(row.encrypted_inline_relay_key),
    relayProvisionedAt: row.relay_provisioned_at ? String(row.relay_provisioned_at) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

function rowToComputeWatch(row: Record<string, unknown>): ComputeWatchRecord {
  const kindRaw = String(row.kind ?? 'shell');
  const statusRaw = String(row.status ?? 'watching');
  const permRaw = row.permission ? String(row.permission) : '';
  const policyRaw = row.compute_policy ? String(row.compute_policy) : '';
  return {
    id: String(row.id),
    nodeId: String(row.node_id),
    nodeName: String(row.node_name),
    jobId: String(row.job_id),
    workspaceId: String(row.workspace_id),
    taskId: String(row.task_id),
    provider: String(row.provider) as ProviderId,
    label: String(row.label),
    kind: kindRaw === 'matlab' || kindRaw === 'python' ? kindRaw : 'shell',
    remoteSubdir: String(row.remote_subdir),
    pullPaths: parseJsonStringArray(row.pull_paths_json),
    notifyMode: String(row.notify_mode) === 'wake-ai' ? 'wake-ai' : 'notify',
    onCompletePrompt: row.on_complete_prompt ? String(row.on_complete_prompt) : undefined,
    permission: (permRaw === 'read-only' || permRaw === 'guided' || permRaw === 'full-auto'
      ? permRaw
      : undefined) as PermissionTier | undefined,
    computePolicy: (policyRaw === 'local-only' || policyRaw === 'ask' || policyRaw === 'prefer-remote'
      ? policyRaw
      : undefined) as ComputePolicy | undefined,
    status: (['watching', 'completed', 'failed', 'killed', 'dismissed'].includes(statusRaw)
      ? statusRaw
      : 'watching') as ComputeWatchStatus,
    exitCode: row.exit_code !== null && row.exit_code !== undefined ? Number(row.exit_code) : null,
    logTail: row.log_tail ? String(row.log_tail) : undefined,
    pulledFiles: parseJsonStringArray(row.pulled_files_json),
    lastCheckedAt: row.last_checked_at ? String(row.last_checked_at) : undefined,
    lastError: row.last_error ? String(row.last_error) : undefined,
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : undefined,
    dismissed: Boolean(row.dismissed),
    silent: Boolean(row.silent),
  };
}

function rowToGoalSession(row: Record<string, unknown>): GoalSession {
  let steps: GoalStepItem[] = [];
  if (typeof row.steps_json === 'string' && row.steps_json.trim()) {
    try {
      const parsed = JSON.parse(row.steps_json);
      if (Array.isArray(parsed)) {
        steps = parsed
          .filter((x) => x && typeof x === 'object' && typeof (x as Record<string, unknown>).title === 'string')
          .map((x) => {
            const o = x as Record<string, unknown>;
            const st = String(o.status ?? 'pending');
            const status: GoalStepItem['status'] =
              st === 'done' || st === 'in_progress' || st === 'blocked' ? st : 'pending';
            return { title: String(o.title), status };
          });
      }
    } catch {
      steps = [];
    }
  }
  const statusRaw = String(row.status ?? 'paused');
  const status: GoalStatus = [
    'running',
    'waiting-compute',
    'waiting-user',
    'paused',
    'completed',
    'failed',
    'stopped',
  ].includes(statusRaw)
    ? (statusRaw as GoalStatus)
    : 'paused';
  const permRaw = String(row.permission ?? 'full-auto');
  const permission: PermissionTier =
    permRaw === 'read-only' || permRaw === 'guided' || permRaw === 'full-auto' ? permRaw : 'full-auto';
  const policyRaw = row.compute_policy ? String(row.compute_policy) : '';
  const computePolicy: ComputePolicy | undefined =
    policyRaw === 'local-only' || policyRaw === 'ask' || policyRaw === 'prefer-remote'
      ? policyRaw
      : undefined;
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    taskId: String(row.task_id),
    provider: String(row.provider) as ProviderId,
    model: row.model ? String(row.model) : undefined,
    effort: row.effort ? (String(row.effort) as ReasoningEffort) : undefined,
    permission,
    goalText: String(row.goal_text ?? ''),
    maxIterations: Math.max(1, Number(row.max_iterations ?? 8)),
    currentIteration: Math.max(0, Number(row.current_iteration ?? 0)),
    status,
    steps,
    verifyPeerProvider: row.verify_peer_provider ? (String(row.verify_peer_provider) as ProviderId) : undefined,
    verifyDone: Boolean(row.verify_done),
    computePolicy,
    preferredComputeNodeId: row.preferred_compute_node_id ? String(row.preferred_compute_node_id) : undefined,
    activeRunId: row.active_run_id ? String(row.active_run_id) : undefined,
    waitingWatchId: row.waiting_watch_id ? String(row.waiting_watch_id) : undefined,
    consecutiveErrors: Number(row.consecutive_errors ?? 0),
    lastSummary: row.last_summary ? String(row.last_summary) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    finishedAt: row.finished_at ? String(row.finished_at) : undefined,
  };
}

function rowToSideAskNote(row: Record<string, unknown>): SideAskNoteRecord {
  let turns: SideAskNoteTurn[] = [];
  if (typeof row.turns_json === 'string' && row.turns_json.trim()) {
    try {
      const parsed = JSON.parse(row.turns_json);
      if (Array.isArray(parsed)) {
        turns = parsed
          .filter(
            (x) =>
              x &&
              typeof x === 'object' &&
              ((x as Record<string, unknown>).role === 'user' || (x as Record<string, unknown>).role === 'assistant') &&
              typeof (x as Record<string, unknown>).content === 'string',
          )
          .map((x) => {
            const o = x as Record<string, unknown>;
            return {
              id: String(o.id ?? ''),
              role: o.role as 'user' | 'assistant',
              content: String(o.content),
              provider: typeof o.provider === 'string' ? (o.provider as ProviderId) : undefined,
              createdAt: typeof o.createdAt === 'string' ? o.createdAt : undefined,
            };
          });
      }
    } catch {
      turns = [];
    }
  }
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    taskId: String(row.task_id),
    runId: String(row.run_id),
    selectedText: String(row.selected_text ?? ''),
    sourceProvider: row.source_provider ? (String(row.source_provider) as ProviderId) : undefined,
    provider: String(row.provider) as ProviderId,
    turns,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
