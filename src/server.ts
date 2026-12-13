import type { Server } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import type { Express } from 'express';
import type pg from 'pg';
import { createApps, type Routes } from './app.js';
import { loadConfig, type Config } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { venueRoutes } from './venues/routes.js';

async function listen(app: Express, port: number): Promise<Server> {
  const server = app.listen(port);
  await once(server, 'listening');
  return server;
}

const close = (server: Server) => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));

/**
 * Creates the pool, runs the startup migrations, then opens the public and internal listeners.
 * `routes` builds the Tracks B–E routers from the pool; unset routers stay empty placeholders.
 */
export async function start(config: Config, routes: (pool: pg.Pool) => Routes = () => ({})) {
  const pool = createPool(config.databaseUrl);
  try {
    await migrate(pool);
    const apps = createApps({ jwt: config.jwt, ...routes(pool) });
    const publicServer = await listen(apps.public, config.publicPort);
    const internalServer = await listen(apps.internal, config.internalPort);
    return {
      pool,
      public: publicServer,
      internal: internalServer,
      // shortcut: closes without draining; Track D adds the SIGTERM drain (ADR-0012).
      async stop() {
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
    const { public: pub, internal } = await start(loadConfig(), (pool) => ({ venues: venueRoutes(pool) }));
    console.log(`Places listening: public ${JSON.stringify(pub.address())}, internal ${JSON.stringify(internal.address())}`);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
