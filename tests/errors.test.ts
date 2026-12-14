import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { Router } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ForbiddenError, UnauthorizedError } from '../src/auth/index.js';
import { notFound, Problem, problemHandler } from '../src/errors.js';
import { logger } from '../src/logger.js';
import { preserveRouteBaseUrl } from '../src/metrics.js';

let server: Server;
let base: string;

const pgError = (code: string, constraint?: string) => Object.assign(new Error('db said no'), { code, constraint });

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  const routes: Record<string, () => unknown> = {
    zod: () => z.object({ name: z.string() }).parse({}),
    unauthorized: () => {
      throw new UnauthorizedError('Missing Bearer token');
    },
    forbidden: () => {
      throw new ForbiddenError('Requires the venue-manager role');
    },
    problem: () => {
      throw new Problem(409, '/problems/venue-listed', 'The Venue is already Listed');
    },
    exclusion: () => {
      throw pgError('23P01', 'booking_venue_id_days_excl');
    },
    'event-unique': () => {
      throw pgError('23505', 'booking_event_id_key');
    },
    'other-unique': () => {
      throw pgError('23505', 'outbox_message_id_key');
    },
    crash: () => {
      throw new Error('secret connection string postgres://u:p@db');
    },
  };
  for (const [name, fn] of Object.entries(routes)) app.get(`/${name}`, fn);
  app.post('/echo', (req, res) => res.json(req.body));
  const subRouter = Router()
    .get('/', () => {
      throw new Error('sub-router root crash');
    })
    .get('/:venueId', () => {
      throw new Error('sub-router param crash');
    });
  app.use('/venues', preserveRouteBaseUrl, subRouter);
  app.use(notFound);
  app.use(problemHandler);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

async function problem(path: string, init?: RequestInit) {
  const res = await fetch(base + path, init);
  expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('problemHandler', () => {
  it('answers 400 about:blank for a Zod validation error', async () => {
    const { status, body } = await problem('/zod');
    expect(status).toBe(400);
    expect(body).toMatchObject({ type: 'about:blank', title: 'Bad Request', status: 400 });
    expect(body.detail).toEqual(expect.stringContaining('name'));
  });

  it('answers 400 for a malformed JSON body', async () => {
    const { status, body } = await problem('/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(status).toBe(400);
    expect(body).toMatchObject({ type: 'about:blank', title: 'Bad Request', status: 400 });
  });

  it.each([
    ['/unauthorized', 401, 'Unauthorized', 'Missing Bearer token'],
    ['/forbidden', 403, 'Forbidden', 'Requires the venue-manager role'],
  ])('answers %s with %i', async (path, code, title, detail) => {
    const { status, body } = await problem(path);
    expect(status).toBe(code);
    expect(body).toEqual({ type: 'about:blank', title, status: code, detail });
  });

  it('answers a typed Problem with its own type and title', async () => {
    const { status, body } = await problem('/problem');
    expect(status).toBe(409);
    expect(body).toEqual({ type: '/problems/venue-listed', title: 'The Venue is already Listed', status: 409 });
  });

  it('maps the Booking exclusion violation (23P01) to 409 /problems/days-taken', async () => {
    const { status, body } = await problem('/exclusion');
    expect(status).toBe(409);
    expect(body).toMatchObject({ type: '/problems/days-taken', title: 'The days are taken', status: 409 });
  });

  it('maps the unique event_id violation (23505) to 409 /problems/event-already-booked', async () => {
    const { status, body } = await problem('/event-unique');
    expect(status).toBe(409);
    expect(body).toMatchObject({ type: '/problems/event-already-booked', status: 409 });
  });

  it('maps any other unique violation to 409 about:blank', async () => {
    const { status, body } = await problem('/other-unique');
    expect(status).toBe(409);
    expect(body).toEqual({ type: 'about:blank', title: 'Conflict', status: 409 });
  });

  it('answers 500 without leaking the error', async () => {
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const { status, body } = await problem('/crash');
    expect(status).toBe(500);
    expect(body).toEqual({ type: 'about:blank', title: 'Internal Server Error', status: 500 });
    expect(log).toHaveBeenCalledWith(
      { errorName: 'Error', method: 'GET', route: '/crash' },
      'HTTP request failed',
    );
    log.mockRestore();
  });

  it('preserves mounted router baseUrl and strips trailing slashes in 5xx error logs', async () => {
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      const rootCrash = await problem('/venues');
      expect(rootCrash.status).toBe(500);
      expect(log).toHaveBeenCalledWith(
        { errorName: 'Error', method: 'GET', route: '/venues' },
        'HTTP request failed',
      );

      log.mockClear();
      const paramCrash = await problem('/venues/abc-123');
      expect(paramCrash.status).toBe(500);
      expect(log).toHaveBeenCalledWith(
        { errorName: 'Error', method: 'GET', route: '/venues/:venueId' },
        'HTTP request failed',
      );
    } finally {
      log.mockRestore();
    }
  });

  it('answers 404 about:blank for an unknown path', async () => {
    const { status, body } = await problem('/nowhere');
    expect(status).toBe(404);
    expect(body).toEqual({ type: 'about:blank', title: 'Not Found', status: 404 });
  });
});
