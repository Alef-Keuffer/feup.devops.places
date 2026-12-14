import { STATUS_CODES } from 'node:http';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { z } from 'zod';
import { requestLogger } from './logger.js';
import { routeLabel } from './metrics.js';

/** An RFC 9457 problem. `type` is a `/problems/...` URI from `openapi.yaml`, or `about:blank`. */
export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    readonly title: string,
    readonly detail?: string,
  ) {
    super(detail ?? title);
  }
}

/** An `about:blank` problem, whose title is the HTTP status phrase. */
export const blank = (status: number, detail?: string) =>
  new Problem(status, 'about:blank', STATUS_CODES[status] ?? 'Error', detail);

function toProblem(error: unknown): Problem {
  if (error instanceof Problem) return error;
  if (error instanceof z.ZodError) return blank(400, z.prettifyError(error));
  if (typeof error === 'object' && error !== null) {
    const { code, constraint, status } = error as { code?: unknown; constraint?: unknown; status?: unknown };
    // Two Bookings of one Venue never share a day (ADR-0003).
    if (code === '23P01') return new Problem(409, '/problems/days-taken', 'The days are taken');
    if (code === '23505') {
      return constraint === 'booking_event_id_key'
        ? new Problem(409, '/problems/event-already-booked', 'The Event already has a Booking')
        : blank(409);
    }
    // Auth errors and body-parser errors carry a 4xx `status` and a message safe to show.
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return blank(status, error instanceof Error ? error.message : undefined);
    }
  }
  return blank(500);
}

/** Answers every error as `application/problem+json`, never leaking a 500's internals. */
export const problemHandler: ErrorRequestHandler = (error, req, res, _next) => {
  const { status, type, title, detail } = toProblem(error);
  if (status >= 500) {
    const errorCode = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
    requestLogger().error(
      {
        errorName: error instanceof Error ? error.name : 'UnknownError',
        ...(typeof errorCode === 'string' && { errorCode }),
        method: req.method,
        route: routeLabel(req, res),
      },
      'HTTP request failed',
    );
  }
  res
    .status(status)
    .type('application/problem+json')
    .json({ type, title, status, ...(detail !== undefined && { detail }) });
};

/** Mounted last: any request no route answered. */
export const notFound: RequestHandler = () => {
  throw blank(404);
};
