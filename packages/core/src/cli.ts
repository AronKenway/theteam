import { startDaemonServer } from './server/index.js';

const port = Number(process.env.THETEAM_PORT ?? process.env.MYHARNESS_PORT ?? 47821);

// Prevent transient mobile/remote socket ECONNRESET or stray async errors from taking down the daemon
process.on('uncaughtException', (err) => {
  console.error(`[theteam-core ${new Date().toISOString()}] Uncaught exception (daemon kept alive):`, err);
});

process.on('unhandledRejection', (reason) => {
  console.error(`[theteam-core ${new Date().toISOString()}] Unhandled rejection:`, reason);
});

async function main() {
  let shuttingDown = false;
  let daemonRef: Awaited<ReturnType<typeof startDaemonServer>> | null = null;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (daemonRef) await daemonRef.close();
    } catch {
      // ignore errors during shutdown
    }
    process.exit(0);
  };

  const daemon = await startDaemonServer({
    port,
    onShutdownRequested: () => void shutdown(),
  });
  daemonRef = daemon;
  console.log(`[theteam-core] Daemon listening on ${daemon.url} (ws: ws://${daemon.host}:${daemon.port}/ws)`);

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[theteam-core] Fatal startup error:', err);
  process.exit(1);
});
