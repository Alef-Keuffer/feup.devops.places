import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Router, type Express } from 'express';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApps } from '../src/app.js';
import { requireRole } from '../src/auth/index.js';
import { blank, Problem } from '../src/errors.js';
import { logger } from '../src/logger.js';

const issuer = 'https://auth.example.test';
const audience = 'dcn-event-platform';
const userId = '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d';

function metricLabels(sample: string): Record<string, string> {
  return Object.fromEntries([...sample.matchAll(/([A-Za-z_]+)="([^"]*)"/g)].map(([, name, value]) => [name!, value!]));
}

let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
const servers: Server[] = [];
let publicBase: string;
let internalBase: string;

async function listen(app: Express) {
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// Stand-in for the routers Tracks B and C mount.
const whoami = Router()
  .get('/', (req, res) => res.json({ user: req.user ?? null, service: req.headers['x-service-name'] ?? null }))
  .post('/managed', requireRole('venue-manager'), (_req, res) => res.status(201).end())
  .get('/:venueId', (req, res) => res.json({ venueId: req.params.venueId }))
  .get('/:venueId/bad', () => {
    throw blank(400, 'invalid input');
  })
  .get('/:venueId/missing', () => {
    throw blank(404);
  })
  .get('/:venueId/conflict', () => {
    throw new Problem(409, '/problems/days-taken', 'The days are taken');
  })
  .get('/:venueId/crash', () => {
    throw new Error('boom');
  });

let readyStatus = 200;
const operational = Router()
  .get('/health/live', (_req, res) => res.json({ status: 'ok' }))
  .get('/health/ready', (_req, res) =>
    readyStatus === 200
      ? res.status(200).json({ status: 'ok' })
      : res.status(503).json({ status: 'error' }),
  );

beforeAll(async () => {
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  const apps = createApps({
    jwt: { issuer, audience, publicKeyPem: await exportSPKI(keys.publicKey) },
    venues: whoami,
    bookings: whoami,
    operational,
  });
  publicBase = await listen(apps.public);
  internalBase = await listen(apps.internal);
});

afterAll(() => Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve)))));

async function bearer(roles = 'client') {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({ sub: userId, iss: issuer, aud: audience, exp: now + 3600, roles })
    .setProtectedHeader({ alg: 'RS256' })
    .sign(privateKey);
  return `Bearer ${jwt}`;
}

describe('public listener', () => {
  it('serves /venues to a valid Bearer JWT', async () => {
    const res = await fetch(`${publicBase}/venues`, { headers: { authorization: await bearer() } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: { id: userId, roles: ['client'] }, service: null });
  });

  it('answers 401 without a Bearer JWT', async () => {
    const res = await fetch(`${publicBase}/venues`);
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toEqual({ type: 'about:blank', title: 'Unauthorized', status: 401, detail: 'Missing Bearer token' });
  });

  it('rejects X-Service-Name with 401, even beside a valid Bearer JWT', async () => {
    for (const headers of [
      { 'x-service-name': 'events' },
      { 'x-service-name': 'events', authorization: await bearer() },
    ]) {
      const res = await fetch(`${publicBase}/venues`, { headers });
      expect(res.status).toBe(401);
      expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
      expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Unauthorized', status: 401 });
    }
  });

  it('answers 403 when the role check fails', async () => {
    const res = await fetch(`${publicBase}/venues/managed`, {
      method: 'POST',
      headers: { authorization: await bearer('client') },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: 'about:blank', status: 403 });
  });

  it.each(['/bookings', '/bookings/x', '/health/live', '/health/ready', '/metrics', '/docs'])(
    'answers 404 on %s, even to a valid caller',
    async (path) => {
      const res = await fetch(publicBase + path, { headers: { authorization: await bearer() } });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ type: 'about:blank', title: 'Not Found', status: 404 });
    },
  );
});

describe('internal listener', () => {
  it.each([
    ['events', '/venues'],
    ['events', '/bookings'],
    ['tickets', '/venues'],
  ])('accepts X-Service-Name: %s on %s', async (name, path) => {
    const res = await fetch(internalBase + path, { headers: { 'x-service-name': name } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: null, service: name });
  });

  it('answers 403 to X-Service-Name: tickets on /bookings (ADR-0011)', async () => {
    const res = await fetch(`${internalBase}/bookings`, { headers: { 'x-service-name': 'tickets' } });
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
  });

  it('answers 403 to an unknown X-Service-Name', async () => {
    const res = await fetch(`${internalBase}/bookings`, { headers: { 'x-service-name': 'reviews' } });
    expect(res.status).toBe(403);
  });

  it('accepts a Bearer JWT', async () => {
    const res = await fetch(`${internalBase}/bookings`, { headers: { authorization: await bearer() } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ user: { id: userId } });
  });

  it('answers 401 with neither X-Service-Name nor a Bearer JWT', async () => {
    const res = await fetch(`${internalBase}/venues`);
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toEqual({ type: 'about:blank', title: 'Unauthorized', status: 401, detail: 'Missing Bearer token' });
  });

  it.each(['/health/live', '/health/ready', '/metrics', '/docs'])('exposes the %s placeholder unauthenticated', async (path) => {
    const res = await fetch(internalBase + path);
    expect(res.status).toBe(200);
  });

  it('serves Swagger UI and openapi.yaml at /docs only on the internal listener', async () => {
    const publicDocs = await fetch(`${publicBase}/docs`);
    expect(publicDocs.status).toBe(404);

    const ui = await fetch(`${internalBase}/docs`);
    expect(ui.status).toBe(200);
    expect(ui.headers.get('content-type')).toMatch(/^text\/html/);
    const html = await ui.text();
    expect(html).toContain('Swagger UI');

    const initJs = await fetch(`${internalBase}/docs/swagger-ui-init.js`);
    expect(initJs.status).toBe(200);
    expect(await initJs.text()).toContain('/docs/openapi.yaml');

    const spec = await fetch(`${internalBase}/docs/openapi.yaml`);
    expect(spec.status).toBe(200);
    expect(spec.headers.get('content-type')).toMatch(/^application\/yaml/);
    expect(await spec.text()).toContain('openapi: 3.1.2');
  });

  it('exposes all required Prometheus metrics only on the internal listener', async () => {
    const publicMetrics = await fetch(`${publicBase}/metrics`);
    expect(publicMetrics.status).toBe(404);

    const health = await fetch(`${internalBase}/health/live`);
    expect(health.status).toBe(200);
    const scrape = await fetch(`${internalBase}/metrics`);
    expect(scrape.status).toBe(200);
    expect(scrape.headers.get('content-type')).toMatch(/^text\/plain; version=0\.0\.4/);
    const exposition = await scrape.text();

    const families = [...exposition.matchAll(/^# TYPE (\S+) \S+$/gm)].map((match) => match[1]);
    expect(families).toEqual([
      'http_requests_total',
      'http_request_errors_total',
      'http_request_duration_seconds',
      'places_outbox_pending',
      'places_rabbitmq_connected',
      'places_messages_published_total',
      'places_messages_consumed_total',
    ]);
    expect(exposition).toMatch(/http_requests_total\{method="GET",route="\/health\/live",status_code="200",listener="internal"\} [1-9]\d*/);
    expect(exposition).toMatch(/http_request_errors_total\{method="GET",route="unmatched",status_class="4xx",listener="public"\} [1-9]\d*/);
    expect(exposition).toContain('places_outbox_pending 0');
    expect(exposition).toContain('places_rabbitmq_connected 0');

    const bucketSamples = exposition
      .split('\n')
      .filter((line) => line.startsWith('http_request_duration_seconds_bucket{') && line.includes('route="/health/live"'));
    expect(metricLabels(bucketSamples[0]!)).toEqual({
      le: '0.005',
      method: 'GET',
      route: '/health/live',
      status_code: '200',
    });
    const buckets = bucketSamples.map((line) => metricLabels(line).le);
    expect(buckets).toEqual(['0.005', '0.01', '0.025', '0.05', '0.1', '0.25', '0.5', '1', '2', '5', '+Inf']);
  });

  it('echoes a supplied correlation ID and generates a UUID when it is absent', async () => {
    const suppliedId = 'client-trace/8472';
    const supplied = await fetch(`${internalBase}/health/live`, { headers: { 'X-Correlation-Id': suppliedId } });
    expect(supplied.headers.get('x-correlation-id')).toBe(suppliedId);

    const errorResponse = await fetch(`${publicBase}/venues`, {
      headers: { authorization: 'Bearer invalid', 'X-Correlation-Id': suppliedId },
    });
    expect(errorResponse.status).toBe(401);
    expect(errorResponse.headers.get('x-correlation-id')).toBe(suppliedId);

    const generated = await fetch(`${internalBase}/health/live`);
    expect(generated.headers.get('x-correlation-id')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it('trims whitespace on incoming X-Correlation-Id and generates a UUID for whitespace-only values', async () => {
    const rawRequest = (path: string, headerValue: string) =>
      new Promise<{ status: number; correlationId: string | undefined }>((resolve, reject) => {
        const url = new URL(path, internalBase);
        const req = http.request(
          { hostname: url.hostname, port: url.port, path: url.pathname, headers: { 'X-Correlation-Id': headerValue } },
          (res) => {
            res.resume();
            res.once('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                correlationId: typeof res.headers['x-correlation-id'] === 'string' ? res.headers['x-correlation-id'] : undefined,
              }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });

    const trimmed = await rawRequest('/health/live', '  trimmed-trace-99 \t ');
    expect(trimmed.status).toBe(200);
    expect(trimmed.correlationId).toBe('trimmed-trace-99');

    const blankHeader = await rawRequest('/health/live', '   \t  ');
    expect(blankHeader.status).toBe(200);
    expect(blankHeader.correlationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it('normalizes router-root and parameterized sub-router error routes in metrics and 5xx logs', async () => {
    const headers = { 'x-service-name': 'events' };
    expect((await fetch(`${internalBase}/venues`, { headers })).status).toBe(200);
    expect((await fetch(`${internalBase}/bookings`, { headers })).status).toBe(200);
    expect((await fetch(`${internalBase}/venues/v-1`, { headers })).status).toBe(200);
    expect((await fetch(`${internalBase}/venues/v-1/bad`, { headers })).status).toBe(400);
    expect((await fetch(`${internalBase}/venues/v-1/missing`, { headers })).status).toBe(404);
    expect((await fetch(`${internalBase}/venues/v-1/conflict`, { headers })).status).toBe(409);

    const errorCalls: unknown[][] = [];
    const childOrig = logger.child.bind(logger);
    const childSpy = vi.spyOn(logger, 'child').mockImplementation((bindings) => {
      const child = childOrig(bindings);
      vi.spyOn(child, 'error').mockImplementation((...args: unknown[]) => {
        errorCalls.push(args);
      });
      return child as never;
    });

    try {
      expect((await fetch(`${internalBase}/venues/v-1/crash`, { headers })).status).toBe(500);
    } finally {
      childSpy.mockRestore();
    }

    const scrape = await fetch(`${internalBase}/metrics`);
    const exposition = await scrape.text();

    // Router roots omit trailing slashes.
    expect(exposition).toMatch(/http_requests_total\{method="GET",route="\/venues",status_code="200",listener="internal"\} [1-9]\d*/);
    expect(exposition).toMatch(/http_requests_total\{method="GET",route="\/bookings",status_code="200",listener="internal"\} [1-9]\d*/);
    expect(exposition).not.toContain('route="/venues/"');
    expect(exposition).not.toContain('route="/bookings/"');

    // Parameterized routes & sub-router errors preserve /venues prefix and record 4xx / 5xx status_class.
    expect(exposition).toMatch(/http_requests_total\{method="GET",route="\/venues\/:venueId",status_code="200",listener="internal"\} [1-9]\d*/);
    expect(exposition).toMatch(/http_request_errors_total\{method="GET",route="\/venues\/:venueId\/bad",status_class="4xx",listener="internal"\} [1-9]\d*/);
    expect(exposition).toMatch(/http_request_errors_total\{method="GET",route="\/venues\/:venueId\/missing",status_class="4xx",listener="internal"\} [1-9]\d*/);
    expect(exposition).toMatch(/http_request_errors_total\{method="GET",route="\/venues\/:venueId\/conflict",status_class="4xx",listener="internal"\} [1-9]\d*/);
    expect(exposition).toMatch(/http_request_errors_total\{method="GET",route="\/venues\/:venueId\/crash",status_class="5xx",listener="internal"\} [1-9]\d*/);
    expect(exposition).toMatch(/http_request_errors_total\{method="POST",route="\/venues\/managed",status_class="4xx",listener="public"\} [1-9]\d*/);

    // 5xx problem log also carries the full normalized route template.
    expect(errorCalls).toContainEqual([
      { errorName: 'Error', method: 'GET', route: '/venues/:venueId/crash' },
      'HTTP request failed',
    ]);
  });

  it('logs 2xx operational probes at debug while keeping 4xx/5xx probe responses at warn/error', async () => {
    const records: Array<{ level: string; payload: Record<string, unknown>; msg: string; bindings: Record<string, unknown> }> = [];
    const childOrig = logger.child.bind(logger);
    const childSpy = vi.spyOn(logger, 'child').mockImplementation((bindings) => {
      const child = childOrig(bindings);
      for (const level of ['debug', 'info', 'warn', 'error'] as const) {
        vi.spyOn(child, level).mockImplementation((payload: unknown, msg?: unknown) => {
          records.push({
            level,
            payload: (payload ?? {}) as Record<string, unknown>,
            msg: String(msg ?? ''),
            bindings: child.bindings(),
          });
        });
      }
      return child as never;
    });

    try {
      for (const path of ['/health/live', '/health/ready', '/metrics']) {
        const res = await fetch(`${internalBase}${path}`, { headers: { 'X-Correlation-Id': 'probe-ok' } });
        expect(res.status).toBe(200);
      }

      readyStatus = 503;
      const failedReady = await fetch(`${internalBase}/health/ready`, { headers: { 'X-Correlation-Id': 'probe-503' } });
      expect(failedReady.status).toBe(503);

      const notFoundProbe = await fetch(`${publicBase}/metrics`, { headers: { 'X-Correlation-Id': 'probe-404' } });
      expect(notFoundProbe.status).toBe(404);
    } finally {
      readyStatus = 200;
      childSpy.mockRestore();
    }

    for (const route of ['/health/live', '/health/ready', '/metrics']) {
      expect(records).toContainEqual(
        expect.objectContaining({
          level: 'debug',
          msg: 'HTTP request completed',
          payload: expect.objectContaining({ route, statusCode: '200', listener: 'internal' }),
          bindings: expect.objectContaining({ correlationId: 'probe-ok', replica: process.env.HOSTNAME ?? 'unknown' }),
        }),
      );
      expect(records).not.toContainEqual(
        expect.objectContaining({
          level: 'info',
          payload: expect.objectContaining({ route, statusCode: '200' }),
        }),
      );
    }

    expect(records).toContainEqual(
      expect.objectContaining({
        level: 'error',
        msg: 'HTTP request completed',
        payload: expect.objectContaining({ route: '/health/ready', statusCode: '503', listener: 'internal' }),
        bindings: expect.objectContaining({ correlationId: 'probe-503', replica: process.env.HOSTNAME ?? 'unknown' }),
      }),
    );

    expect(records).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        msg: 'HTTP request completed',
        payload: expect.objectContaining({ route: 'unmatched', statusCode: '404', listener: 'public' }),
        bindings: expect.objectContaining({ correlationId: 'probe-404', replica: process.env.HOSTNAME ?? 'unknown' }),
      }),
    );
  });
});
