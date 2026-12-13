import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { insertOutboxMessage } from '../src/bookings/outbox.js';
import { createLogger, logger, requestLogger, withRequestLogContext } from '../src/logger.js';

const previousLokiUrl = process.env.LOKI_URL;

afterEach(() => {
  vi.restoreAllMocks();
  if (previousLokiUrl === undefined) delete process.env.LOKI_URL;
  else process.env.LOKI_URL = previousLokiUrl;
});

describe('observability logging', () => {
  it('initializes JSON logging with Loki disabled or enabled', () => {
    delete process.env.LOKI_URL;
    const stdoutLogger = createLogger();
    expect(typeof stdoutLogger.info).toBe('function');
    stdoutLogger.close();

    process.env.LOKI_URL = 'http://127.0.0.1:3100';
    const lokiLogger = createLogger();
    expect(typeof lokiLogger.info).toBe('function');
    lokiLogger.close();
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
});
