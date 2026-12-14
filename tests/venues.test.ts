import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Express } from 'express';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApps } from '../src/app.js';
import { createClock } from '../src/clock.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { venueRoutes } from '../src/venues/routes.js';

const issuer = 'https://auth.example.test';
const audience = 'dcn-event-platform';
const venueManagerId = '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d';
const otherVenueManagerId = '0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';
// 23:30 UTC on 2027-06-09 is already 00:30 on 2027-06-10 in Lisbon (UTC+1 in summer), so the app's
// today is 2027-06-10 while a UTC date would still say 2027-06-09.
const today = '2027-06-10';
const clock = createClock(() => new Date('2027-06-09T23:30:00Z'));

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
    venues: venueRoutes(pool, clock),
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

/** Inserts a Booking of the Venue from `firstDay` to `lastDay`, both included; requestBooking lands in Track C. */
async function book(venueId: string, firstDay: string, lastDay: string) {
  await pool.query(
    `INSERT INTO booking (id, venue_id, event_id, promoter_id, days, amount)
     VALUES ($1, $2, $3, $4, daterange($5::date, $6::date, '[]'), '800.00')`,
    [randomUUID(), venueId, randomUUID(), randomUUID(), firstDay, lastDay],
  );
}

const bookingCount = async (venueId: string) =>
  (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM booking WHERE venue_id = $1', [venueId])).rows[0]!.n;

const venueCount = async (id: string) =>
  (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM venue WHERE id = $1', [id])).rows[0]!.n;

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
    expect((await call('POST', `/venues/${id}/unlist`, await bearer('venue-manager'))).status).toBe(204);
    // refreshRatings lands in Track C, so set the Rating here.
    await pool.query('UPDATE venue SET rating_average = 4.5, rating_stamped_at = now() WHERE id = $1', [id]);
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
    ['an empty name', { ...submission, name: '' }],
    ['a blank name', { ...submission, name: '   ' }],
    ['an empty street', { ...submission, address: { ...submission.address, street: '' } }],
    ['an empty postalCode', { ...submission, address: { ...submission.address, postalCode: '' } }],
    ['a blank city', { ...submission, address: { ...submission.address, city: '   ' } }],
    ['an empty equipment item', { ...submission, equipment: [{ item: '', quantity: 1 }] }],
    ['a blank Room name', { ...submission, rooms: [{ ...submission.rooms[0], name: ' ' }] }],
    ['an unknown address property', { ...submission, address: { ...submission.address, country: 'PT' } }],
    ['an unknown coordinates property', { ...submission, coordinates: { ...submission.coordinates, altitude: 100 } }],
    ['an unknown equipment property', { ...submission, equipment: [{ item: 'projector', quantity: 1, brand: 'X' }] }],
    ['an unknown Room property', { ...submission, rooms: [{ ...submission.rooms[0], floor: 2 }] }],
    ['no body', undefined],
  ])('answers 400 to %s', async (_, body) => {
    const res = await call('POST', '/venues', await bearer('venue-manager'), body);
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Bad Request', status: 400 });
  });

  it('trims leading and trailing whitespace from Venue text fields', async () => {
    const res = await call('POST', '/venues', await bearer('venue-manager'), {
      ...submission,
      name: '  Coliseu do Porto  ',
      address: { street: ' Rua de Passos Manuel 137 ', postalCode: ' 4000-385 ', city: '  Porto  ' },
      equipment: [{ item: ' projector ', quantity: 1 }],
      rooms: [{ ...submission.rooms[0], name: '  Sala Principal  ' }],
    });
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(created).toMatchObject({
      name: 'Coliseu do Porto',
      address: { street: 'Rua de Passos Manuel 137', postalCode: '4000-385', city: 'Porto' },
      equipment: [{ item: 'projector', quantity: 1 }],
      rooms: [{ ...submission.rooms[0], name: 'Sala Principal' }],
    });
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
    ['an empty name', { name: '' }],
    ['a blank city', { address: { ...submission.address, city: '  ' } }],
    ['an empty Room name', { rooms: [{ ...submission.rooms[0], name: '' }] }],
    ['an unknown address property', { address: { ...submission.address, country: 'PT' } }],
  ])('answers 400 to %s and leaves the Venue unchanged', async (_, body) => {
    const id = await submitVenue();
    const res = await call('PATCH', `/venues/${id}`, await bearer('venue-manager'), body);
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Bad Request', status: 400 });
    expect(await venueAt(id)).toEqual({ ...submission, id, venueManagerId, listed: true, roomCount: 2 });
  });

  it('trims leading and trailing whitespace from updated text fields', async () => {
    const id = await submitVenue();
    const res = await call('PATCH', `/venues/${id}`, await bearer('venue-manager'), {
      name: '  Coliseu Porto Ageas  ',
      address: { street: ' Rua Nova ', postalCode: ' 4000-001 ', city: '  Gaia  ' },
    });
    expect(res.status).toBe(204);
    expect(await venueAt(id)).toMatchObject({
      name: 'Coliseu Porto Ageas',
      address: { street: 'Rua Nova', postalCode: '4000-001', city: 'Gaia' },
    });
  });
});

describe('DELETE /venues/{venueId} (deleteVenue)', () => {
  it('removes a Venue without Bookings and answers 204', async () => {
    const id = await submitVenue();
    const res = await call('DELETE', `/venues/${id}`, await bearer('venue-manager'));
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect((await call('GET', `/venues/${id}`, await bearer('client'))).status).toBe(404);
  });

  it("removes a Venue whose Bookings have all ended, with its Bookings, by Lisbon's today", async () => {
    const id = await submitVenue();
    await book(id, '2027-05-01', '2027-05-03');
    // Its last day was yesterday in Lisbon, though still today in UTC.
    await book(id, '2027-06-01', '2027-06-09');
    const res = await call('DELETE', `/venues/${id}`, await bearer('venue-manager'));
    expect(res.status).toBe(204);
    expect(await venueCount(id)).toBe(0);
    expect(await bookingCount(id)).toBe(0);
  });

  it.each([
    ['ends today', '2027-06-08', today],
    ['started today', today, '2027-06-12'],
    ['is under way', '2027-06-01', '2027-06-30'],
    ['has not started', '2027-07-01', '2027-07-02'],
  ])('answers 409 venue-has-bookings while a Booking %s, and keeps the Venue', async (_, firstDay, lastDay) => {
    const id = await submitVenue();
    await book(id, '2027-05-01', '2027-05-03');
    await book(id, firstDay, lastDay);
    const res = await call('DELETE', `/venues/${id}`, await bearer('venue-manager'));
    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toEqual({
      type: '/problems/venue-has-bookings',
      title: 'The Venue has Bookings that have not ended',
      status: 409,
    });
    expect(await venueCount(id)).toBe(1);
    expect(await bookingCount(id)).toBe(2);
  });

  it('answers 401 without a Bearer JWT', async () => {
    const id = await submitVenue();
    const res = await call('DELETE', `/venues/${id}`);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Unauthorized', status: 401 });
    expect(await venueCount(id)).toBe(1);
  });

  it.each(['client', 'promoter', 'admin'])('answers 403 to the Venue Manager with only the %s role', async (roles) => {
    const id = await submitVenue();
    const res = await call('DELETE', `/venues/${id}`, await bearer(roles));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
    expect(await venueCount(id)).toBe(1);
  });

  it("answers 403 to a venue-manager who isn't the Venue's Venue Manager", async () => {
    const id = await submitVenue();
    const res = await call('DELETE', `/venues/${id}`, await bearer('venue-manager', otherVenueManagerId));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
    expect(await venueCount(id)).toBe(1);
  });

  it.each(['events', 'tickets'])('answers 403 to X-Service-Name: %s, which it does not admit', async (service) => {
    const id = await submitVenue();
    const res = await fetch(`${internalBase}/venues/${id}`, {
      method: 'DELETE',
      headers: { 'x-service-name': service },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
    expect(await venueCount(id)).toBe(1);
  });

  it.each([randomUUID(), 'not-a-uuid'])('answers 404 when no Venue has the id %s', async (id) => {
    const res = await call('DELETE', `/venues/${id}`, await bearer('venue-manager'));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Not Found', status: 404 });
  });
});

describe.each([
  {
    op: 'unlist',
    operationId: 'unlistVenue',
    from: true,
    to: false,
    already: { type: '/problems/venue-unlisted', title: 'The Venue is Unlisted', status: 409 },
  },
  {
    op: 'relist',
    operationId: 'relistVenue',
    from: false,
    to: true,
    already: { type: '/problems/venue-listed', title: 'The Venue is Listed', status: 409 },
  },
])('POST /venues/{venueId}/$op ($operationId)', ({ op, from, to, already }) => {
  /** A Venue that is Listed when `listed`, else Unlisted. */
  async function venueThatIs(listed: boolean) {
    const id = await submitVenue();
    await pool.query('UPDATE venue SET listed = $2 WHERE id = $1', [id, listed]);
    return id;
  }

  const listedNow = async (id: string) =>
    ((await (await call('GET', `/venues/${id}`, await bearer('client'))).json()) as { listed: boolean }).listed;

  it(`answers 204 and makes the Venue ${to ? 'Listed' : 'Unlisted'}`, async () => {
    const id = await venueThatIs(from);
    const res = await call('POST', `/venues/${id}/${op}`, await bearer('venue-manager'));
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(await listedNow(id)).toBe(to);
  });

  it(`answers 409 ${already.type} when the Venue already is ${to ? 'Listed' : 'Unlisted'}`, async () => {
    const id = await venueThatIs(to);
    const res = await call('POST', `/venues/${id}/${op}`, await bearer('venue-manager'));
    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toEqual(already);
    expect(await listedNow(id)).toBe(to);
  });

  it('keeps the Venue\'s Bookings', async () => {
    const id = await venueThatIs(from);
    await book(id, '2027-07-01', '2027-07-03');
    expect((await call('POST', `/venues/${id}/${op}`, await bearer('venue-manager'))).status).toBe(204);
    expect(await bookingCount(id)).toBe(1);
  });

  it('answers 401 without a Bearer JWT', async () => {
    const id = await venueThatIs(from);
    const res = await call('POST', `/venues/${id}/${op}`);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Unauthorized', status: 401 });
    expect(await listedNow(id)).toBe(from);
  });

  it.each(['client', 'promoter', 'admin'])('answers 403 to the Venue Manager with only the %s role', async (roles) => {
    const id = await venueThatIs(from);
    const res = await call('POST', `/venues/${id}/${op}`, await bearer(roles));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
    expect(await listedNow(id)).toBe(from);
  });

  it("answers 403 to a venue-manager who isn't the Venue's Venue Manager", async () => {
    const id = await venueThatIs(from);
    const res = await call('POST', `/venues/${id}/${op}`, await bearer('venue-manager', otherVenueManagerId));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
    expect(await listedNow(id)).toBe(from);
  });

  it.each(['events', 'tickets'])('answers 403 to X-Service-Name: %s, which it does not admit', async (service) => {
    const id = await venueThatIs(from);
    const res = await fetch(`${internalBase}/venues/${id}/${op}`, {
      method: 'POST',
      headers: { 'x-service-name': service },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
    expect(await listedNow(id)).toBe(from);
  });

  it.each([randomUUID(), 'not-a-uuid'])('answers 404 when no Venue has the id %s', async (id) => {
    const res = await call('POST', `/venues/${id}/${op}`, await bearer('venue-manager'));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Not Found', status: 404 });
  });
});

describe('GET /venues/{venueId}/availability (checkAvailability)', () => {
  const availability = async (id: string, query: string, authorization?: string) =>
    call('GET', `/venues/${id}/availability?${query}`, authorization ?? (await bearer('client')));

  it('answers available with no taken days when no Booking overlaps', async () => {
    const id = await submitVenue();
    await book(id, '2027-07-01', '2027-07-03');
    await book(id, '2027-07-10', '2027-07-12');
    const res = await availability(id, 'firstDay=2027-07-04&lastDay=2027-07-09');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ available: true, takenDays: [] });
  });

  it('answers available for a Venue without Bookings, and for a single day', async () => {
    const id = await submitVenue();
    const res = await availability(id, 'firstDay=2027-07-04&lastDay=2027-07-04');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ available: true, takenDays: [] });
  });

  it('lists the taken days inside the window, ascending, clipping Bookings that cross its edges', async () => {
    const id = await submitVenue();
    // Inserted out of order: one crossing the last day, one inside, one crossing the first day.
    await book(id, '2027-07-09', '2027-07-15');
    await book(id, '2027-07-05', '2027-07-05');
    await book(id, '2027-06-28', '2027-07-02');
    // Outside the window, and another Venue's Booking inside it.
    await book(id, '2027-06-01', '2027-06-03');
    await book(await submitVenue(), '2027-07-06', '2027-07-07');
    const res = await availability(id, 'firstDay=2027-07-01&lastDay=2027-07-10');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      available: false,
      takenDays: ['2027-07-01', '2027-07-02', '2027-07-05', '2027-07-09', '2027-07-10'],
    });
  });

  it('counts a Booking that touches the window only on its first or last day', async () => {
    const id = await submitVenue();
    await book(id, '2027-06-25', '2027-07-01');
    await book(id, '2027-07-10', '2027-07-20');
    const res = await availability(id, 'firstDay=2027-07-01&lastDay=2027-07-10');
    expect(await res.json()).toEqual({ available: false, takenDays: ['2027-07-01', '2027-07-10'] });
  });

  it('lists the days of adjacent Bookings across a month and leap day', async () => {
    const id = await submitVenue();
    await book(id, '2028-02-27', '2028-02-28');
    await book(id, '2028-02-29', '2028-03-01');
    const res = await availability(id, 'firstDay=2028-02-28&lastDay=2028-03-02');
    expect(await res.json()).toEqual({ available: false, takenDays: ['2028-02-28', '2028-02-29', '2028-03-01'] });
  });

  it('answers for an Unlisted Venue too, to any authenticated role', async () => {
    const id = await submitVenue();
    await book(id, '2027-07-01', '2027-07-01');
    expect((await call('POST', `/venues/${id}/unlist`, await bearer('venue-manager'))).status).toBe(204);
    for (const roles of ['client', 'promoter', 'venue-manager', 'admin']) {
      const res = await availability(id, 'firstDay=2027-07-01&lastDay=2027-07-02', await bearer(roles, otherVenueManagerId));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ available: false, takenDays: ['2027-07-01'] });
    }
  });

  it.each([
    ['lastDay before firstDay', 'firstDay=2027-07-10&lastDay=2027-07-09'],
    ['no firstDay', 'lastDay=2027-07-09'],
    ['no lastDay', 'firstDay=2027-07-09'],
    ['no days', ''],
    ['a day that is not a date', 'firstDay=2027-02-30&lastDay=2027-03-01'],
    ['a day in another format', 'firstDay=01-07-2027&lastDay=2027-07-02'],
    ['a date-time', 'firstDay=2027-07-01T00:00:00Z&lastDay=2027-07-02'],
    ['year 0', 'firstDay=0000-01-01&lastDay=2027-07-02'],
    ['a day given twice', 'firstDay=2027-07-01&firstDay=2027-07-02&lastDay=2027-07-03'],
    ['an unknown parameter', 'firstDay=2027-07-01&lastDay=2027-07-02&extra=1'],
  ])('answers 400 to %s', async (_, query) => {
    const id = await submitVenue();
    const res = await availability(id, query);
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Bad Request', status: 400 });
  });

  it('answers 401 without a Bearer JWT', async () => {
    const id = await submitVenue();
    const res = await call('GET', `/venues/${id}/availability?firstDay=2027-07-01&lastDay=2027-07-02`);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Unauthorized', status: 401 });
  });

  it.each(['events', 'tickets'])('answers 403 to X-Service-Name: %s, which it does not admit', async (service) => {
    const id = await submitVenue();
    const res = await fetch(`${internalBase}/venues/${id}/availability?firstDay=2027-07-01&lastDay=2027-07-02`, {
      headers: { 'x-service-name': service },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
  });

  it.each([randomUUID(), 'not-a-uuid'])('answers 400 to a malformed query even when venueId is %s', async (id) => {
    const res = await availability(id, 'firstDay=2027-07-10&lastDay=2027-07-09');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Bad Request', status: 400 });
  });

  it.each([randomUUID(), 'not-a-uuid'])('answers 404 when no Venue has the id %s', async (id) => {
    const res = await availability(id, 'firstDay=2027-07-01&lastDay=2027-07-02');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Not Found', status: 404 });
  });
});

describe('GET /venues (searchVenues)', () => {
  /** A city no other test uses: the tests share one database, so each search filters on its own city. */
  const newCity = () => `City ${randomUUID()}`;

  /** Submits a Listed Venue in `city`, with `changes` over the sample submission, and returns its id. */
  async function venueIn(city: string, changes: Partial<typeof submission> = {}): Promise<string> {
    const body = { ...submission, ...changes, address: { ...submission.address, city } };
    const res = await call('POST', '/venues', await bearer('venue-manager'), body);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  // refreshRatings lands in Track C, so set the Rating here.
  const rate = (id: string, rating: number) =>
    pool.query('UPDATE venue SET rating_average = $2, rating_stamped_at = now() WHERE id = $1', [id, rating]);

  const search = async (query: Record<string, string>, authorization?: string) =>
    call('GET', `/venues?${new URLSearchParams(query)}`, authorization ?? (await bearer('promoter')));

  /** The ids `searchVenues` returns for `query`, which must answer `200`. */
  async function found(query: Record<string, string>): Promise<string[]> {
    const res = await search(query);
    expect(res.status).toBe(200);
    return ((await res.json()) as { id: string }[]).map((v) => v.id);
  }

  /** Whether a lone Venue in `city` matches `days` consecutive free days from `from` to `to`. */
  const matches = async (city: string, from: string, to: string, days: number) =>
    (await found({ city, from, to, days: String(days) })).length === 1;

  describe('US-1 (Delivery 1 report)', () => {
    // A Listed Venue in Porto for 300 people at 800 EUR per day, with Bookings on 3–5 June and 9–10 June 2027.
    const filters = { minCapacity: '200', maxPricePerDay: '1000.00', from: '2027-06-01', to: '2027-06-12' };
    let city: string;
    let id: string;
    beforeAll(async () => {
      city = newCity();
      id = await venueIn(city, { capacity: 300, pricePerDay: '800.00' });
      await book(id, '2027-06-03', '2027-06-05');
      await book(id, '2027-06-09', '2027-06-10');
    });

    it('matches 3 consecutive days between 1 and 12 June, because 6–8 June are free', async () => {
      expect(await found({ ...filters, city, days: '3' })).toEqual([id]);
    });

    it('does not match 4 consecutive days, because its longest free stretch is 3 days', async () => {
      expect(await found({ ...filters, city, days: '4' })).toEqual([]);
    });
  });

  it('returns the matching Venues as Venue objects with roomCount, without rating while it is NULL', async () => {
    const city = newCity();
    const id = await venueIn(city);
    const res = await search({ city });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    const venues = (await res.json()) as object[];
    expect(venues).toEqual([
      { ...submission, address: { ...submission.address, city }, id, venueManagerId, listed: true, roomCount: 2 },
    ]);
    expect(venues[0]).not.toHaveProperty('rating');
  });

  it('returns every Listed Venue when no filter is given, ordered by name', async () => {
    const city = newCity();
    const b = await venueIn(city, { name: 'B' });
    const a = await venueIn(city, { name: 'A' });
    const ids = await found({});
    expect(ids).toEqual(expect.arrayContaining([a, b]));
    expect(ids.indexOf(a)).toBeLessThan(ids.indexOf(b));
  });

  it('leaves out Unlisted Venues, with or without filters', async () => {
    const city = newCity();
    const listed = await venueIn(city);
    const unlisted = await venueIn(city);
    expect((await call('POST', `/venues/${unlisted}/unlist`, await bearer('venue-manager'))).status).toBe(204);
    expect(await found({ city })).toEqual([listed]);
    expect(await found({ city, from: '2027-06-01', to: '2027-06-12', days: '3' })).toEqual([listed]);
    expect(await found({})).not.toContain(unlisted);
  });

  describe('N consecutive free days', () => {
    it('matches a Venue without Bookings on any window, up to its whole length', async () => {
      const city = newCity();
      await venueIn(city);
      expect(await matches(city, '2027-06-01', '2027-06-05', 5)).toBe(true);
      expect(await matches(city, '2027-06-01', '2027-06-01', 1)).toBe(true);
    });

    it('does not add up free days split by Bookings: the gaps must each be long enough', async () => {
      const city = newCity();
      const id = await venueIn(city);
      // Free inside 1–10 June: 3–4 and 7–8, four days but never three in a row.
      await book(id, '2027-06-01', '2027-06-02');
      await book(id, '2027-06-05', '2027-06-06');
      await book(id, '2027-06-09', '2027-06-10');
      expect(await matches(city, '2027-06-01', '2027-06-10', 2)).toBe(true);
      expect(await matches(city, '2027-06-01', '2027-06-10', 3)).toBe(false);
    });

    it('finds a one-day gap between two Bookings, and no gap between adjacent ones', async () => {
      const gap = newCity();
      const withGap = await venueIn(gap);
      await book(withGap, '2027-06-03', '2027-06-04');
      await book(withGap, '2027-06-06', '2027-06-07');
      expect(await matches(gap, '2027-06-03', '2027-06-07', 1)).toBe(true);

      const adjacent = newCity();
      const withoutGap = await venueIn(adjacent);
      await book(withoutGap, '2027-06-03', '2027-06-04');
      await book(withoutGap, '2027-06-05', '2027-06-07');
      expect(await matches(adjacent, '2027-06-03', '2027-06-07', 1)).toBe(false);
    });

    it('does not match when Bookings cover the whole window, in one piece or adjacent pieces', async () => {
      const one = newCity();
      await book(await venueIn(one), '2027-05-20', '2027-06-20');
      expect(await matches(one, '2027-06-01', '2027-06-10', 1)).toBe(false);

      const pieces = newCity();
      const id = await venueIn(pieces);
      await book(id, '2027-06-01', '2027-06-04');
      await book(id, '2027-06-05', '2027-06-05');
      await book(id, '2027-06-06', '2027-06-10');
      expect(await matches(pieces, '2027-06-01', '2027-06-10', 1)).toBe(false);
    });

    it('matches an exact fit: a gap of exactly N days between Bookings', async () => {
      const city = newCity();
      const id = await venueIn(city);
      await book(id, '2027-06-01', '2027-06-02');
      await book(id, '2027-06-06', '2027-06-07');
      // 3–5 June are free.
      expect(await matches(city, '2027-06-01', '2027-06-07', 3)).toBe(true);
      expect(await matches(city, '2027-06-01', '2027-06-07', 4)).toBe(false);
    });

    it('counts the free days at the start of the window, from its first day', async () => {
      const city = newCity();
      await book(await venueIn(city), '2027-06-04', '2027-06-10');
      // 1–3 June are free; 31 May is outside the window and does not count.
      expect(await matches(city, '2027-06-01', '2027-06-10', 3)).toBe(true);
      expect(await matches(city, '2027-06-01', '2027-06-10', 4)).toBe(false);
    });

    it('counts the free days at the end of the window, up to its last day', async () => {
      const city = newCity();
      await book(await venueIn(city), '2027-06-01', '2027-06-07');
      // 8–10 June are free; 11 June is outside the window and does not count.
      expect(await matches(city, '2027-06-01', '2027-06-10', 3)).toBe(true);
      expect(await matches(city, '2027-06-01', '2027-06-10', 4)).toBe(false);
    });

    it('takes only the inside part of Bookings that cross the first or last day', async () => {
      const city = newCity();
      const id = await venueIn(city);
      await book(id, '2027-05-25', '2027-06-02');
      await book(id, '2027-06-09', '2027-06-15');
      // 3–8 June are free.
      expect(await matches(city, '2027-06-01', '2027-06-10', 6)).toBe(true);
      expect(await matches(city, '2027-06-01', '2027-06-10', 7)).toBe(false);
    });

    it('treats a Booking on the first or last day of the window as taking that day', async () => {
      const city = newCity();
      const id = await venueIn(city);
      await book(id, '2027-06-01', '2027-06-01');
      await book(id, '2027-06-05', '2027-06-05');
      // 2–4 June are free.
      expect(await matches(city, '2027-06-01', '2027-06-05', 3)).toBe(true);
      expect(await matches(city, '2027-06-01', '2027-06-05', 4)).toBe(false);
    });

    it('ignores Bookings outside the window and other Venues’ Bookings', async () => {
      const city = newCity();
      const id = await venueIn(city);
      await book(id, '2027-05-01', '2027-05-31');
      await book(id, '2027-06-11', '2027-06-30');
      await book(await venueIn(newCity()), '2027-06-01', '2027-06-10');
      expect(await matches(city, '2027-06-01', '2027-06-10', 10)).toBe(true);
    });

    it('counts days across the end of February in a leap year', async () => {
      const city = newCity();
      const id = await venueIn(city);
      await book(id, '2028-02-26', '2028-02-26');
      await book(id, '2028-03-02', '2028-03-02');
      // 27, 28, 29 February and 1 March 2028 are free.
      expect(await matches(city, '2028-02-26', '2028-03-02', 4)).toBe(true);
      expect(await matches(city, '2028-02-26', '2028-03-02', 5)).toBe(false);
    });
  });

  describe('other filters', () => {
    it('minCapacity and maxPricePerDay include their bounds', async () => {
      const city = newCity();
      const id = await venueIn(city, { capacity: 300, pricePerDay: '800.00' });
      expect(await found({ city, minCapacity: '300', maxPricePerDay: '800.00' })).toEqual([id]);
      expect(await found({ city, minCapacity: '301' })).toEqual([]);
      expect(await found({ city, maxPricePerDay: '799.99' })).toEqual([]);
    });

    it('city matches case-insensitively (trimmed) and type matches exactly', async () => {
      const city = newCity();
      const id = await venueIn(city, { type: 'conference centre' });
      expect(await found({ city, type: 'conference centre' })).toEqual([id]);
      expect(await found({ city, type: 'stadium' })).toEqual([]);
      expect(await found({ city: city.toUpperCase() })).toEqual([id]);
      expect(await found({ city: city.toLowerCase() })).toEqual([id]);
      expect(await found({ city: `  ${city}  ` })).toEqual([id]);
      expect(await found({ city: newCity() })).toEqual([]);
    });

    it('minRating includes its bound and leaves out Venues with no Rating (FR-14)', async () => {
      const city = newCity();
      const unrated = await venueIn(city, { name: 'A' });
      const low = await venueIn(city, { name: 'B' });
      const exact = await venueIn(city, { name: 'C' });
      const high = await venueIn(city, { name: 'D' });
      await rate(low, 3.9);
      await rate(exact, 4);
      await rate(high, 4.5);
      expect(await found({ city, minRating: '4' })).toEqual([exact, high]);
      expect(await found({ city, minRating: '0' })).toEqual([low, exact, high]);
      // Without minRating, the Venue with no Rating matches.
      expect(await found({ city })).toEqual([unrated, low, exact, high]);
      const [first] = (await (await search({ city, minRating: '4.5' })).json()) as object[];
      expect(first).toMatchObject({ id: high, rating: 4.5 });
    });

    it('combines every filter: a Venue failing any one of them is left out', async () => {
      const city = newCity();
      const base = { capacity: 300, pricePerDay: '800.00', type: 'auditorium' as const };
      const match = await venueIn(city, base);
      const tooSmall = await venueIn(city, { ...base, capacity: 199 });
      const tooDear = await venueIn(city, { ...base, pricePerDay: '1000.01' });
      const wrongType = await venueIn(city, { ...base, type: 'stadium' });
      const lowRated = await venueIn(city, base);
      const booked = await venueIn(city, base);
      await venueIn(newCity(), base); // another city
      for (const id of [match, tooSmall, tooDear, wrongType, booked]) await rate(id, 4.2);
      await rate(lowRated, 3);
      // Free inside 1–10 June: 1–2 and 6–7, never three days in a row.
      await book(booked, '2027-06-03', '2027-06-05');
      await book(booked, '2027-06-08', '2027-06-10');

      const query = {
        from: '2027-06-01',
        to: '2027-06-10',
        days: '3',
        minCapacity: '200',
        maxPricePerDay: '1000.00',
        city,
        minRating: '4',
        type: 'auditorium',
      };
      expect(await found(query)).toEqual([match]);
      // Dropping the date filter lets the booked Venue back in.
      const { from: _f, to: _t, days: _d, ...withoutDates } = query;
      expect((await found(withoutDates)).sort()).toEqual([match, booked].sort());
    });
  });

  it.each(['client', 'promoter', 'venue-manager', 'admin'])('serves a user with the %s role', async (roles) => {
    const city = newCity();
    const id = await venueIn(city);
    const res = await search({ city }, await bearer(roles, otherVenueManagerId));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }[]).map((v) => v.id)).toEqual([id]);
  });

  it('serves X-Service-Name: events on the internal listener', async () => {
    const city = newCity();
    const id = await venueIn(city);
    const res = await fetch(`${internalBase}/venues?${new URLSearchParams({ city })}`, {
      headers: { 'x-service-name': 'events' },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }[]).map((v) => v.id)).toEqual([id]);
  });

  it('answers 403 to X-Service-Name: tickets, which it does not admit', async () => {
    const res = await fetch(`${internalBase}/venues`, { headers: { 'x-service-name': 'tickets' } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Forbidden', status: 403 });
  });

  it('answers 401 without a Bearer JWT', async () => {
    const res = await call('GET', '/venues');
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Unauthorized', status: 401 });
  });

  it('answers 401 to X-Service-Name: events on the public listener', async () => {
    const res = await fetch(`${publicBase}/venues`, { headers: { 'x-service-name': 'events' } });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Unauthorized', status: 401 });
  });

  it.each([
    ['only from', 'from=2027-06-01'],
    ['only to', 'to=2027-06-10'],
    ['only days', 'days=3'],
    ['from and to without days', 'from=2027-06-01&to=2027-06-10'],
    ['from and days without to', 'from=2027-06-01&days=3'],
    ['to and days without from', 'to=2027-06-10&days=3'],
    ['to before from', 'from=2027-06-10&to=2027-06-09&days=1'],
    ['days 0', 'from=2027-06-01&to=2027-06-10&days=0'],
    ['days negative', 'from=2027-06-01&to=2027-06-10&days=-1'],
    ['days longer than the window', 'from=2027-06-01&to=2027-06-10&days=11'],
    ['days longer than a one-day window', 'from=2027-06-01&to=2027-06-01&days=2'],
    ['days longer than a window across a leap day', 'from=2028-02-27&to=2028-03-01&days=5'],
    ['days not an integer', 'from=2027-06-01&to=2027-06-10&days=1.5'],
    ['days not a number', 'from=2027-06-01&to=2027-06-10&days=three'],
    ['from not a date', 'from=2027-02-30&to=2027-03-10&days=1'],
    ['to in another format', 'from=2027-06-01&to=10-06-2027&days=1'],
    ['from in year 0', 'from=0000-06-01&to=2027-06-10&days=1'],
    ['a parameter given twice', 'from=2027-06-01&from=2027-06-02&to=2027-06-10&days=1'],
    ['minCapacity 0', 'minCapacity=0'],
    ['minCapacity not an integer', 'minCapacity=1.5'],
    ['minCapacity past INTEGER', 'minCapacity=2147483648'],
    ['minCapacity empty', 'minCapacity='],
    ['maxPricePerDay without two decimals', 'maxPricePerDay=800'],
    ['maxPricePerDay past NUMERIC(12, 2)', 'maxPricePerDay=10000000000.00'],
    ['minRating not a number', 'minRating=good'],
    ['minRating Infinity', 'minRating=Infinity'],
    ['minRating overflowing to Infinity', `minRating=${'9'.repeat(309)}`],
    ['type not a VenueType', 'type=castle'],
    ['city empty', 'city='],
    ['city blank', 'city=%20%20'],
    ['city given twice', 'city=Porto&city=Lisboa'],
    ['an unknown parameter', 'minPrice=500'],
  ])('answers 400 to %s', async (_, query) => {
    const res = await call('GET', `/venues?${query}`, await bearer('promoter'));
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', title: 'Bad Request', status: 400 });
  });
});
