import { startDaemonServer } from './server/index.js';

const port = Number(process.env.THETEAM_PORT ?? process.env.MYHARNESS_PORT ?? 47821);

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
