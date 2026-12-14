import { AsyncLocalStorage } from 'node:async_hooks';
import pino, { type DestinationStream, type Logger } from 'pino';

interface RequestLogContext {
  correlationId: string;
  logger: Logger;
}

export interface ServiceLogger extends Logger {
  close(): void;
}

export const REDACT_PATHS = [
  'authorization',
  'Authorization',
  'password',
  'token',
  '*.authorization',
  '*.Authorization',
  '*.password',
  '*.token',
  '*.*.authorization',
  '*.*.Authorization',
  '*.*.password',
  '*.*.token',
] as const;

const replica = process.env.HOSTNAME ?? 'unknown';
const requestLogs = new AsyncLocalStorage<RequestLogContext>();

/** Create a service logger, writing JSON to stdout (or `destination`) and optionally to Loki. */
export function createLogger(lokiUrl?: string, destination?: DestinationStream): ServiceLogger {
  const options = { base: { replica }, redact: [...REDACT_PATHS] };
  if (!lokiUrl) {
    return Object.assign(destination ? pino(options, destination) : pino(options), { close() {} });
  }

  const transport = pino.transport({
    targets: [
      { target: 'pino/file', options: { destination: 1 } },
      {
        target: 'pino-loki',
        options: { host: lokiUrl, labels: { application: 'places' }, propsToLabels: ['replica'] },
      },
    ],
  });
  return Object.assign(pino(options, transport), { close: () => transport.end() });
}

export let logger: ServiceLogger = createLogger();

/** Reconfigures the shared service logger from validated config (closing the previous instance). */
export function configureLogger(lokiUrl?: string): ServiceLogger {
  const previous = logger;
  logger = createLogger(lokiUrl);
  previous.close();
  return logger;
}

export function withRequestLogContext<T>(correlationId: string, callback: () => T): T {
  return requestLogs.run({ correlationId, logger: logger.child({ correlationId }) }, callback);
}

export function requestLogger(): Logger {
  return requestLogs.getStore()?.logger ?? logger;
}

export function currentCorrelationId(): string | undefined {
  return requestLogs.getStore()?.correlationId;
}
