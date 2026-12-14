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

let activeLogger: ServiceLogger = createLogger();

/**
 * Shared service logger proxy that always delegates to the active Pino instance.
 * Using a stable `const` proxy instead of a reassigned `export let` ensures OpenTelemetry's
 * ESM loader hook (`import-in-the-middle`, which snapshots module exports) never pins callers
 * to the pre-`configureLogger()` stdout-only instance.
 */
export const logger: ServiceLogger = new Proxy({} as ServiceLogger, {
  get(_target, prop) {
    const value = Reflect.get(activeLogger, prop, activeLogger);
    return typeof value === 'function' ? value.bind(activeLogger) : value;
  },
  set(_target, prop, value) {
    return Reflect.set(activeLogger, prop, value, activeLogger);
  },
  defineProperty(_target, prop, descriptor) {
    return Reflect.defineProperty(activeLogger, prop, descriptor);
  },
  deleteProperty(_target, prop) {
    return Reflect.deleteProperty(activeLogger, prop);
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(activeLogger, prop);
  },
  has(_target, prop) {
    return Reflect.has(activeLogger, prop);
  },
  ownKeys() {
    return Reflect.ownKeys(activeLogger);
  },
  getPrototypeOf() {
    return Reflect.getPrototypeOf(activeLogger);
  },
});

/** Reconfigures the shared service logger from validated config (closing the previous instance). */
export function configureLogger(lokiUrl?: string): ServiceLogger {
  const previous = activeLogger;
  activeLogger = createLogger(lokiUrl);
  previous.close();
  return activeLogger;
}

export function withRequestLogContext<T>(correlationId: string, callback: () => T): T {
  return requestLogs.run({ correlationId, logger: activeLogger.child({ correlationId }) }, callback);
}

export function requestLogger(): Logger {
  return requestLogs.getStore()?.logger ?? logger;
}

export function currentCorrelationId(): string | undefined {
  return requestLogs.getStore()?.correlationId;
}
