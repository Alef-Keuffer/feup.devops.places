import { afterEach, describe, expect, it } from 'vitest';
import { createLogger, requestLogger, withRequestLogContext } from '../src/logger.js';

const previousLokiUrl = process.env.LOKI_URL;

afterEach(() => {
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
});
