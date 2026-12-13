import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type pg from 'pg';
import { requireRole } from '../auth/index.js';
import { insertVenue } from './repository.js';
import { VenueSubmission } from './schemas.js';

/** The `/venues` router: mounted by `createApps` after authentication. */
export function venueRoutes(pool: pg.Pool): Router {
  return Router().post('/', requireRole('venue-manager'), async (req, res) => {
    const submission = VenueSubmission.parse(req.body);
    // `requireRole` ran, so `req.user` is set.
    const venue = await insertVenue(pool, randomUUID(), req.user!.id, submission);
    res.status(201).json(venue);
  });
}
