import express, { Router, type Express, type RequestHandler } from 'express';
import { authenticate, requireService, UnauthorizedError } from './auth/index.js';
import type { Config } from './config.js';
import { notFound, problemHandler } from './errors.js';

/** The routers Tracks B–E plug in; each defaults to an empty placeholder. */
export interface Routes {
  /** Mounted at `/venues` on both listeners, after authentication. */
  venues?: Router;
  /** Mounted at `/bookings` on the internal listener only, after authentication. */
  bookings?: Router;
  /** Mounted unauthenticated at `/` on the internal listener only: `/health/*` and `/metrics`. */
  operational?: Router;
}

// shortcut: placeholders answer 200 unconditionally; Tracks D and E replace them with real checks and prom-client.
const placeholderOperational = () =>
  Router()
    .get('/health/live', (_req, res) => res.json({ status: 'ok' }))
    .get('/health/ready', (_req, res) => res.json({ status: 'ok' }))
    .get('/metrics', (_req, res) => res.type('text/plain').send(''));

function finish(app: Express): Express {
  app.use(notFound);
  app.use(problemHandler);
  return app;
}

/**
 * Builds the two listeners' apps (ADR-0011). The public app (`:3000`) serves only `/venues*` to RS256
 * Bearer JWTs and rejects `X-Service-Name`; the internal app (`:3001`) also serves `/bookings*` and the
 * operational endpoints, and accepts `X-Service-Name: events | tickets` or a Bearer JWT.
 */
export function createApps({ jwt, ...routes }: { jwt: Config['jwt'] } & Routes): { public: Express; internal: Express } {
  const bearer = authenticate(jwt);
  const service = requireService('events', 'tickets');
  const venues = routes.venues ?? Router();
  const bookings = routes.bookings ?? Router();

  const rejectServiceName: RequestHandler = (req, _res, next) => {
    if (req.headers['x-service-name'] !== undefined) {
      throw new UnauthorizedError('X-Service-Name is not accepted on the public listener');
    }
    next();
  };
  const bearerOrService: RequestHandler = (req, res, next) =>
    req.headers['x-service-name'] !== undefined ? service(req, res, next) : bearer(req, res, next);

  const publicApp = express();
  publicApp.use('/venues', rejectServiceName, bearer, express.json(), venues);

  const internalApp = express();
  internalApp.use(routes.operational ?? placeholderOperational());
  internalApp.use('/venues', bearerOrService, express.json(), venues);
  internalApp.use('/bookings', bearerOrService, express.json(), bookings);

  return { public: finish(publicApp), internal: finish(internalApp) };
}
