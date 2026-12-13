import { Router } from 'express';
import type pg from 'pg';
import { requireRole } from '../auth/index.js';
import { systemClock, type Clock } from '../clock.js';
import { cancelVenueBooking, listVenueBookings } from './repository.js';
import { parsePathId, readCorrelationId } from './routes.js';
import { CancelReasonQuerySchema } from './schema.js';

/**
 * Venue-scoped Booking routes mounted under `/venues` on both public and internal listeners:
 * - `GET /:venueId/bookings` (`listVenueBookings`)
 * - `DELETE /:venueId/bookings/:bookingId` (`cancelVenueBooking`)
 */
export function createVenueBookingsRouter(pool: pg.Pool, clock: Clock = systemClock): Router {
  const router = Router();

  router.get('/:venueId/bookings', requireRole('venue-manager'), async (req, res) => {
    const venueId = parsePathId(req.params.venueId);
    const bookings = await listVenueBookings(pool, venueId, req.user!.id);
    res.status(200).json(bookings);
  });

  router.delete('/:venueId/bookings/:bookingId', requireRole('venue-manager'), async (req, res) => {
    const venueId = parsePathId(req.params.venueId);
    const bookingId = parsePathId(req.params.bookingId);
    const { reason } = CancelReasonQuerySchema.parse(req.query);
    await cancelVenueBooking(pool, venueId, bookingId, req.user!.id, reason, clock, readCorrelationId(req));
    res.status(204).end();
  });

  return router;
}
