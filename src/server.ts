import type { Server } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { Router, type Express } from 'express';
import type pg from 'pg';
import { createApps, type Routes } from './app.js';
import { createBookingsRouter } from './bookings/routes.js';
import { createVenueBookingsRouter } from './bookings/venue-routes.js';
import { loadConfig, type Config } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { healthRoutes } from './health.js';
import { configureLogger, logger } from './logger.js';
import { startEventCancelledConsumer, type EventCancelledConsumer } from './messaging/event-cancelled-consumer.js';
import { createOutboxRelay, type OutboxRelay } from './messaging/outbox-relay.js';
import {
  createPinoMessagingLogger,
  createRabbitMQManager,
  type RabbitMQManager,
} from './messaging/rabbitmq.js';
import { setOutboxPending, setRabbitmqConnected } from './metrics.js';
import { shutdownTracing } from './tracing.js';
import { venueRoutes } from './venues/routes.js';
import { createPinoRatingsLogger, startRatingsRefreshWorker } from './workers/refresh-ratings.js';

export interface ShutdownWorker {
  /** Stops accepting new work and waits for work already being handled to finish. */
  stop(): Promise<void>;
}

export interface RuntimeHooks {
  /** Track D supplies this from the RabbitMQ connection/consumer state. */
  rabbitmqConnected?: () => boolean;
  /** Track D supplies its outbox relay and RabbitMQ consumer here. */
  workers?: readonly ShutdownWorker[];
}

const HTTP_DRAIN_TIMEOUT_MS = 10_000;

async function listen(app: Express, port: number): Promise<Server> {
  const server = app.listen(port);
  await once(server, 'listening');
  return server;
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function forceClose(server: Server): Promise<void> {
  const closing = close(server);
  server.closeAllConnections();
  return closing;
}

async function drainServer(server: Server): Promise<void> {
  const closing = close(server);
  let timeout: NodeJS.Timeout | undefined;
  try {
    const drained = await Promise.race([
      closing.then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), HTTP_DRAIN_TIMEOUT_MS);
        timeout.unref();
      }),
    ]);
    if (!drained) {
      server.closeAllConnections();
      await closing;
    }
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

const defaultRoutes = (pool: pg.Pool): Routes => ({
  venues: Router().use(venueRoutes(pool), createVenueBookingsRouter(pool)),
  bookings: createBookingsRouter(pool),
});

/**
 * Creates the pool, runs the startup migrations, starts background workers and RabbitMQ (when configured),
 * then opens the public and internal listeners.
 * `routes` builds the Tracks B–E routers from the pool; by default Tracks B and C are mounted.
 */
export async function start(
  config: Config,
  routes: (pool: pg.Pool) => Routes = defaultRoutes,
  hooks: RuntimeHooks = {},
) {
  const pool = createPool(config.databaseUrl);
  let publicServer: Server | undefined;
  let internalServer: Server | undefined;
  let ratingsWorker: ReturnType<typeof startRatingsRefreshWorker> | undefined;
  let rabbitmq: RabbitMQManager | undefined;
  let eventCancelledConsumer: EventCancelledConsumer | undefined;
  let outboxRelay: OutboxRelay | undefined;
  try {
    await migrate(pool);
    ratingsWorker = startRatingsRefreshWorker(pool, {
      reviewsUrl: config.reviewsUrl,
      intervalMs: config.ratingsRefreshIntervalMs,
      logger: createPinoRatingsLogger(logger),
    });
    if (config.rabbitmqUrl !== undefined) {
      const messagingLogger = createPinoMessagingLogger(logger);
      rabbitmq = createRabbitMQManager({
        url: config.rabbitmqUrl,
        logger: messagingLogger,
        onStateChange: setRabbitmqConnected,
      });
      eventCancelledConsumer = await startEventCancelledConsumer(rabbitmq, pool, {
        logger: messagingLogger,
      });
      await rabbitmq.start();
      outboxRelay = createOutboxRelay({
        pool,
        publisher: rabbitmq,
        logger: messagingLogger,
        onPendingCount: setOutboxPending,
      });
      outboxRelay.start();
    }
    let draining = false;
    const appRoutes = routes(pool);
    const operational = Router()
      .use(healthRoutes(pool, {
        isDraining: () => draining,
        rabbitmqConnected: hooks.rabbitmqConnected ?? (() => rabbitmq?.isConnected() ?? false),
      }))
      .use(appRoutes.operational ?? Router());
    const apps = createApps({
      jwt: config.jwt,
      ...appRoutes,
      operational,
    });
    publicServer = await listen(apps.public, config.publicPort);
    internalServer = await listen(apps.internal, config.internalPort);
    const pub = publicServer;
    const internal = internalServer;
    const worker = ratingsWorker;
    let stopping: Promise<void> | undefined;
    return {
      pool,
      public: pub,
      internal,
      ...(rabbitmq !== undefined && { rabbitmq }),
      ...(outboxRelay !== undefined && { outboxRelay }),
      ...(eventCancelledConsumer !== undefined && { eventCancelledConsumer }),
      get draining() {
        return draining;
      },
      stop() {
        if (stopping) return stopping;
        draining = true;
        stopping = (async () => {
          let drainError: unknown;
          try {
            const drainResults = await Promise.allSettled([drainServer(pub), drainServer(internal)]);
            for (const result of drainResults) {
              if (result.status === 'rejected') {
                drainError ??= result.reason;
                logger.warn({ err: result.reason }, 'Error draining HTTP listener');
              }
            }
            const workerResults = await Promise.allSettled(
              [worker, ...(hooks.workers ?? [])].map((w) => Promise.resolve().then(() => w.stop())),
            );
            for (const result of workerResults) {
              if (result.status === 'rejected') {
                logger.warn({ err: result.reason }, 'Error stopping background worker');
              }
            }
            await eventCancelledConsumer?.stop().catch((err) =>
              logger.warn({ err }, 'Error stopping EventCancelled consumer'),
            );
            await outboxRelay?.stop().catch((err) =>
              logger.warn({ err }, 'Error stopping OutboxRelay'),
            );
            await rabbitmq?.close().catch((err) =>
              logger.warn({ err }, 'Error closing RabbitMQManager'),
            );
          } finally {
            await pool.end();
          }
          if (drainError !== undefined) {
            throw drainError;
          }
        })();
        return stopping;
      },
    };
  } catch (error) {
    await Promise.all([
      publicServer ? forceClose(publicServer).catch(() => {}) : Promise.resolve(),
      internalServer ? forceClose(internalServer).catch(() => {}) : Promise.resolve(),
    ]);
    await ratingsWorker?.stop().catch(() => {});
    await eventCancelledConsumer?.stop().catch(() => {});
    await outboxRelay?.stop().catch(() => {});
    await rabbitmq?.close().catch(() => {});
    await pool.end().catch(() => {});
    throw error;
  }
}

/** Creates a once-only signal shutdown handler that stops the runtime and closes the logger. */
export function createShutdownHandler(
  stop: () => Promise<void>,
  exit: (code: number) => void = (code) => process.exit(code),
): (signal: string) => Promise<void> {
  let signalHandled = false;
  return async (signal: string) => {
    if (signalHandled) return;
    signalHandled = true;
    logger.info({ signal }, 'Received shutdown signal; draining Places');
    let exitCode = 0;
    try {
      await stop();
    } catch (error) {
      logger.error({ err: error }, 'Error during Places shutdown');
      exitCode = 1;
    } finally {
      await shutdownTracing().catch((err) => logger.warn({ err }, 'Error shutting down OpenTelemetry SDK'));
      logger.close();
      exit(exitCode);
    }
  };
}

export interface RunServerOptions {
  env?: NodeJS.ProcessEnv;
  startServer?: typeof start;
  exit?: (code: number) => void;
  signals?: Pick<NodeJS.Process, 'on'>;
}

/** Loads validated config, enables Loki logging when configured, starts Places, and flushes logs on fatal startup errors. */
export async function runServer(options: RunServerOptions = {}): Promise<void> {
  const {
    env = process.env,
    startServer = start,
    exit = (code) => process.exit(code),
    signals = process,
  } = options;
  try {
    const config = loadConfig(env);
    if (config.lokiUrl !== undefined) {
      configureLogger(config.lokiUrl);
    }
    const running = await startServer(config);
    const { public: pub, internal } = running;
    logger.info({ publicAddress: pub.address(), internalAddress: internal.address() }, 'Places listeners started');
    const shutdown = createShutdownHandler(() => running.stop(), exit);
    signals.on('SIGTERM', () => void shutdown('SIGTERM'));
    signals.on('SIGINT', () => void shutdown('SIGINT'));
  } catch (error) {
    logger.fatal({ err: error }, 'Places failed to start');
    logger.close();
    exit(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await runServer();
}
