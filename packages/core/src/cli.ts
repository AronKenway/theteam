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
  const daemon = await startDaemonServer({ port });
  console.log(`[theteam-core] Daemon listening on ${daemon.url} (ws: ws://${daemon.host}:${daemon.port}/ws)`);

  const shutdown = async () => {
    await daemon.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[theteam-core] Fatal startup error:', err);
  process.exit(1);
});
