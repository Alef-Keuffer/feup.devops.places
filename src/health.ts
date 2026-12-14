import { Router } from 'express';
import type pg from 'pg';
import { requestLogger } from './logger.js';

export interface HealthState {
  isDraining(): boolean;
  rabbitmqConnected(): boolean;
}

/** Operational health checks mounted only on the internal listener. */
export function healthRoutes(pool: pg.Pool, state: HealthState): Router {
  return Router()
    .get('/health/live', (_req, res) => {
      if (state.isDraining()) return res.status(503).json({ status: 'unavailable' });
      return res.json({ status: 'ok' });
    })
    .get('/health/ready', async (_req, res) => {
      if (state.isDraining()) return res.status(503).json({ status: 'unavailable' });

      let timeout: NodeJS.Timeout | undefined;
      try {
        const query = pool.query('SELECT 1');
        // Prevent an unhandled rejection if the query fails after the timeout wins the race.
        query.catch(() => {});
        await Promise.race([
          query,
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error('PostgreSQL health check timed out')), 1000);
            timeout.unref();
          }),
        ]);
      } catch (err) {
        requestLogger().warn({ err }, 'PostgreSQL readiness check failed');
        return res.status(503).json({ status: 'unavailable', dependencies: { postgres: 'down' } });
      } finally {
        if (timeout) clearTimeout(timeout);
      }

      if (state.isDraining()) return res.status(503).json({ status: 'unavailable' });
      return res.json({
        status: 'ok',
        dependencies: { postgres: 'up', rabbitmq: state.rabbitmqConnected() ? 'up' : 'degraded' },
      });
    });
}
