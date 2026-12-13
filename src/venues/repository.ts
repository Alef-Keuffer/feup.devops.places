import type pg from 'pg';
import type { VenueChanges, VenueSubmission } from './schemas.js';

/** A Venue as `openapi.yaml`'s `Venue` schema returns it. */
export interface Venue extends VenueSubmission {
  id: string;
  venueManagerId: string;
  listed: boolean;
  roomCount: number;
  rating?: number;
}

/** Anything `query` can run on: the pool, or one client inside `withTransaction`. */
type Db = Pick<pg.Pool, 'query'>;

interface VenueRow {
  id: string;
  venue_manager_id: string;
  name: string;
  street: string;
  postal_code: string;
  city: string;
  latitude: number;
  longitude: number;
  capacity: number;
  area: number;
  price_per_day: string;
  type: VenueSubmission['type'];
  listed: boolean;
  images: VenueSubmission['images'];
  equipment: VenueSubmission['equipment'];
  rooms: VenueSubmission['rooms'];
  rating_average: number | null;
}

const COLUMNS = `id, venue_manager_id, name, street, postal_code, city, latitude, longitude, capacity, area,
  price_per_day, type, listed, images, equipment, rooms, rating_average`;

function toVenue(row: VenueRow): Venue {
  return {
    id: row.id,
    venueManagerId: row.venue_manager_id,
    name: row.name,
    address: { street: row.street, postalCode: row.postal_code, city: row.city },
    coordinates: { latitude: row.latitude, longitude: row.longitude },
    capacity: row.capacity,
    area: row.area,
    pricePerDay: row.price_per_day,
    type: row.type,
    listed: row.listed,
    images: row.images,
    equipment: row.equipment,
    rooms: row.rooms,
    roomCount: row.rooms.length,
    // Omitted, not null, until Places first reads a Rating (ADR-0002).
    ...(row.rating_average !== null && { rating: row.rating_average }),
  };
}

/** Inserts a new Venue, Listed, and returns it. */
export async function insertVenue(db: Db, id: string, venueManagerId: string, v: VenueSubmission): Promise<Venue> {
  // pg sends JS arrays as PostgreSQL arrays, so the jsonb lists go as JSON text.
  const { rows } = await db.query<VenueRow>(
    `INSERT INTO venue (id, venue_manager_id, name, street, postal_code, city, latitude, longitude,
       capacity, area, price_per_day, type, listed, images, equipment, rooms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, true, $13::jsonb, $14::jsonb, $15::jsonb)
     RETURNING ${COLUMNS}`,
    [
      id,
      venueManagerId,
      v.name,
      v.address.street,
      v.address.postalCode,
      v.address.city,
      v.coordinates.latitude,
      v.coordinates.longitude,
      v.capacity,
      v.area,
      v.pricePerDay,
      v.type,
      JSON.stringify(v.images),
      JSON.stringify(v.equipment),
      JSON.stringify(v.rooms),
    ],
  );
  return toVenue(rows[0]!);
}

/** The Venue with this id, Listed or Unlisted, or `undefined`. */
export async function findVenue(db: Db, id: string): Promise<Venue | undefined> {
  const { rows } = await db.query<VenueRow>(`SELECT ${COLUMNS} FROM venue WHERE id = $1`, [id]);
  return rows[0] && toVenue(rows[0]);
}

/**
 * Locks the Venue's row until the transaction ends and returns its Venue Manager, or `undefined` when
 * no Venue has this id. Run it inside `withTransaction` so the Venue Manager check and the change that
 * follows see the same row.
 */
export async function lockVenueManagerId(db: Db, id: string): Promise<string | undefined> {
  const { rows } = await db.query<{ venue_manager_id: string }>(
    'SELECT venue_manager_id FROM venue WHERE id = $1 FOR UPDATE',
    [id],
  );
  return rows[0]?.venue_manager_id;
}

/**
 * Whether the Venue has a Booking that has not ended on `today` (`YYYY-MM-DD`, Europe/Lisbon).
 * A Booking has ended once its last day is past; `days` is stored as `[firstDay, lastDay + 1)`,
 * so overlapping `[today, infinity)` is equivalent to `upper(days) > today` and uses the GiST index.
 */
export async function hasBookingNotEnded(db: Db, venueId: string, today: string): Promise<boolean> {
  const { rows } = await db.query<{ not_ended: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM booking WHERE venue_id = $1 AND days && daterange($2::date, NULL, '[)')) AS not_ended",
    [venueId, today],
  );
  return rows[0]!.not_ended;
}

/** Removes the Venue; `ON DELETE CASCADE` removes its Bookings with it. */
export async function deleteVenue(db: Db, id: string): Promise<void> {
  await db.query('DELETE FROM venue WHERE id = $1', [id]);
}

/** Lists or unlists the Venue; `false` when it already was. */
export async function setListed(db: Db, id: string, listed: boolean): Promise<boolean> {
  const { rowCount } = await db.query('UPDATE venue SET listed = $2 WHERE id = $1 AND listed <> $2', [id, listed]);
  return rowCount === 1;
}

/**
 * The days from `firstDay` to `lastDay`, both included, that a Booking of the Venue covers, ascending;
 * or `undefined` when no Venue (Listed or Unlisted) has this id.
 */
export async function findTakenDays(
  db: Db,
  venueId: string,
  firstDay: string,
  lastDay: string,
): Promise<string[] | undefined> {
  // Single query avoids a delete-during-read race and halves DB round trips; Bookings of one Venue
  // never overlap (ADR-0003), so no day comes twice.
  const { rows } = await db.query<{ taken_days: string[] }>(
    `SELECT COALESCE(
              ARRAY(
                SELECT to_char(day, 'YYYY-MM-DD')
                  FROM booking,
                       generate_series(greatest(lower(days), $2::date), least(upper(days) - 1, $3::date), interval '1 day') AS day
                 WHERE venue_id = v.id AND days && daterange($2::date, $3::date, '[]')
                 ORDER BY day
              ),
              '{}'
            ) AS taken_days
       FROM venue v
      WHERE v.id = $1`,
    [venueId, firstDay, lastDay],
  );
  return rows[0]?.taken_days;
}

/** Sets each given detail; lists replace the stored list whole. */
export async function updateVenue(db: Db, id: string, changes: VenueChanges): Promise<void> {
  // Column names come from this fixed list, never from the request; every value is a parameter.
  const columns: [column: string, value: unknown, cast?: string][] = [];
  if (changes.name !== undefined) columns.push(['name', changes.name]);
  if (changes.address !== undefined) {
    columns.push(['street', changes.address.street], ['postal_code', changes.address.postalCode], ['city', changes.address.city]);
  }
  if (changes.coordinates !== undefined) {
    columns.push(['latitude', changes.coordinates.latitude], ['longitude', changes.coordinates.longitude]);
  }
  if (changes.capacity !== undefined) columns.push(['capacity', changes.capacity]);
  if (changes.area !== undefined) columns.push(['area', changes.area]);
  if (changes.pricePerDay !== undefined) columns.push(['price_per_day', changes.pricePerDay]);
  if (changes.type !== undefined) columns.push(['type', changes.type]);
  if (changes.images !== undefined) columns.push(['images', JSON.stringify(changes.images), '::jsonb']);
  if (changes.equipment !== undefined) columns.push(['equipment', JSON.stringify(changes.equipment), '::jsonb']);
  if (changes.rooms !== undefined) columns.push(['rooms', JSON.stringify(changes.rooms), '::jsonb']);

  if (columns.length === 0) return;

  const set = columns.map(([column, , cast = ''], i) => `${column} = $${i + 2}${cast}`).join(', ');
  await db.query(`UPDATE venue SET ${set} WHERE id = $1`, [id, ...columns.map(([, value]) => value)]);
}
