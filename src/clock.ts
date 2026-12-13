import { z } from 'zod';

/** A `Day`: an ISO 8601 calendar date (`YYYY-MM-DD`). PostgreSQL has no year 0, so it is a `400` here, not a `500`. */
export const Day = z.iso.date().refine((day) => !day.startsWith('0000'), { message: 'Expected a year from 0001' });

/** Gives "today" in Europe/Lisbon, the time zone every Booking day refers to. */
export interface Clock {
  /** Today's date in Europe/Lisbon, as `YYYY-MM-DD`. */
  today(): string;
}

// en-CA formats dates as YYYY-MM-DD.
const lisbonDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Lisbon',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Builds a clock over `now`, so tests can fix the instant. */
export function createClock(now: () => Date = () => new Date()): Clock {
  return { today: () => lisbonDate.format(now()) };
}

export const systemClock: Clock = createClock();
