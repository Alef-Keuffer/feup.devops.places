import { randomUUID } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import type pg from 'pg';
import { ForbiddenError, requireRole, requireService } from '../auth/index.js';
import { systemClock, type Clock } from '../clock.js';
import { withTransaction } from '../db/pool.js';
import { blank, Problem } from '../errors.js';
import {
  deleteVenue,
  findVenue,
  hasBookingNotEnded,
  insertVenue,
  lockVenueManagerId,
  searchVenues,
  setListed,
  takenDays,
  updateVenue,
  venueExists,
} from './repository.js';
import { AvailabilityQuery, SearchQuery, VenueChanges, VenueId, VenueSubmission } from './schemas.js';

/** The path's `venueId`, or a `404` when it can name no Venue. */
function venueId(raw: string | string[] | undefined): string {
  const id = VenueId.safeParse(raw);
  if (!id.success) throw blank(404);
  return id.data;
}

/**
 * Locks the Venue's row for the rest of the transaction and checks the caller is its Venue Manager:
 * `404` when no Venue has the id, `403` for anyone else (ADR-0011: the role alone is not enough).
 */
async function lockOwnVenue(client: pg.PoolClient, id: string, callerId: string, action: string): Promise<void> {
  const venueManagerId = await lockVenueManagerId(client, id);
  if (venueManagerId === undefined) throw blank(404);
  if (venueManagerId !== callerId) throw new ForbiddenError(`Only the Venue's Venue Manager can ${action} it`);
}

/**
 * For operations whose `security` is `bearerAuth` alone: an Events or Tickets caller (`X-Service-Name`
 * on the internal listener) is authenticated but not allowed, so `403` (ADR-0011).
 */
const requireUser: RequestHandler = (req, _res, next) => {
  if (req.user === undefined) throw new ForbiddenError('Requires a Bearer JWT');
  next();
};

/**
 * For operations whose `security` is `bearerAuth` or `service: [events]`: a Bearer JWT, or Events on
 * the internal listener. Tickets is authenticated there but not allowed, so `403` (ADR-0011).
 */
const eventsService = requireService('events');
const requireUserOrEvents: RequestHandler = (req, res, next) =>
  req.user !== undefined ? next() : eventsService(req, res, next);

/** `unlistVenue` and `relistVenue`: `409` with `alreadyType` when the Venue already is as asked. */
const setListedRoute =
  (pool: pg.Pool, listed: boolean, alreadyType: string, alreadyTitle: string): RequestHandler =>
  async (req, res) => {
    const id = venueId(req.params.venueId);
    await withTransaction(pool, async (client) => {
      await lockOwnVenue(client, id, req.user!.id, listed ? 'relist' : 'unlist');
      if (!(await setListed(client, id, listed))) throw new Problem(409, alreadyType, alreadyTitle);
    });
    res.status(204).end();
  };

/**
 * The `/venues` router: mounted by `createApps` after authentication. `clock` says which day it is in
 * Europe/Lisbon, to tell which Bookings have ended.
 */
export function venueRoutes(pool: pg.Pool, clock: Clock = systemClock): Router {
  return Router()
    .get('/', requireUserOrEvents, async (req, res) => {
      res.json(await searchVenues(pool, SearchQuery.parse(req.query)));
    })
    .post('/', requireRole('venue-manager'), async (req, res) => {
      const submission = VenueSubmission.parse(req.body);
      // `requireRole` ran, so `req.user` is set.
      const venue = await insertVenue(pool, randomUUID(), req.user!.id, submission);
      res.status(201).json(venue);
    })
    .get('/:venueId', async (req, res) => {
      const venue = await findVenue(pool, venueId(req.params.venueId));
      if (venue === undefined) throw blank(404);
      res.json(venue);
    })
    .patch('/:venueId', requireRole('venue-manager'), async (req, res) => {
      const id = venueId(req.params.venueId);
      const changes = VenueChanges.parse(req.body);
      await withTransaction(pool, async (client) => {
        await lockOwnVenue(client, id, req.user!.id, 'change');
        await updateVenue(client, id, changes);
      });
      res.status(204).end();
    })
    .delete('/:venueId', requireRole('venue-manager'), async (req, res) => {
      const id = venueId(req.params.venueId);
      await withTransaction(pool, async (client) => {
        // The lock also holds off a new Booking of this Venue (its foreign key needs the row) until we commit.
        await lockOwnVenue(client, id, req.user!.id, 'remove');
        if (await hasBookingNotEnded(client, id, clock.today())) {
          throw new Problem(409, '/problems/venue-has-bookings', 'The Venue has Bookings that have not ended');
        }
        await deleteVenue(client, id);
      });
      res.status(204).end();
    })
    .get('/:venueId/availability', requireUser, async (req, res) => {
      const id = venueId(req.params.venueId);
      const { firstDay, lastDay } = AvailabilityQuery.parse(req.query);
      if (!(await venueExists(pool, id))) throw blank(404);
      const days = await takenDays(pool, id, firstDay, lastDay);
      res.json({ available: days.length === 0, takenDays: days });
    })
    .post(
      '/:venueId/unlist',
      requireRole('venue-manager'),
      setListedRoute(pool, false, '/problems/venue-unlisted', 'The Venue is Unlisted'),
    )
    .post(
      '/:venueId/relist',
      requireRole('venue-manager'),
      setListedRoute(pool, true, '/problems/venue-listed', 'The Venue is Listed'),
    );
}
