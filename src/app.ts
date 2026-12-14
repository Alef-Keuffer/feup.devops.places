import express, { Router, type Express, type RequestHandler } from 'express';
import { authenticate, requireService, UnauthorizedError } from './auth/index.js';
import type { Config } from './config.js';
import { docsRouter } from './docs.js';
import { notFound, problemHandler } from './errors.js';
import { correlationIdMiddleware, metricsHandler, preserveRouteBaseUrl, requestMetrics } from './metrics.js';

/** The routers Tracks B–E plug in; each defaults to an empty placeholder. */
export interface Routes {
  /** Mounted at `/venues` on both listeners, after authentication. */
  venues?: Router;
  /** Mounted at `/bookings` on the internal listener only, after authentication. */
  bookings?: Router;
  /** Mounted unauthenticated at `/` on the internal listener only: `/health/*`, `/metrics`, and `/docs`. */
  operational?: Router;
}

// Health placeholders remain until the resilience track implements the database checks.
const placeholderOperational = () =>
  Router()
    .get('/health/live', (_req, res) => res.json({ status: 'ok' }))
    .get('/health/ready', (_req, res) => res.json({ status: 'ok' }));

function finish(app: Express): Express {
  app.use(notFound);
  app.use(problemHandler);
  return app;
}

/**
 * Builds the two listeners' apps (ADR-0011). The public app (`:3000`) serves only `/venues*` to RS256
 * Bearer JWTs and rejects `X-Service-Name`; the internal app (`:3001`) also serves `/bookings*` and the
 * operational endpoints, and accepts a Bearer JWT or `X-Service-Name` (`events` anywhere, `tickets` on `/venues*` only).
 */
export function createApps({ jwt, ...routes }: { jwt: Config['jwt'] } & Routes): { public: Express; internal: Express } {
  const bearer = authenticate(jwt);
  // ADR-0011: `tickets` may only call `GET /venues/{venueId}`, so `/bookings*` admits `events` alone.
  const venuesService = requireService('events', 'tickets');
  const bookingsService = requireService('events');
  const venues = routes.venues ?? Router();
  const bookings = routes.bookings ?? Router();

  const rejectServiceName: RequestHandler = (req, _res, next) => {
    if (req.headers['x-service-name'] !== undefined) {
      throw new UnauthorizedError('X-Service-Name is not accepted on the public listener');
    }
    next();
  };
  const bearerOrService =
    (service: RequestHandler): RequestHandler =>
    (req, res, next) =>
      req.headers['x-service-name'] !== undefined ? service(req, res, next) : bearer(req, res, next);

  const publicApp = express();
  publicApp.use(correlationIdMiddleware, requestMetrics('public'));
  publicApp.use('/venues', preserveRouteBaseUrl, rejectServiceName, bearer, express.json(), venues);

  const internalApp = express();
  internalApp.use(correlationIdMiddleware, requestMetrics('internal'));
  internalApp.use(routes.operational ?? placeholderOperational());
  internalApp.get('/metrics', metricsHandler);
  internalApp.use('/docs', docsRouter());
  internalApp.use('/venues', preserveRouteBaseUrl, bearerOrService(venuesService), express.json(), venues);
  internalApp.use('/bookings', preserveRouteBaseUrl, bearerOrService(bookingsService), express.json(), bookings);

  return { public: finish(publicApp), internal: finish(internalApp) };
}
