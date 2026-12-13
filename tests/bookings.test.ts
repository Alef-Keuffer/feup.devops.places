import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Express } from 'express';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApps } from '../src/app.js';
import { createBookingsRouter } from '../src/bookings/routes.js';
import type { Booking } from '../src/bookings/schema.js';
import { createClock } from '../src/clock.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';

const issuer = 'https://auth.example.test';
const audience = 'dcn-event-platform';
const userId = '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d';

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
const servers: Server[] = [];
let publicBase: string;
let internalBase: string;
let currentNow = new Date('2027-06-01T12:00:00Z');

async function listen(app: Express): Promise<string> {
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function bearer(roles = 'promoter'): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({ sub: userId, iss: issuer, aud: audience, exp: now + 3600, roles })
    .setProtectedHeader({ alg: 'RS256' })
    .sign(privateKey);
  return `Bearer ${jwt}`;
}

async function insertVenue(options: { pricePerDay?: string; listed?: boolean } = {}): Promise<{
  id: string;
  venueManagerId: string;
}> {
  const id = randomUUID();
  const venueManagerId = randomUUID();
  const pricePerDay = options.pricePerDay ?? '250.50';
  const listed = options.listed ?? true;
  await pool.query(
    `INSERT INTO venue (id, venue_manager_id, name, street, postal_code, city, latitude, longitude,
       capacity, area, price_per_day, type, listed, images, equipment, rooms)
     VALUES ($1, $2, 'Coliseu do Porto', 'Rua de Passos Manuel 137', '4000-385', 'Porto',
       41.147, -8.606, 500, 1200, $3, 'pavilion', $4, '[]', '[]', '[]')`,
    [id, venueManagerId, pricePerDay, listed],
  );
  return { id, venueManagerId };
}

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:17').start();
  pool = createPool(container.getConnectionUri());
  await migrate(pool);

  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey;

  const clock = createClock(() => currentNow);
  const apps = createApps({
    jwt: { issuer, audience, publicKeyPem: await exportSPKI(keys.publicKey) },
    bookings: createBookingsRouter(pool, clock),
  });
  publicBase = await listen(apps.public);
  internalBase = await listen(apps.internal);
}, 120_000);

beforeEach(async () => {
  currentNow = new Date('2027-06-01T12:00:00Z');
  await pool.query('TRUNCATE outbox, booking, venue RESTART IDENTITY CASCADE');
});

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  await pool?.end();
  await container?.stop();
});

describe('POST /bookings', () => {
  it('creates a Booking with exact EUR amount and transactional BookingConfirmed outbox row', async () => {
    const venue = await insertVenue({ pricePerDay: '250.50' });
    const eventId = randomUUID();
    const promoterId = randomUUID();
    const correlationId = 'corr-booking-happy-1';

    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-service-name': 'events',
        'x-correlation-id': correlationId,
      },
      body: JSON.stringify({
        eventId,
        promoterId,
        venueId: venue.id,
        firstDay: '2027-06-10',
        lastDay: '2027-06-12',
      }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as Booking;
    expect(body).toEqual({
      id: expect.any(String),
      eventId,
      promoterId,
      venueId: venue.id,
      firstDay: '2027-06-10',
      lastDay: '2027-06-12',
      amount: '751.50',
    });

    const outbox = await pool.query('SELECT type, payload, correlation_id, sent_at FROM outbox');
    expect(outbox.rows).toHaveLength(1);
    expect(outbox.rows[0]).toEqual({
      type: 'BookingConfirmed',
      correlation_id: correlationId,
      sent_at: null,
      payload: {
        bookingId: body.id,
        eventId,
        promoterId,
        venueId: venue.id,
        venueManagerId: venue.venueManagerId,
        firstDay: '2027-06-10',
        lastDay: '2027-06-12',
        amount: '751.50',
      },
    });
    expect('replacesBookingId' in outbox.rows[0].payload).toBe(false);
  });

  it('allows a single-day Booking starting today in Europe/Lisbon without X-Correlation-Id', async () => {
    // 2027-06-01T23:30:00Z is 2027-06-02T00:30:00 in Europe/Lisbon (WEST, UTC+1).
    currentNow = new Date('2027-06-01T23:30:00Z');
    const venue = await insertVenue({ pricePerDay: '100.00' });

    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-service-name': 'events',
      },
      body: JSON.stringify({
        eventId: randomUUID(),
        promoterId: randomUUID(),
        venueId: venue.id,
        firstDay: '2027-06-02',
        lastDay: '2027-06-02',
      }),
    });

    expect(res.status).toBe(201);
    const generatedCorrelationId = res.headers.get('x-correlation-id');
    expect(generatedCorrelationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    const body = (await res.json()) as Booking;
    expect(body.amount).toBe('100.00');

    const outbox = await pool.query('SELECT correlation_id FROM outbox');
    expect(outbox.rows).toEqual([{ correlation_id: generatedCorrelationId }]);
  });

  it('persists a generated UUID in outbox.correlation_id when X-Correlation-Id is blank and on DELETE /bookings/:bookingId', async () => {
    const venue = await insertVenue({ pricePerDay: '150.00' });

    const createRes = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-service-name': 'events',
        'x-correlation-id': '   ',
      },
      body: JSON.stringify({
        eventId: randomUUID(),
        promoterId: randomUUID(),
        venueId: venue.id,
        firstDay: '2027-06-10',
        lastDay: '2027-06-10',
      }),
    });

    expect(createRes.status).toBe(201);
    const createCorrelationId = createRes.headers.get('x-correlation-id');
    expect(createCorrelationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    const created = (await createRes.json()) as Booking;

    const cancelRes = await fetch(`${internalBase}/bookings/${created.id}`, {
      method: 'DELETE',
      headers: { 'x-service-name': 'events' },
    });

    expect(cancelRes.status).toBe(204);
    const cancelCorrelationId = cancelRes.headers.get('x-correlation-id');
    expect(cancelCorrelationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(cancelCorrelationId).not.toBe(createCorrelationId);

    const outbox = await pool.query('SELECT type, correlation_id FROM outbox ORDER BY seq ASC');
    expect(outbox.rows).toEqual([
      { type: 'BookingConfirmed', correlation_id: createCorrelationId },
      { type: 'BookingCancelled', correlation_id: cancelCorrelationId },
    ]);
  });

  it('resolves simultaneous overlapping Bookings with one 201 and one 409 /problems/days-taken', async () => {
    const venue = await insertVenue({ pricePerDay: '300.00' });

    const request = (firstDay: string, lastDay: string) =>
      fetch(`${internalBase}/bookings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-service-name': 'events',
        },
        body: JSON.stringify({
          eventId: randomUUID(),
          promoterId: randomUUID(),
          venueId: venue.id,
          firstDay,
          lastDay,
        }),
      });

    const [resA, resB] = await Promise.all([
      request('2027-07-10', '2027-07-12'),
      request('2027-07-11', '2027-07-13'),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const conflict = resA.status === 409 ? resA : resB;
    expect(conflict.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await conflict.json()).toMatchObject({
      type: '/problems/days-taken',
      status: 409,
    });

    const bookingCount = await pool.query('SELECT count(*)::int AS n FROM booking');
    const outboxCount = await pool.query('SELECT count(*)::int AS n FROM outbox');
    expect(bookingCount.rows[0].n).toBe(1);
    expect(outboxCount.rows[0].n).toBe(1);
  });

  it('returns 409 /problems/event-already-booked when the Event already has a Booking', async () => {
    const venueA = await insertVenue();
    const venueB = await insertVenue();
    const eventId = randomUUID();

    const first = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId,
        promoterId: randomUUID(),
        venueId: venueA.id,
        firstDay: '2027-08-01',
        lastDay: '2027-08-02',
      }),
    });
    expect(first.status).toBe(201);

    const second = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId,
        promoterId: randomUUID(),
        venueId: venueB.id,
        firstDay: '2027-08-05',
        lastDay: '2027-08-06',
      }),
    });
    expect(second.status).toBe(409);
    expect(second.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await second.json()).toMatchObject({
      type: '/problems/event-already-booked',
      status: 409,
    });

    const outboxCount = await pool.query('SELECT count(*)::int AS n FROM outbox');
    expect(outboxCount.rows[0].n).toBe(1);
  });

  it('returns 409 /problems/venue-unlisted when the Venue is Unlisted', async () => {
    const venue = await insertVenue({ listed: false });

    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId: randomUUID(),
        promoterId: randomUUID(),
        venueId: venue.id,
        firstDay: '2027-06-10',
        lastDay: '2027-06-12',
      }),
    });

    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toEqual({
      type: '/problems/venue-unlisted',
      title: 'The Venue is Unlisted',
      status: 409,
    });
  });

  it('returns 422 /problems/unknown-venue when the Venue does not exist', async () => {
    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId: randomUUID(),
        promoterId: randomUUID(),
        venueId: randomUUID(),
        firstDay: '2027-06-10',
        lastDay: '2027-06-12',
      }),
    });

    expect(res.status).toBe(422);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toEqual({
      type: '/problems/unknown-venue',
      title: 'No such Venue',
      status: 422,
    });
  });

  it('returns 400 when firstDay is before today in Europe/Lisbon', async () => {
    // 2027-06-01T23:30:00Z is already 2027-06-02 in Europe/Lisbon.
    currentNow = new Date('2027-06-01T23:30:00Z');
    const venue = await insertVenue();

    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId: randomUUID(),
        promoterId: randomUUID(),
        venueId: venue.id,
        firstDay: '2027-06-01',
        lastDay: '2027-06-03',
      }),
    });

    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', status: 400 });
  });

  it('returns 400 when lastDay is before firstDay', async () => {
    const venue = await insertVenue();

    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId: randomUUID(),
        promoterId: randomUUID(),
        venueId: venue.id,
        firstDay: '2027-06-15',
        lastDay: '2027-06-14',
      }),
    });

    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', status: 400 });
  });

  it.each([
    ['invalid UUID', { eventId: 'not-a-uuid', promoterId: randomUUID(), venueId: randomUUID(), firstDay: '2027-06-10', lastDay: '2027-06-12' }],
    ['invalid calendar date', { eventId: randomUUID(), promoterId: randomUUID(), venueId: randomUUID(), firstDay: '2027-02-30', lastDay: '2027-03-01' }],
    ['non-ISO date', { eventId: randomUUID(), promoterId: randomUUID(), venueId: randomUUID(), firstDay: '10-06-2027', lastDay: '2027-06-12' }],
    ['invalid replacesBookingId', { eventId: randomUUID(), promoterId: randomUUID(), venueId: randomUUID(), firstDay: '2027-06-10', lastDay: '2027-06-12', replacesBookingId: 'not-a-uuid' }],
  ])('returns 400 for %s', async (_label, payload) => {
    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify(payload),
    });

    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: 'about:blank', status: 400 });
  });
});

describe('GET /bookings', () => {
  it('returns [] when no Booking exists, [booking] when current, and [booking] after it has ended', async () => {
    const venue = await insertVenue({ pricePerDay: '400.00' });
    const eventId = randomUUID();
    const promoterId = randomUUID();

    const emptyRes = await fetch(`${internalBase}/bookings?eventId=${eventId}`, {
      headers: { 'x-service-name': 'events' },
    });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual([]);

    const createdRes = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId,
        promoterId,
        venueId: venue.id,
        firstDay: '2027-06-10',
        lastDay: '2027-06-11',
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = await createdRes.json();

    const currentRes = await fetch(`${internalBase}/bookings?eventId=${eventId}`, {
      headers: { 'x-service-name': 'events' },
    });
    expect(currentRes.status).toBe(200);
    expect(await currentRes.json()).toEqual([created]);

    // Advance the clock past lastDay: ended Bookings must still be returned.
    currentNow = new Date('2027-06-20T12:00:00Z');
    const endedRes = await fetch(`${internalBase}/bookings?eventId=${eventId}`, {
      headers: { 'x-service-name': 'events' },
    });
    expect(endedRes.status).toBe(200);
    expect(await endedRes.json()).toEqual([created]);
  });

  it('returns 400 when eventId is missing or not a UUID', async () => {
    for (const query of ['', '?eventId=not-a-uuid']) {
      const res = await fetch(`${internalBase}/bookings${query}`, {
        headers: { 'x-service-name': 'events' },
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
      expect(await res.json()).toMatchObject({ type: 'about:blank', status: 400 });
    }
  });

  it('returns 400 for year 0000 dates and when the computed amount exceeds NUMERIC(12, 2)', async () => {
    const venue = await insertVenue({ pricePerDay: '9999999999.00' });

    const yearZeroRes = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId: randomUUID(),
        promoterId: randomUUID(),
        venueId: venue.id,
        firstDay: '0000-06-10',
        lastDay: '0000-06-11',
      }),
    });
    expect(yearZeroRes.status).toBe(400);
    expect(yearZeroRes.headers.get('content-type')).toMatch(/^application\/problem\+json/);

    const overflowRes = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId: randomUUID(),
        promoterId: randomUUID(),
        venueId: venue.id,
        firstDay: '2027-06-10',
        lastDay: '2027-06-12',
      }),
    });
    expect(overflowRes.status).toBe(400);
    expect(overflowRes.headers.get('content-type')).toMatch(/^application\/problem\+json/);
  });
});

describe('access control on /bookings', () => {
  it('returns 401 on internal listener with no authentication', async () => {
    const res = await fetch(`${internalBase}/bookings?eventId=${randomUUID()}`);
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
  });

  it('returns 403 on internal listener for X-Service-Name: tickets', async () => {
    const res = await fetch(`${internalBase}/bookings?eventId=${randomUUID()}`, {
      headers: { 'x-service-name': 'tickets' },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
  });

  it('returns 403 on internal listener for a valid Bearer JWT', async () => {
    const res = await fetch(`${internalBase}/bookings?eventId=${randomUUID()}`, {
      headers: { authorization: await bearer('venue-manager') },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({
      type: 'about:blank',
      title: 'Forbidden',
      status: 403,
      detail: 'Requires X-Service-Name',
    });
  });

  it('returns 404 on the public listener', async () => {
    const res = await fetch(`${publicBase}/bookings?eventId=${randomUUID()}`, {
      headers: { authorization: await bearer('venue-manager') },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
  });
});
