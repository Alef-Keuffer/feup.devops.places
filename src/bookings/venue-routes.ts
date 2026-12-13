import { Router, type Request, type RequestHandler } from 'express';
import type pg from 'pg';
import { ForbiddenError, requireRole } from '../auth/index.js';
import { systemClock, type Clock } from '../clock.js';
import { cancelVenueBooking, listVenueBookings } from './repository.js';
import { CancelReasonQuerySchema, VenueBookingParamsSchema, VenueIdParamSchema } from './schema.js';

/**
 * Rejects internal service callers (`X-Service-Name`) on Venue Manager Booking routes with `403`
 * rather than `401` since the internal listener already authenticated the service.
 */
const rejectServiceCaller: RequestHandler = (req, _res, next) => {
  if (req.user === undefined && req.headers['x-service-name'] !== undefined) {
    throw new ForbiddenError('Requires the venue-manager role');
  }
  next();
};

function readCorrelationId(req: Request): string | null {
  const header = req.header('x-correlation-id');
  return header !== undefined && header !== '' ? header : null;
}

/**
 * Venue-scoped Booking routes mounted under `/venues` on both public and internal listeners:
 * - `GET /:venueId/bookings` (`listVenueBookings`)
 * - `DELETE /:venueId/bookings/:bookingId` (`cancelVenueBooking`)
 */
export function createVenueBookingsRouter(pool: pg.Pool, clock: Clock = systemClock): Router {
  const router = Router();
  const requireVenueManager = [rejectServiceCaller, requireRole('venue-manager')];

  router.get('/:venueId/bookings', ...requireVenueManager, async (req, res) => {
    const { venueId } = VenueIdParamSchema.parse(req.params);
    const bookings = await listVenueBookings(pool, venueId, req.user!.id);
    res.status(200).json(bookings);
  });

  router.delete('/:venueId/bookings/:bookingId', ...requireVenueManager, async (req, res) => {
    const { venueId, bookingId } = VenueBookingParamsSchema.parse(req.params);
    const { reason } = CancelReasonQuerySchema.parse(req.query);
    await cancelVenueBooking(pool, venueId, bookingId, req.user!.id, reason, clock, readCorrelationId(req));
    res.status(204).end();
  });

  return router;
}
