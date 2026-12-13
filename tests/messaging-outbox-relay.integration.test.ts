import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Options } from 'amqplib';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildBookingCancelledPayload, buildBookingConfirmedPayload, insertOutboxMessage } from '../src/bookings/outbox.js';
import { migrate } from '../src/db/migrate.js';
import { createPool, withTransaction } from '../src/db/pool.js';
import {
  OUTBOX_RELAY_LOCK_NAME,
  createOutboxRelay,
  type OutboxPublisher,
} from '../src/messaging/outbox-relay.js';
import { RABBITMQ_TOPOLOGY, type MessagingLogger } from '../src/messaging/rabbitmq.js';

interface RecordedMessage {
  exchange: string;
  routingKey: string;
  envelope: Record<string, unknown>;
  options: Options.Publish;
}

const silentLogger: MessagingLogger = {
  info() {},
  warn() {},
  error() {},
};

function createTestPublisher(initialConnected = true) {
  let connected = initialConnected;
  const messages: RecordedMessage[] = [];
  let failNext: Error | null = null;

  const publisher: OutboxPublisher = {
    isConnected: () => connected,
    async publishConfirmed(exchange, routingKey, content, options) {
      if (failNext !== null) {
        const err = failNext;
        failNext = null;
        throw err;
      }
      messages.push({
        exchange,
        routingKey,
        envelope: JSON.parse(content.toString('utf8')) as Record<string, unknown>,
        options,
      });
    },
  };

  return {
    publisher,
    messages,
    setConnected(value: boolean) {
      connected = value;
    },
    failNextPublish(error: Error) {
      failNext = error;
    },
  };
}

let container: StartedPostgreSqlContainer;
let poolA: pg.Pool;
let poolB: pg.Pool;

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:17').start();
  poolA = createPool(container.getConnectionUri());
  poolB = createPool(container.getConnectionUri());
  await migrate(poolA);
}, 120_000);

afterAll(async () => {
  await poolA?.end();
  await poolB?.end();
  await container?.stop();
});

beforeEach(async () => {
  await poolA.query('TRUNCATE TABLE outbox RESTART IDENTITY');
});

async function seedConfirmedMessage(pool: pg.Pool, correlationId: string | null = null) {
  const bookingId = randomUUID();
  await withTransaction(pool, async (client) => {
    await insertOutboxMessage(client, {
      type: 'BookingConfirmed',
      payload: buildBookingConfirmedPayload({
        bookingId,
        eventId: randomUUID(),
        promoterId: randomUUID(),
        venueId: randomUUID(),
        venueManagerId: randomUUID(),
        firstDay: '2027-06-01',
        lastDay: '2027-06-02',
        amount: '800.00',
      }),
      correlationId,
    });
  });
  return bookingId;
}

async function seedCancelledMessage(pool: pg.Pool, correlationId: string | null = null) {
  const bookingId = randomUUID();
  await withTransaction(pool, async (client) => {
    await insertOutboxMessage(client, {
      type: 'BookingCancelled',
      payload: buildBookingCancelledPayload({
        bookingId,
        eventId: randomUUID(),
        promoterId: randomUUID(),
        venueId: randomUUID(),
        cancelledBy: 'venue-manager',
      }),
      correlationId,
    });
  });
  return bookingId;
}

describe('OutboxRelay (PostgreSQL integration)', () => {
  it('enforces single-leader advisory lock across replicas and fails over immediately when leader stops or disconnects', async () => {
    const pub1 = createTestPublisher(true);
    const pub2 = createTestPublisher(true);
    const pub3 = createTestPublisher(true);

    const relay1 = createOutboxRelay({ pool: poolA, publisher: pub1.publisher, logger: silentLogger });
    const relay2 = createOutboxRelay({ pool: poolB, publisher: pub2.publisher, logger: silentLogger });
    const relay3 = createOutboxRelay({ pool: poolA, publisher: pub3.publisher, logger: silentLogger });

    try {
      // Relay 1 acquires the leader advisory lock
      const r1Initial = await relay1.pollOnce();
      expect(r1Initial.isLeader).toBe(true);
      expect(relay1.isLeader()).toBe(true);

      // Seed a message while Relay 1 is leader; Relay 2 MUST NOT acquire the lock or publish
      const booking1 = await seedConfirmedMessage(poolA, 'corr-leader-1');
      const r2Standby = await relay2.pollOnce();
      expect(r2Standby.isLeader).toBe(false);
      expect(r2Standby.published).toBe(0);
      expect(r2Standby.pendingCount).toBe(1);
      expect(relay2.isLeader()).toBe(false);
      expect(pub2.messages).toHaveLength(0);

      // Relay 1 publishes the row
      const r1Publish = await relay1.pollOnce();
      expect(r1Publish).toEqual({ isLeader: true, published: 1, failed: false, pendingCount: 0 });
      expect(pub1.messages).toHaveLength(1);
      expect((pub1.messages[0]?.envelope.payload as { bookingId: string }).bookingId).toBe(booking1);

      // Graceful stop on Relay 1 releases the advisory lock immediately -> Relay 2 takes over
      await relay1.stop();
      expect(relay1.isLeader()).toBe(false);

      const booking2 = await seedConfirmedMessage(poolA, 'corr-leader-2');
      const r2Takeover = await relay2.pollOnce();
      expect(r2Takeover).toEqual({ isLeader: true, published: 1, failed: false, pendingCount: 0 });
      expect(relay2.isLeader()).toBe(true);
      expect(pub2.messages).toHaveLength(1);
      expect((pub2.messages[0]?.envelope.payload as { bookingId: string }).bookingId).toBe(booking2);

      // Simulate abrupt leader crash (TCP drop) by terminating Relay 2's PostgreSQL backend session
      const { rows: lockHolders } = await poolA.query<{ pid: number }>(
        `SELECT pid
         FROM pg_locks
         WHERE locktype = 'advisory'
           AND objid = (hashtext($1) & x'ffffffff'::int)
           AND granted = true`,
        [OUTBOX_RELAY_LOCK_NAME],
      );
      expect(lockHolders).toHaveLength(1);

      await poolA.query('SELECT pg_terminate_backend($1)', [lockHolders[0]!.pid]);

      // Relay 3 immediately acquires the advisory lock and publishes newly buffered messages
      const booking3 = await seedCancelledMessage(poolA, 'corr-leader-3');
      const r3Failover = await relay3.pollOnce();
      expect(r3Failover).toEqual({ isLeader: true, published: 1, failed: false, pendingCount: 0 });
      expect(relay3.isLeader()).toBe(true);
      expect(pub3.messages).toHaveLength(1);
      expect((pub3.messages[0]?.envelope.payload as { bookingId: string }).bookingId).toBe(booking3);
    } finally {
      await relay1.stop();
      await relay2.stop();
      await relay3.stop();
    }
  });

  it('publishes in seq ASC order, marks sent_at only after confirm, and retries cleanly after failure', async () => {
    const pub = createTestPublisher(true);
    const relay = createOutboxRelay({ pool: poolA, publisher: pub.publisher, logger: silentLogger });

    try {
      const booking1 = await seedConfirmedMessage(poolA, 'corr-1');
      const booking2 = await seedCancelledMessage(poolA, 'corr-2');
      const booking3 = await seedConfirmedMessage(poolA, null);

      // Succeed on row 1, fail on row 2
      let calls = 0;
      const customMessages: RecordedMessage[] = [];
      const flakyPublisher: OutboxPublisher = {
        isConnected: () => true,
        async publishConfirmed(exchange, routingKey, content, options) {
          calls += 1;
          if (calls === 2) {
            throw new Error('simulated broker nack');
          }
          customMessages.push({
            exchange,
            routingKey,
            envelope: JSON.parse(content.toString('utf8')) as Record<string, unknown>,
            options,
          });
        },
      };

      const flakyRelay = createOutboxRelay({ pool: poolA, publisher: flakyPublisher, logger: silentLogger });
      try {
        const firstTick = await flakyRelay.pollOnce();
        expect(firstTick).toEqual({ isLeader: true, published: 1, failed: true, pendingCount: 2 });

        // Verify DB state: only seq 1 has sent_at set; seq 2 and 3 remain unsent
        const afterFailure = await poolA.query<{ seq: string; sent_at: Date | null }>(
          'SELECT seq, sent_at FROM outbox ORDER BY seq ASC',
        );
        expect(afterFailure.rows[0]?.sent_at).not.toBeNull();
        expect(afterFailure.rows[1]?.sent_at).toBeNull();
        expect(afterFailure.rows[2]?.sent_at).toBeNull();

        // Next tick retries seq 2 and seq 3 in strict seq ASC order
        const secondTick = await flakyRelay.pollOnce();
        expect(secondTick).toEqual({ isLeader: true, published: 2, failed: false, pendingCount: 0 });

        const afterRecovery = await poolA.query<{ seq: string; sent_at: Date | null }>(
          'SELECT seq, sent_at FROM outbox ORDER BY seq ASC',
        );
        expect(afterRecovery.rows.every((r) => r.sent_at !== null)).toBe(true);

        expect(customMessages.map((m) => (m.envelope.payload as { bookingId: string }).bookingId)).toEqual([
          booking1,
          booking2,
          booking3,
        ]);
        expect(customMessages.map((m) => m.routingKey)).toEqual([
          'BookingConfirmed',
          'BookingCancelled',
          'BookingConfirmed',
        ]);
        expect(customMessages.every((m) => m.exchange === RABBITMQ_TOPOLOGY.exchanges.places)).toBe(true);
        // Optional reason omitted when absent on BookingCancelled
        expect('reason' in (customMessages[1]!.envelope.payload as Record<string, unknown>)).toBe(false);
        // x-correlation-id propagated when present and omitted when null
        expect(customMessages[0]?.options.headers).toEqual({ 'x-correlation-id': 'corr-1' });
        expect(customMessages[2]?.options.headers).toBeUndefined();
      } finally {
        await flakyRelay.stop();
      }
    } finally {
      await relay.stop();
    }
  });

  it('buffers unsent rows during RabbitMQ outage and flushes them after reconnect', async () => {
    const pub = createTestPublisher(false);
    const pendingHistory: number[] = [];
    const relay = createOutboxRelay({
      pool: poolA,
      publisher: pub.publisher,
      logger: silentLogger,
      onPendingCount: (count) => pendingHistory.push(count),
    });

    try {
      const booking1 = await seedConfirmedMessage(poolA, 'corr-outage-1');
      const booking2 = await seedConfirmedMessage(poolA, 'corr-outage-2');

      const outageTick = await relay.pollOnce();
      expect(outageTick).toEqual({ isLeader: true, published: 0, failed: false, pendingCount: 2 });
      expect(pub.messages).toHaveLength(0);

      pub.setConnected(true);
      const recoveryTick = await relay.pollOnce();
      expect(recoveryTick).toEqual({ isLeader: true, published: 2, failed: false, pendingCount: 0 });
      expect(pub.messages.map((m) => (m.envelope.payload as { bookingId: string }).bookingId)).toEqual([
        booking1,
        booking2,
      ]);
      expect(pendingHistory).toEqual([2, 2, 0]);
    } finally {
      await relay.stop();
    }
  });
});
