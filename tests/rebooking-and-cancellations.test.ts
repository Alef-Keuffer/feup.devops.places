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
import { createVenueBookingsRouter } from '../src/bookings/venue-routes.js';
import { createClock } from '../src/clock.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';

const issuer = 'https://auth.example.test';
const audience = 'dcn-event-platform';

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

async function bearer(sub: string, roles: string | string[]): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({ sub, iss: issuer, aud: audience, exp: now + 3600, roles })
    .setProtectedHeader({ alg: 'RS256' })
    .sign(privateKey);
  return `Bearer ${jwt}`;
}

async function insertVenue(
  options: { venueManagerId?: string; pricePerDay?: string; listed?: boolean } = {},
): Promise<{ id: string; venueManagerId: string }> {
  const id = randomUUID();
  const venueManagerId = options.venueManagerId ?? randomUUID();
  const pricePerDay = options.pricePerDay ?? '250.00';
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

async function createInitialBooking(params: {
  venueId: string;
  eventId?: string;
  promoterId?: string;
  firstDay: string;
  lastDay: string;
}): Promise<Booking> {
  const res = await fetch(`${internalBase}/bookings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
    body: JSON.stringify({
      eventId: params.eventId ?? randomUUID(),
      promoterId: params.promoterId ?? randomUUID(),
      venueId: params.venueId,
      firstDay: params.firstDay,
      lastDay: params.lastDay,
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as Booking;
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
    venues: createVenueBookingsRouter(pool, clock),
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

describe('POST /bookings Rebooking (replacesBookingId)', () => {
  it('atomically replaces an overlapping Booking on the same Venue and emits BookingCancelled then BookingConfirmed', async () => {
    const venue = await insertVenue({ pricePerDay: '200.00' });
    const eventId = randomUUID();
    const promoterId = randomUUID();
    const oldBooking = await createInitialBooking({
      venueId: venue.id,
      eventId,
      promoterId,
      firstDay: '2027-06-08',
      lastDay: '2027-06-10',
    });

    // Update the Venue's price per day: Rebooking must use the current price.
    await pool.query('UPDATE venue SET price_per_day = $1 WHERE id = $2', ['300.50', venue.id]);
    await pool.query('TRUNCATE outbox RESTART IDENTITY');

    const correlationId = 'corr-rebook-overlap-1';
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
        firstDay: '2027-06-09',
        lastDay: '2027-06-11',
        replacesBookingId: oldBooking.id,
      }),
    });

    expect(res.status).toBe(201);
    const newBooking = (await res.json()) as Booking;
    expect(newBooking).toEqual({
      id: expect.any(String),
      eventId,
      promoterId,
      venueId: venue.id,
      firstDay: '2027-06-09',
      lastDay: '2027-06-11',
      amount: '901.50',
    });
    expect(newBooking.id).not.toBe(oldBooking.id);

    // Old Booking is deleted and only the new Booking exists.
    const bookings = await pool.query('SELECT id FROM booking');
    expect(bookings.rows).toEqual([{ id: newBooking.id }]);

    // Both outbox rows committed in exact order: BookingCancelled then BookingConfirmed.
    const outbox = await pool.query('SELECT type, payload, correlation_id, sent_at FROM outbox ORDER BY seq ASC');
    expect(outbox.rows).toHaveLength(2);
    expect(outbox.rows[0]).toEqual({
      type: 'BookingCancelled',
      correlation_id: correlationId,
      sent_at: null,
      payload: {
        bookingId: oldBooking.id,
        eventId,
        promoterId,
        venueId: venue.id,
        cancelledBy: 'events',
      },
    });
    expect('reason' in outbox.rows[0].payload).toBe(false);

    expect(outbox.rows[1]).toEqual({
      type: 'BookingConfirmed',
      correlation_id: correlationId,
      sent_at: null,
      payload: {
        bookingId: newBooking.id,
        eventId,
        promoterId,
        venueId: venue.id,
        venueManagerId: venue.venueManagerId,
        firstDay: '2027-06-09',
        lastDay: '2027-06-11',
        amount: '901.50',
        replacesBookingId: oldBooking.id,
      },
    });
  });

  it('atomically rebooks to a different Venue', async () => {
    const venueA = await insertVenue({ pricePerDay: '150.00' });
    const venueB = await insertVenue({ pricePerDay: '400.00' });
    const eventId = randomUUID();
    const promoterId = randomUUID();
    const oldBooking = await createInitialBooking({
      venueId: venueA.id,
      eventId,
      promoterId,
      firstDay: '2027-06-10',
      lastDay: '2027-06-11',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');

    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-service-name': 'events',
        'x-correlation-id': 'corr-rebook-venue-2',
      },
      body: JSON.stringify({
        eventId,
        promoterId,
        venueId: venueB.id,
        firstDay: '2027-06-10',
        lastDay: '2027-06-12',
        replacesBookingId: oldBooking.id,
      }),
    });

    expect(res.status).toBe(201);
    const newBooking = (await res.json()) as Booking;
    expect(newBooking.venueId).toBe(venueB.id);
    expect(newBooking.amount).toBe('1200.00');

    const outbox = await pool.query('SELECT type, payload FROM outbox ORDER BY seq ASC');
    expect(outbox.rows.map((r) => r.type)).toEqual(['BookingCancelled', 'BookingConfirmed']);
    expect(outbox.rows[0].payload.venueId).toBe(venueA.id);
    expect(outbox.rows[1].payload.venueId).toBe(venueB.id);
    expect(outbox.rows[1].payload.venueManagerId).toBe(venueB.venueManagerId);
    expect(outbox.rows[1].payload.replacesBookingId).toBe(oldBooking.id);
  });

  it('rolls back completely on days-taken conflict, leaving old Booking intact and zero new outbox rows', async () => {
    const venue = await insertVenue();
    const eventId = randomUUID();
    const promoterId = randomUUID();
    const oldBooking = await createInitialBooking({
      venueId: venue.id,
      eventId,
      promoterId,
      firstDay: '2027-06-08',
      lastDay: '2027-06-10',
    });
    await createInitialBooking({
      venueId: venue.id,
      firstDay: '2027-06-12',
      lastDay: '2027-06-13',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');

    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId,
        promoterId,
        venueId: venue.id,
        firstDay: '2027-06-11',
        lastDay: '2027-06-12',
        replacesBookingId: oldBooking.id,
      }),
    });

    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    expect(await res.json()).toMatchObject({ type: '/problems/days-taken', status: 409 });

    const remaining = await pool.query('SELECT id FROM booking WHERE id = $1', [oldBooking.id]);
    expect(remaining.rows).toHaveLength(1);
    const outbox = await pool.query('SELECT count(*)::int AS n FROM outbox');
    expect(outbox.rows[0].n).toBe(0);
  });

  it('rolls back completely when target Venue is Unlisted, leaving old Booking intact and zero new outbox rows', async () => {
    const listedVenue = await insertVenue({ listed: true });
    const unlistedVenue = await insertVenue({ listed: false });
    const eventId = randomUUID();
    const promoterId = randomUUID();
    const oldBooking = await createInitialBooking({
      venueId: listedVenue.id,
      eventId,
      promoterId,
      firstDay: '2027-06-08',
      lastDay: '2027-06-10',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');

    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId,
        promoterId,
        venueId: unlistedVenue.id,
        firstDay: '2027-06-15',
        lastDay: '2027-06-16',
        replacesBookingId: oldBooking.id,
      }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      type: '/problems/venue-unlisted',
      title: 'The Venue is Unlisted',
      status: 409,
    });

    const remaining = await pool.query('SELECT id FROM booking WHERE id = $1', [oldBooking.id]);
    expect(remaining.rows).toHaveLength(1);
    const outbox = await pool.query('SELECT count(*)::int AS n FROM outbox');
    expect(outbox.rows[0].n).toBe(0);
  });

  it('rolls back completely when target Venue does not exist, leaving old Booking intact and zero new outbox rows', async () => {
    const venue = await insertVenue();
    const eventId = randomUUID();
    const promoterId = randomUUID();
    const oldBooking = await createInitialBooking({
      venueId: venue.id,
      eventId,
      promoterId,
      firstDay: '2027-06-08',
      lastDay: '2027-06-10',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');

    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId,
        promoterId,
        venueId: randomUUID(),
        firstDay: '2027-06-15',
        lastDay: '2027-06-16',
        replacesBookingId: oldBooking.id,
      }),
    });

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      type: '/problems/unknown-venue',
      title: 'No such Venue',
      status: 422,
    });

    const remaining = await pool.query('SELECT id FROM booking WHERE id = $1', [oldBooking.id]);
    expect(remaining.rows).toHaveLength(1);
    const outbox = await pool.query('SELECT count(*)::int AS n FROM outbox');
    expect(outbox.rows[0].n).toBe(0);
  });

  it('returns 422 /problems/unknown-booking when replacesBookingId does not exist or belongs to another Event', async () => {
    const venue = await insertVenue();
    const otherEventBooking = await createInitialBooking({
      venueId: venue.id,
      firstDay: '2027-06-08',
      lastDay: '2027-06-09',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');

    for (const replacesBookingId of [randomUUID(), otherEventBooking.id]) {
      const res = await fetch(`${internalBase}/bookings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
        body: JSON.stringify({
          eventId: randomUUID(),
          promoterId: randomUUID(),
          venueId: venue.id,
          firstDay: '2027-06-15',
          lastDay: '2027-06-16',
          replacesBookingId,
        }),
      });

      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({
        type: '/problems/unknown-booking',
        title: 'No such Booking',
        status: 422,
      });
    }

    const remaining = await pool.query('SELECT id FROM booking WHERE id = $1', [otherEventBooking.id]);
    expect(remaining.rows).toHaveLength(1);
    const outbox = await pool.query('SELECT count(*)::int AS n FROM outbox');
    expect(outbox.rows[0].n).toBe(0);
  });

  it('returns 409 /problems/booking-ended when replacing an ended Booking and leaves it intact', async () => {
    const venue = await insertVenue();
    const eventId = randomUUID();
    const promoterId = randomUUID();
    const oldBooking = await createInitialBooking({
      venueId: venue.id,
      eventId,
      promoterId,
      firstDay: '2027-06-05',
      lastDay: '2027-06-06',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');

    // Advance Europe/Lisbon clock past lastDay: 2027-06-06T23:30:00Z is 2027-06-07T00:30:00 in Europe/Lisbon.
    currentNow = new Date('2027-06-06T23:30:00Z');

    const res = await fetch(`${internalBase}/bookings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-name': 'events' },
      body: JSON.stringify({
        eventId,
        promoterId,
        venueId: venue.id,
        firstDay: '2027-06-15',
        lastDay: '2027-06-16',
        replacesBookingId: oldBooking.id,
      }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      type: '/problems/booking-ended',
      title: 'The Booking has ended',
      status: 409,
    });

    const remaining = await pool.query('SELECT id FROM booking WHERE id = $1', [oldBooking.id]);
    expect(remaining.rows).toHaveLength(1);
    const outbox = await pool.query('SELECT count(*)::int AS n FROM outbox');
    expect(outbox.rows[0].n).toBe(0);
  });
});

describe('DELETE /bookings/{bookingId}', () => {
  it('cancels a Booking with a reason and emits BookingCancelled with cancelledBy: events', async () => {
    const venue = await insertVenue();
    const booking = await createInitialBooking({
      venueId: venue.id,
      firstDay: '2027-06-10',
      lastDay: '2027-06-12',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');

    const correlationId = 'corr-cancel-events-1';
    const res = await fetch(`${internalBase}/bookings/${booking.id}?reason=Event+cancelled+by+promoter`, {
      method: 'DELETE',
      headers: {
        'x-service-name': 'events',
        'x-correlation-id': correlationId,
      },
    });

    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');

    const bookings = await pool.query('SELECT id FROM booking WHERE id = $1', [booking.id]);
    expect(bookings.rows).toHaveLength(0);

    const outbox = await pool.query('SELECT type, payload, correlation_id, sent_at FROM outbox');
    expect(outbox.rows).toEqual([
      {
        type: 'BookingCancelled',
        correlation_id: correlationId,
        sent_at: null,
        payload: {
          bookingId: booking.id,
          eventId: booking.eventId,
          promoterId: booking.promoterId,
          venueId: booking.venueId,
          cancelledBy: 'events',
          reason: 'Event cancelled by promoter',
        },
      },
    ]);
  });

  it('cancels a Booking without a reason and omits reason from the outbox payload', async () => {
    const venue = await insertVenue();
    const booking = await createInitialBooking({
      venueId: venue.id,
      firstDay: '2027-06-10',
      lastDay: '2027-06-10',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');

    // Also verifies lastDay === today is NOT ended and can still be cancelled.
    currentNow = new Date('2027-06-10T12:00:00Z');

    const res = await fetch(`${internalBase}/bookings/${booking.id}`, {
      method: 'DELETE',
      headers: { 'x-service-name': 'events' },
    });

    expect(res.status).toBe(204);
    const generatedCorrelationId = res.headers.get('x-correlation-id');
    expect(generatedCorrelationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    const outbox = await pool.query('SELECT type, payload, correlation_id FROM outbox');
    expect(outbox.rows).toEqual([
      {
        type: 'BookingCancelled',
        correlation_id: generatedCorrelationId,
        payload: {
          bookingId: booking.id,
          eventId: booking.eventId,
          promoterId: booking.promoterId,
          venueId: booking.venueId,
          cancelledBy: 'events',
        },
      },
    ]);
    expect('reason' in outbox.rows[0].payload).toBe(false);
  });

  it('returns 404 when the Booking does not exist', async () => {
    const res = await fetch(`${internalBase}/bookings/${randomUUID()}`, {
      method: 'DELETE',
      headers: { 'x-service-name': 'events' },
    });

    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
  });

  it('returns 409 /problems/booking-ended when the Booking has ended', async () => {
    const venue = await insertVenue();
    const booking = await createInitialBooking({
      venueId: venue.id,
      firstDay: '2027-06-05',
      lastDay: '2027-06-06',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');
    currentNow = new Date('2027-06-07T12:00:00Z');

    const res = await fetch(`${internalBase}/bookings/${booking.id}`, {
      method: 'DELETE',
      headers: { 'x-service-name': 'events' },
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      type: '/problems/booking-ended',
      title: 'The Booking has ended',
      status: 409,
    });

    const remaining = await pool.query('SELECT id FROM booking WHERE id = $1', [booking.id]);
    expect(remaining.rows).toHaveLength(1);
    const outbox = await pool.query('SELECT count(*)::int AS n FROM outbox');
    expect(outbox.rows[0].n).toBe(0);
  });

  it('returns 404 on malformed bookingId path param and 400 on invalid reason query param', async () => {
    const validId = randomUUID();
    const tooLongReason = 'x'.repeat(501);

    const badIdRes = await fetch(`${internalBase}/bookings/not-a-uuid`, {
      method: 'DELETE',
      headers: { 'x-service-name': 'events' },
    });
    expect(badIdRes.status).toBe(404);
    expect(badIdRes.headers.get('content-type')).toMatch(/^application\/problem\+json/);

    for (const path of [
      `/bookings/${validId}?reason=${tooLongReason}`,
      `/bookings/${validId}?reason=a&reason=b`,
    ]) {
      const res = await fetch(`${internalBase}${path}`, {
        method: 'DELETE',
        headers: { 'x-service-name': 'events' },
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    }
  });

  it('enforces access control: 401 unauthenticated, 403 non-events, 404 on public listener', async () => {
    const bookingId = randomUUID();

    const unauth = await fetch(`${internalBase}/bookings/${bookingId}`, { method: 'DELETE' });
    expect(unauth.status).toBe(401);

    const tickets = await fetch(`${internalBase}/bookings/${bookingId}`, {
      method: 'DELETE',
      headers: { 'x-service-name': 'tickets' },
    });
    expect(tickets.status).toBe(403);

    const jwtUser = await fetch(`${internalBase}/bookings/${bookingId}`, {
      method: 'DELETE',
      headers: { authorization: await bearer(randomUUID(), 'venue-manager') },
    });
    expect(jwtUser.status).toBe(403);

    const pub = await fetch(`${publicBase}/bookings/${bookingId}`, {
      method: 'DELETE',
      headers: { authorization: await bearer(randomUUID(), 'venue-manager') },
    });
    expect(pub.status).toBe(404);
  });
});

describe('GET /venues/{venueId}/bookings', () => {
  it('returns all Bookings (including ended ones) in deterministic order on both public and internal listeners', async () => {
    const managerId = randomUUID();
    const venue = await insertVenue({ venueManagerId: managerId, pricePerDay: '100.00' });
    const otherVenue = await insertVenue({ venueManagerId: managerId, pricePerDay: '100.00' });

    const later = await createInitialBooking({
      venueId: venue.id,
      firstDay: '2027-06-20',
      lastDay: '2027-06-22',
    });
    const ended = await createInitialBooking({
      venueId: venue.id,
      firstDay: '2027-06-02',
      lastDay: '2027-06-03',
    });
    await createInitialBooking({
      venueId: otherVenue.id,
      firstDay: '2027-06-05',
      lastDay: '2027-06-06',
    });

    // Advance clock past the first Booking so it has ended.
    currentNow = new Date('2027-06-10T12:00:00Z');
    const auth = await bearer(managerId, 'venue-manager');

    for (const base of [publicBase, internalBase]) {
      const res = await fetch(`${base}/venues/${venue.id}/bookings`, {
        headers: { authorization: auth },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([ended, later]);
    }
  });

  it('enforces 401, 403 for wrong roles / other venue-manager / X-Service-Name, 404 missing Venue, and 400 invalid UUID', async () => {
    const managerId = randomUUID();
    const venue = await insertVenue({ venueManagerId: managerId });

    // 401 unauthenticated on both listeners
    expect((await fetch(`${publicBase}/venues/${venue.id}/bookings`)).status).toBe(401);
    expect((await fetch(`${internalBase}/venues/${venue.id}/bookings`)).status).toBe(401);

    // 403 for roles without venue-manager
    for (const roles of ['client', 'promoter', 'admin', 'client,promoter,admin']) {
      const res = await fetch(`${publicBase}/venues/${venue.id}/bookings`, {
        headers: { authorization: await bearer(managerId, roles) },
      });
      expect(res.status).toBe(403);
    }

    // 403 for a different venue-manager
    const otherManagerRes = await fetch(`${publicBase}/venues/${venue.id}/bookings`, {
      headers: { authorization: await bearer(randomUUID(), 'venue-manager') },
    });
    expect(otherManagerRes.status).toBe(403);

    // 403 for internal service callers (X-Service-Name: events or tickets)
    for (const service of ['events', 'tickets']) {
      const res = await fetch(`${internalBase}/venues/${venue.id}/bookings`, {
        headers: { 'x-service-name': service },
      });
      expect(res.status).toBe(403);
    }

    // 404 for unknown Venue
    const notFoundRes = await fetch(`${publicBase}/venues/${randomUUID()}/bookings`, {
      headers: { authorization: await bearer(managerId, 'venue-manager') },
    });
    expect(notFoundRes.status).toBe(404);

    // 404 for malformed venueId UUID (aligned with Track B and OpenAPI)
    const invalidRes = await fetch(`${publicBase}/venues/not-a-uuid/bookings`, {
      headers: { authorization: await bearer(managerId, 'venue-manager') },
    });
    expect(invalidRes.status).toBe(404);
  });
});

describe('DELETE /venues/{venueId}/bookings/{bookingId}', () => {
  it('cancels a Booking with a reason and emits BookingCancelled with cancelledBy: venue-manager and X-Correlation-Id', async () => {
    const managerId = randomUUID();
    const venue = await insertVenue({ venueManagerId: managerId });
    const booking = await createInitialBooking({
      venueId: venue.id,
      firstDay: '2027-06-15',
      lastDay: '2027-06-16',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');

    const correlationId = 'corr-cancel-vm-1';
    const res = await fetch(`${publicBase}/venues/${venue.id}/bookings/${booking.id}?reason=Emergency+roof+repair`, {
      method: 'DELETE',
      headers: {
        authorization: await bearer(managerId, 'venue-manager'),
        'x-correlation-id': correlationId,
      },
    });

    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');

    const remaining = await pool.query('SELECT id FROM booking WHERE id = $1', [booking.id]);
    expect(remaining.rows).toHaveLength(0);

    const outbox = await pool.query('SELECT type, payload, correlation_id, sent_at FROM outbox');
    expect(outbox.rows).toEqual([
      {
        type: 'BookingCancelled',
        correlation_id: correlationId,
        sent_at: null,
        payload: {
          bookingId: booking.id,
          eventId: booking.eventId,
          promoterId: booking.promoterId,
          venueId: venue.id,
          cancelledBy: 'venue-manager',
          reason: 'Emergency roof repair',
        },
      },
    ]);
  });

  it('cancels a Booking without a reason and omits reason from the outbox payload', async () => {
    const managerId = randomUUID();
    const venue = await insertVenue({ venueManagerId: managerId });
    const booking = await createInitialBooking({
      venueId: venue.id,
      firstDay: '2027-06-15',
      lastDay: '2027-06-16',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');

    const res = await fetch(`${internalBase}/venues/${venue.id}/bookings/${booking.id}`, {
      method: 'DELETE',
      headers: { authorization: await bearer(managerId, 'venue-manager') },
    });

    expect(res.status).toBe(204);
    const generatedCorrelationId = res.headers.get('x-correlation-id');
    expect(generatedCorrelationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    const outbox = await pool.query('SELECT type, payload, correlation_id FROM outbox');
    expect(outbox.rows).toEqual([
      {
        type: 'BookingCancelled',
        correlation_id: generatedCorrelationId,
        payload: {
          bookingId: booking.id,
          eventId: booking.eventId,
          promoterId: booking.promoterId,
          venueId: venue.id,
          cancelledBy: 'venue-manager',
        },
      },
    ]);
    expect('reason' in outbox.rows[0].payload).toBe(false);
  });

  it('returns 404 when Venue is missing, Booking is missing, or Booking belongs to a different Venue', async () => {
    const managerId = randomUUID();
    const venueA = await insertVenue({ venueManagerId: managerId });
    const venueB = await insertVenue({ venueManagerId: managerId });
    const bookingAtB = await createInitialBooking({
      venueId: venueB.id,
      firstDay: '2027-06-15',
      lastDay: '2027-06-16',
    });
    const auth = await bearer(managerId, 'venue-manager');

    // Unknown Venue
    const unknownVenue = await fetch(`${publicBase}/venues/${randomUUID()}/bookings/${bookingAtB.id}`, {
      method: 'DELETE',
      headers: { authorization: auth },
    });
    expect(unknownVenue.status).toBe(404);

    // Unknown Booking at Venue A
    const unknownBooking = await fetch(`${publicBase}/venues/${venueA.id}/bookings/${randomUUID()}`, {
      method: 'DELETE',
      headers: { authorization: auth },
    });
    expect(unknownBooking.status).toBe(404);

    // Booking belongs to Venue B, called via Venue A
    const wrongVenue = await fetch(`${publicBase}/venues/${venueA.id}/bookings/${bookingAtB.id}`, {
      method: 'DELETE',
      headers: { authorization: auth },
    });
    expect(wrongVenue.status).toBe(404);

    // Booking at Venue B is still intact
    const remaining = await pool.query('SELECT id FROM booking WHERE id = $1', [bookingAtB.id]);
    expect(remaining.rows).toHaveLength(1);
  });

  it('returns 409 /problems/booking-ended when the Booking has ended', async () => {
    const managerId = randomUUID();
    const venue = await insertVenue({ venueManagerId: managerId });
    const booking = await createInitialBooking({
      venueId: venue.id,
      firstDay: '2027-06-02',
      lastDay: '2027-06-03',
    });
    await pool.query('TRUNCATE outbox RESTART IDENTITY');
    currentNow = new Date('2027-06-04T12:00:00Z');

    const res = await fetch(`${publicBase}/venues/${venue.id}/bookings/${booking.id}`, {
      method: 'DELETE',
      headers: { authorization: await bearer(managerId, 'venue-manager') },
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      type: '/problems/booking-ended',
      title: 'The Booking has ended',
      status: 409,
    });

    const remaining = await pool.query('SELECT id FROM booking WHERE id = $1', [booking.id]);
    expect(remaining.rows).toHaveLength(1);
    const outbox = await pool.query('SELECT count(*)::int AS n FROM outbox');
    expect(outbox.rows[0].n).toBe(0);
  });

  it('enforces 401, 403 for wrong roles / different venue-manager / X-Service-Name, and 400 for invalid inputs', async () => {
    const managerId = randomUUID();
    const venue = await insertVenue({ venueManagerId: managerId });
    const booking = await createInitialBooking({
      venueId: venue.id,
      firstDay: '2027-06-15',
      lastDay: '2027-06-16',
    });

    // 401 unauthenticated
    expect((await fetch(`${publicBase}/venues/${venue.id}/bookings/${booking.id}`, { method: 'DELETE' })).status).toBe(
      401,
    );

    // 403 wrong roles
    for (const roles of ['client', 'promoter', 'admin']) {
      const res = await fetch(`${publicBase}/venues/${venue.id}/bookings/${booking.id}`, {
        method: 'DELETE',
        headers: { authorization: await bearer(managerId, roles) },
      });
      expect(res.status).toBe(403);
    }

    // 403 different venue-manager
    const otherManager = await fetch(`${publicBase}/venues/${venue.id}/bookings/${booking.id}`, {
      method: 'DELETE',
      headers: { authorization: await bearer(randomUUID(), 'venue-manager') },
    });
    expect(otherManager.status).toBe(403);

    // 403 X-Service-Name: events on internal listener
    const eventsService = await fetch(`${internalBase}/venues/${venue.id}/bookings/${booking.id}`, {
      method: 'DELETE',
      headers: { 'x-service-name': 'events' },
    });
    expect(eventsService.status).toBe(403);

    // 400 for invalid reason query params; 404 for malformed path UUIDs
    const auth = await bearer(managerId, 'venue-manager');
    for (const path of [
      `/venues/${venue.id}/bookings/${booking.id}?reason=${'a'.repeat(501)}`,
      `/venues/${venue.id}/bookings/${booking.id}?reason=a&reason=b`,
    ]) {
      const res = await fetch(`${publicBase}${path}`, {
        method: 'DELETE',
        headers: { authorization: auth },
      });
      expect(res.status).toBe(400);
    }

    for (const path of [
      `/venues/not-a-uuid/bookings/${booking.id}`,
      `/venues/${venue.id}/bookings/not-a-uuid`,
    ]) {
      const res = await fetch(`${publicBase}${path}`, {
        method: 'DELETE',
        headers: { authorization: auth },
      });
      expect(res.status).toBe(404);
    }
  });
});
