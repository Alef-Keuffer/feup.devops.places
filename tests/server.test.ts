import type { AddressInfo } from 'node:net';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Router } from 'express';
import { exportSPKI, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { logger } from '../src/logger.js';
import { createShutdownHandler, start } from '../src/server.js';

let container: StartedPostgreSqlContainer;
let running: Awaited<ReturnType<typeof start>>;
const stopWorker = vi.fn(async () => {});

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:17').start();
  const { publicKey } = await generateKeyPair('RS256');
  // Port 0 lets the OS pick free ports; loadConfig rightly refuses it.
  running = await start({
    databaseUrl: container.getConnectionUri(),
    publicPort: 0,
    internalPort: 0,
    jwt: { issuer: 'https://auth.example.test', audience: 'dcn-event-platform', publicKeyPem: await exportSPKI(publicKey) },
    ratingsRefreshIntervalMs: 300_000,
  }, (pool) => ({
    venues: Router().get('/ping', async (_req, res) => {
      res.json((await pool.query('SELECT 1 AS one')).rows[0]);
    }),
  }), {
    rabbitmqConnected: () => false,
    workers: [{ stop: stopWorker }],
  });
}, 120_000);

afterAll(async () => {
  await running?.stop();
  await container?.stop();
});

const base = (server: { address(): unknown }) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

describe('start', () => {
  it('migrates the database before listening', async () => {
    const { rows } = await running.pool.query('SELECT version FROM schema_migrations');
    expect(rows).toEqual([{ version: '001_initial_schema.sql' }]);
  });

  it('starts both listeners', async () => {
    expect((await fetch(`${base(running.internal)}/health/live`)).status).toBe(200);
    const ready = await fetch(`${base(running.internal)}/health/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({
      status: 'ok',
      dependencies: { postgres: 'up', rabbitmq: 'degraded' },
    });
    expect((await fetch(`${base(running.public)}/health/live`)).status).toBe(404);
    expect((await fetch(`${base(running.public)}/health/ready`)).status).toBe(404);
    expect((await fetch(`${base(running.public)}/venues`)).status).toBe(401);
  });

  it('mounts the routers the routes factory builds from the pool', async () => {
    const res = await fetch(`${base(running.internal)}/venues/ping`, { headers: { 'x-service-name': 'events' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ one: 1 });
  });

  it('mounts Tracks B and C default routers when no custom routes factory is passed', async () => {
    const { publicKey } = await generateKeyPair('RS256');
    const defaultRunning = await start({
      databaseUrl: container.getConnectionUri(),
      publicPort: 0,
      internalPort: 0,
      jwt: { issuer: 'https://auth.example.test', audience: 'dcn-event-platform', publicKeyPem: await exportSPKI(publicKey) },
      ratingsRefreshIntervalMs: 300_000,
    });
    try {
      const venuesRes = await fetch(`${base(defaultRunning.internal)}/venues`, {
        headers: { 'x-service-name': 'events' },
      });
      expect(venuesRes.status).toBe(200);
      expect(await venuesRes.json()).toEqual([]);

      const bookingsRes = await fetch(
        `${base(defaultRunning.internal)}/bookings?eventId=00000000-0000-4000-8000-000000000001`,
        { headers: { 'x-service-name': 'events' } },
      );
      expect(bookingsRes.status).toBe(200);
      expect(await bookingsRes.json()).toEqual([]);
    } finally {
      await defaultRunning.stop();
    }
  });

  it('marks draining, stops workers, and closes the pool cleanly', async () => {
    const stopping = running.stop();
    expect(running.draining).toBe(true);
    await stopping;

    expect(stopWorker).toHaveBeenCalledOnce();
    await expect(running.pool.query('SELECT 1')).rejects.toThrow();
  });
});

describe('createShutdownHandler', () => {
  it('calls logger.close() after stop() resolves and exits with 0', async () => {
    const order: string[] = [];
    const closeSpy = vi.spyOn(logger, 'close').mockImplementation(() => {
      order.push('logger.close');
    });
    const stop = vi.fn(async () => {
      order.push('stop');
    });
    const exit = vi.fn(() => {
      order.push('exit');
    });

    try {
      const shutdown = createShutdownHandler(stop, exit);
      await shutdown('SIGTERM');

      expect(stop).toHaveBeenCalledOnce();
      expect(closeSpy).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledWith(0);
      expect(order).toEqual(['stop', 'logger.close', 'exit']);
    } finally {
      closeSpy.mockRestore();
    }
  });

  it('calls logger.close() after stop() rejects and exits with 1', async () => {
    const order: string[] = [];
    const closeSpy = vi.spyOn(logger, 'close').mockImplementation(() => {
      order.push('logger.close');
    });
    const stop = vi.fn(async () => {
      order.push('stop');
      throw new Error('drain failed');
    });
    const exit = vi.fn(() => {
      order.push('exit');
    });

    try {
      const shutdown = createShutdownHandler(stop, exit);
      await shutdown('SIGINT');

      expect(stop).toHaveBeenCalledOnce();
      expect(closeSpy).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledWith(1);
      expect(order).toEqual(['stop', 'logger.close', 'exit']);
    } finally {
      closeSpy.mockRestore();
    }
  });

  it('ignores duplicate signals after the first shutdown starts', async () => {
    const closeSpy = vi.spyOn(logger, 'close').mockImplementation(() => {});
    const stop = vi.fn(async () => {});
    const exit = vi.fn();

    try {
      const shutdown = createShutdownHandler(stop, exit);
      await shutdown('SIGTERM');
      await shutdown('SIGINT');

      expect(stop).toHaveBeenCalledOnce();
      expect(closeSpy).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledOnce();
    } finally {
      closeSpy.mockRestore();
    }
  });
});
