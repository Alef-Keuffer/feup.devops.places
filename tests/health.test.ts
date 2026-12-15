import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { healthRoutes } from '../src/health.js';
import { logger } from '../src/logger.js';

let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (!server) return;
  const listener = server;
  await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  server = undefined;
});

async function listen(
  pool: pg.Pool,
  isDraining: () => boolean,
  rabbitmqConnected: () => boolean = () => false,
) {
  const app = express();
  app.use(healthRoutes(pool, { isDraining, rabbitmqConnected }));
  const listener = await new Promise<Server>((resolve) => {
    const listeningServer = app.listen(0, () => resolve(listeningServer));
  });
  server = listener;
  return `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
}

function poolWithQuery(query: ReturnType<typeof vi.fn>): pg.Pool {
  return { query } as unknown as pg.Pool;
}

describe('health probes', () => {
  it('returns 200 JSON body on /health/live when healthy', async () => {
    const query = vi.fn(async () => ({ rows: [{ '?column?': 1 }] }));
    const base = await listen(poolWithQuery(query), () => false);

    const response = await fetch(`${base}/health/live`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(query).not.toHaveBeenCalled();
  });

  it('returns 200 with rabbitmq: "up" on /health/ready when both dependencies are healthy', async () => {
    const query = vi.fn(async () => ({ rows: [{ '?column?': 1 }] }));
    const base = await listen(poolWithQuery(query), () => false, () => true);

    const response = await fetch(`${base}/health/ready`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'ok',
      dependencies: { postgres: 'up', rabbitmq: 'up' },
    });
    expect(query).toHaveBeenCalledWith('SELECT 1');
  });

  it('returns 503 and logs via Pino when PostgreSQL rejects the health query', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const dbError = new Error('database unavailable');
    const query = vi.fn(async () => {
      throw dbError;
    });
    const base = await listen(poolWithQuery(query), () => false);

    const response = await fetch(`${base}/health/ready`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable', dependencies: { postgres: 'down' } });
    expect(query).toHaveBeenCalledWith('SELECT 1');
    expect(warnSpy).toHaveBeenCalledWith({ err: dbError }, 'PostgreSQL readiness check failed');
  });

  it('returns 503 without unhandledRejection when the health query rejects after the 1000 ms timeout', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    let rejectQuery!: (error: Error) => void;
    const query = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectQuery = reject;
        }),
    );

    try {
      const base = await listen(poolWithQuery(query), () => false);

      const response = await fetch(`${base}/health/ready`);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ status: 'unavailable', dependencies: { postgres: 'down' } });
      expect(warnSpy).toHaveBeenCalledWith(
        { err: expect.objectContaining({ message: 'PostgreSQL health check timed out' }) },
        'PostgreSQL readiness check failed',
      );

      // Reject the late SELECT 1 query after the timeout already won the race.
      rejectQuery(new Error('late connection reset'));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('returns 503 when draining starts mid-query', async () => {
    let resolveQuery!: (value: { rows: Array<{ '?column?': number }> }) => void;
    const query = vi.fn(
      () =>
        new Promise<{ rows: Array<{ '?column?': number }> }>((resolve) => {
          resolveQuery = resolve;
        }),
    );
    let draining = false;
    const base = await listen(poolWithQuery(query), () => draining, () => true);

    const responsePromise = fetch(`${base}/health/ready`);
    await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());

    draining = true;
    resolveQuery({ rows: [{ '?column?': 1 }] });

    const response = await responsePromise;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable' });
  });

  it('returns 503 immediately while draining without querying PostgreSQL', async () => {
    const query = vi.fn(async () => ({ rows: [{ '?column?': 1 }] }));
    let draining = false;
    const base = await listen(poolWithQuery(query), () => draining);

    draining = true;
    const live = await fetch(`${base}/health/live`);
    expect(live.status).toBe(503);
    expect(await live.json()).toEqual({ status: 'unavailable' });
    const ready = await fetch(`${base}/health/ready`);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toEqual({ status: 'unavailable' });
    expect(query).not.toHaveBeenCalled();
  });
});
