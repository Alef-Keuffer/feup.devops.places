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
import { startEventCancelledConsumer, type EventCancelledConsumer } from './messaging/event-cancelled-consumer.js';
import { createOutboxRelay, type OutboxRelay } from './messaging/outbox-relay.js';
import { createRabbitMQManager, type RabbitMQManager } from './messaging/rabbitmq.js';
import { venueRoutes } from './venues/routes.js';
import { startRatingsRefreshWorker } from './workers/refresh-ratings.js';

async function listen(app: Express, port: number): Promise<Server> {
  const server = app.listen(port);
  await once(server, 'listening');
  return server;
}

const close = (server: Server) => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));

const defaultRoutes = (pool: pg.Pool): Routes => ({
  venues: Router().use(venueRoutes(pool), createVenueBookingsRouter(pool)),
  bookings: createBookingsRouter(pool),
});

/**
 * Creates the pool, runs the startup migrations, then opens the public and internal listeners
 * and starts the cached Rating refresh worker.
 * `routes` builds the Tracks B–E routers from the pool; by default Tracks B and C are mounted.
 */
export async function start(config: Config, routes: (pool: pg.Pool) => Routes = defaultRoutes) {
  const pool = createPool(config.databaseUrl);
  let publicServer: Server | undefined;
  let internalServer: Server | undefined;
  let ratingsWorker: ReturnType<typeof startRatingsRefreshWorker> | undefined;
  let rabbitmq: RabbitMQManager | undefined;
  let eventCancelledConsumer: EventCancelledConsumer | undefined;
  let outboxRelay: OutboxRelay | undefined;
  try {
    await migrate(pool);
    const apps = createApps({ jwt: config.jwt, ...routes(pool) });
    publicServer = await listen(apps.public, config.publicPort);
    internalServer = await listen(apps.internal, config.internalPort);
    ratingsWorker = startRatingsRefreshWorker(pool, {
      reviewsUrl: config.reviewsUrl,
      intervalMs: config.ratingsRefreshIntervalMs,
    });
    if (config.rabbitmqUrl !== undefined) {
      rabbitmq = createRabbitMQManager({ url: config.rabbitmqUrl });
      eventCancelledConsumer = await startEventCancelledConsumer(rabbitmq, pool);
      await rabbitmq.start();
      outboxRelay = createOutboxRelay({ pool, publisher: rabbitmq });
      outboxRelay.start();
    }
    const pub = publicServer;
    const internal = internalServer;
    const worker = ratingsWorker;
    return {
      pool,
      public: pub,
      internal,
      ...(rabbitmq !== undefined && { rabbitmq }),
      ...(outboxRelay !== undefined && { outboxRelay }),
      ...(eventCancelledConsumer !== undefined && { eventCancelledConsumer }),
      // shortcut: closes without HTTP draining; Track E adds the full 10s SIGTERM drain (ADR-0012).
      async stop() {
        await worker.stop();
        await Promise.all([close(pub), close(internal)]);
        await eventCancelledConsumer?.stop();
        await outboxRelay?.stop();
        await rabbitmq?.close();
        await pool.end();
      },
    };
  } catch (error) {
    await ratingsWorker?.stop().catch(() => {});
    await Promise.all([
      publicServer ? close(publicServer).catch(() => {}) : Promise.resolve(),
      internalServer ? close(internalServer).catch(() => {}) : Promise.resolve(),
    ]);
    await eventCancelledConsumer?.stop().catch(() => {});
    await outboxRelay?.stop().catch(() => {});
    await rabbitmq?.close().catch(() => {});
    await pool.end().catch(() => {});
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // shortcut: console until Pino lands in Track E, replace then.
  try {
    const service = await start(loadConfig());
    console.log(
      `Places listening: public ${JSON.stringify(service.public.address())}, internal ${JSON.stringify(service.internal.address())}`,
    );

    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`Received ${signal}; shutting down Places`);
      try {
        await service.stop();
        process.exit(0);
      } catch (error) {
        console.error(error);
        process.exit(1);
      }
    };

    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    process.once('SIGINT', () => void shutdown('SIGINT'));
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
