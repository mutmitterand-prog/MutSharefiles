import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import type { Server } from 'node:http';

const port = Number(process.env.PORT || process.env.TRANSFERT_PORT || 3000);
process.env.TRANSFERT_PORT = String(port);
process.env.TRANSFERT_ALLOW_REMOTE = process.env.TRANSFERT_ALLOW_REMOTE || '1';

async function main() {
  const [
    { createApp },
    { APP_VERSION, CLEANUP_INTERVAL_MS, DATA_DIR, HOST, PID_FILE, WEB_DIST_DIR, setActivePort },
    { logger },
    { cleanupStaleSessions },
    { purgeExpiredDevices },
    { ensureDefaultFolders },
    { getLocalIPv4Addresses },
    { removePortFile, writePortFile },
  ] = await Promise.all([
    import('./desktop-server/src/app.js'),
    import('./desktop-server/src/config.js'),
    import('./desktop-server/src/logger.js'),
    import('./desktop-server/src/services/uploadService.js'),
    import('./desktop-server/src/services/deviceService.js'),
    import('./desktop-server/src/services/settingsService.js'),
    import('./desktop-server/src/services/networkService.js'),
    import('./desktop-server/src/services/portService.js'),
  ]);

  await fs.mkdir(DATA_DIR, { recursive: true });
  const settings = await ensureDefaultFolders();

  const serverRef: { current?: Server } = {};
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    const activeServer = serverRef.current;
    activeServer?.closeIdleConnections?.();
    setTimeout(() => activeServer?.closeAllConnections?.(), 500).unref();
    if (activeServer) {
      activeServer.close(() => {
        Promise.all([fs.rm(PID_FILE, { force: true }), removePortFile()]).finally(() => process.exit(0));
      });
    } else {
      Promise.all([fs.rm(PID_FILE, { force: true }), removePortFile()]).finally(() => process.exit(0));
    }
    setTimeout(() => process.exit(0), 3000).unref();
  };

  const runMaintenance = () =>
    Promise.all([cleanupStaleSessions(), purgeExpiredDevices()]).catch((error: unknown) =>
      logger.error('Maintenance échouée', { stack: String((error as Error)?.stack ?? error) }),
    );
  await runMaintenance();
  setInterval(runMaintenance, CLEANUP_INTERVAL_MS).unref();

  const useVite =
    process.env.npm_lifecycle_event === 'dev' ||
    process.env.NODE_ENV === 'development' ||
    !existsSync(WEB_DIST_DIR);

  let frontendMiddleware = null;
  if (useVite) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    frontendMiddleware = vite.middlewares;
  }

  const app = createApp({ onShutdown: shutdown, serveStatic: !useVite, frontendMiddleware });

  const server = await new Promise<Server>((resolve, reject) => {
    const candidate = app.listen(port, HOST);
    candidate.once('listening', () => resolve(candidate));
    candidate.once('error', reject);
  });
  serverRef.current = server;

  setActivePort(port);
  server.on('error', (error) => logger.error('Erreur du serveur', { stack: String(error?.stack ?? error) }));
  await writePortFile(port);
  await fs.writeFile(PID_FILE, String(process.pid), 'utf8');

  logger.info('Serveur démarré', { version: APP_VERSION, computerName: settings.computerName, port });
  console.log(`TRANSFERT ${APP_VERSION} - "${settings.computerName}" démarré sur http://${HOST}:${port}`);
  for (const ip of getLocalIPv4Addresses()) {
    console.log(`Sur le réseau Wi-Fi : http://${ip}:${port}`);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error('Échec du démarrage :', error);
  process.exit(1);
});
