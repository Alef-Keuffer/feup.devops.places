import type pg from 'pg';
import type { VenueSubmission } from './schemas.js';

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
