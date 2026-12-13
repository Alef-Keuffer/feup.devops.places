import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type pg from 'pg';
import { ForbiddenError, requireRole } from '../auth/index.js';
import { withTransaction } from '../db/pool.js';
import { blank } from '../errors.js';
import { findVenue, insertVenue, lockVenueManagerId, updateVenue } from './repository.js';
import { VenueChanges, VenueId, VenueSubmission } from './schemas.js';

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
    })
    .patch('/:venueId', requireRole('venue-manager'), async (req, res) => {
      const id = venueId(req.params.venueId);
      const changes = VenueChanges.parse(req.body);
      await withTransaction(pool, async (client) => {
        const venueManagerId = await lockVenueManagerId(client, id);
        if (venueManagerId === undefined) throw blank(404);
        // ADR-0011: the role alone is not enough; only the Venue's own Venue Manager changes it.
        if (venueManagerId !== req.user!.id) throw new ForbiddenError("Only the Venue's Venue Manager can change it");
        await updateVenue(client, id, changes);
      });
      res.status(204).end();
    });
}
