import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { ForbiddenError } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { withTransaction } from '../db/pool.js';
import { blank, Problem } from '../errors.js';
import { bookingAmount } from '../money.js';
import { buildBookingCancelledPayload, buildBookingConfirmedPayload, insertOutboxMessage } from './outbox.js';
import { inclusiveDayCount, type Booking, type BookingRequest } from './schema.js';

interface VenueRow {
  id: string;
  venue_manager_id: string;
  price_per_day: string;
  listed: boolean;
}

interface VenueManagerRow {
  venue_manager_id: string;
}

interface BookingRow {
  id: string;
  event_id: string;
  promoter_id: string;
  venue_id: string;
  first_day: string;
  last_day: string;
  amount: string;
}

interface ExistingBookingRow {
  id: string;
  venue_id: string;
  event_id: string;
  promoter_id: string;
  last_day: string;
}

function mapBookingRow(row: BookingRow): Booking {
  return {
    id: row.id,
    eventId: row.event_id,
    promoterId: row.promoter_id,
    venueId: row.venue_id,
    firstDay: row.first_day,
    lastDay: row.last_day,
    amount: row.amount,
  };
}

async function assertVenueManager(
  queryable: Pick<pg.Pool, 'query'>,
  venueId: string,
  callerId: string,
): Promise<void> {
  const { rows } = await queryable.query<VenueManagerRow>('SELECT venue_manager_id FROM venue WHERE id = $1', [
    venueId,
  ]);
  const venue = rows[0];
  if (venue === undefined) {
    throw blank(404);
  }
  if (venue.venue_manager_id !== callerId) {
    throw new ForbiddenError('Only the Venue Manager of this Venue may call this operation');
  }
}

async function deleteActiveBookingAndEnqueue(
  client: pg.PoolClient,
  existing: ExistingBookingRow,
  params: {
    today: string;
    cancelledBy: 'events' | 'venue-manager';
    reason?: string;
    correlationId: string | null;
  },
): Promise<void> {
  if (existing.last_day < params.today) {
    throw new Problem(409, '/problems/booking-ended', 'The Booking has ended');
  }

  await client.query('DELETE FROM booking WHERE id = $1', [existing.id]);

  await insertOutboxMessage(client, {
    type: 'BookingCancelled',
    payload: buildBookingCancelledPayload({
      bookingId: existing.id,
      eventId: existing.event_id,
      promoterId: existing.promoter_id,
      venueId: existing.venue_id,
      cancelledBy: params.cancelledBy,
      ...(params.reason !== undefined && { reason: params.reason }),
    }),
    correlationId: params.correlationId,
  });
}

/**
 * Creates a Booking (or performs an atomic Rebooking when `replacesBookingId` is set)
 * and writes its outbox message(s) in a single PostgreSQL transaction.
 * Overlap (`23P01`) and duplicate Event (`23505` on `booking_event_id_key`) errors propagate to `problemHandler`.
 */
export async function createBooking(
  pool: pg.Pool,
  input: BookingRequest,
  clock: Clock,
  correlationId: string | null,
): Promise<Booking> {
  const today = clock.today();
  if (input.firstDay < today) {
    throw blank(400, 'firstDay must not be before today');
  }
  if (input.lastDay < input.firstDay) {
    throw blank(400, 'lastDay must not be before firstDay');
  }

  return withTransaction(pool, async (client) => {
    if (input.replacesBookingId !== undefined) {
      const existingResult = await client.query<ExistingBookingRow>(
        `SELECT id,
                venue_id,
                event_id,
                promoter_id,
                to_char(upper(days) - 1, 'YYYY-MM-DD') AS last_day
         FROM booking
         WHERE id = $1 AND event_id = $2
         FOR UPDATE`,
        [input.replacesBookingId, input.eventId],
      );
      const existing = existingResult.rows[0];
      if (existing === undefined) {
        throw new Problem(422, '/problems/unknown-booking', 'No such Booking');
      }
      await deleteActiveBookingAndEnqueue(client, existing, {
        today,
        cancelledBy: 'events',
        correlationId,
      });
    }

    const venueResult = await client.query<VenueRow>(
      'SELECT id, venue_manager_id, price_per_day, listed FROM venue WHERE id = $1 FOR SHARE',
      [input.venueId],
    );
    const venue = venueResult.rows[0];
    if (venue === undefined) {
      throw new Problem(422, '/problems/unknown-venue', 'No such Venue');
    }
    if (!venue.listed) {
      throw new Problem(409, '/problems/venue-unlisted', 'The Venue is Unlisted');
    }

    const days = inclusiveDayCount(input.firstDay, input.lastDay);
    let amount: string;
    try {
      amount = bookingAmount(days, venue.price_per_day);
    } catch (error) {
      if (error instanceof RangeError) {
        throw blank(400, error.message);
      }
      throw error;
    }
    const id = randomUUID();

    await client.query(
      `INSERT INTO booking (id, venue_id, event_id, promoter_id, days, amount)
       VALUES ($1, $2, $3, $4, daterange($5::date, $6::date, '[]'), $7)`,
      [id, input.venueId, input.eventId, input.promoterId, input.firstDay, input.lastDay, amount],
    );

    await insertOutboxMessage(client, {
      type: 'BookingConfirmed',
      payload: buildBookingConfirmedPayload({
        bookingId: id,
        eventId: input.eventId,
        promoterId: input.promoterId,
        venueId: input.venueId,
        venueManagerId: venue.venue_manager_id,
        firstDay: input.firstDay,
        lastDay: input.lastDay,
        amount,
        ...(input.replacesBookingId !== undefined && { replacesBookingId: input.replacesBookingId }),
      }),
      correlationId,
    });

    return {
      id,
      eventId: input.eventId,
      promoterId: input.promoterId,
      venueId: input.venueId,
      firstDay: input.firstDay,
      lastDay: input.lastDay,
      amount,
    };
  });
}

/** Returns the Event's Booking (including ended Bookings) as a 0- or 1-element list. */
export async function findEventBooking(pool: pg.Pool, eventId: string): Promise<Booking[]> {
  const { rows } = await pool.query<BookingRow>(
    `SELECT id,
            event_id,
            promoter_id,
            venue_id,
            to_char(lower(days), 'YYYY-MM-DD') AS first_day,
            to_char(upper(days) - 1, 'YYYY-MM-DD') AS last_day,
            amount
     FROM booking
     WHERE event_id = $1`,
    [eventId],
  );

  return rows.map(mapBookingRow);
}

/**
 * Cancels a Booking on behalf of the Events service and records `BookingCancelled` in the outbox
 * inside a single PostgreSQL transaction.
 */
export async function cancelBooking(
  pool: pg.Pool,
  bookingId: string,
  reason: string | undefined,
  clock: Clock,
  correlationId: string | null,
): Promise<void> {
  const today = clock.today();

  await withTransaction(pool, async (client) => {
    const existingResult = await client.query<ExistingBookingRow>(
      `SELECT id,
              venue_id,
              event_id,
              promoter_id,
              to_char(upper(days) - 1, 'YYYY-MM-DD') AS last_day
       FROM booking
       WHERE id = $1
       FOR UPDATE`,
      [bookingId],
    );
    const existing = existingResult.rows[0];
    if (existing === undefined) {
      throw blank(404);
    }
    await deleteActiveBookingAndEnqueue(client, existing, {
      today,
      cancelledBy: 'events',
      ...(reason !== undefined && { reason }),
      correlationId,
    });
  });
}

/**
 * Lists all Bookings for a Venue (including ended Bookings) after verifying the Venue exists
 * and is managed by `callerId`.
 */
export async function listVenueBookings(pool: pg.Pool, venueId: string, callerId: string): Promise<Booking[]> {
  await assertVenueManager(pool, venueId, callerId);

  const { rows } = await pool.query<BookingRow>(
    `SELECT id,
            event_id,
            promoter_id,
            venue_id,
            to_char(lower(days), 'YYYY-MM-DD') AS first_day,
            to_char(upper(days) - 1, 'YYYY-MM-DD') AS last_day,
            amount
     FROM booking
     WHERE venue_id = $1
     ORDER BY lower(days) ASC, id ASC`,
    [venueId],
  );

  return rows.map(mapBookingRow);
}

/**
 * Cancels a Booking at a Venue on behalf of its Venue Manager and records `BookingCancelled`
 * in the outbox inside a single PostgreSQL transaction.
 */
export async function cancelVenueBooking(
  pool: pg.Pool,
  venueId: string,
  bookingId: string,
  callerId: string,
  reason: string | undefined,
  clock: Clock,
  correlationId: string | null,
): Promise<void> {
  const today = clock.today();

  await withTransaction(pool, async (client) => {
    await assertVenueManager(client, venueId, callerId);

    const existingResult = await client.query<ExistingBookingRow>(
      `SELECT id,
              venue_id,
              event_id,
              promoter_id,
              to_char(upper(days) - 1, 'YYYY-MM-DD') AS last_day
       FROM booking
       WHERE id = $1 AND venue_id = $2
       FOR UPDATE`,
      [bookingId, venueId],
    );
    const existing = existingResult.rows[0];
    if (existing === undefined) {
      throw blank(404);
    }
    await deleteActiveBookingAndEnqueue(client, existing, {
      today,
      cancelledBy: 'venue-manager',
      ...(reason !== undefined && { reason }),
      correlationId,
    });
  });
}
