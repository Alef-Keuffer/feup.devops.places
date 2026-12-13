import { z } from 'zod';
import { Day } from '../clock.js';

export const BookingRequestSchema = z.object({
  eventId: z.guid(),
  promoterId: z.guid(),
  venueId: z.guid(),
  firstDay: Day,
  lastDay: Day,
  replacesBookingId: z.guid().optional(),
});

export type BookingRequest = z.infer<typeof BookingRequestSchema>;

export const FindEventBookingQuerySchema = z.object({
  eventId: z.guid(),
});

export type FindEventBookingQuery = z.infer<typeof FindEventBookingQuerySchema>;

/** A malformed id in a path parameter can name no Booking or Venue, so it answers `404`. */
export const PathIdSchema = z.guid();

export const CancelReasonQuerySchema = z.object({
  reason: z.string().max(500).optional(),
});

export type CancelReasonQuery = z.infer<typeof CancelReasonQuerySchema>;

export interface Booking {
  id: string;
  eventId: string;
  promoterId: string;
  venueId: string;
  firstDay: string;
  lastDay: string;
  amount: string;
}

const MS_PER_DAY = 86_400_000;

function parseUtcDay(day: string): number {
  return Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
}

/** Computes the exact calendar day count from `firstDay` to `lastDay`, inclusive. */
export function inclusiveDayCount(firstDay: string, lastDay: string): number {
  const days = (parseUtcDay(lastDay) - parseUtcDay(firstDay)) / MS_PER_DAY + 1;
  if (!Number.isSafeInteger(days) || days < 1) {
    throw new RangeError(`Invalid day range: ${firstDay}..${lastDay}`);
  }
  return days;
}
