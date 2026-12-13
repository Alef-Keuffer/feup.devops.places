import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { healthRoutes } from '../src/health.js';

let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;

afterEach(async () => {
  if (!server) return;
  const listener = server;
  if (!listener) return;
  await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  server = undefined;
});

async function listen(pool: pg.Pool, isDraining: () => boolean) {
  const app = express();
  app.use(healthRoutes(pool, { isDraining, rabbitmqConnected: () => false }));
  const listener = await new Promise<Server>((resolve) => {
    const listeningServer = app.listen(0, () => resolve(listeningServer));
  });
  server = listener;
  return `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
}

function poolWithQuery(query: ReturnType<typeof vi.fn>): pg.Pool {
  return { query } as unknown as pg.Pool;
}

describe('health readiness', () => {
  it('returns 503 when PostgreSQL rejects the health query', async () => {
    const query = vi.fn(async () => {
      throw new Error('database unavailable');
    });
    const base = await listen(poolWithQuery(query), () => false);

    const response = await fetch(`${base}/health/ready`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable', dependencies: { postgres: 'down' } });
    expect(query).toHaveBeenCalledWith('SELECT 1');
  });

  it('returns 503 when the PostgreSQL health query times out', async () => {
    const query = vi.fn(() => new Promise<never>(() => {}));
    const base = await listen(poolWithQuery(query), () => false);

    const response = await fetch(`${base}/health/ready`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable', dependencies: { postgres: 'down' } });
  });

  it('returns 503 immediately while draining without querying PostgreSQL', async () => {
    const query = vi.fn(async () => ({ rows: [{ '?column?': 1 }] }));
    let draining = false;
    const base = await listen(poolWithQuery(query), () => draining);

    draining = true;
    const live = await fetch(`${base}/health/live`);
    expect(live.status).toBe(503);
    const ready = await fetch(`${base}/health/ready`);
    expect(ready.status).toBe(503);
    expect(query).not.toHaveBeenCalled();
  });
});
