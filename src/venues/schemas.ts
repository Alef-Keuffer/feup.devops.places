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

/** A count stored in a PostgreSQL `INTEGER` column. */
const Count = z.int().min(1).max(2_147_483_647);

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
  .object({ firstDay: Day, lastDay: Day })
  // `YYYY-MM-DD` strings sort as their dates do.
  .refine(({ firstDay, lastDay }) => lastDay >= firstDay, { message: 'lastDay is before firstDay', path: ['lastDay'] });
