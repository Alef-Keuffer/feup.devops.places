import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { exportSPKI, generateKeyPair } from 'jose';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApps } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { venueRoutes } from '../src/venues/routes.js';
import {
  refreshRatingsOnce,
  startRatingsRefreshWorker,
  type RatingsLogger,
} from '../src/workers/refresh-ratings.js';

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

interface FakeReviewsServer {
  url: string;
  requests: Array<{ method: string | undefined; url: string | undefined; headers: http.IncomingHttpHeaders }>;
  setHandler(handler: Handler): void;
  close(): Promise<void>;
}

async function startFakeReviewsServer(initialHandler: Handler): Promise<FakeReviewsServer> {
  let currentHandler = initialHandler;
  const requests: FakeReviewsServer['requests'] = [];

  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    currentHandler(req, res);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setHandler(handler: Handler) {
      currentHandler = handler;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

function createMemoryLogger() {
  const warnings: Array<{ msg: string; context?: Record<string, unknown> }> = [];
  const logger: RatingsLogger = {
    warn(msg, context) {
      warnings.push(context !== undefined ? { msg, context } : { msg });
    },
  };
  return { logger, warnings };
}

async function insertVenue(rating?: { average: number; stampedAt: string }): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO venue (id, venue_manager_id, name, street, postal_code, city, latitude, longitude,
       capacity, area, price_per_day, type, images, equipment, rooms, rating_average, rating_stamped_at)
     VALUES ($1, $2, 'Auditório', 'Rua A', '4000-001', 'Porto', 41.1, -8.6, 100, 250, 500.00,
       'auditorium', '[]', '[]', '[]', $3, $4::timestamptz)`,
    [id, randomUUID(), rating?.average ?? null, rating?.stampedAt ?? null],
  );
  return id;
}

async function getVenueRating(venueId: string): Promise<{ average: number | null; stampedAt: string | null }> {
  const { rows } = await pool.query<{ rating_average: number | null; rating_stamped_at: Date | null }>(
    'SELECT rating_average, rating_stamped_at FROM venue WHERE id = $1',
    [venueId],
  );
  const row = rows[0];
  if (!row) throw new Error(`Venue ${venueId} not found`);
  return {
    average: row.rating_average,
    stampedAt: row.rating_stamped_at ? row.rating_stamped_at.toISOString() : null,
  };
}

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:17').start();
  pool = createPool(container.getConnectionUri());
  await migrate(pool);
}, 120_000);

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

beforeEach(async () => {
  await pool.query('TRUNCATE TABLE venue CASCADE');
});

describe('refreshRatingsOnce', () => {
  let reviews: FakeReviewsServer | undefined;

  afterEach(async () => {
    if (reviews) {
      await reviews.close();
      reviews = undefined;
    }
  });

  it('sends GET /api/v1/ratings/venues with X-Service-Name: places and updates listed Venues', async () => {
    const venueA = await insertVenue();
    const venueB = await insertVenue();
    const stampedA = '2026-12-10T10:00:00.000Z';
    const stampedB = '2026-12-10T10:05:00.000Z';

    reviews = await startFakeReviewsServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Date', new Date('2026-12-10T10:10:00.000Z').toUTCString());
      res.end(
        JSON.stringify([
          { venueId: venueA, average: 4.5, count: 12, stampedAt: stampedA },
          { venueId: venueB, average: 3.75, count: 4, stampedAt: stampedB },
        ]),
      );
    });

    const { logger, warnings } = createMemoryLogger();
    const ok = await refreshRatingsOnce(pool, `${reviews.url}/`, { logger });

    expect(ok).toBe(true);
    expect(warnings).toEqual([]);
    expect(reviews.requests).toHaveLength(1);
    expect(reviews.requests[0]?.method).toBe('GET');
    expect(reviews.requests[0]?.url).toBe('/api/v1/ratings/venues');
    expect(reviews.requests[0]?.headers['x-service-name']).toBe('places');

    expect(await getVenueRating(venueA)).toEqual({ average: 4.5, stampedAt: stampedA });
    expect(await getVenueRating(venueB)).toEqual({ average: 3.75, stampedAt: stampedB });
  });

  it('rejects stale stampedAt while allowing equal or newer stampedAt', async () => {
    const t0 = '2026-12-10T09:00:00.000Z';
    const t1 = '2026-12-10T10:00:00.000Z';
    const t2 = '2026-12-10T11:00:00.000Z';

    const venueStale = await insertVenue({ average: 4.8, stampedAt: t1 });
    const venueEqual = await insertVenue({ average: 4.0, stampedAt: t1 });
    const venueNewer = await insertVenue({ average: 3.5, stampedAt: t1 });

    reviews = await startFakeReviewsServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Date', new Date(t2).toUTCString());
      res.end(
        JSON.stringify([
          { venueId: venueStale, average: 2.0, count: 1, stampedAt: t0 },
          { venueId: venueEqual, average: 4.2, count: 5, stampedAt: t1 },
          { venueId: venueNewer, average: 4.9, count: 9, stampedAt: t2 },
        ]),
      );
    });

    const ok = await refreshRatingsOnce(pool, reviews.url);
    expect(ok).toBe(true);

    expect(await getVenueRating(venueStale)).toEqual({ average: 4.8, stampedAt: t1 });
    expect(await getVenueRating(venueEqual)).toEqual({ average: 4.2, stampedAt: t1 });
    expect(await getVenueRating(venueNewer)).toEqual({ average: 4.9, stampedAt: t2 });
  });

  it('clears missing Venues stamped at or before HTTP Date and keeps those stamped after HTTP Date', async () => {
    const responseDate = '2026-12-10T12:00:00.000Z';
    const venueKept = await insertVenue({ average: 4.1, stampedAt: '2026-12-10T11:00:00.000Z' });
    const venueClearedOlder = await insertVenue({ average: 4.3, stampedAt: '2026-12-10T11:59:59.000Z' });
    const venueClearedEqual = await insertVenue({ average: 3.9, stampedAt: responseDate });
    const venuePreservedNewer = await insertVenue({ average: 4.9, stampedAt: '2026-12-10T12:00:01.000Z' });

    reviews = await startFakeReviewsServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Date', new Date(responseDate).toUTCString());
      res.end(
        JSON.stringify([
          { venueId: venueKept, average: 4.4, count: 10, stampedAt: '2026-12-10T11:30:00.000Z' },
        ]),
      );
    });

    const ok = await refreshRatingsOnce(pool, reviews.url);
    expect(ok).toBe(true);

    expect(await getVenueRating(venueKept)).toEqual({
      average: 4.4,
      stampedAt: '2026-12-10T11:30:00.000Z',
    });
    expect(await getVenueRating(venueClearedOlder)).toEqual({ average: null, stampedAt: null });
    expect(await getVenueRating(venueClearedEqual)).toEqual({ average: null, stampedAt: null });
    expect(await getVenueRating(venuePreservedNewer)).toEqual({
      average: 4.9,
      stampedAt: '2026-12-10T12:00:01.000Z',
    });
  });

  it('clears all Venues stamped at or before HTTP Date when Reviews returns an empty list', async () => {
    const responseDate = '2026-12-10T15:00:00.000Z';
    const venueOld = await insertVenue({ average: 4.2, stampedAt: '2026-12-10T14:00:00.000Z' });
    const venueNew = await insertVenue({ average: 4.7, stampedAt: '2026-12-10T15:01:00.000Z' });

    reviews = await startFakeReviewsServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Date', new Date(responseDate).toUTCString());
      res.end(JSON.stringify([]));
    });

    const ok = await refreshRatingsOnce(pool, reviews.url);
    expect(ok).toBe(true);

    expect(await getVenueRating(venueOld)).toEqual({ average: null, stampedAt: null });
    expect(await getVenueRating(venueNew)).toEqual({
      average: 4.7,
      stampedAt: '2026-12-10T15:01:00.000Z',
    });
  });

  it('is a clean no-op when REVIEWS_URL is unset', async () => {
    const venue = await insertVenue({ average: 4.5, stampedAt: '2026-12-10T10:00:00.000Z' });
    const { logger, warnings } = createMemoryLogger();

    const ok = await refreshRatingsOnce(pool, undefined, { logger });
    expect(ok).toBe(false);
    expect(warnings).toEqual([]);
    expect(await getVenueRating(venue)).toEqual({
      average: 4.5,
      stampedAt: '2026-12-10T10:00:00.000Z',
    });

    const worker = startRatingsRefreshWorker(pool, { intervalMs: 10, logger });
    await new Promise((resolve) => setTimeout(resolve, 35));
    await worker.stop();
    expect(warnings).toEqual([]);
  });

  it('keeps cached Ratings untouched and logs a warning on HTTP 500', async () => {
    const venue = await insertVenue({ average: 4.6, stampedAt: '2026-12-10T10:00:00.000Z' });
    reviews = await startFakeReviewsServer((_req, res) => {
      res.statusCode = 500;
      res.end('Internal Server Error');
    });

    const { logger, warnings } = createMemoryLogger();
    const ok = await refreshRatingsOnce(pool, reviews.url, { logger });

    expect(ok).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.context?.status).toBe(500);
    expect(await getVenueRating(venue)).toEqual({
      average: 4.6,
      stampedAt: '2026-12-10T10:00:00.000Z',
    });
  });

  it('keeps cached Ratings untouched and logs a warning on request timeout', async () => {
    const venue = await insertVenue({ average: 4.6, stampedAt: '2026-12-10T10:00:00.000Z' });
    reviews = await startFakeReviewsServer((_req, res) => {
      const delay = setTimeout(() => {
        if (!res.writableEnded) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify([]));
        }
      }, 500);
      delay.unref();
    });

    const { logger, warnings } = createMemoryLogger();
    const ok = await refreshRatingsOnce(pool, reviews.url, { timeoutMs: 100, logger });

    expect(ok).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(await getVenueRating(venue)).toEqual({
      average: 4.6,
      stampedAt: '2026-12-10T10:00:00.000Z',
    });
  });

  it('keeps cached Ratings untouched and logs a warning on malformed JSON', async () => {
    const venue = await insertVenue({ average: 4.6, stampedAt: '2026-12-10T10:00:00.000Z' });
    reviews = await startFakeReviewsServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end('{not-valid-json');
    });

    const { logger, warnings } = createMemoryLogger();
    const ok = await refreshRatingsOnce(pool, reviews.url, { logger });

    expect(ok).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(await getVenueRating(venue)).toEqual({
      average: 4.6,
      stampedAt: '2026-12-10T10:00:00.000Z',
    });
  });

  it('keeps cached Ratings untouched and logs a warning on invalid payload schema', async () => {
    const venue = await insertVenue({ average: 4.6, stampedAt: '2026-12-10T10:00:00.000Z' });
    reviews = await startFakeReviewsServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify([{ venueId: 'not-a-uuid', average: 'bad', count: -1, stampedAt: 'invalid' }]));
    });

    const { logger, warnings } = createMemoryLogger();
    const ok = await refreshRatingsOnce(pool, reviews.url, { logger });

    expect(ok).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(await getVenueRating(venue)).toEqual({
      average: 4.6,
      stampedAt: '2026-12-10T10:00:00.000Z',
    });
  });
});

describe('startRatingsRefreshWorker', () => {
  let reviews: FakeReviewsServer | undefined;

  afterEach(async () => {
    if (reviews) {
      await reviews.close();
      reviews = undefined;
    }
  });

  it('runs periodically on interval and halts further ticks cleanly after stop()', async () => {
    const venue = await insertVenue();
    const stamped = '2026-12-10T16:00:00.000Z';

    reviews = await startFakeReviewsServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Date', new Date(stamped).toUTCString());
      res.end(JSON.stringify([{ venueId: venue, average: 4.85, count: 20, stampedAt: stamped }]));
    });

    const { logger, warnings } = createMemoryLogger();
    const worker = startRatingsRefreshWorker(pool, {
      reviewsUrl: reviews.url,
      intervalMs: 40,
      logger,
    });

    // Wait for at least two periodic ticks.
    await new Promise((resolve) => setTimeout(resolve, 130));
    await worker.stop();

    const countAfterStop = reviews.requests.length;
    expect(countAfterStop).toBeGreaterThanOrEqual(2);
    expect(warnings).toEqual([]);
    expect(await getVenueRating(venue)).toEqual({ average: 4.85, stampedAt: stamped });

    // Confirm no further requests arrive after stop().
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reviews.requests.length).toBe(countAfterStop);
  });

  it('runs an initial refresh immediately on startup without waiting for intervalMs', async () => {
    const venue = await insertVenue();
    const stamped = '2026-12-10T17:00:00.000Z';

    reviews = await startFakeReviewsServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Date', new Date(stamped).toUTCString());
      res.end(JSON.stringify([{ venueId: venue, average: 4.9, count: 12, stampedAt: stamped }]));
    });

    const { logger, warnings } = createMemoryLogger();
    const worker = startRatingsRefreshWorker(pool, {
      reviewsUrl: reviews.url,
      intervalMs: 60_000,
      logger,
    });

    await worker.stop();

    expect(reviews.requests.length).toBe(1);
    expect(warnings).toEqual([]);
    expect(await getVenueRating(venue)).toEqual({ average: 4.9, stampedAt: stamped });
  });
});

describe('the cached Rating while Reviews fails', () => {
  let reviews: FakeReviewsServer | undefined;
  let server: http.Server | undefined;

  afterEach(async () => {
    await reviews?.close();
    reviews = undefined;
    if (server) {
      const s = server;
      s.closeAllConnections();
      await new Promise((resolve) => s.close(resolve));
      server = undefined;
    }
  });

  it('search, the minimum Rating filter and getVenue keep serving the cached Rating after a failed refresh', async () => {
    const venue = await insertVenue({ average: 4.6, stampedAt: '2026-12-10T10:00:00.000Z' });
    reviews = await startFakeReviewsServer((_req, res) => {
      res.statusCode = 503;
      res.end('Service Unavailable');
    });
    const { logger } = createMemoryLogger();
    expect(await refreshRatingsOnce(pool, reviews.url, { logger })).toBe(false);

    const { publicKey } = await generateKeyPair('RS256');
    const apps = createApps({
      jwt: {
        issuer: 'https://auth.example.test',
        audience: 'dcn-event-platform',
        publicKeyPem: await exportSPKI(publicKey),
      },
      venues: venueRoutes(pool),
    });
    server = await new Promise<http.Server>((resolve) => {
      const s = apps.internal.listen(0, () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = (path: string) => fetch(base + path, { headers: { 'X-Service-Name': 'events' } });

    const one = await get(`/venues/${venue}`);
    expect(one.status).toBe(200);
    expect(await one.json()).toMatchObject({ id: venue, rating: 4.6 });

    const found = await get('/venues?city=Porto&minRating=4.5');
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual([expect.objectContaining({ id: venue, rating: 4.6 })]);
  });
});
