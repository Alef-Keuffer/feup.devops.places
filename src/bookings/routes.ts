import { Router, type Request } from 'express';
import type pg from 'pg';
import { requireService } from '../auth/index.js';
import { systemClock, type Clock } from '../clock.js';
import { blank } from '../errors.js';
import { currentCorrelationId } from '../logger.js';
import { cancelBooking, createBooking, findEventBooking } from './repository.js';
import {
  BookingRequestSchema,
  CancelReasonQuerySchema,
  FindEventBookingQuerySchema,
  PathIdSchema,
} from './schema.js';

/** Parses a UUID path parameter, throwing `404` when it can name no resource. */
export function parsePathId(raw: string | string[] | undefined): string {
  const parsed = PathIdSchema.safeParse(raw);
  if (!parsed.success) throw blank(404);
  return parsed.data;
}

export function readCorrelationId(req: Request): string | null {
  const header = req.header('x-correlation-id')?.trim();
  if (header !== undefined && header !== '') return header;
  return currentCorrelationId() ?? null;
}

export function createBookingsRouter(pool: pg.Pool, clock: Clock = systemClock): Router {
  const router = Router();
  router.use(requireService('events'));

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
    const bookingId = parsePathId(req.params.bookingId);
    const { reason } = CancelReasonQuerySchema.parse(req.query);
    await cancelBooking(pool, bookingId, reason, clock, readCorrelationId(req));
    res.status(204).end();
  });

  return router;
}
