import { AsyncLocalStorage } from 'node:async_hooks';
import pino, { type Logger } from 'pino';

interface RequestLogContext {
  correlationId: string;
  logger: Logger;
}

const replica = process.env.HOSTNAME ?? 'unknown';
const requestLogs = new AsyncLocalStorage<RequestLogContext>();

/** Create the service logger, writing JSON to stdout and optionally to Loki. */
export function createLogger(lokiUrl = process.env.LOKI_URL): Logger {
  if (!lokiUrl) return pino({ base: { replica } });

  const transport = pino.transport({
    targets: [
      { target: 'pino/file', options: { destination: 1 } },
      {
        target: 'pino-loki',
        options: { host: lokiUrl, labels: { application: 'places' }, propsToLabels: ['replica'] },
      },
    ],
  });
  return pino({ base: { replica } }, transport);
}

export const logger = createLogger();

export function withRequestLogContext<T>(correlationId: string, callback: () => T): T {
  return requestLogs.run({ correlationId, logger: logger.child({ correlationId }) }, callback);
}

export function requestLogger(): Logger {
  return requestLogs.getStore()?.logger ?? logger;
}

export function currentCorrelationId(): string | undefined {
  return requestLogs.getStore()?.correlationId;
}
