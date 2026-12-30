import { loadServerConfig } from './config';
import { ServerLogger } from './logger';
import { createWatchPartyServer } from './server';

async function main(): Promise<void> {
  const logger = new ServerLogger();
  const config = loadServerConfig();
  const server = createWatchPartyServer(config, logger);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown_requested', { signal });
    try {
      await server.stop();
      process.exit(0);
    } catch (err) {
      logger.error('shutdown_failed', { error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled_rejection', { error: String(reason) });
  });
  process.on('uncaughtException', (err) => {
    logger.error('uncaught_exception', { error: err.message, stack: err.stack });
    void shutdown('uncaughtException');
  });

  await server.start();
}

void main();
