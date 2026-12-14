import type pg from 'pg';
import type { Logger } from 'pino';
import { z } from 'zod';
import { withTransaction } from '../db/pool.js';
import { logger as serviceLogger } from '../logger.js';

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_INTERVAL_MS = 300_000;

const VenueRatingSchema = z.object({
  venueId: z.guid(),
  average: z.number(),
  count: z.number().int().nonnegative(),
  stampedAt: z.iso.datetime({ offset: true }),
});

const VenueRatingsResponseSchema = z.array(VenueRatingSchema);

export interface RatingsLogger {
  warn(msg: string, context?: Record<string, unknown>): void;
}

/** Strips credentials from a Reviews URL so userinfo is never written to logs (I4). */
export function sanitizeReviewsUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return '<invalid-reviews-url>';
  }
}

/** Adapts a Pino logger to the `RatingsLogger` interface used by the Ratings refresh worker. */
export function createPinoRatingsLogger(pinoLogger?: Pick<Logger, 'warn'>): RatingsLogger {
  return {
    warn(msg, context) {
      const target = pinoLogger ?? serviceLogger;
      if (context) target.warn(context, msg);
      else target.warn(msg);
    },
  };
}

const defaultLogger: RatingsLogger = createPinoRatingsLogger();

export interface RefreshRatingsOptions {
  timeoutMs?: number;
  logger?: RatingsLogger;
}

export interface RatingsRefreshWorkerOptions extends RefreshRatingsOptions {
  reviewsUrl?: string;
  intervalMs?: number;
  runOnStart?: boolean;
}

export interface RatingsRefreshWorker {
  stop(): Promise<void>;
}

/**
 * Fetches all Venue Ratings from Reviews and updates the cached values in PostgreSQL
 * according to ADR-0002. Keeps existing cached Ratings untouched on any failure.
 */
export async function refreshRatingsOnce(
  pool: pg.Pool,
  reviewsUrl: string | undefined,
  options?: RefreshRatingsOptions,
): Promise<boolean> {
  if (!reviewsUrl) return false;

  const logger = options?.logger ?? defaultLogger;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `${reviewsUrl.replace(/\/$/, '')}/api/v1/ratings/venues`;
  const safeUrl = sanitizeReviewsUrl(url);

  let res: Response;
  try {
    res = await fetch(url, {
      headers: { 'X-Service-Name': 'places' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const rawError = error instanceof Error ? error.message : String(error);
    const safeError = rawError.replaceAll(url, safeUrl).replaceAll(reviewsUrl, sanitizeReviewsUrl(reviewsUrl));
    logger.warn('Failed to fetch Venue Ratings from Reviews', {
      url: safeUrl,
      error: safeError,
    });
    return false;
  }

  if (!res.ok) {
    logger.warn('Reviews returned non-OK status for Venue Ratings', {
      url: safeUrl,
      status: res.status,
    });
    return false;
  }

  let rawBody: unknown;
  try {
    rawBody = await res.json();
  } catch (error) {
    logger.warn('Failed to parse Venue Ratings JSON from Reviews', {
      url: safeUrl,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }

  const parsed = VenueRatingsResponseSchema.safeParse(rawBody);
  if (!parsed.success) {
    logger.warn('Reviews Venue Ratings payload failed validation', {
      url: safeUrl,
      issues: parsed.error.issues,
    });
    return false;
  }

  const items = parsed.data;
  const dateHeader = res.headers.get('date');
  const parsedDate = dateHeader !== null ? new Date(dateHeader) : undefined;
  const responseDate =
    parsedDate !== undefined && !Number.isNaN(parsedDate.getTime()) ? parsedDate : undefined;

  if (responseDate === undefined) {
    logger.warn('Reviews response missing valid HTTP Date header; skipping Venue Rating clearing', {
      url: safeUrl,
      dateHeader,
    });
  }

  await withTransaction(pool, async (client) => {
    for (const item of items) {
      await client.query(
        `UPDATE venue
         SET rating_average = $2, rating_stamped_at = $3::timestamptz
         WHERE id = $1
           AND (rating_stamped_at IS NULL OR rating_stamped_at <= $3::timestamptz)`,
        [item.venueId, item.average, item.stampedAt],
      );
    }

    if (responseDate !== undefined) {
      await client.query(
        `UPDATE venue
         SET rating_average = NULL, rating_stamped_at = NULL
         WHERE rating_stamped_at IS NOT NULL
           AND rating_stamped_at <= $1::timestamptz
           AND NOT (id = ANY($2::uuid[]))`,
        [responseDate.toISOString(), items.map((item) => item.venueId)],
      );
    }
  });

  return true;
}

/**
 * Periodically refreshes cached Venue Ratings from Reviews.
 * Returns a no-op handle when `reviewsUrl` is unset.
 */
export function startRatingsRefreshWorker(
  pool: pg.Pool,
  options: RatingsRefreshWorkerOptions,
): RatingsRefreshWorker {
  const {
    reviewsUrl,
    intervalMs = DEFAULT_INTERVAL_MS,
    runOnStart = true,
    timeoutMs,
    logger = defaultLogger,
  } = options;
  if (!reviewsUrl) {
    return { async stop() {} };
  }

  let inFlight: Promise<void> | null = null;
  let stopped = false;

  const runTick = () => {
    if (stopped || inFlight !== null) return;
    inFlight = refreshRatingsOnce(pool, reviewsUrl, {
      ...(timeoutMs !== undefined && { timeoutMs }),
      logger,
    })
      .catch((error) => {
        logger.warn('Venue Ratings refresh tick failed unexpectedly', {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .then(() => {
        inFlight = null;
      });
  };

  if (runOnStart) {
    runTick();
  }

  const timer = setInterval(runTick, intervalMs);
  timer.unref();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (inFlight !== null) {
        await inFlight;
      }
    },
  };
}
