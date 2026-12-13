import { z } from 'zod';

/** Strict ISO 8601 calendar date (`YYYY-MM-DD`), interpreted in Europe/Lisbon. */
export const DaySchema = z.iso.date();

export const BookingRequestSchema = z.strictObject({
  eventId: z.uuid(),
  promoterId: z.uuid(),
  venueId: z.uuid(),
  firstDay: DaySchema,
  lastDay: DaySchema,
});

export type BookingRequest = z.infer<typeof BookingRequestSchema>;

export const FindEventBookingQuerySchema = z.object({
  eventId: z.uuid(),
});

export type FindEventBookingQuery = z.infer<typeof FindEventBookingQuerySchema>;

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
