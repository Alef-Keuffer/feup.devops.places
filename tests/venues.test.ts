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
