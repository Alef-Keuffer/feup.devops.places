import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Options } from 'amqplib';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OUTBOX_BATCH_SIZE,
  DEFAULT_OUTBOX_POLL_INTERVAL_MS,
  OUTBOX_RELAY_LOCK_NAME,
  OutboxRelay,
  createOutboxRelay,
  type OutboxPublisher,
  type OutboxRow,
} from '../src/messaging/outbox-relay.js';
import {
  DEFAULT_CONFIRM_TIMEOUT_MS,
  RABBITMQ_TOPOLOGY,
  type MessagingLogger,
} from '../src/messaging/rabbitmq.js';
import { metricsPayload } from '../src/metrics.js';

async function publishedCount(type: string): Promise<number> {
  const line = (await metricsPayload())
    .split('\n')
    .find((l) => l.startsWith(`places_messages_published_total{type="${type}"}`));
  return line === undefined ? 0 : Number(line.split(' ').pop());
}

interface RecordedPublish {
  exchange: string;
  routingKey: string;
  content: Buffer;
  options: Options.Publish;
  timeoutMs: number | undefined;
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

function makeConfirmedRow(seq: string, overrides?: Partial<OutboxRow>): OutboxRow {
  return {
    seq,
    message_id: randomUUID(),
    type: 'BookingConfirmed',
    payload: {
      bookingId: randomUUID(),
      eventId: randomUUID(),
      promoterId: randomUUID(),
      venueId: randomUUID(),
      venueManagerId: randomUUID(),
      firstDay: '2027-05-01',
      lastDay: '2027-05-03',
      amount: '1500.00',
    },
    correlation_id: null,
    occurred_at: new Date('2027-04-01T10:00:00.000Z'),
    ...overrides,
  };
}

function makeCancelledRow(seq: string, overrides?: Partial<OutboxRow>): OutboxRow {
  return {
    seq,
    message_id: randomUUID(),
    type: 'BookingCancelled',
    payload: {
      bookingId: randomUUID(),
      eventId: randomUUID(),
      promoterId: randomUUID(),
      venueId: randomUUID(),
      cancelledBy: 'venue-manager',
      reason: 'Maintenance',
    },
    correlation_id: 'corr-cancel-1',
    occurred_at: new Date('2027-04-01T11:00:00.000Z'),
    ...overrides,
  };
}

class FakePoolClient extends EventEmitter {
  released = false;
  releasedWithDestroy = false;
  readonly queries: Array<{ text: string; values?: unknown[] }> = [];

  constructor(private readonly handler: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>) {
    super();
  }

  async query(text: string, values?: unknown[]) {
    this.queries.push({ text, ...(values !== undefined && { values }) });
    return this.handler(text, values);
  }

  release(err?: Error | boolean) {
    this.released = true;
    if (err === true || err instanceof Error) {
      this.releasedWithDestroy = true;
    }
  }
}

function createFakeOutboxPool(initialRows: OutboxRow[], options?: { lockAcquired?: boolean }) {
  const rows = initialRows.map((r) => ({ ...r, sent_at: null as Date | null }));
  let lockAcquired = options?.lockAcquired ?? true;
  let queryError: Error | null = null;
  const clients: FakePoolClient[] = [];

  const handleQuery = async (text: string, values?: unknown[]) => {
    if (queryError !== null && !text.includes('pg_advisory_unlock')) {
      throw queryError;
    }
    if (text.includes('pg_try_advisory_lock')) {
      return { rows: [{ acquired: lockAcquired }] };
    }
    if (text.includes('pg_advisory_unlock')) {
      return { rows: [{ pg_advisory_unlock: true }] };
    }
    if (text.includes('SELECT count(*)::int AS count FROM outbox')) {
      const count = rows.filter((r) => r.sent_at === null).length;
      return { rows: [{ count }] };
    }
    if (text.includes('FROM outbox') && text.includes('ORDER BY seq ASC')) {
      const limit = Number(values?.[0] ?? DEFAULT_OUTBOX_BATCH_SIZE);
      const pending = rows
        .filter((r) => r.sent_at === null)
        .sort((a, b) => Number(a.seq) - Number(b.seq))
        .slice(0, limit);
      return { rows: pending };
    }
    if (text.includes('UPDATE outbox')) {
      const seq = String(values?.[0]);
      const target = rows.find((r) => r.seq === seq && r.sent_at === null);
      if (target) {
        target.sent_at = new Date();
      }
      return { rows: [] };
    }
    throw new Error(`Unexpected SQL in fake pool: ${text}`);
  };

  const pool = {
    async connect() {
      const client = new FakePoolClient(handleQuery);
      clients.push(client);
      return client;
    },
    async query(text: string, values?: unknown[]) {
      return handleQuery(text, values);
    },
  } as unknown as pg.Pool;

  return {
    pool,
    rows,
    clients,
    setLockAcquired(value: boolean) {
      lockAcquired = value;
    },
    setQueryError(error: Error | null) {
      queryError = error;
    },
  };
}

function createFakePublisher(initialConnected = true) {
  let connected = initialConnected;
  const published: RecordedPublish[] = [];
  let publishImpl: (record: RecordedPublish) => Promise<void> = async () => {};

  const publisher: OutboxPublisher = {
    isConnected: () => connected,
    async publishConfirmed(exchange, routingKey, content, options, timeoutMs) {
      const record: RecordedPublish = { exchange, routingKey, content, options, timeoutMs };
      published.push(record);
      await publishImpl(record);
    },
  };

  return {
    publisher,
    published,
    setConnected(value: boolean) {
      connected = value;
    },
    setPublishImpl(fn: (record: RecordedPublish) => Promise<void>) {
      publishImpl = fn;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('OutboxRelay (unit)', () => {
  it('publishes unsent rows in seq ASC order via ConfirmChannel and marks sent_at only after confirm', async () => {
    const row1 = makeConfirmedRow('1', { correlation_id: 'corr-1' });
    const row2 = makeCancelledRow('2');
    const fakeDb = createFakeOutboxPool([row2, row1]);
    const fakePub = createFakePublisher(true);
    const { logger } = createMemoryLogger();
    const pendingCounts: number[] = [];
    const leadershipChanges: boolean[] = [];

    let releaseFirstConfirm: (() => void) | undefined;
    let publishCalls = 0;
    fakePub.setPublishImpl(async () => {
      publishCalls += 1;
      if (publishCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstConfirm = resolve;
        });
      }
    });

    const relay = createOutboxRelay({
      pool: fakeDb.pool,
      publisher: fakePub.publisher,
      logger,
      onPendingCount: (count) => pendingCounts.push(count),
      onLeadershipChange: (isLeader) => leadershipChanges.push(isLeader),
    });

    const pollPromise = relay.pollOnce();

    // Wait until the first publish is in-flight
    await vi.waitFor(() => {
      expect(fakePub.published).toHaveLength(1);
    });

    // Before broker confirm resolves, sent_at MUST still be null
    expect(fakeDb.rows.find((r) => r.seq === '1')?.sent_at).toBeNull();
    expect(fakeDb.rows.find((r) => r.seq === '2')?.sent_at).toBeNull();

    // Now confirm row 1
    releaseFirstConfirm?.();
    const result = await pollPromise;

    expect(result).toEqual({
      isLeader: true,
      published: 2,
      failed: false,
      pendingCount: 0,
    });
    expect(relay.isLeader()).toBe(true);
    expect(relay.getPendingCount()).toBe(0);
    expect(leadershipChanges).toEqual([true]);
    expect(pendingCounts).toEqual([2, 0]);

    // Both rows marked sent_at after confirm
    expect(fakeDb.rows.find((r) => r.seq === '1')?.sent_at).not.toBeNull();
    expect(fakeDb.rows.find((r) => r.seq === '2')?.sent_at).not.toBeNull();

    // Verify seq ASC publish order, exchange, routing key, headers, confirm timeout
    expect(fakePub.published).toHaveLength(2);
    expect(fakePub.published[0]).toMatchObject({
      exchange: RABBITMQ_TOPOLOGY.exchanges.places,
      routingKey: 'BookingConfirmed',
      timeoutMs: DEFAULT_CONFIRM_TIMEOUT_MS,
      options: {
        persistent: true,
        contentType: 'application/json',
        messageId: row1.message_id,
        type: 'BookingConfirmed',
        headers: { 'x-correlation-id': 'corr-1' },
      },
    });
    expect(JSON.parse(fakePub.published[0]!.content.toString('utf8'))).toMatchObject({
      messageId: row1.message_id,
      type: 'BookingConfirmed',
      schemaVersion: 1,
    });

    expect(fakePub.published[1]).toMatchObject({
      exchange: RABBITMQ_TOPOLOGY.exchanges.places,
      routingKey: 'BookingCancelled',
      timeoutMs: DEFAULT_CONFIRM_TIMEOUT_MS,
      options: {
        persistent: true,
        contentType: 'application/json',
        messageId: row2.message_id,
        type: 'BookingCancelled',
        headers: { 'x-correlation-id': 'corr-cancel-1' },
      },
    });

    // Verify advisory lock query used canonical lock name
    expect(fakeDb.clients[0]?.queries[0]).toEqual({
      text: 'SELECT pg_try_advisory_lock(hashtext($1)) AS acquired',
      values: [OUTBOX_RELAY_LOCK_NAME],
    });

    await relay.stop();
    expect(relay.isLeader()).toBe(false);
    expect(leadershipChanges).toEqual([true, false]);
    expect(fakeDb.clients[0]?.releasedWithDestroy).toBe(true);
  });

  it('stops batch cleanly on publish/confirm failure and retries on the next tick', async () => {
    const row1 = makeConfirmedRow('1');
    const row2 = makeConfirmedRow('2');
    const row3 = makeConfirmedRow('3');
    const fakeDb = createFakeOutboxPool([row1, row2, row3]);
    const fakePub = createFakePublisher(true);
    const { logger, entries } = createMemoryLogger();

    let attempt = 0;
    fakePub.setPublishImpl(async () => {
      attempt += 1;
      if (attempt === 2) {
        throw new Error('RabbitMQ publish confirm timed out after 5000ms');
      }
    });

    const relay = new OutboxRelay({
      pool: fakeDb.pool,
      publisher: fakePub.publisher,
      logger,
    });

    const first = await relay.pollOnce();
    expect(first).toEqual({
      isLeader: true,
      published: 1,
      failed: true,
      pendingCount: 2,
    });
    expect(fakePub.published).toHaveLength(2); // row 3 was NOT attempted after row 2 failed
    expect(fakeDb.rows[0]?.sent_at).not.toBeNull();
    expect(fakeDb.rows[1]?.sent_at).toBeNull();
    expect(fakeDb.rows[2]?.sent_at).toBeNull();
    expect(entries.some((e) => e.level === 'warn' && e.msg.includes('stopping batch'))).toBe(true);

    // Next tick retries row 2 and row 3 cleanly
    const second = await relay.pollOnce();
    expect(second).toEqual({
      isLeader: true,
      published: 2,
      failed: false,
      pendingCount: 0,
    });
    expect(fakeDb.rows[1]?.sent_at).not.toBeNull();
    expect(fakeDb.rows[2]?.sent_at).not.toBeNull();

    await relay.stop();
  });

  it('exports pending count during RabbitMQ outage and flushes once broker reconnects', async () => {
    const row1 = makeConfirmedRow('1');
    const fakeDb = createFakeOutboxPool([row1]);
    const fakePub = createFakePublisher(false);
    const { logger } = createMemoryLogger();
    const pendingCounts: number[] = [];

    const relay = createOutboxRelay({
      pool: fakeDb.pool,
      publisher: fakePub.publisher,
      logger,
      onPendingCount: (count) => pendingCounts.push(count),
    });

    const duringOutage = await relay.pollOnce();
    expect(duringOutage).toEqual({
      isLeader: true,
      published: 0,
      failed: false,
      pendingCount: 1,
    });
    expect(fakePub.published).toHaveLength(0);
    expect(fakeDb.rows[0]?.sent_at).toBeNull();

    // Broker reconnects
    fakePub.setConnected(true);
    const afterReconnect = await relay.pollOnce();
    expect(afterReconnect).toEqual({
      isLeader: true,
      published: 1,
      failed: false,
      pendingCount: 0,
    });
    expect(fakePub.published).toHaveLength(1);
    expect(fakeDb.rows[0]?.sent_at).not.toBeNull();
    expect(pendingCounts).toEqual([1, 1, 0]);

    await relay.stop();
  });

  it('stays standby without publishing when advisory lock is held by another replica', async () => {
    const row1 = makeConfirmedRow('1');
    const fakeDb = createFakeOutboxPool([row1], { lockAcquired: false });
    const fakePub = createFakePublisher(true);
    const { logger } = createMemoryLogger();

    const relay = createOutboxRelay({
      pool: fakeDb.pool,
      publisher: fakePub.publisher,
      logger,
    });

    const standby = await relay.pollOnce();
    expect(standby).toEqual({
      isLeader: false,
      published: 0,
      failed: false,
      pendingCount: 1,
    });
    expect(relay.isLeader()).toBe(false);
    expect(fakePub.published).toHaveLength(0);
    // Standby releases client back to pool cleanly (not destroyed)
    expect(fakeDb.clients[0]?.released).toBe(true);
    expect(fakeDb.clients[0]?.releasedWithDestroy).toBe(false);

    // Lock becomes available -> acquires and flushes
    fakeDb.setLockAcquired(true);
    const promoted = await relay.pollOnce();
    expect(promoted).toEqual({
      isLeader: true,
      published: 1,
      failed: false,
      pendingCount: 0,
    });
    expect(relay.isLeader()).toBe(true);

    await relay.stop();
  });

  it('drops leadership on PostgreSQL session loss and re-acquires on next tick', async () => {
    const fakeDb = createFakeOutboxPool([]);
    const fakePub = createFakePublisher(true);
    const { logger } = createMemoryLogger();
    const states: boolean[] = [];

    const relay = createOutboxRelay({
      pool: fakeDb.pool,
      publisher: fakePub.publisher,
      logger,
      onLeadershipChange: (isLeader) => states.push(isLeader),
    });

    await relay.pollOnce();
    expect(relay.isLeader()).toBe(true);
    expect(states).toEqual([true]);

    // Simulate TCP disconnect on the dedicated leader PG client
    fakeDb.clients[0]?.emit('error', new Error('terminating connection due to administrator command'));
    expect(relay.isLeader()).toBe(false);
    expect(states).toEqual([true, false]);
    expect(fakeDb.clients[0]?.releasedWithDestroy).toBe(true);

    // Next tick opens a fresh session and re-acquires leadership
    await relay.pollOnce();
    expect(relay.isLeader()).toBe(true);
    expect(fakeDb.clients).toHaveLength(2);
    expect(states).toEqual([true, false, true]);

    await relay.stop();
  });

  it('polls periodically on start(), respects batchSize, and stops cleanly', async () => {
    vi.useFakeTimers();

    const rows = [makeConfirmedRow('1'), makeConfirmedRow('2'), makeConfirmedRow('3')];
    const fakeDb = createFakeOutboxPool(rows);
    const fakePub = createFakePublisher(true);
    const { logger } = createMemoryLogger();

    const relay = createOutboxRelay({
      pool: fakeDb.pool,
      publisher: fakePub.publisher,
      batchSize: 2,
      pollIntervalMs: DEFAULT_OUTBOX_POLL_INTERVAL_MS,
      logger,
    });

    relay.start();
    relay.start(); // idempotent

    // Immediate tick on start publishes first batch of 2
    await vi.advanceTimersByTimeAsync(0);
    expect(fakePub.published).toHaveLength(2);
    expect(relay.getPendingCount()).toBe(1);

    // Next 1000ms tick publishes the 3rd row
    await vi.advanceTimersByTimeAsync(DEFAULT_OUTBOX_POLL_INTERVAL_MS);
    expect(fakePub.published).toHaveLength(3);
    expect(relay.getPendingCount()).toBe(0);

    await relay.stop();
    await relay.stop(); // idempotent
    expect(() => relay.start()).toThrow(/stopped/i);
  });

  it('counts each confirmed publish in places_messages_published_total by message type', async () => {
    const fakeDb = createFakeOutboxPool([makeConfirmedRow('1'), makeConfirmedRow('2'), makeCancelledRow('3')]);
    const fakePub = createFakePublisher(true);
    let attempt = 0;
    fakePub.setPublishImpl(async () => {
      attempt += 1;
      if (attempt === 2) throw new Error('RabbitMQ publish confirm timed out after 5000ms');
    });
    const confirmedBefore = await publishedCount('BookingConfirmed');
    const cancelledBefore = await publishedCount('BookingCancelled');
    const relay = new OutboxRelay({ pool: fakeDb.pool, publisher: fakePub.publisher, logger: createMemoryLogger().logger });

    await relay.pollOnce(); // row 1 confirmed, row 2 fails: only the confirmed publish counts
    expect(await publishedCount('BookingConfirmed')).toBe(confirmedBefore + 1);
    expect(await publishedCount('BookingCancelled')).toBe(cancelledBefore);

    await relay.pollOnce();
    expect(await publishedCount('BookingConfirmed')).toBe(confirmedBefore + 2);
    expect(await publishedCount('BookingCancelled')).toBe(cancelledBefore + 1);

    await relay.stop();
  });
});
