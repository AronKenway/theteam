import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_COMPUTE_CLIENT_PORT,
  startComputeClientServer,
} from './bridge/compute-client-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Prevent stray child_process ENOENT / socket ECONNRESET errors from killing the bridge daemon mid-request
process.on('uncaughtException', (err) => {
  console.error(`[theteam-compute ${new Date().toISOString()}] Uncaught exception (daemon kept alive):`, err);
});

process.on('unhandledRejection', (reason) => {
  console.error(`[theteam-compute ${new Date().toISOString()}] Unhandled rejection:`, reason);
});

function resolveDefaultDataDir(): string {
  if (process.env.THETEAM_COMPUTE_DATA_DIR) return process.env.THETEAM_COMPUTE_DATA_DIR;
  if (process.env.THETEAM_DATA_DIR) return process.env.THETEAM_DATA_DIR;
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'theteam-compute');
  }
  return path.join(os.homedir(), '.theteam-compute');
}

async function main() {
  const port = Number(process.env.THETEAM_COMPUTE_PORT ?? DEFAULT_COMPUTE_CLIENT_PORT);
  const host = process.env.THETEAM_COMPUTE_HOST ?? '127.0.0.1';
  const version = process.env.THETEAM_COMPUTE_VERSION?.trim() || undefined;
  const dataDir = resolveDefaultDataDir();
  const cliScriptPath = path.join(__dirname, 'ttcompute.mjs');
  const handle = await startComputeClientServer({
    host,
    port,
    dataDir,
    version,
    cliScriptPath,
    nodeExecPath: process.execPath,
  });

  console.log(`[theteam-compute] listening on ${handle.url} (dataDir=${dataDir})`);

  const shutdown = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[theteam-compute] fatal startup error:', err);
  process.exit(1);
});
