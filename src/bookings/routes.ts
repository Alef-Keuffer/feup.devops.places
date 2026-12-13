import { Router, type RequestHandler } from 'express';
import type pg from 'pg';
import { ForbiddenError, UnauthorizedError } from '../auth/index.js';
import { systemClock, type Clock } from '../clock.js';
import { createBooking, findEventBooking } from './repository.js';
import { BookingRequestSchema, FindEventBookingQuerySchema } from './schema.js';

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

export function createBookingsRouter(pool: pg.Pool, clock: Clock = systemClock): Router {
  const router = Router();
  router.use(requireEventsService);

  router.post('/', async (req, res) => {
    const input = BookingRequestSchema.parse(req.body);
    const header = req.header('x-correlation-id');
    const correlationId = header !== undefined && header !== '' ? header : null;
    const booking = await createBooking(pool, input, clock, correlationId);
    res.status(201).json(booking);
  });

  router.get('/', async (req, res) => {
    const query = FindEventBookingQuerySchema.parse(req.query);
    const bookings = await findEventBooking(pool, query.eventId);
    res.status(200).json(bookings);
  });

  return router;
}
