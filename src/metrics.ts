import { randomUUID } from 'node:crypto';
import { isSpanContextValid, trace } from '@opentelemetry/api';
import { Histogram, Counter, Gauge, Registry } from 'prom-client';
import type { Request, RequestHandler, Response } from 'express';
import type { OutboxMessageType } from './bookings/outbox.js';
import { requestLogger, withRequestLogContext } from './logger.js';

const registry = new Registry();
const requestCount = new Counter({
  name: 'http_requests_total',
  help: 'Total number of completed HTTP requests.',
  labelNames: ['method', 'route', 'status_code', 'listener'] as const,
  registers: [registry],
});
const requestErrors = new Counter({
  name: 'http_request_errors_total',
  help: 'Total number of completed HTTP requests with a 4xx or 5xx status.',
  labelNames: ['method', 'route', 'status_class', 'listener'] as const,
  registers: [registry],
});
const requestDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds.',
  labelNames: ['method', 'route', 'status_code'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
  registers: [registry],
});
export const outboxPending = new Gauge({
  name: 'places_outbox_pending',
  help: 'Number of pending outbox messages.',
  registers: [registry],
});
export const rabbitmqConnected = new Gauge({
  name: 'places_rabbitmq_connected',
  help: 'Whether the RabbitMQ connection is established (0 or 1).',
  registers: [registry],
});
const messagesPublished = new Counter({
  name: 'places_messages_published_total',
  help: 'Outbox messages published to RabbitMQ and confirmed by the broker.',
  labelNames: ['type'] as const,
  registers: [registry],
});
const messagesConsumed = new Counter({
  name: 'places_messages_consumed_total',
  help: 'RabbitMQ messages consumed, by outcome.',
  labelNames: ['type', 'result'] as const,
  registers: [registry],
});
outboxPending.set(0);
rabbitmqConnected.set(0);
// A series that first appears at 1 has no earlier sample, so increase() would miss the first message.
for (const type of ['BookingConfirmed', 'BookingCancelled'] satisfies OutboxMessageType[]) {
  messagesPublished.labels(type).inc(0);
}
for (const result of ['cancelled', 'ignored', 'rejected', 'requeued'] satisfies MessageConsumedResult[]) {
  messagesConsumed.labels('EventCancelled', result).inc(0);
}

export function setOutboxPending(value: number): void {
  outboxPending.set(value);
}

export function setRabbitmqConnected(connected: boolean): void {
  rabbitmqConnected.set(connected ? 1 : 0);
}

export function recordMessagePublished(type: string): void {
  messagesPublished.labels(type).inc();
}

export type MessageConsumedResult = 'cancelled' | 'ignored' | 'rejected' | 'requeued';

export function recordMessageConsumed(type: string, result: MessageConsumedResult): void {
  messagesConsumed.labels(type, result).inc();
}

const OPERATIONAL_PROBE_ROUTES = new Set(['/health/live', '/health/ready', '/metrics']);

/** Preserves the mounted sub-router prefix (`req.baseUrl`) so errors unwinding out of sub-routers keep full route templates. */
export const preserveRouteBaseUrl: RequestHandler = (req, res, next) => {
  res.locals.routeBaseUrl = req.baseUrl;
  next();
};

export function routeLabel(req: Request, res?: Response): string {
  const route = req.route?.path;
  if (route === undefined) return 'unmatched';
  const savedBaseUrl = typeof res?.locals.routeBaseUrl === 'string' ? res.locals.routeBaseUrl : '';
  const baseUrl = req.baseUrl || savedBaseUrl;
  const routePath = Array.isArray(route) ? route.join('|') : route;
  const combined = `${baseUrl}${routePath}` || '/';
  return combined.length > 1 ? combined.replace(/\/+$/, '') || '/' : combined;
}

export function requestMetrics(listener: 'public' | 'internal'): RequestHandler {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    res.once('finish', () => {
      const route = routeLabel(req, res);
      const statusCode = String(res.statusCode);
      const durationSeconds = Number(process.hrtime.bigint() - started) / 1e9;
      requestCount.labels(req.method, route, statusCode, listener).inc();
      if (res.statusCode >= 400) {
        requestErrors.labels(req.method, route, `${Math.floor(res.statusCode / 100)}xx`, listener).inc();
      }
      requestDuration.labels(req.method, route, statusCode).observe(durationSeconds);
      const requestLog = requestLogger();
      const log =
        res.statusCode >= 500
          ? requestLog.error
          : res.statusCode >= 400
            ? requestLog.warn
            : res.statusCode >= 200 && res.statusCode < 300 && OPERATIONAL_PROBE_ROUTES.has(route)
              ? requestLog.debug
              : requestLog.info;
      log.call(requestLog, { method: req.method, route, statusCode, listener, durationSeconds }, 'HTTP request completed');
    });
    next();
  };
}

export const correlationIdMiddleware: RequestHandler = (req, res, next) => {
  const incoming = req.get('X-Correlation-Id')?.trim();
  const correlationId = incoming && incoming.length > 0 ? incoming : randomUUID();
  res.setHeader('X-Correlation-Id', correlationId);
  // Tempo cannot search the logs, so the Request trace dashboard finds the trace by this span attribute.
  const span = trace.getActiveSpan();
  span?.setAttribute('correlation_id', correlationId);
  // W3C Trace Context Level 2 `traceresponse`: the O2 demo links to this request's trace without searching Tempo.
  const spanContext = span?.spanContext();
  if (spanContext && isSpanContextValid(spanContext)) {
    const { traceId, spanId, traceFlags } = spanContext;
    res.setHeader('traceresponse', `00-${traceId}-${spanId}-${traceFlags.toString(16).padStart(2, '0')}`);
  }
  withRequestLogContext(correlationId, next);
};

export async function metricsPayload(): Promise<string> {
  return registry.metrics();
}

export const metricsContentType = registry.contentType;

export const metricsHandler: RequestHandler = async (_req, res) => {
  res.setHeader('Content-Type', metricsContentType).send(await metricsPayload());
};
