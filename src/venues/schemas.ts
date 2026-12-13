import { z } from 'zod';
import { parseAmount } from '../money.js';

// Request bodies as `openapi.yaml` defines them (`VenueDetails`, `VenueSubmission`, `VenueChanges`).

/** An `Amount` that also fits `NUMERIC(12, 2)`. */
const Amount = z.string().refine(
  (s) => {
    try {
      parseAmount(s);
      return true;
    } catch {
      return false;
    }
  },
  { message: 'Expected an amount in EUR with two decimals, such as "800.00"' },
);

export const VenueType = z.enum(['open-air', 'stadium', 'pavilion', 'auditorium', 'conference centre', 'other']);

/** PostgreSQL `INTEGER`'s largest value. */
const MAX_INTEGER = 2_147_483_647;

/** A count stored in a PostgreSQL `INTEGER` column. */
const Count = z.int().min(1).max(MAX_INTEGER);

const Room = z.object({
  name: z.string(),
  capacity: Count,
  area: z.number().positive(),
  layoutImage: z.url(),
});

const details = {
  name: z.string(),
  address: z.object({ street: z.string(), postalCode: z.string(), city: z.string() }),
  coordinates: z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }),
  capacity: Count,
  area: z.number().positive(),
  pricePerDay: Amount,
  type: VenueType,
  images: z.array(z.url()),
  equipment: z.array(z.object({ item: z.string(), quantity: z.int().min(1) })),
  rooms: z.array(Room),
};

/** Every detail is required; `unevaluatedProperties: false` makes unknown properties a `400`. */
export const VenueSubmission = z.strictObject(details);
export type VenueSubmission = z.output<typeof VenueSubmission>;

/** Any non-empty subset of the details (`minProperties: 1`); unknown properties are a `400`. */
export const VenueChanges = z
  .strictObject(details)
  .partial()
  .refine((changes) => Object.keys(changes).length > 0, { message: 'Give at least one property to change' });
export type VenueChanges = z.output<typeof VenueChanges>;

/** A malformed id can name no Venue, so it answers `404` like a missing one. */
export const VenueId = z.guid();

/** A `Day`: an ISO 8601 calendar date. PostgreSQL has no year 0, so it is a `400` here, not a `500`. */
const Day = z.iso.date().refine((day) => !day.startsWith('0000'), { message: 'Expected a year from 0001' });

/** `checkAvailability`'s query: both days required, `lastDay` not before `firstDay`. */
export const AvailabilityQuery = z
  .strictObject({ firstDay: Day, lastDay: Day })
  // `YYYY-MM-DD` strings sort as their dates do.
  .refine(({ firstDay, lastDay }) => lastDay >= firstDay, { message: 'lastDay is before firstDay', path: ['lastDay'] });

/** A query parameter's text as an OpenAPI `integer`: digits only, so `""`, `1.5`, `1e3` and `+1` are a `400`. */
const IntegerParam = z
  .string()
  .regex(/^[0-9]+$/, { message: 'Expected an integer' })
  .transform(Number);

/** A query parameter's text as an OpenAPI `number`: a plain decimal, so `""`, `NaN` and `Infinity` are a `400`. */
const NumberParam = z
  .string()
  .regex(/^-?[0-9]+(\.[0-9]+)?$/, { message: 'Expected a number' })
  .transform(Number)
  .refine(Number.isFinite, { message: 'Expected a finite number' });

const DAY_MS = 86_400_000;

/**
 * `searchVenues`' query. `from`, `to` and `days` form one filter: all three or none, `to` not before
 * `from`, and `days` from 1 to the window's length (FR-13). A parameter given twice is a `400`.
 */
export const SearchQuery = z
  .strictObject({
    from: Day.optional(),
    to: Day.optional(),
    days: IntegerParam.pipe(z.number().min(1)).optional(),
    // A capacity past `INTEGER` would make PostgreSQL fail the comparison, and no Venue can reach it.
    minCapacity: IntegerParam.pipe(z.number().min(1).max(MAX_INTEGER)).optional(),
    maxPricePerDay: Amount.optional(),
    city: z.string().trim().min(1).optional(),
    minRating: NumberParam.optional(),
    type: VenueType.optional(),
  })
  .superRefine(({ from, to, days }, ctx) => {
    if (from === undefined && to === undefined && days === undefined) return;
    if (from === undefined || to === undefined || days === undefined) {
      ctx.addIssue({ code: 'custom', message: 'Give from, to and days together, or none of them' });
      return;
    }
    if (to < from) {
      ctx.addIssue({ code: 'custom', message: 'to is before from', path: ['to'] });
      return;
    }
    const windowLength = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
    if (days > windowLength) {
      ctx.addIssue({ code: 'custom', message: `days is longer than the ${windowLength}-day window`, path: ['days'] });
    }
  });
export type SearchQuery = z.output<typeof SearchQuery>;
