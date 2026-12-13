import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Clock } from '../clock.js';
import { withTransaction } from '../db/pool.js';
import { blank, Problem } from '../errors.js';
import { bookingAmount } from '../money.js';
import { buildBookingConfirmedPayload, insertOutboxMessage } from './outbox.js';
import { inclusiveDayCount, type Booking, type BookingRequest } from './schema.js';

interface VenueRow {
  id: string;
  venue_manager_id: string;
  price_per_day: string;
  listed: boolean;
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

/**
 * Creates a Booking and its `BookingConfirmed` outbox row in a single PostgreSQL transaction.
 * Overlap (`23P01`) and duplicate Event (`23505` on `booking_event_id_key`) errors propagate to `problemHandler`.
 */
export async function createBooking(
  pool: pg.Pool,
  input: BookingRequest,
  clock: Clock,
  correlationId: string | null,
): Promise<Booking> {
  if (input.firstDay < clock.today()) {
    throw blank(400, 'firstDay must not be before today');
  }
  if (input.lastDay < input.firstDay) {
    throw blank(400, 'lastDay must not be before firstDay');
  }

  return withTransaction(pool, async (client) => {
    const venueResult = await client.query<VenueRow>(
      'SELECT id, venue_manager_id, price_per_day, listed FROM venue WHERE id = $1',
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
    const amount = bookingAmount(days, venue.price_per_day);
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

  return rows.map((row) => ({
    id: row.id,
    eventId: row.event_id,
    promoterId: row.promoter_id,
    venueId: row.venue_id,
    firstDay: row.first_day,
    lastDay: row.last_day,
    amount: row.amount,
  }));
}
