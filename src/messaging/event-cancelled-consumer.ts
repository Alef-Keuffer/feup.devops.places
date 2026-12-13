import type { Channel, ConsumeMessage } from 'amqplib';
import type pg from 'pg';
import { buildBookingCancelledPayload, insertOutboxMessage } from '../bookings/outbox.js';
import { systemClock, type Clock } from '../clock.js';
import { withTransaction } from '../db/pool.js';
import { extractCorrelationId, parseEventCancelledMessage } from './envelope.js';
import { RABBITMQ_TOPOLOGY, type MessagingLogger, type RabbitMQManager } from './rabbitmq.js';

export const DEFAULT_EVENT_CANCELLED_PREFETCH = 10;

// shortcut: console until Pino lands in Track E, replace then.
const defaultLogger: MessagingLogger = {
  info(msg, context) {
    console.info(JSON.stringify({ level: 'info', msg, ...context }));
  },
  warn(msg, context) {
    console.warn(JSON.stringify({ level: 'warn', msg, ...context }));
  },
  error(msg, context) {
    console.error(JSON.stringify({ level: 'error', msg, ...context }));
  },
};

interface DeletedBookingRow {
  id: string;
  event_id: string;
  promoter_id: string;
  venue_id: string;
}

export type HandleEventCancelledResult =
  | { cancelled: true; bookingId: string; venueId: string; promoterId: string }
  | { cancelled: false };

export interface HandleEventCancelledOptions {
  clock?: Clock;
  correlationId?: string | null;
}

export interface EventCancelledConsumerOptions {
  clock?: Clock;
  prefetch?: number;
  logger?: MessagingLogger;
}

export interface EventCancelledConsumer {
  stop(): Promise<void>;
}

/**
 * Atomically deletes a non-ended Booking for the cancelled Event and writes a `BookingCancelled`
 * (`cancelledBy: "events"`) outbox row in a single PostgreSQL transaction (ADR-0006, ADR-0009).
 *
 * Idempotent: if no non-ended Booking exists (already cancelled, never booked, or already ended),
 * commits without inserting a duplicate outbox row.
 */
export async function handleEventCancelled(
  pool: pg.Pool,
  eventId: string,
  options?: HandleEventCancelledOptions,
): Promise<HandleEventCancelledResult> {
  const today = (options?.clock ?? systemClock).today();
  const correlationId = options?.correlationId ?? null;

  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<DeletedBookingRow>(
      `DELETE FROM booking
       WHERE event_id = $1
         AND upper(days) > $2::date
       RETURNING id, event_id, promoter_id, venue_id`,
      [eventId, today],
    );

    const deleted = rows[0];
    if (deleted === undefined) {
      return { cancelled: false };
    }

    await insertOutboxMessage(client, {
      type: 'BookingCancelled',
      payload: buildBookingCancelledPayload({
        bookingId: deleted.id,
        eventId: deleted.event_id,
        promoterId: deleted.promoter_id,
        venueId: deleted.venue_id,
        cancelledBy: 'events',
      }),
      correlationId,
    });

    return {
      cancelled: true,
      bookingId: deleted.id,
      venueId: deleted.venue_id,
      promoterId: deleted.promoter_id,
    };
  });
}

function safeAck(
  channel: Pick<Channel, 'ack'>,
  msg: ConsumeMessage,
  logger: MessagingLogger,
  context: Record<string, unknown>,
): void {
  try {
    channel.ack(msg);
  } catch (error) {
    logger.warn('Failed to ack EventCancelled message', {
      ...context,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function safeNack(
  channel: Pick<Channel, 'nack'>,
  msg: ConsumeMessage,
  requeue: boolean,
  logger: MessagingLogger,
  context: Record<string, unknown>,
): void {
  try {
    channel.nack(msg, false, requeue);
  } catch (error) {
    logger.warn('Failed to nack EventCancelled message', {
      ...context,
      requeue,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Processes one `EventCancelled` AMQP delivery with manual ack/nack semantics:
 * - Malformed JSON or invalid envelope schema -> `nack(msg, false, false)` to `places.event-cancelled.dlq`.
 * - Valid envelope -> transactional delete + `BookingCancelled` outbox insert, then `ack(msg)`.
 * - Transient DB/processing failure -> `nack(msg, false, true)` for redelivery.
 */
export async function processEventCancelledDelivery(
  channel: Pick<Channel, 'ack' | 'nack'>,
  msg: ConsumeMessage,
  pool: pg.Pool,
  options?: Pick<EventCancelledConsumerOptions, 'clock' | 'logger'>,
): Promise<void> {
  const logger = options?.logger ?? defaultLogger;
  const headers = msg.properties?.headers as Record<string, unknown> | undefined;
  const correlationId = extractCorrelationId(headers);
  const rawMessageId = typeof msg.properties?.messageId === 'string' ? msg.properties.messageId : undefined;

  const parsed = parseEventCancelledMessage(msg.content);
  if (!parsed.ok) {
    const context = {
      queue: RABBITMQ_TOPOLOGY.queues.eventCancelled,
      reason: parsed.reason,
      error: parsed.error,
      ...(rawMessageId !== undefined && { messageId: rawMessageId }),
      ...(correlationId !== undefined && { correlationId }),
    };
    logger.warn('Rejecting invalid EventCancelled message to DLQ', context);
    safeNack(channel, msg, false, logger, context);
    return;
  }

  const { messageId, payload } = parsed.envelope;
  const { eventId } = payload;
  const logContext = {
    messageId,
    eventId,
    ...(correlationId !== undefined && { correlationId }),
  };

  try {
    const result = await handleEventCancelled(pool, eventId, {
      ...(options?.clock !== undefined && { clock: options.clock }),
      correlationId: correlationId ?? null,
    });

    if (result.cancelled) {
      logger.info('Cancelled Booking for EventCancelled', {
        ...logContext,
        bookingId: result.bookingId,
      });
    } else {
      logger.info('Ignored EventCancelled with no active Booking', logContext);
    }

    safeAck(channel, msg, logger, logContext);
  } catch (error) {
    logger.error('Failed to process EventCancelled; requeuing message', {
      ...logContext,
      error: error instanceof Error ? error.message : String(error),
    });
    safeNack(channel, msg, true, logger, logContext);
  }
}

/**
 * Registers the competing `EventCancelled` consumer on `places.event-cancelled` via `RabbitMQManager`
 * so it subscribes immediately when connected and automatically re-subscribes after reconnects.
 */
export async function startEventCancelledConsumer(
  rabbitmq: RabbitMQManager,
  pool: pg.Pool,
  options?: EventCancelledConsumerOptions,
): Promise<EventCancelledConsumer> {
  const prefetch = options?.prefetch ?? DEFAULT_EVENT_CANCELLED_PREFETCH;
  const logger = options?.logger ?? defaultLogger;
  const inFlight = new Set<Promise<void>>();

  const unregister = await rabbitmq.registerConsumer(async (channel) => {
    await channel.prefetch(prefetch);
    const { consumerTag } = await channel.consume(
      RABBITMQ_TOPOLOGY.queues.eventCancelled,
      (msg) => {
        if (msg === null) {
          logger.warn('EventCancelled consumer cancelled by broker', {
            queue: RABBITMQ_TOPOLOGY.queues.eventCancelled,
          });
          return;
        }

        const task = processEventCancelledDelivery(channel, msg, pool, {
          ...(options?.clock !== undefined && { clock: options.clock }),
          logger,
        }).finally(() => {
          inFlight.delete(task);
        });

        inFlight.add(task);
      },
      { noAck: false },
    );

    logger.info('Subscribed to EventCancelled queue', {
      queue: RABBITMQ_TOPOLOGY.queues.eventCancelled,
      prefetch,
      consumerTag,
    });

    return async () => {
      await channel.cancel(consumerTag);
    };
  });

  return {
    async stop() {
      await unregister();
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
    },
  };
}
