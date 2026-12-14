import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Channel, ChannelModel, ConfirmChannel, ConsumeMessage, Options, Replies } from 'amqplib';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClock } from '../src/clock.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import {
  handleEventCancelled,
  processEventCancelledDelivery,
  startEventCancelledConsumer,
} from '../src/messaging/event-cancelled-consumer.js';
import { RABBITMQ_TOPOLOGY, RabbitMQManager, type MessagingLogger } from '../src/messaging/rabbitmq.js';

interface RecordedDeliveryAction {
  action: 'ack' | 'nack';
  msg: ConsumeMessage;
  allUpTo?: boolean;
  requeue?: boolean;
}

class FakeChannel extends EventEmitter {
  actions: RecordedDeliveryAction[] = [];
  onMessage: ((msg: ConsumeMessage | null) => void) | null = null;
  consumerTag = 'ctag-integration';

  async assertExchange(exchange: string) {
    return { exchange };
  }

  async checkExchange() {
    return {};
  }

  async assertQueue(queue?: string) {
    return { queue: queue ?? '', messageCount: 0, consumerCount: 0 };
  }

  async bindQueue() {
    return {};
  }

  async prefetch() {
    return {};
  }

  async consume(
    _queue: string,
    onMessage: (msg: ConsumeMessage | null) => void,
    _options?: Options.Consume,
  ): Promise<Replies.Consume> {
    this.onMessage = onMessage;
    return { consumerTag: this.consumerTag };
  }

  async cancel() {
    return {};
  }

  ack(msg: ConsumeMessage) {
    this.actions.push({ action: 'ack', msg });
  }

  nack(msg: ConsumeMessage, allUpTo?: boolean, requeue?: boolean) {
    this.actions.push({
      action: 'nack',
      msg,
      ...(allUpTo !== undefined && { allUpTo }),
      ...(requeue !== undefined && { requeue }),
    });
  }

  async close() {}
}

class FakeConnection extends EventEmitter {
  confirmChannel = new FakeChannel();
  consumerChannel = new FakeChannel();

  async createConfirmChannel(): Promise<ConfirmChannel> {
    return this.confirmChannel as unknown as ConfirmChannel;
  }

  async createChannel(): Promise<Channel> {
    return this.consumerChannel as unknown as Channel;
  }

  async close(): Promise<void> {}
}

function createMemoryLogger() {
  const entries: Array<{ level: 'info' | 'warn' | 'error'; msg: string; context?: Record<string, unknown> }> = [];
  const logger: MessagingLogger = {
    info(msg, context) {
      entries.push(context !== undefined ? { level: 'info', msg, context } : { level: 'info', msg });
    },
    warn(msg, context) {
      entries.push(context !== undefined ? { level: 'warn', msg, context } : { level: 'warn', msg });
    },
    error(msg, context) {
      entries.push(context !== undefined ? { level: 'error', msg, context } : { level: 'error', msg });
    },
  };
  return { logger, entries };
}

function makeMessage(body: Record<string, unknown> | string, correlationId?: string): ConsumeMessage {
  return {
    content: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'),
    fields: {
      consumerTag: 'ctag-integration',
      deliveryTag: 1,
      redelivered: false,
      exchange: RABBITMQ_TOPOLOGY.exchanges.events,
      routingKey: RABBITMQ_TOPOLOGY.routingKeys.eventCancelled,
    },
    properties: {
      contentType: 'application/json',
      contentEncoding: undefined,
      headers: correlationId !== undefined ? { 'x-correlation-id': correlationId } : {},
      deliveryMode: 2,
      priority: undefined,
      correlationId: undefined,
      replyTo: undefined,
      expiration: undefined,
      messageId: typeof body === 'object' && typeof body.messageId === 'string' ? body.messageId : undefined,
      timestamp: undefined,
      type: 'EventCancelled',
      userId: undefined,
      appId: undefined,
      clusterId: undefined,
    },
  };
}

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let currentNow = new Date('2027-06-10T12:00:00Z');
const clock = createClock(() => currentNow);

async function insertVenue(): Promise<string> {
  const venueId = randomUUID();
  await pool.query(
    `INSERT INTO venue (id, venue_manager_id, name, street, postal_code, city, latitude, longitude,
       capacity, area, price_per_day, type, listed, images, equipment, rooms)
     VALUES ($1, $2, 'Coliseu do Porto', 'Rua de Passos Manuel 137', '4000-385', 'Porto',
       41.147, -8.606, 500, 1200, '250.00', 'pavilion', true, '[]', '[]', '[]')`,
    [venueId, randomUUID()],
  );
  return venueId;
}

async function insertBooking(params: {
  venueId: string;
  eventId?: string;
  promoterId?: string;
  firstDay: string;
  lastDay: string;
}): Promise<{ id: string; eventId: string; promoterId: string; venueId: string }> {
  const id = randomUUID();
  const eventId = params.eventId ?? randomUUID();
  const promoterId = params.promoterId ?? randomUUID();
  await pool.query(
    `INSERT INTO booking (id, venue_id, event_id, promoter_id, days, amount)
     VALUES ($1, $2, $3, $4, daterange($5::date, $6::date, '[]'), '500.00')`,
    [id, params.venueId, eventId, promoterId, params.firstDay, params.lastDay],
  );
  return { id, eventId, promoterId, venueId: params.venueId };
}

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:17').start();
  pool = createPool(container.getConnectionUri());
  await migrate(pool);
}, 120_000);

beforeEach(async () => {
  currentNow = new Date('2027-06-10T12:00:00Z');
  await pool.query('TRUNCATE outbox, booking, venue RESTART IDENTITY CASCADE');
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

describe('EventCancelled consumer (PostgreSQL integration)', () => {
  it('deletes a non-ended Booking, writes BookingCancelled (cancelledBy: "events") to outbox, and acks', async () => {
    const venueId = await insertVenue();
    const booking = await insertBooking({
      venueId,
      firstDay: '2027-06-12',
      lastDay: '2027-06-14',
    });

    const channel = new FakeChannel();
    const { logger, entries } = createMemoryLogger();
    const messageId = randomUUID();
    const correlationId = 'corr-event-cancelled-1';
    const msg = makeMessage(
      {
        messageId,
        type: 'EventCancelled',
        occurredAt: '2027-06-10T12:00:00Z',
        schemaVersion: 1,
        payload: {
          eventId: booking.eventId,
          // Extra Group 2 fields must be accepted and ignored per ADR-0009.
          reason: 'Artist illness',
          reservationId: randomUUID(),
        },
      },
      correlationId,
    );

    await processEventCancelledDelivery(channel as unknown as Channel, msg, pool, { clock, logger });

    expect(channel.actions).toEqual([{ action: 'ack', msg }]);

    const { rows: bookings } = await pool.query('SELECT id FROM booking WHERE id = $1', [booking.id]);
    expect(bookings).toEqual([]);

    const { rows: outboxRows } = await pool.query(
      'SELECT type, payload, correlation_id, sent_at FROM outbox ORDER BY seq ASC',
    );
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]).toEqual({
      type: 'BookingCancelled',
      payload: {
        bookingId: booking.id,
        eventId: booking.eventId,
        promoterId: booking.promoterId,
        venueId: booking.venueId,
        cancelledBy: 'events',
      },
      correlation_id: correlationId,
      sent_at: null,
    });
    expect('reason' in (outboxRows[0].payload as Record<string, unknown>)).toBe(false);

    expect(entries).toContainEqual(
      expect.objectContaining({
        level: 'info',
        msg: 'Cancelled Booking for EventCancelled',
        context: {
          messageId,
          eventId: booking.eventId,
          bookingId: booking.id,
          correlationId,
        },
      }),
    );
  });

  it('treats a Booking whose lastDay is today (Europe/Lisbon) as non-ended and cancels it', async () => {
    // 2027-06-10T22:30:00Z is 2027-06-10 23:30 in Europe/Lisbon (WEST = UTC+1) -> still 2027-06-10.
    currentNow = new Date('2027-06-10T22:30:00Z');
    const venueId = await insertVenue();
    const booking = await insertBooking({
      venueId,
      firstDay: '2027-06-08',
      lastDay: '2027-06-10',
    });

    const result = await handleEventCancelled(pool, booking.eventId, { clock, correlationId: 'corr-lisbon-active' });

    expect(result).toEqual({
      cancelled: true,
      bookingId: booking.id,
      venueId: booking.venueId,
      promoterId: booking.promoterId,
    });

    const { rows: remaining } = await pool.query('SELECT id FROM booking WHERE id = $1', [booking.id]);
    expect(remaining).toEqual([]);

    const { rows: outboxRows } = await pool.query('SELECT type, correlation_id FROM outbox');
    expect(outboxRows).toEqual([{ type: 'BookingCancelled', correlation_id: 'corr-lisbon-active' }]);
  });

  it('leaves an ended Booking untouched (respecting Europe/Lisbon midnight) and acks without writing outbox', async () => {
    // 2027-06-10T23:30:00Z is 2027-06-11 00:30 in Europe/Lisbon (WEST = UTC+1) -> 2027-06-10 has ended.
    currentNow = new Date('2027-06-10T23:30:00Z');
    const venueId = await insertVenue();
    const booking = await insertBooking({
      venueId,
      firstDay: '2027-06-08',
      lastDay: '2027-06-10',
    });

    const channel = new FakeChannel();
    const { logger } = createMemoryLogger();
    const msg = makeMessage(
      {
        messageId: randomUUID(),
        type: 'EventCancelled',
        occurredAt: '2027-06-10T23:30:00Z',
        schemaVersion: 1,
        payload: { eventId: booking.eventId },
      },
      'corr-ended',
    );

    await processEventCancelledDelivery(channel as unknown as Channel, msg, pool, { clock, logger });

    expect(channel.actions).toEqual([{ action: 'ack', msg }]);

    const { rows: remaining } = await pool.query('SELECT id FROM booking WHERE id = $1', [booking.id]);
    expect(remaining).toEqual([{ id: booking.id }]);

    const { rows: outboxRows } = await pool.query('SELECT seq FROM outbox');
    expect(outboxRows).toEqual([]);
  });

  it('handles duplicate EventCancelled deliveries idempotently without emitting a second outbox row', async () => {
    const venueId = await insertVenue();
    const booking = await insertBooking({
      venueId,
      firstDay: '2027-06-15',
      lastDay: '2027-06-16',
    });

    const channel = new FakeChannel();
    const { logger, entries } = createMemoryLogger();
    const messageId = randomUUID();
    const body = {
      messageId,
      type: 'EventCancelled',
      occurredAt: '2027-06-10T12:00:00Z',
      schemaVersion: 1,
      payload: { eventId: booking.eventId },
    };
    const firstDelivery = makeMessage(body, 'corr-dup-1');
    const secondDelivery = makeMessage(body, 'corr-dup-1');

    await processEventCancelledDelivery(channel as unknown as Channel, firstDelivery, pool, { clock, logger });
    await processEventCancelledDelivery(channel as unknown as Channel, secondDelivery, pool, { clock, logger });

    expect(channel.actions).toEqual([
      { action: 'ack', msg: firstDelivery },
      { action: 'ack', msg: secondDelivery },
    ]);

    const { rows: outboxRows } = await pool.query('SELECT type, payload FROM outbox');
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]).toEqual({
      type: 'BookingCancelled',
      payload: {
        bookingId: booking.id,
        eventId: booking.eventId,
        promoterId: booking.promoterId,
        venueId: booking.venueId,
        cancelledBy: 'events',
      },
    });

    expect(entries).toContainEqual(
      expect.objectContaining({
        level: 'info',
        msg: 'Ignored EventCancelled with no active Booking',
        context: {
          messageId,
          eventId: booking.eventId,
          correlationId: 'corr-dup-1',
        },
      }),
    );
  });

  it('acks EventCancelled for an unknown eventId without modifying database state', async () => {
    const channel = new FakeChannel();
    const { logger } = createMemoryLogger();
    const msg = makeMessage({
      messageId: randomUUID(),
      type: 'EventCancelled',
      occurredAt: '2027-06-10T12:00:00Z',
      schemaVersion: 1,
      payload: { eventId: randomUUID() },
    });

    await processEventCancelledDelivery(channel as unknown as Channel, msg, pool, { clock, logger });

    expect(channel.actions).toEqual([{ action: 'ack', msg }]);
    const { rows: outboxRows } = await pool.query('SELECT seq FROM outbox');
    expect(outboxRows).toEqual([]);
  });

  it('wires end-to-end through RabbitMQManager.registerConsumer for valid and malformed deliveries', async () => {
    const venueId = await insertVenue();
    const booking = await insertBooking({
      venueId,
      firstDay: '2027-06-20',
      lastDay: '2027-06-21',
    });

    const conn = new FakeConnection();
    const { logger } = createMemoryLogger();
    const manager = new RabbitMQManager({
      url: 'amqp://localhost:5672',
      connect: async () => conn as unknown as ChannelModel,
      logger,
    });

    const consumer = await startEventCancelledConsumer(manager, pool, { clock, logger });
    await manager.start();

    const malformed = makeMessage('{broken');
    const valid = makeMessage(
      {
        messageId: randomUUID(),
        type: 'EventCancelled',
        occurredAt: '2027-06-10T12:00:00Z',
        schemaVersion: 1,
        payload: { eventId: booking.eventId },
      },
      'corr-e2e',
    );

    conn.consumerChannel.onMessage?.(malformed);
    conn.consumerChannel.onMessage?.(valid);

    // stop() drains all in-flight deliveries before resolving.
    await consumer.stop();
    await manager.close();

    expect(conn.consumerChannel.actions).toEqual(
      expect.arrayContaining([
        { action: 'nack', msg: malformed, allUpTo: false, requeue: false },
        { action: 'ack', msg: valid },
      ]),
    );

    const { rows: remaining } = await pool.query('SELECT id FROM booking WHERE id = $1', [booking.id]);
    expect(remaining).toEqual([]);

    const { rows: outboxRows } = await pool.query('SELECT type, correlation_id FROM outbox');
    expect(outboxRows).toEqual([{ type: 'BookingCancelled', correlation_id: 'corr-e2e' }]);
  });
});
