import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { createPool, withTransaction } from '../src/db/pool.js';
import { logger } from '../src/logger.js';

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:17').start();
  pool = createPool(container.getConnectionUri());
}, 120_000);

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

describe('migrate', () => {
  it('applies the schema once when replicas start together on a fresh database', async () => {
    await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
    const { rows } = await pool.query('SELECT version FROM schema_migrations');
    expect(rows).toEqual([{ version: '001_initial_schema.sql' }]);
    const tables = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(['booking', 'outbox', 'schema_migrations', 'venue']);
  });

  it('does nothing when run again', async () => {
    await migrate(pool);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM schema_migrations');
    expect(rows[0].n).toBe(1);
  });
});

async function insertVenue(): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO venue (id, venue_manager_id, name, street, postal_code, city, latitude, longitude,
       capacity, area, price_per_day, type, images, equipment, rooms)
     VALUES ($1, $2, 'Hall', 'Rua A', '4000-001', 'Porto', 41.1, -8.6, 100, 250, 500.00, 'hall', '[]', '[]', '[]')`,
    [id, randomUUID()],
  );
  return id;
}

function insertBooking(venueId: string, days: string, eventId: string = randomUUID()) {
  return pool.query(
    'INSERT INTO booking (id, venue_id, event_id, promoter_id, days, amount) VALUES ($1, $2, $3, $4, $5, 1000.00)',
    [randomUUID(), venueId, eventId, randomUUID(), days],
  );
}

describe('booking constraints', () => {
  it('rejects a Booking whose days overlap another Booking of the same Venue', async () => {
    const venue = await insertVenue();
    await insertBooking(venue, '[2027-01-10,2027-01-13)');
    await expect(insertBooking(venue, '[2027-01-12,2027-01-14)')).rejects.toMatchObject({ code: '23P01' });
  });

  it('accepts adjacent days at the same Venue and the same days at another Venue', async () => {
    const venue = await insertVenue();
    await insertBooking(venue, '[2027-02-10,2027-02-13)');
    await insertBooking(venue, '[2027-02-13,2027-02-15)');
    await insertBooking(await insertVenue(), '[2027-02-10,2027-02-13)');
  });

  it('rejects a second Booking for the same event', async () => {
    const eventId = randomUUID();
    await insertBooking(await insertVenue(), '[2027-03-01,2027-03-02)', eventId);
    await expect(insertBooking(await insertVenue(), '[2027-03-01,2027-03-02)', eventId)).rejects.toMatchObject({
      code: '23505',
      constraint: 'booking_event_id_key',
    });
  });

  it('deletes the Bookings of a deleted Venue', async () => {
    const venue = await insertVenue();
    await insertBooking(venue, '[2027-04-01,2027-04-03)');
    await pool.query('DELETE FROM venue WHERE id = $1', [venue]);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM booking WHERE venue_id = $1', [venue]);
    expect(rows[0].n).toBe(0);
  });
});

describe('withTransaction', () => {
  it('commits what the callback wrote and returns its result', async () => {
    const venue = await insertVenue();
    const result = await withTransaction(pool, async (client) => {
      await client.query('UPDATE venue SET listed = false WHERE id = $1', [venue]);
      return 'done';
    });
    expect(result).toBe('done');
    const { rows } = await pool.query('SELECT listed FROM venue WHERE id = $1', [venue]);
    expect(rows[0].listed).toBe(false);
  });

  it('rolls back every write when the callback throws', async () => {
    const venue = await insertVenue();
    await expect(
      withTransaction(pool, async (client) => {
        await client.query('UPDATE venue SET listed = false WHERE id = $1', [venue]);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const { rows } = await pool.query('SELECT listed FROM venue WHERE id = $1', [venue]);
    expect(rows[0].listed).toBe(true);
  });
});

describe('createPool', () => {
  it('handles and logs idle client errors via Pino without crashing', () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const idleError = new Error('terminating connection due to administrator command');
    try {
      expect(() => pool.emit('error', idleError, {} as pg.PoolClient)).not.toThrow();
      expect(errorSpy).toHaveBeenCalledWith({ err: idleError }, 'Unexpected PostgreSQL idle client error');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
