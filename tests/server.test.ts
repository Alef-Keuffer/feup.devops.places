import { EventEmitter } from 'node:events';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Router } from 'express';
import { exportSPKI, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { logger } from '../src/logger.js';
import { createShutdownHandler, runServer, start } from '../src/server.js';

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

  it('marks draining, stops workers, and closes the pool cleanly (idempotently)', async () => {
    const firstStop = running.stop();
    const secondStop = running.stop();
    expect(secondStop).toBe(firstStop);
    expect(running.draining).toBe(true);
    await Promise.all([firstStop, secondStop]);

    expect(stopWorker).toHaveBeenCalledOnce();
    await expect(running.pool.query('SELECT 1')).rejects.toThrow();
  });

  it('drains in-flight HTTP requests before stop() resolves', async () => {
    const { publicKey } = await generateKeyPair('RS256');
    let releaseRequest: (() => void) | undefined;
    let requestEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      requestEntered = resolve;
    });

    const instance = await start(
      {
        databaseUrl: container.getConnectionUri(),
        publicPort: 0,
        internalPort: 0,
        jwt: { issuer: 'https://auth.example.test', audience: 'dcn-event-platform', publicKeyPem: await exportSPKI(publicKey) },
        ratingsRefreshIntervalMs: 300_000,
      },
      () => ({
        venues: Router().get('/slow', (_req, res) => {
          requestEntered();
          new Promise<void>((resolve) => {
            releaseRequest = resolve;
          }).then(() => {
            res.json({ drained: true });
          });
        }),
      }),
    );

    try {
      const responsePromise = fetch(`${base(instance.internal)}/venues/slow`, {
        headers: { 'x-service-name': 'events' },
      });
      await entered;

      let stopResolved = false;
      const stopPromise = instance.stop().then(() => {
        stopResolved = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(stopResolved).toBe(false);
      expect(instance.draining).toBe(true);

      releaseRequest?.();
      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ drained: true });

      await stopPromise;
      expect(stopResolved).toBe(true);
    } finally {
      releaseRequest?.();
      await instance.stop();
    }
  });

  it('tears down workers, RabbitMQ, and pool even when HTTP draining rejects and logs worker stop failures', async () => {
    const { publicKey } = await generateKeyPair('RS256');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const workerFailure = new Error('worker failed to stop');
    const failingWorker = { stop: vi.fn(async () => { throw workerFailure; }) };
    const healthyWorker = { stop: vi.fn(async () => {}) };

    const instance = await start(
      {
        databaseUrl: container.getConnectionUri(),
        publicPort: 0,
        internalPort: 0,
        jwt: { issuer: 'https://auth.example.test', audience: 'dcn-event-platform', publicKeyPem: await exportSPKI(publicKey) },
        ratingsRefreshIntervalMs: 300_000,
        rabbitmqUrl: 'amqp://127.0.0.1:1',
      },
      () => ({}),
      { workers: [failingWorker, healthyWorker] },
    );

    const rabbitmqCloseSpy = vi.spyOn(instance.rabbitmq!, 'close');
    const drainFailure = new Error('listener close failed');
    const realClose = instance.public.close.bind(instance.public);
    vi.spyOn(instance.public, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      realClose(() => cb?.(drainFailure));
      return instance.public;
    });

    try {
      await expect(instance.stop()).rejects.toThrow('listener close failed');

      expect(failingWorker.stop).toHaveBeenCalledOnce();
      expect(healthyWorker.stop).toHaveBeenCalledOnce();
      expect(rabbitmqCloseSpy).toHaveBeenCalledOnce();
      await expect(instance.pool.query('SELECT 1')).rejects.toThrow();

      expect(warnSpy).toHaveBeenCalledWith({ err: drainFailure }, 'Error draining HTTP listener');
      expect(warnSpy).toHaveBeenCalledWith({ err: workerFailure }, 'Error stopping background worker');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('initializes workers and RabbitMQ before opening HTTP listeners and wires reviewsUrl / rabbitmqUrl lifecycle', async () => {
    const { publicKey } = await generateKeyPair('RS256');
    const events: string[] = [];

    const reviewsServer = http.createServer((req, res) => {
      if (req.url === '/api/v1/ratings/venues') {
        events.push('reviews-fetch');
        res.writeHead(200, { 'content-type': 'application/json', date: new Date().toUTCString() });
        res.end('[]');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => reviewsServer.listen(0, '127.0.0.1', resolve));
    const reviewsPort = (reviewsServer.address() as AddressInfo).port;

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const instance = await start(
        {
          databaseUrl: container.getConnectionUri(),
          publicPort: 0,
          internalPort: 0,
          jwt: { issuer: 'https://auth.example.test', audience: 'dcn-event-platform', publicKeyPem: await exportSPKI(publicKey) },
          reviewsUrl: `http://127.0.0.1:${reviewsPort}`,
          ratingsRefreshIntervalMs: 300_000,
          rabbitmqUrl: 'amqp://127.0.0.1:1',
        },
        () => {
          // RabbitMQ initial connection attempt already ran before routes/HTTP listeners were created.
          expect(warnSpy).toHaveBeenCalledWith(
            expect.objectContaining({ broker: 'amqp://127.0.0.1:1' }),
            'Failed to connect to RabbitMQ; scheduling reconnect',
          );
          events.push('routes-built');
          return {};
        },
      );

      try {
        expect(instance.rabbitmq).toBeDefined();
        expect(instance.outboxRelay).toBeDefined();
        expect(instance.eventCancelledConsumer).toBeDefined();

        await vi.waitFor(() => expect(events).toContain('reviews-fetch'));
        expect(events).toContain('routes-built');

        const ready = await fetch(`${base(instance.internal)}/health/ready`);
        expect(ready.status).toBe(200);
        expect(await ready.json()).toEqual({
          status: 'ok',
          dependencies: { postgres: 'up', rabbitmq: 'degraded' },
        });
      } finally {
        await instance.stop();
      }
    } finally {
      warnSpy.mockRestore();
      await new Promise<void>((resolve) => reviewsServer.close(() => resolve()));
    }
  });

  it('rolls back partially started listeners, workers, RabbitMQ, and pool on startup failure', async () => {
    const { publicKey } = await generateKeyPair('RS256');
    const blocker: Server = http.createServer((_req, res) => res.end());
    await new Promise<void>((resolve) => blocker.listen(0, resolve));
    const occupiedPort = (blocker.address() as AddressInfo).port;
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    let capturedPool: Awaited<ReturnType<typeof start>>['pool'] | undefined;
    try {
      await expect(
        start(
          {
            databaseUrl: container.getConnectionUri(),
            publicPort: 0,
            internalPort: occupiedPort,
            jwt: { issuer: 'https://auth.example.test', audience: 'dcn-event-platform', publicKeyPem: await exportSPKI(publicKey) },
            ratingsRefreshIntervalMs: 300_000,
            rabbitmqUrl: 'amqp://127.0.0.1:1',
          },
          (pool) => {
            capturedPool = pool;
            return {};
          },
        ),
      ).rejects.toThrow(/EADDRINUSE/);

      expect(capturedPool).toBeDefined();
      await expect(capturedPool!.query('SELECT 1')).rejects.toThrow();
    } finally {
      warnSpy.mockRestore();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe('runServer signal registration', () => {
  it('registers SIGTERM and SIGINT with on (not once) so a second signal while draining does not bypass shutdown', async () => {
    const signals = new EventEmitter();
    let resolveStop!: () => void;
    const stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStop = resolve;
        }),
    );
    const exit = vi.fn();
    const closeSpy = vi.spyOn(logger, 'close').mockImplementation(() => {});

    try {
      await runServer({
        env: {
          DATABASE_URL: 'postgres://places:places@localhost:5432/places',
          JWT_ISSUER: 'https://auth.example.test',
          JWT_PUBLIC_KEY_PEM: 'pem',
        },
        startServer: (async () => ({
          public: { address: () => ({ port: 3000 }) },
          internal: { address: () => ({ port: 3001 }) },
          stop,
        })) as unknown as typeof start,
        exit,
        signals: signals as unknown as Pick<NodeJS.Process, 'on'>,
      });

      expect(signals.listenerCount('SIGTERM')).toBe(1);
      expect(signals.listenerCount('SIGINT')).toBe(1);

      // First SIGTERM starts draining; listener must remain attached for subsequent signals.
      signals.emit('SIGTERM');
      expect(stop).toHaveBeenCalledOnce();
      expect(signals.listenerCount('SIGTERM')).toBe(1);
      expect(signals.listenerCount('SIGINT')).toBe(1);

      // Second SIGTERM and SIGINT while draining are absorbed without re-entering stop() or exiting early.
      signals.emit('SIGTERM');
      signals.emit('SIGINT');
      expect(stop).toHaveBeenCalledOnce();
      expect(exit).not.toHaveBeenCalled();

      resolveStop();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
      expect(closeSpy).toHaveBeenCalledOnce();
    } finally {
      closeSpy.mockRestore();
    }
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
