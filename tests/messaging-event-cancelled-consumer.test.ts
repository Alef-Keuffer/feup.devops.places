import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Channel, ChannelModel, ConfirmChannel, ConsumeMessage, Options, Replies } from 'amqplib';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_EVENT_CANCELLED_PREFETCH,
  processEventCancelledDelivery,
  startEventCancelledConsumer,
} from '../src/messaging/event-cancelled-consumer.js';
import { RABBITMQ_TOPOLOGY, RabbitMQManager, type MessagingLogger } from '../src/messaging/rabbitmq.js';
import { metricsPayload } from '../src/metrics.js';

async function consumedCount(result: string): Promise<number> {
  const line = (await metricsPayload())
    .split('\n')
    .find((l) => l.startsWith(`places_messages_consumed_total{type="EventCancelled",result="${result}"}`));
  return line === undefined ? 0 : Number(line.split(' ').pop());
}

/** PostgreSQL pool whose `DELETE FROM booking ... RETURNING` yields `deleted` and every other statement no rows. */
function makeDeletePool(deleted: Array<Record<string, string>>): pg.Pool {
  const client = {
    query: vi.fn(async (text: string) => ({ rows: text.trimStart().startsWith('DELETE FROM booking') ? deleted : [] })),
    release: vi.fn(),
  };
  return { connect: vi.fn().mockResolvedValue(client) } as unknown as pg.Pool;
}

interface RecordedDeliveryAction {
  action: 'ack' | 'nack';
  msg: ConsumeMessage;
  allUpTo?: boolean;
  requeue?: boolean;
}

class FakeConsumerChannel extends EventEmitter {
  prefetchCount: number | null = null;
  consumeQueue: string | null = null;
  consumeOptions: Options.Consume | undefined;
  consumerTag = 'ctag-event-cancelled-1';
  cancelledTags: string[] = [];
  actions: RecordedDeliveryAction[] = [];
  onMessage: ((msg: ConsumeMessage | null) => void) | null = null;
  ackThrows = false;
  nackThrows = false;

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

  async prefetch(count: number) {
    this.prefetchCount = count;
    return {};
  }

  async consume(
    queue: string,
    onMessage: (msg: ConsumeMessage | null) => void,
    options?: Options.Consume,
  ): Promise<Replies.Consume> {
    this.consumeQueue = queue;
    this.consumeOptions = options;
    this.onMessage = onMessage;
    return { consumerTag: this.consumerTag };
  }

  async cancel(consumerTag: string) {
    this.cancelledTags.push(consumerTag);
    return {};
  }

  ack(msg: ConsumeMessage) {
    if (this.ackThrows) {
      throw new Error('Channel closed');
    }
    this.actions.push({ action: 'ack', msg });
  }

  nack(msg: ConsumeMessage, allUpTo?: boolean, requeue?: boolean) {
    if (this.nackThrows) {
      throw new Error('Channel closed');
    }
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
  confirmChannel = new FakeConsumerChannel();
  consumerChannel = new FakeConsumerChannel();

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

function makeMessage(
  body: string | Record<string, unknown>,
  options: { messageId?: string; correlationId?: string } = {},
): ConsumeMessage {
  const content = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  return {
    content,
    fields: {
      consumerTag: 'ctag-event-cancelled-1',
      deliveryTag: 1,
      redelivered: false,
      exchange: RABBITMQ_TOPOLOGY.exchanges.events,
      routingKey: RABBITMQ_TOPOLOGY.routingKeys.eventCancelled,
    },
    properties: {
      contentType: 'application/json',
      contentEncoding: undefined,
      headers: options.correlationId !== undefined ? { 'x-correlation-id': options.correlationId } : {},
      deliveryMode: 2,
      priority: undefined,
      correlationId: undefined,
      replyTo: undefined,
      expiration: undefined,
      messageId: options.messageId,
      timestamp: undefined,
      type: 'EventCancelled',
      userId: undefined,
      appId: undefined,
      clusterId: undefined,
    },
  };
}

function makeUnusedPool(): { pool: pg.Pool; connect: ReturnType<typeof vi.fn> } {
  const connect = vi.fn();
  return {
    pool: { connect } as unknown as pg.Pool,
    connect,
  };
}

function makeFailingPool(error: Error): pg.Pool {
  return {
    connect: vi.fn().mockRejectedValue(error),
  } as unknown as pg.Pool;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('processEventCancelledDelivery', () => {
  it('NACKs malformed JSON without requeue (to DLQ) and does not touch PostgreSQL', async () => {
    const channel = new FakeConsumerChannel();
    const { pool, connect } = makeUnusedPool();
    const { logger, entries } = createMemoryLogger();
    const msg = makeMessage('{not-valid-json', {
      messageId: 'raw-msg-1',
      correlationId: 'corr-bad-json',
    });

    await processEventCancelledDelivery(channel as unknown as Channel, msg, pool, { logger });

    expect(connect).not.toHaveBeenCalled();
    expect(channel.actions).toEqual([{ action: 'nack', msg, allUpTo: false, requeue: false }]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        msg: 'Rejecting invalid EventCancelled message to DLQ',
        context: expect.objectContaining({
          queue: RABBITMQ_TOPOLOGY.queues.eventCancelled,
          reason: 'invalid-json',
          messageId: 'raw-msg-1',
          correlationId: 'corr-bad-json',
        }),
      }),
    );
  });

  it.each([
    [
      'wrong event type',
      {
        messageId: randomUUID(),
        type: 'BookingCancelled',
        occurredAt: '2027-06-01T12:00:00Z',
        schemaVersion: 1,
        payload: { eventId: randomUUID() },
      },
    ],
    [
      'missing payload.eventId',
      {
        messageId: randomUUID(),
        type: 'EventCancelled',
        occurredAt: '2027-06-01T12:00:00Z',
        schemaVersion: 1,
        payload: {},
      },
    ],
    [
      'non-UUID payload.eventId',
      {
        messageId: randomUUID(),
        type: 'EventCancelled',
        occurredAt: '2027-06-01T12:00:00Z',
        schemaVersion: 1,
        payload: { eventId: 'not-a-uuid' },
      },
    ],
    [
      'invalid schemaVersion 0',
      {
        messageId: randomUUID(),
        type: 'EventCancelled',
        occurredAt: '2027-06-01T12:00:00Z',
        schemaVersion: 0,
        payload: { eventId: randomUUID() },
      },
    ],
  ])('NACKs invalid envelope schema (%s) without requeue (to DLQ)', async (_label, body) => {
    const channel = new FakeConsumerChannel();
    const { pool, connect } = makeUnusedPool();
    const { logger, entries } = createMemoryLogger();
    const msg = makeMessage(body, { correlationId: 'corr-bad-schema' });

    await processEventCancelledDelivery(channel as unknown as Channel, msg, pool, { logger });

    expect(connect).not.toHaveBeenCalled();
    expect(channel.actions).toEqual([{ action: 'nack', msg, allUpTo: false, requeue: false }]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        context: expect.objectContaining({
          reason: 'invalid-schema',
          correlationId: 'corr-bad-schema',
        }),
      }),
    );
  });

  it('requeues with nack(msg, false, true) and logs correlation fields on transient DB failure', async () => {
    const channel = new FakeConsumerChannel();
    const pool = makeFailingPool(new Error('connection terminated unexpectedly'));
    const { logger, entries } = createMemoryLogger();
    const messageId = randomUUID();
    const eventId = randomUUID();
    const msg = makeMessage(
      {
        messageId,
        type: 'EventCancelled',
        occurredAt: '2027-06-01T12:00:00Z',
        schemaVersion: 1,
        payload: { eventId },
      },
      { correlationId: 'corr-db-down' },
    );

    await processEventCancelledDelivery(channel as unknown as Channel, msg, pool, { logger });

    expect(channel.actions).toEqual([{ action: 'nack', msg, allUpTo: false, requeue: true }]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: 'error',
        msg: 'Failed to process EventCancelled; requeuing message',
        context: {
          messageId,
          eventId,
          correlationId: 'corr-db-down',
          error: 'connection terminated unexpectedly',
        },
      }),
    );
  });

  it('swallows channel close errors when acking or nacking and logs a warning', async () => {
    const channel = new FakeConsumerChannel();
    channel.nackThrows = true;
    const { pool } = makeUnusedPool();
    const { logger, entries } = createMemoryLogger();
    const msg = makeMessage('not-json');

    await expect(
      processEventCancelledDelivery(channel as unknown as Channel, msg, pool, { logger }),
    ).resolves.toBeUndefined();

    expect(entries).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        msg: 'Failed to nack EventCancelled message',
      }),
    );
  });
});

describe('places_messages_consumed_total', () => {
  function validMessage(): ConsumeMessage {
    return makeMessage({
      messageId: randomUUID(),
      type: 'EventCancelled',
      occurredAt: '2027-06-01T12:00:00Z',
      schemaVersion: 1,
      payload: { eventId: randomUUID() },
    });
  }

  it.each([
    [
      'cancelled',
      () => makeDeletePool([{ id: randomUUID(), event_id: randomUUID(), promoter_id: randomUUID(), venue_id: randomUUID() }]),
      validMessage,
    ],
    ['ignored', () => makeDeletePool([]), validMessage],
    ['requeued', () => makeFailingPool(new Error('connection terminated unexpectedly')), validMessage],
    ['rejected', () => makeUnusedPool().pool, () => makeMessage('{not-valid-json')],
  ])('counts one EventCancelled delivery with result="%s"', async (result, makePool, makeMsg) => {
    const before = await consumedCount(result);

    await processEventCancelledDelivery(new FakeConsumerChannel() as unknown as Channel, makeMsg(), makePool(), {
      logger: createMemoryLogger().logger,
    });

    expect(await consumedCount(result)).toBe(before + 1);
  });
});

describe('startEventCancelledConsumer', () => {
  it('sets prefetch(10), consumes g5.event-cancelled with manual ack, and cancels on stop()', async () => {
    const conn = new FakeConnection();
    const { logger } = createMemoryLogger();
    const manager = new RabbitMQManager({
      url: 'amqp://localhost:5672',
      connect: async () => conn as unknown as ChannelModel,
      logger,
    });
    const { pool } = makeUnusedPool();

    const consumer = await startEventCancelledConsumer(manager, pool, { logger });
    await manager.start();

    expect(conn.consumerChannel.prefetchCount).toBe(DEFAULT_EVENT_CANCELLED_PREFETCH);
    expect(conn.consumerChannel.consumeQueue).toBe(RABBITMQ_TOPOLOGY.queues.eventCancelled);
    expect(conn.consumerChannel.consumeOptions).toEqual({ noAck: false });

    await consumer.stop();
    expect(conn.consumerChannel.cancelledTags).toEqual(['ctag-event-cancelled-1']);

    await manager.close();
  });

  it('automatically re-subscribes after a RabbitMQ disconnect and reconnect', async () => {
    vi.useFakeTimers();
    const firstConn = new FakeConnection();
    const secondConn = new FakeConnection();
    secondConn.consumerChannel.consumerTag = 'ctag-event-cancelled-2';
    let attempts = 0;

    const { logger } = createMemoryLogger();
    const manager = new RabbitMQManager({
      url: 'amqp://localhost:5672',
      connect: async () => {
        attempts += 1;
        return (attempts === 1 ? firstConn : secondConn) as unknown as ChannelModel;
      },
      backoff: { baseDelayMs: 1_000, maxDelayMs: 30_000, jitterRatio: 0 },
      logger,
    });
    const { pool } = makeUnusedPool();

    const consumer = await startEventCancelledConsumer(manager, pool, { logger });
    await manager.start();
    expect(firstConn.consumerChannel.consumeQueue).toBe(RABBITMQ_TOPOLOGY.queues.eventCancelled);

    firstConn.emit('close');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(secondConn.consumerChannel.prefetchCount).toBe(DEFAULT_EVENT_CANCELLED_PREFETCH);
    expect(secondConn.consumerChannel.consumeQueue).toBe(RABBITMQ_TOPOLOGY.queues.eventCancelled);

    await consumer.stop();
    expect(secondConn.consumerChannel.cancelledTags).toEqual(['ctag-event-cancelled-2']);

    await manager.close();
  });

  it('waits for in-flight message processing to finish during stop() and handles broker cancel (null)', async () => {
    const conn = new FakeConnection();
    const { logger, entries } = createMemoryLogger();
    const manager = new RabbitMQManager({
      url: 'amqp://localhost:5672',
      connect: async () => conn as unknown as ChannelModel,
      logger,
    });

    let releaseQuery!: () => void;
    const queryDone = new Promise<void>((resolve) => {
      releaseQuery = resolve;
    });
    const fakeClient = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('DELETE FROM booking')) {
          await queryDone;
          return { rows: [] };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn().mockResolvedValue(fakeClient),
    } as unknown as pg.Pool;

    const consumer = await startEventCancelledConsumer(manager, pool, { logger });
    await manager.start();

    // Broker-initiated cancel delivers null.
    conn.consumerChannel.onMessage?.(null);
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        msg: 'EventCancelled consumer cancelled by broker',
      }),
    );

    const validMsg = makeMessage({
      messageId: randomUUID(),
      type: 'EventCancelled',
      occurredAt: '2027-06-01T12:00:00Z',
      schemaVersion: 1,
      payload: { eventId: randomUUID() },
    });
    conn.consumerChannel.onMessage?.(validMsg);

    let stopResolved = false;
    const stopPromise = consumer.stop().then(() => {
      stopResolved = true;
    });

    // Give microtasks a chance to run; stop() must still be waiting for the in-flight DB query.
    await Promise.resolve();
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    releaseQuery();
    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(conn.consumerChannel.actions).toEqual([{ action: 'ack', msg: validMsg }]);

    await manager.close();
  });
});
