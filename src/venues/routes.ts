import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type pg from 'pg';
import { requireRole } from '../auth/index.js';
import { blank } from '../errors.js';
import { findVenue, insertVenue } from './repository.js';
import { VenueId, VenueSubmission } from './schemas.js';

/** The path's `venueId`, or a `404` when it can name no Venue. */
function venueId(raw: string | string[] | undefined): string {
  const id = VenueId.safeParse(raw);
  if (!id.success) throw blank(404);
  return id.data;
}

/** The `/venues` router: mounted by `createApps` after authentication. */
export function venueRoutes(pool: pg.Pool): Router {
  return Router()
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
    });
}
