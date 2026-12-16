import { Writable } from 'node:stream';
import { context, trace } from '@opentelemetry/api';
import { node, tracing } from '@opentelemetry/sdk-node';
import type { Request, Response } from 'express';
import type pg from 'pg';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { insertOutboxMessage } from '../src/bookings/outbox.js';
import { readCorrelationId } from '../src/bookings/routes.js';
import { configureLogger, createLogger, logger, requestLogger, withRequestLogContext } from '../src/logger.js';
import { correlationIdMiddleware, metricsPayload, setOutboxPending, setRabbitmqConnected } from '../src/metrics.js';
import { runServer } from '../src/server.js';
import { refreshRatingsOnce, sanitizeReviewsUrl } from '../src/workers/refresh-ratings.js';

const previousLokiUrl = process.env.LOKI_URL;

afterEach(() => {
  vi.restoreAllMocks();
  setOutboxPending(0);
  setRabbitmqConnected(false);
  if (previousLokiUrl === undefined) delete process.env.LOKI_URL;
  else process.env.LOKI_URL = previousLokiUrl;
});

describe('observability logging', () => {
  it('ignores raw process.env.LOKI_URL by default and enables Loki only when passed explicitly', () => {
    const transportSpy = vi.spyOn(pino, 'transport');
    process.env.LOKI_URL = 'not-a-valid-url';
    const stdoutLogger = createLogger();
    expect(typeof stdoutLogger.info).toBe('function');
    expect(transportSpy).not.toHaveBeenCalled();
    stdoutLogger.close();

    const lokiLogger = createLogger('http://127.0.0.1:3100');
    expect(typeof lokiLogger.info).toBe('function');
    expect(transportSpy).toHaveBeenCalledTimes(1);
    lokiLogger.close();
  });

  it('redacts authorization, password, and token fields in top-level and nested log objects', () => {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });
    const testLogger = createLogger(undefined, destination);
    testLogger.info(
      {
        authorization: 'Bearer top-secret',
        Authorization: 'Bearer upper-secret',
        password: 'db-password',
        token: 'jwt-token',
        headers: { authorization: 'Bearer nested-secret' },
        req: { headers: { authorization: 'Bearer req-secret' } },
        credentials: { password: 'nested-password', token: 'nested-token' },
        safeField: 'visible-value',
      },
      'Sensitive log test',
    );
    testLogger.close();

    const raw = lines.join('');
    expect(raw).not.toContain('top-secret');
    expect(raw).not.toContain('upper-secret');
    expect(raw).not.toContain('db-password');
    expect(raw).not.toContain('jwt-token');
    expect(raw).not.toContain('nested-secret');
    expect(raw).not.toContain('req-secret');
    expect(raw).not.toContain('nested-password');
    expect(raw).not.toContain('nested-token');

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      replica: process.env.HOSTNAME ?? 'unknown',
      authorization: '[Redacted]',
      Authorization: '[Redacted]',
      password: '[Redacted]',
      token: '[Redacted]',
      headers: { authorization: '[Redacted]' },
      req: { headers: { authorization: '[Redacted]' } },
      credentials: { password: '[Redacted]', token: '[Redacted]' },
      safeField: 'visible-value',
    });
  });

  it('updates places_outbox_pending and places_rabbitmq_connected gauges in Prometheus exposition', async () => {
    setOutboxPending(7);
    setRabbitmqConnected(true);
    const activeExposition = await metricsPayload();
    expect(activeExposition).toContain('places_outbox_pending 7');
    expect(activeExposition).toContain('places_rabbitmq_connected 1');

    setOutboxPending(0);
    setRabbitmqConnected(false);
    const idleExposition = await metricsPayload();
    expect(idleExposition).toContain('places_outbox_pending 0');
    expect(idleExposition).toContain('places_rabbitmq_connected 0');
  });

  it('exposes every message counter series from the start, so increase() counts the first message', async () => {
    const exposition = await metricsPayload();
    for (const type of ['BookingConfirmed', 'BookingCancelled']) {
      expect(exposition).toContain(`places_messages_published_total{type="${type}"} 0`);
    }
    for (const result of ['cancelled', 'ignored', 'rejected', 'requeued']) {
      expect(exposition).toContain(`places_messages_consumed_total{type="EventCancelled",result="${result}"} 0`);
    }
  });

  it('trims X-Correlation-Id in readCorrelationId and falls back to currentCorrelationId when whitespace-only', () => {
    const reqWithHeader = (value?: string) =>
      ({ header: (name: string) => (name.toLowerCase() === 'x-correlation-id' ? value : undefined) }) as unknown as Request;

    expect(readCorrelationId(reqWithHeader('  corr-trimmed-123 \t '))).toBe('corr-trimmed-123');
    expect(readCorrelationId(reqWithHeader('   '))).toBeNull();

    const fallback = withRequestLogContext('corr-from-context', () => readCorrelationId(reqWithHeader('  \t  ')));
    expect(fallback).toBe('corr-from-context');

    const explicit = withRequestLogContext('corr-from-context', () => readCorrelationId(reqWithHeader('  corr-header  ')));
    expect(explicit).toBe('corr-header');
  });

  it('routes Ratings refresh warnings through Pino with replica and strips URL userinfo', async () => {
    expect(sanitizeReviewsUrl('http://alice:supersecret@reviews.internal:8000/api/v1/ratings/venues')).toBe(
      'http://reviews.internal:8000/api/v1/ratings/venues',
    );
    expect(sanitizeReviewsUrl('not-a-url')).toBe('<invalid-reviews-url>');

    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pinoWarnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const dummyPool = {} as unknown as pg.Pool;

    const ok = await refreshRatingsOnce(dummyPool, 'http://alice:supersecret@127.0.0.1:1', { timeoutMs: 100 });
    expect(ok).toBe(false);
    expect(consoleWarnSpy).not.toHaveBeenCalled();
    expect(pinoWarnSpy).toHaveBeenCalledTimes(1);

    const [context, msg] = pinoWarnSpy.mock.calls[0] as [Record<string, unknown>, string];
    expect(msg).toBe('Failed to fetch Venue Ratings from Reviews');
    expect(context.url).toBe('http://127.0.0.1:1/api/v1/ratings/venues');
    expect(JSON.stringify(context)).not.toContain('alice');
    expect(JSON.stringify(context)).not.toContain('supersecret');
    expect(logger.bindings()).toMatchObject({ replica: process.env.HOSTNAME ?? 'unknown' });
  });

  it('validates LOKI_URL before enabling Loki and flushes logger.close() on fatal startup failure', async () => {
    const order: string[] = [];
    const fatalSpy = vi.spyOn(logger, 'fatal').mockImplementation(() => {
      order.push('fatal');
    });
    const closeSpy = vi.spyOn(logger, 'close').mockImplementation(() => {
      order.push('close');
    });
    const transportSpy = vi.spyOn(pino, 'transport');
    const startServer = vi.fn();
    const exit = vi.fn(() => {
      order.push('exit');
    });

    await runServer({
      env: {
        DATABASE_URL: 'postgres://places:places@localhost:5432/places',
        JWT_ISSUER: 'https://auth.example.test',
        JWT_PUBLIC_KEY_PEM: 'pem',
        LOKI_URL: 'not-a-url',
      },
      startServer,
      exit,
    });

    expect(transportSpy).not.toHaveBeenCalled();
    expect(startServer).not.toHaveBeenCalled();
    expect(fatalSpy).toHaveBeenCalledOnce();
    expect(closeSpy).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
    expect(order).toEqual(['fatal', 'close', 'exit']);
  });

  it('configures Loki from validated config.lokiUrl and flushes logger.close() when start() throws', async () => {
    const order: string[] = [];
    const exit = vi.fn(() => {
      order.push('exit');
    });
    const startServer = vi.fn(async () => {
      vi.spyOn(logger, 'fatal').mockImplementation(() => {
        order.push('fatal');
      });
      const origClose = logger.close.bind(logger);
      vi.spyOn(logger, 'close').mockImplementation(() => {
        order.push('close');
        origClose();
      });
      throw new Error('database unreachable');
    });

    try {
      await runServer({
        env: {
          DATABASE_URL: 'postgres://places:places@localhost:5432/places',
          JWT_ISSUER: 'https://auth.example.test',
          JWT_PUBLIC_KEY_PEM: 'pem',
          LOKI_URL: 'http://127.0.0.1:3100',
        },
        startServer,
        exit,
      });

      expect(startServer).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledWith(1);
      expect(order).toEqual(['fatal', 'close', 'exit']);
    } finally {
      configureLogger();
    }
  });

  it('tags the span active in the correlation middleware with correlation_id so Tempo finds a request trace by its X-Correlation-Id', async () => {
    const exporter = new tracing.InMemorySpanExporter();
    const provider = new node.NodeTracerProvider({ spanProcessors: [new tracing.SimpleSpanProcessor(exporter)] });
    provider.register();
    try {
      const req = { get: (name: string) => (name.toLowerCase() === 'x-correlation-id' ? ' trace-me-190 ' : undefined) } as unknown as Request;
      const res = { setHeader: () => res } as unknown as Response;
      trace.getTracer('test').startActiveSpan('GET /ping', (span) => {
        correlationIdMiddleware(req, res, () => {});
        span.end();
      });
      expect(exporter.getFinishedSpans()[0]?.attributes).toMatchObject({ correlation_id: 'trace-me-190' });
    } finally {
      await provider.shutdown();
      trace.disable();
      context.disable();
    }
  });

  it("answers the request's trace in a W3C traceresponse header, so the O2 demo can link straight to its spans", async () => {
    const exporter = new tracing.InMemorySpanExporter();
    const provider = new node.NodeTracerProvider({ spanProcessors: [new tracing.SimpleSpanProcessor(exporter)] });
    provider.register();
    try {
      const headers: Record<string, string> = {};
      const req = { get: () => undefined } as unknown as Request;
      const res = { setHeader: (name: string, value: string) => ((headers[name.toLowerCase()] = value), res) } as unknown as Response;
      trace.getTracer('test').startActiveSpan('GET /ping', (span) => {
        correlationIdMiddleware(req, res, () => {});
        span.end();
      });
      const { traceId, spanId } = exporter.getFinishedSpans()[0]!.spanContext();
      expect(headers.traceresponse).toBe(`00-${traceId}-${spanId}-01`);
    } finally {
      await provider.shutdown();
      trace.disable();
      context.disable();
    }
  });

  it('sends no traceresponse header when no span is recording the request', () => {
    const headers: Record<string, string> = {};
    const req = { get: () => undefined } as unknown as Request;
    const res = { setHeader: (name: string, value: string) => ((headers[name.toLowerCase()] = value), res) } as unknown as Response;
    correlationIdMiddleware(req, res, () => {});
    expect(headers.traceresponse).toBeUndefined();
    expect(headers['x-correlation-id']).toBeDefined();
  });

  it('binds the correlation ID and replica to the request child logger', async () => {
    const bindings = await withRequestLogContext('trace-from-client', async () => {
      await Promise.resolve();
      return requestLogger().bindings();
    });

    expect(bindings).toMatchObject({
      correlationId: 'trace-from-client',
      replica: process.env.HOSTNAME ?? 'unknown',
    });
  });

  it('emits a structured Pino info log with messageId, type, correlationId, and replica on outbox writes', async () => {
    const correlationId = 'corr-outbox-write-1';
    const childLogger = logger.child({ correlationId });
    const infoSpy = vi.spyOn(childLogger, 'info');
    vi.spyOn(logger, 'child').mockReturnValue(childLogger as never);

    const query = vi.fn().mockResolvedValue({ rows: [] });
    const client = { query } as unknown as pg.PoolClient;

    await withRequestLogContext(correlationId, async () => {
      await insertOutboxMessage(client, {
        type: 'BookingConfirmed',
        payload: { bookingId: 'booking-1' },
        correlationId,
      });
    });

    expect(query).toHaveBeenCalledTimes(1);
    const insertedMessageId = query.mock.calls[0]?.[1]?.[0] as string;
    expect(typeof insertedMessageId).toBe('string');

    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith(
      {
        messageId: insertedMessageId,
        type: 'BookingConfirmed',
        correlationId,
      },
      'Wrote outbox message',
    );
    expect(childLogger.bindings()).toMatchObject({
      correlationId,
      replica: process.env.HOSTNAME ?? 'unknown',
    });
  });

  it('omits correlationId from the outbox write log when correlationId is null', async () => {
    const infoSpy = vi.spyOn(logger, 'info');
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const client = { query } as unknown as pg.PoolClient;

    await insertOutboxMessage(client, {
      type: 'BookingCancelled',
      payload: { bookingId: 'booking-2' },
      correlationId: null,
    });

    const insertedMessageId = query.mock.calls[0]?.[1]?.[0] as string;
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith(
      {
        messageId: insertedMessageId,
        type: 'BookingCancelled',
      },
      'Wrote outbox message',
    );
    expect(logger.bindings()).toMatchObject({
      replica: process.env.HOSTNAME ?? 'unknown',
    });
  });

  it('delegates through a captured logger reference after configureLogger() (OTel ESM hook safety)', () => {
    const captured = logger;
    const configured = configureLogger();
    try {
      const infoSpy = vi.spyOn(configured, 'info').mockImplementation(() => {});
      captured.info({ seq: '1' }, 'Published outbox message');
      expect(infoSpy).toHaveBeenCalledOnce();
      expect(infoSpy).toHaveBeenCalledWith({ seq: '1' }, 'Published outbox message');
    } finally {
      configureLogger();
    }
  });
});
