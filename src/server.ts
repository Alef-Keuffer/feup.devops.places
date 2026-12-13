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
  try {
    await migrate(pool);
    const apps = createApps({ jwt: config.jwt, ...routes(pool) });
    const publicServer = await listen(apps.public, config.publicPort);
    const internalServer = await listen(apps.internal, config.internalPort);
    const ratingsWorker = startRatingsRefreshWorker(pool, {
      reviewsUrl: config.reviewsUrl,
      intervalMs: config.ratingsRefreshIntervalMs,
    });
    return {
      pool,
      public: publicServer,
      internal: internalServer,
      // shortcut: closes without draining; Track D adds the SIGTERM drain (ADR-0012).
      async stop() {
        await ratingsWorker.stop();
        await Promise.all([close(publicServer), close(internalServer)]);
        await pool.end();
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
    const { public: pub, internal } = await start(loadConfig());
    console.log(`Places listening: public ${JSON.stringify(pub.address())}, internal ${JSON.stringify(internal.address())}`);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
