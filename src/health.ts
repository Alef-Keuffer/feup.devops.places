import { Router } from 'express';
import type pg from 'pg';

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
        await Promise.race([
          pool.query({ text: 'SELECT 1', query_timeout: 1000 }),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error('PostgreSQL health check timed out')), 1000);
          }),
        ]);
      } catch {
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
