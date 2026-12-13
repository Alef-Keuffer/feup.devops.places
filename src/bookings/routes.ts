import { Router, type Request, type RequestHandler } from 'express';
import type pg from 'pg';
import { ForbiddenError, UnauthorizedError } from '../auth/index.js';
import { systemClock, type Clock } from '../clock.js';
import { cancelBooking, createBooking, findEventBooking } from './repository.js';
import {
  BookingIdParamSchema,
  BookingRequestSchema,
  CancelReasonQuerySchema,
  FindEventBookingQuerySchema,
} from './schema.js';

/** Restricts `/bookings` operations to the Events service (`X-Service-Name: events`). */
export const requireEventsService: RequestHandler = (req, _res, next) => {
  const serviceName = req.headers['x-service-name'];
  if (serviceName === undefined) {
    if (req.user !== undefined) {
      throw new ForbiddenError('Only the events service may call this operation');
    }
    throw new UnauthorizedError('Missing X-Service-Name');
  }
  if (serviceName !== 'events') {
    throw new ForbiddenError('Only the events service may call this operation');
  }
  next();
};

export function readCorrelationId(req: Request): string | null {
  const header = req.header('x-correlation-id');
  return header !== undefined && header !== '' ? header : null;
}

export function createBookingsRouter(pool: pg.Pool, clock: Clock = systemClock): Router {
  const router = Router();
  router.use(requireEventsService);

  router.post('/', async (req, res) => {
    const input = BookingRequestSchema.parse(req.body);
    const booking = await createBooking(pool, input, clock, readCorrelationId(req));
    res.status(201).json(booking);
  });

  router.get('/', async (req, res) => {
    const query = FindEventBookingQuerySchema.parse(req.query);
    const bookings = await findEventBooking(pool, query.eventId);
    res.status(200).json(bookings);
  });

  router.delete('/:bookingId', async (req, res) => {
    const { bookingId } = BookingIdParamSchema.parse(req.params);
    const { reason } = CancelReasonQuerySchema.parse(req.query);
    await cancelBooking(pool, bookingId, reason, clock, readCorrelationId(req));
    res.status(204).end();
  });

  return router;
}
