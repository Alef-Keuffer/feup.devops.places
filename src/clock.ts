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
