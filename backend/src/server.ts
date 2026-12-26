/**
 * Main server entry point for the Story Bytes backend API.
 * Handles server initialization, graceful shutdown, and error handling.
 */

import 'dotenv/config';

import { createApp } from './app';
import { env, validateAtBoot } from './config/env';
import { closePool } from './db/pool';
import { logger } from './services/logger';
import { startJobs, stopJobs } from './jobs/queue';
import { moveLegacyGeneratedImages } from './services/generatedStore';

// Fail fast on a broken config; warn loudly on a degraded/insecure one.
validateAtBoot();

// Initialize Express application
const app = createApp();

// Start the HTTP server
const server = app.listen(env.port, () => {
  logger.info(`Server running at http://localhost:${env.port}`);
});

// Portraits generated before DATA_DIR held them (best effort; logs its own failures).
void moveLegacyGeneratedImages();

// Start the background job queue. Non-fatal if it fails — the API still serves reads; only async
// ingestion is unavailable until the queue can connect.
void startJobs().catch((err) => logger.error({ err }, 'Failed to start job queue (async ingest disabled)'));

/**
 * Gracefully shuts down the server and closes database connections.
 * @param signal - The termination signal received
 */
const shutdown = async (signal: NodeJS.Signals | 'SIGUSR2') => {
  logger.info(`Received ${signal}. Gracefully shutting down...`);
  server.close(async () => {
    try {
      await stopJobs(); // drain in-flight jobs before the DB pool closes
      await closePool();
    } catch (error) {
      logger.error({ err: error }, 'Error during shutdown');
    } finally {
      process.exit(0);
    }
  });
};

// Register signal handlers for graceful shutdown
const terminationSignals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
terminationSignals.forEach((signal) => {
  process.on(signal, () => void shutdown(signal));
});

// Handle uncaught exceptions to prevent server crash
process.on('uncaughtException', (error) => {
  logger.error({ err: error }, 'Uncaught exception');
  void shutdown('SIGTERM');
});
