/**
 * Main server entry point for the Story Bytes backend API.
 * Handles server initialization, graceful shutdown, and error handling.
 */

import 'dotenv/config';

import { createApp } from './app';
import { env, validateAtBoot } from './config/env';
import { closePool } from './db/pool';
import { logger } from './services/logger';
import { detectForeignAccounts } from './services/libraryScope';
import { startJobs, stopJobs } from './jobs/queue';
import { startWithRetry } from './jobs/startWithRetry';
import { createShutdown } from './jobs/shutdown';
import { moveLegacyGeneratedImages } from './services/generatedStore';

// Fail fast on a broken config; warn loudly on a degraded/insecure one.
validateAtBoot();

// Initialize Express application
const app = createApp();

// Start the background job queue. Without it nothing uploaded would ever run, so giving up is fatal
// (the supervisor, or the developer, restarts the process).
void startWithRetry(startJobs).catch((err) => {
  logger.fatal({ err }, 'Failed to start the job queue');
  process.exit(1);
});

let server: ReturnType<typeof app.listen> | undefined;
const shutdown = createShutdown({
  closeServer: () => new Promise<void>((done) => (server ? server.close(() => done()) : done())),
  stopJobs,
  closePool,
  exit: (code) => process.exit(code),
});

// Start the HTTP server, once it is known whether local mode shares the database with accounts.
// Portraits generated before DATA_DIR held them move first: a request served mid-move would find the
// old file gone and mark the portrait missing. Best effort; it logs its own failures.
void detectForeignAccounts().then(moveLegacyGeneratedImages).then(() => {
  if (shutdown.begun()) return; // a signal arrived first: nothing would ever close this listener
  server = app.listen(env.port, env.host, () => {
    logger.info(`Server running at http://${env.host}:${env.port}`);
  });
});

const handle = (signal: NodeJS.Signals) => {
  logger.info(`Received ${signal}. Shutting down...`);
  void shutdown();
};

// Register signal handlers for graceful shutdown
const terminationSignals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
terminationSignals.forEach((signal) => {
  process.on(signal, () => handle(signal));
});

// Handle uncaught exceptions to prevent server crash
process.on('uncaughtException', (error) => {
  logger.error({ err: error }, 'Uncaught exception');
  void shutdown();
});
