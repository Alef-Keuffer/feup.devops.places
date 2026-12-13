import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { requestLogger } from '../logger.js';

export type OutboxMessageType = 'BookingConfirmed' | 'BookingCancelled';

export type BookingConfirmedPayload = {
  bookingId: string;
  eventId: string;
  promoterId: string;
  venueId: string;
  venueManagerId: string;
  firstDay: string;
  lastDay: string;
  amount: string;
  replacesBookingId?: string;
};

export type BookingCancelledPayload = {
  bookingId: string;
  eventId: string;
  promoterId: string;
  venueId: string;
  cancelledBy: 'events' | 'venue-manager';
  reason?: string;
};

export interface InsertOutboxMessageParams {
  type: OutboxMessageType;
  payload: Record<string, unknown>;
  correlationId: string | null;
}

/** Builds a `BookingConfirmed` payload, omitting `replacesBookingId` when absent. */
export function buildBookingConfirmedPayload(input: BookingConfirmedPayload): BookingConfirmedPayload {
  const { bookingId, eventId, promoterId, venueId, venueManagerId, firstDay, lastDay, amount, replacesBookingId } =
    input;
  return {
    bookingId,
    eventId,
    promoterId,
    venueId,
    venueManagerId,
    firstDay,
    lastDay,
    amount,
    ...(replacesBookingId !== undefined && { replacesBookingId }),
  };
}

/** Builds a `BookingCancelled` payload, omitting `reason` when absent. */
export function buildBookingCancelledPayload(input: BookingCancelledPayload): BookingCancelledPayload {
  const { bookingId, eventId, promoterId, venueId, cancelledBy, reason } = input;
  return {
    bookingId,
    eventId,
    promoterId,
    venueId,
    cancelledBy,
    ...(reason !== undefined && { reason }),
  };
}

/** Inserts an outbox row inside the caller's PostgreSQL transaction. */
export async function insertOutboxMessage(
  client: pg.PoolClient,
  params: InsertOutboxMessageParams,
): Promise<void> {
  const messageId = randomUUID();
  await client.query(
    `INSERT INTO outbox (message_id, type, payload, correlation_id, occurred_at)
     VALUES ($1, $2, $3::jsonb, $4, NOW())`,
    [messageId, params.type, JSON.stringify(params.payload), params.correlationId],
  );
  requestLogger().info(
    {
      messageId,
      type: params.type,
      ...(params.correlationId !== null && { correlationId: params.correlationId }),
    },
    'Wrote outbox message',
  );
}
