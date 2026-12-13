import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Express } from 'express';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApps } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { venueRoutes } from '../src/venues/routes.js';

const issuer = 'https://auth.example.test';
const audience = 'dcn-event-platform';
const venueManagerId = '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d';
const otherVenueManagerId = '0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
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

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:17').start();
  pool = createPool(container.getConnectionUri());
  await migrate(pool);
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  const apps = createApps({
    jwt: { issuer, audience, publicKeyPem: await exportSPKI(keys.publicKey) },
    venues: venueRoutes(pool),
  });
  publicBase = await listen(apps.public);
  internalBase = await listen(apps.internal);
}, 120_000);

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  await pool?.end();
  await container?.stop();
});

async function bearer(roles: string, sub = venueManagerId) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({ sub, iss: issuer, aud: audience, exp: now + 3600, roles })
    .setProtectedHeader({ alg: 'RS256' })
    .sign(privateKey);
  return `Bearer ${jwt}`;
}

const submission = {
  name: 'Coliseu do Porto',
  address: { street: 'Rua de Passos Manuel 137', postalCode: '4000-385', city: 'Porto' },
  coordinates: { latitude: 41.1466, longitude: -8.6058 },
  capacity: 3000,
  area: 1800.5,
  pricePerDay: '800.00',
  type: 'auditorium',
  images: ['https://img.example.test/coliseu.jpg'],
  equipment: [{ item: 'projector', quantity: 2 }],
  rooms: [
    { name: 'Salão Ático', capacity: 300, area: 250, layoutImage: 'https://img.example.test/atico.png' },
    { name: 'Sala Bebé', capacity: 80, area: 90.5, layoutImage: 'https://img.example.test/bebe.png' },
  ],
};

async function call(method: string, path: string, authorization?: string, body?: unknown) {
  return fetch(publicBase + path, {
    method,
    headers: {
      ...(authorization !== undefined && { authorization }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

async function submitVenue(sub = venueManagerId): Promise<string> {
  const res = await call('POST', '/venues', await bearer('venue-manager', sub), submission);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

describe('GET /venues/{venueId} (getVenue)', () => {
  it('returns a Listed Venue to any authenticated user, without rating while it is NULL', async () => {
    const id = await submitVenue();
    const res = await call('GET', `/venues/${id}`, await bearer('client'));
    expect(res.status).toBe(200);
    const venue = await res.json();
    expect(venue).toEqual({ ...submission, id, venueManagerId, listed: true, roomCount: 2 });
    expect(venue).not.toHaveProperty('rating');
  });

  it('returns an Unlisted Venue, with its cached rating', async () => {
    const id = await submitVenue();
    // unlistVenue and refreshRatings land in later slices (#73, Track C), so set both here.
    await pool.query('UPDATE venue SET listed = false, rating_average = 4.5, rating_stamped_at = now() WHERE id = $1', [id]);
    const res = await call('GET', `/venues/${id}`, await bearer('promoter'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id, listed: false, rating: 4.5 });
  });

  it.each(['events', 'tickets'])('serves X-Service-Name: %s on the internal listener', async (service) => {
    const id = await submitVenue();
    const res = await fetch(`${internalBase}/venues/${id}`, { headers: { 'x-service-name': service } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id, name: submission.name, address: submission.address });
  });

  it('answers 401 without a Bearer JWT', async () => {
    const id = await submitVenue();
    const res = await call('GET', `/venues/${id}`);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ type: 'about:blank', status: 401 });
  });

  it.each([randomUUID(), 'not-a-uuid'])('answers 404 when no Venue has the id %s', async (id) => {
    const res = await call('GET', `/venues/${id}`, await bearer('client'));
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Not Found', status: 404 });
  });
});

describe('POST /venues (submitVenue)', () => {
  it('creates a Listed Venue with the caller as its Venue Manager', async () => {
    const res = await call('POST', '/venues', await bearer('client,venue-manager'), submission);
    expect(res.status).toBe(201);
    const venue = await res.json();
    expect(venue).toEqual({
      ...submission,
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      venueManagerId,
      listed: true,
      roomCount: 2,
    });
    expect(venue).not.toHaveProperty('rating');
  });

  it('accepts empty lists', async () => {
    const res = await call('POST', '/venues', await bearer('venue-manager'), {
      ...submission,
      images: [],
      equipment: [],
      rooms: [],
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ images: [], equipment: [], rooms: [], roomCount: 0 });
  });

  it('answers 401 without a Bearer JWT', async () => {
    const res = await call('POST', '/venues', undefined, submission);
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Unauthorized', status: 401 });
  });

  it.each(['client', 'promoter', 'admin', 'client,promoter,admin'])('answers 403 to a caller with roles %s', async (roles) => {
    const res = await call('POST', '/venues', await bearer(roles), submission);
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
  });

  it.each<[string, unknown]>([
    ['an unknown property', { ...submission, rating: 5 }],
    ['a missing detail', { ...submission, coordinates: undefined }],
    ['an Amount without two decimals', { ...submission, pricePerDay: '800' }],
    ['an Amount past NUMERIC(12, 2)', { ...submission, pricePerDay: '10000000000.00' }],
    ['an unknown VenueType', { ...submission, type: 'hall' }],
    ['a Room without a layoutImage', { ...submission, rooms: [{ name: 'A', capacity: 1, area: 1 }] }],
    ['a capacity below 1', { ...submission, capacity: 0 }],
    ['a capacity past INTEGER', { ...submission, capacity: 2 ** 31 }],
    ['a latitude out of range', { ...submission, coordinates: { latitude: 91, longitude: 0 } }],
    ['no body', undefined],
  ])('answers 400 to %s', async (_, body) => {
    const res = await call('POST', '/venues', await bearer('venue-manager'), body);
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Bad Request', status: 400 });
  });
});

describe('PATCH /venues/{venueId} (updateVenue)', () => {
  async function venueAt(id: string) {
    const res = await call('GET', `/venues/${id}`, await bearer('client'));
    return res.json();
  }

  it('changes only the given properties and answers 204', async () => {
    const id = await submitVenue();
    const res = await call('PATCH', `/venues/${id}`, await bearer('venue-manager'), {
      name: 'Coliseu Porto Ageas',
      pricePerDay: '950.50',
      address: { street: 'Rua de Passos Manuel 137', postalCode: '4000-385', city: 'Vila Nova de Gaia' },
    });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(await venueAt(id)).toEqual({
      ...submission,
      id,
      venueManagerId,
      listed: true,
      roomCount: 2,
      name: 'Coliseu Porto Ageas',
      pricePerDay: '950.50',
      address: { street: 'Rua de Passos Manuel 137', postalCode: '4000-385', city: 'Vila Nova de Gaia' },
    });
  });

  it('replaces images, equipment and rooms whole', async () => {
    const id = await submitVenue();
    const changes = {
      images: ['https://img.example.test/new.jpg', 'https://img.example.test/new2.jpg'],
      equipment: [],
      rooms: [{ name: 'Palco', capacity: 50, area: 40, layoutImage: 'https://img.example.test/palco.png' }],
    };
    const res = await call('PATCH', `/venues/${id}`, await bearer('venue-manager'), changes);
    expect(res.status).toBe(204);
    expect(await venueAt(id)).toMatchObject({ ...changes, roomCount: 1 });
  });

  it('changes every detail at once', async () => {
    const id = await submitVenue();
    const all = {
      name: 'Pavilhão Rosa Mota',
      address: { street: 'Rua de Dom Manuel II', postalCode: '4050-346', city: 'Porto' },
      coordinates: { latitude: 41.148, longitude: -8.625 },
      capacity: 8000,
      area: 4000,
      pricePerDay: '2500.00',
      type: 'pavilion',
      images: [],
      equipment: [{ item: 'stage', quantity: 1 }],
      rooms: [],
    };
    const res = await call('PATCH', `/venues/${id}`, await bearer('venue-manager'), all);
    expect(res.status).toBe(204);
    expect(await venueAt(id)).toEqual({ ...all, id, venueManagerId, listed: true, roomCount: 0 });
  });

  it('answers 401 without a Bearer JWT', async () => {
    const id = await submitVenue();
    const res = await call('PATCH', `/venues/${id}`, undefined, { name: 'X' });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ type: 'about:blank', status: 401 });
  });

  it('answers 403 to the Venue Manager without the venue-manager role', async () => {
    const id = await submitVenue();
    const res = await call('PATCH', `/venues/${id}`, await bearer('client,promoter'), { name: 'X' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
    expect(await venueAt(id)).toMatchObject({ name: submission.name });
  });

  it("answers 403 to a venue-manager who isn't the Venue's Venue Manager", async () => {
    const id = await submitVenue();
    const res = await call('PATCH', `/venues/${id}`, await bearer('venue-manager', otherVenueManagerId), { name: 'X' });
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
    expect(await venueAt(id)).toMatchObject({ name: submission.name });
  });

  it.each([randomUUID(), 'not-a-uuid'])('answers 404 when no Venue has the id %s', async (id) => {
    const res = await call('PATCH', `/venues/${id}`, await bearer('venue-manager'), { name: 'X' });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Not Found', status: 404 });
  });

  it.each<[string, unknown]>([
    ['an unknown property', { name: 'X', listed: false }],
    ['only an unknown property', { venueManagerId: otherVenueManagerId }],
    ['no properties', {}],
    ['a bad Amount', { pricePerDay: '1.5' }],
    ['an address missing its city', { address: { street: 'Rua A', postalCode: '4000-001' } }],
    ['a null detail', { name: null }],
  ])('answers 400 to %s and leaves the Venue unchanged', async (_, body) => {
    const id = await submitVenue();
    const res = await call('PATCH', `/venues/${id}`, await bearer('venue-manager'), body);
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Bad Request', status: 400 });
    expect(await venueAt(id)).toEqual({ ...submission, id, venueManagerId, listed: true, roomCount: 2 });
  });
});
