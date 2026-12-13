import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Router, type Express } from 'express';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApps } from '../src/app.js';
import { requireRole } from '../src/auth/index.js';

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
  .post('/managed', requireRole('venue-manager'), (_req, res) => res.status(201).end());

beforeAll(async () => {
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  const apps = createApps({
    jwt: { issuer, audience, publicKeyPem: await exportSPKI(keys.publicKey) },
    venues: whoami,
    bookings: whoami,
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
});
