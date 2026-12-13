import type { Server } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { Router, type Express } from 'express';
import type pg from 'pg';
import { createApps, type Routes } from './app.js';
import { loadConfig, type Config } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { healthRoutes } from './health.js';
import { venueRoutes } from './venues/routes.js';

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

async function drainServer(server: Server): Promise<void> {
  const closing = close(server);
  let timeout: NodeJS.Timeout | undefined;
  const drained = await Promise.race([
    closing.then(() => true),
    new Promise<false>((resolve) => {
      timeout = setTimeout(() => resolve(false), HTTP_DRAIN_TIMEOUT_MS);
      timeout.unref();
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  if (!drained) {
    server.closeAllConnections();
    await closing;
  }
}

/**
 * Creates the pool, runs the startup migrations, then opens the public and internal listeners.
 * `routes` builds the Tracks B–E routers from the pool; unset routers stay empty placeholders.
 */
export async function start(
  config: Config,
  routes: (pool: pg.Pool) => Routes = () => ({}),
  hooks: RuntimeHooks = {},
) {
  const pool = createPool(config.databaseUrl);
  try {
    await migrate(pool);
    let draining = false;
    const appRoutes = routes(pool);
    const operational = Router()
      .use(healthRoutes(pool, {
        isDraining: () => draining,
        rabbitmqConnected: hooks.rabbitmqConnected ?? (() => false),
      }))
      .use(appRoutes.operational ?? Router());
    const apps = createApps({
      jwt: config.jwt,
      ...appRoutes,
      operational,
    });
    const publicServer = await listen(apps.public, config.publicPort);
    const internalServer = await listen(apps.internal, config.internalPort);
    let stopping: Promise<void> | undefined;
    return {
      pool,
      public: publicServer,
      internal: internalServer,
      get draining() {
        return draining;
      },
      stop() {
        if (stopping) return stopping;
        draining = true;
        stopping = (async () => {
          await Promise.all([drainServer(publicServer), drainServer(internalServer)]);
          try {
            await Promise.allSettled((hooks.workers ?? []).map((worker) => worker.stop()));
          } finally {
            await pool.end();
          }
        })();
        return stopping;
      },
    };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // shortcut: console until Pino lands in Track E, replace then.
  try {
    const running = await start(loadConfig(), (pool) => ({ venues: venueRoutes(pool) }));
    const { public: pub, internal } = running;
    console.log(`Places listening: public ${JSON.stringify(pub.address())}, internal ${JSON.stringify(internal.address())}`);
    let signalHandled = false;
    const shutdown = async () => {
      if (signalHandled) return;
      signalHandled = true;
      try {
        await running.stop();
      } finally {
        process.exit(0);
      }
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
