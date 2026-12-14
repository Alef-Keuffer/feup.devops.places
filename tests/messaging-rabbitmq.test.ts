import { EventEmitter } from 'node:events';
import type { Channel, ChannelModel, ConfirmChannel, Options, Replies } from 'amqplib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RABBITMQ_TOPOLOGY,
  RabbitMQManager,
  assertTopology,
  computeReconnectDelayMs,
  createRabbitMQManager,
  sanitizeAmqpUrl,
  type MessagingLogger,
} from '../src/messaging/rabbitmq.js';

interface RecordedCall {
  op: 'assertExchange' | 'checkExchange' | 'assertQueue' | 'bindQueue';
  args: unknown[];
}

class FakeChannel extends EventEmitter {
  readonly calls: RecordedCall[] = [];
  closed = false;

  async assertExchange(exchange: string, type: string, options?: Options.AssertExchange) {
    this.calls.push({ op: 'assertExchange', args: [exchange, type, options] });
    return { exchange };
  }

  async checkExchange(exchange: string) {
    this.calls.push({ op: 'checkExchange', args: [exchange] });
    return {};
  }

  async assertQueue(queue?: string, options?: Options.AssertQueue) {
    this.calls.push({ op: 'assertQueue', args: [queue, options] });
    return { queue: queue ?? '', messageCount: 0, consumerCount: 0 };
  }

  async bindQueue(queue: string, source: string, pattern: string) {
    this.calls.push({ op: 'bindQueue', args: [queue, source, pattern] });
    return {};
  }

  async close() {
    this.closed = true;
  }
}

class FakeConfirmChannel extends FakeChannel {
  publishHandler: (
    exchange: string,
    routingKey: string,
    content: Buffer,
    options?: Options.Publish,
    callback?: (err: unknown, ok: Replies.Empty) => void,
  ) => boolean = (_exchange, _routingKey, _content, _options, callback) => {
    callback?.(null, {});
    return true;
  };

  publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options?: Options.Publish,
    callback?: (err: unknown, ok: Replies.Empty) => void,
  ): boolean {
    return this.publishHandler(exchange, routingKey, content, options, callback);
  }
}

class FakeConnection extends EventEmitter {
  confirmChannel = new FakeConfirmChannel();
  consumerChannel = new FakeChannel();
  closed = false;

  async createConfirmChannel(): Promise<ConfirmChannel> {
    return this.confirmChannel as unknown as ConfirmChannel;
  }

  async createChannel(): Promise<Channel> {
    return this.consumerChannel as unknown as Channel;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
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

afterEach(() => {
  vi.useRealTimers();
});

describe('sanitizeAmqpUrl', () => {
  it('strips username and password from AMQP URLs', () => {
    expect(sanitizeAmqpUrl('amqp://places:supersecret@rabbitmq:5672/vhost')).toBe('amqp://rabbitmq:5672/vhost');
    expect(sanitizeAmqpUrl('amqps://admin:pw@broker.example.test:5671')).toBe('amqps://broker.example.test:5671');
    expect(sanitizeAmqpUrl('not a url')).toBe('<invalid-amqp-url>');
  });
});

describe('computeReconnectDelayMs', () => {
  it('grows exponentially from 1s and caps strictly at 30s', () => {
    const maxSeries = [0, 1, 2, 3, 4, 5, 6, 12].map((attempt) =>
      computeReconnectDelayMs(attempt, { random: () => 1 }),
    );
    expect(maxSeries).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);

    const minSeries = [0, 1, 2, 3, 4, 5, 6, 12].map((attempt) =>
      computeReconnectDelayMs(attempt, { random: () => 0 }),
    );
    expect(minSeries).toEqual([750, 1_500, 3_000, 6_000, 12_000, 22_500, 22_500, 22_500]);
  });

  it('applies jitter within bounds and never exceeds maxDelayMs', () => {
    for (let attempt = 0; attempt <= 10; attempt++) {
      const cap = Math.min(30_000, 1_000 * 2 ** attempt);
      for (let i = 0; i < 20; i++) {
        const delay = computeReconnectDelayMs(attempt);
        expect(delay).toBeGreaterThanOrEqual(Math.round(cap * 0.75));
        expect(delay).toBeLessThanOrEqual(cap);
        expect(delay).toBeLessThanOrEqual(30_000);
      }
    }
  });
});

describe('assertTopology', () => {
  it('uses only names the g5-places user on G4\'s broker may declare (issue #115)', () => {
    expect(RABBITMQ_TOPOLOGY.exchanges).toEqual({ places: 'places', events: 'events', dlx: 'g5.dlx' });
    expect(RABBITMQ_TOPOLOGY.queues).toEqual({
      eventCancelled: 'g5.event-cancelled',
      eventCancelledDlq: 'g5.event-cancelled.dlq',
    });
    expect(RABBITMQ_TOPOLOGY.routingKeys.eventCancelledDlq).toBe('g5.event-cancelled.dlq');
  });

  it('idempotently asserts its own exchanges, DLX, DLQ, and EventCancelled queue binding, and only checks G2\'s events exchange', async () => {
    const channel = new FakeChannel();
    await assertTopology(channel as unknown as Channel);

    expect(channel.calls).toEqual([
      { op: 'assertExchange', args: [RABBITMQ_TOPOLOGY.exchanges.places, 'topic', { durable: true }] },
      { op: 'checkExchange', args: [RABBITMQ_TOPOLOGY.exchanges.events] },
      { op: 'assertExchange', args: [RABBITMQ_TOPOLOGY.exchanges.dlx, 'direct', { durable: true }] },
      { op: 'assertQueue', args: [RABBITMQ_TOPOLOGY.queues.eventCancelledDlq, { durable: true }] },
      {
        op: 'bindQueue',
        args: [
          RABBITMQ_TOPOLOGY.queues.eventCancelledDlq,
          RABBITMQ_TOPOLOGY.exchanges.dlx,
          RABBITMQ_TOPOLOGY.routingKeys.eventCancelledDlq,
        ],
      },
      {
        op: 'assertQueue',
        args: [
          RABBITMQ_TOPOLOGY.queues.eventCancelled,
          {
            durable: true,
            deadLetterExchange: RABBITMQ_TOPOLOGY.exchanges.dlx,
            deadLetterRoutingKey: RABBITMQ_TOPOLOGY.routingKeys.eventCancelledDlq,
          },
        ],
      },
      {
        op: 'bindQueue',
        args: [
          RABBITMQ_TOPOLOGY.queues.eventCancelled,
          RABBITMQ_TOPOLOGY.exchanges.events,
          RABBITMQ_TOPOLOGY.routingKeys.eventCancelled,
        ],
      },
    ]);
  });
});

describe('RabbitMQManager', () => {
  it('connects, asserts topology, transitions isConnected(), and exposes channels', async () => {
    const conn = new FakeConnection();
    const states: boolean[] = [];
    const { logger, entries } = createMemoryLogger();

    const manager = createRabbitMQManager({
      url: 'amqp://places:topsecret@localhost:5672',
      connect: async () => conn as unknown as ChannelModel,
      logger,
      onStateChange: (connected) => states.push(connected),
    });

    expect(manager.isConnected()).toBe(false);
    expect(manager.getHealthStatus()).toBe('degraded');
    expect(manager.getConfirmChannel()).toBeNull();
    expect(manager.getConsumerChannel()).toBeNull();

    await manager.start();

    expect(manager.isConnected()).toBe(true);
    expect(manager.getHealthStatus()).toBe('up');
    expect(manager.getConfirmChannel()).toBe(conn.confirmChannel);
    expect(manager.getConsumerChannel()).toBe(conn.consumerChannel);
    expect(states).toEqual([true]);
    expect(conn.confirmChannel.calls).toHaveLength(7);
    expect(JSON.stringify(entries)).not.toContain('topsecret');

    await manager.close();
    expect(manager.isConnected()).toBe(false);
    expect(manager.getHealthStatus()).toBe('degraded');
    expect(states).toEqual([true, false]);
    expect(conn.confirmChannel.closed).toBe(true);
    expect(conn.consumerChannel.closed).toBe(true);
    expect(conn.closed).toBe(true);
  });

  it('starts degraded when RabbitMQ is unreachable and reconnects with exponential backoff', async () => {
    vi.useFakeTimers();

    const connections: FakeConnection[] = [];
    let attempts = 0;
    const states: boolean[] = [];
    const { logger } = createMemoryLogger();

    const manager = new RabbitMQManager({
      url: 'amqp://localhost:5672',
      logger,
      backoff: { random: () => 1 },
      onStateChange: (connected) => states.push(connected),
      connect: async () => {
        attempts += 1;
        if (attempts <= 3) {
          throw new Error(`ECONNREFUSED attempt ${attempts}`);
        }
        const conn = new FakeConnection();
        connections.push(conn);
        return conn as unknown as ChannelModel;
      },
    });

    await manager.start();
    expect(attempts).toBe(1);
    expect(manager.isConnected()).toBe(false);
    expect(manager.getHealthStatus()).toBe('degraded');
    expect(states).toEqual([]);

    // Attempt 2 fires after 1000ms
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
    expect(manager.isConnected()).toBe(false);

    // Attempt 3 fires after 2000ms
    await vi.advanceTimersByTimeAsync(1_999);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(3);
    expect(manager.isConnected()).toBe(false);

    // Attempt 4 fires after 4000ms and succeeds
    await vi.advanceTimersByTimeAsync(3_999);
    expect(attempts).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(4);
    expect(manager.isConnected()).toBe(true);
    expect(manager.getHealthStatus()).toBe('up');
    expect(states).toEqual([true]);

    // Disconnect resets backoff back to 1000ms
    connections[0]?.emit('error', new Error('broker shutdown'));
    connections[0]?.emit('close');
    expect(manager.isConnected()).toBe(false);
    expect(states).toEqual([true, false]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts).toBe(5);
    expect(manager.isConnected()).toBe(true);
    expect(states).toEqual([true, false, true]);

    await manager.close();
  });

  it('reconnects when a channel unexpectedly closes and re-attaches registered consumers', async () => {
    vi.useFakeTimers();

    const connections: FakeConnection[] = [];
    const attachedChannels: Channel[] = [];
    let cleanupCalls = 0;
    const { logger } = createMemoryLogger();

    const manager = new RabbitMQManager({
      url: 'amqp://localhost:5672',
      logger,
      backoff: { random: () => 1 },
      connect: async () => {
        const conn = new FakeConnection();
        connections.push(conn);
        return conn as unknown as ChannelModel;
      },
    });

    const unregister = await manager.registerConsumer((channel) => {
      attachedChannels.push(channel);
      return () => {
        cleanupCalls += 1;
      };
    });

    await manager.start();
    expect(attachedChannels).toHaveLength(1);
    expect(attachedChannels[0]).toBe(connections[0]?.consumerChannel);

    // Simulate unexpected confirm channel closure
    connections[0]?.confirmChannel.emit('close');
    expect(manager.isConnected()).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(manager.isConnected()).toBe(true);
    expect(attachedChannels).toHaveLength(2);
    expect(attachedChannels[1]).toBe(connections[1]?.consumerChannel);

    // Unregister runs cleanup immediately
    await unregister();
    expect(cleanupCalls).toBe(1);

    await manager.close();
  });

  it('supports publishConfirmed success, nack error, timeout, and disconnected rejection', async () => {
    vi.useFakeTimers();

    const conn = new FakeConnection();
    const { logger } = createMemoryLogger();
    const manager = new RabbitMQManager({
      url: 'amqp://localhost:5672',
      logger,
      connect: async () => conn as unknown as ChannelModel,
    });

    const payload = Buffer.from('{}');
    const props: Options.Publish = { persistent: true, contentType: 'application/json' };

    await expect(manager.publishConfirmed('places', 'BookingConfirmed', payload, props)).rejects.toThrow(
      /not connected/i,
    );

    await manager.start();

    // Success
    await expect(manager.publishConfirmed('places', 'BookingConfirmed', payload, props)).resolves.toBeUndefined();

    // Broker nack
    conn.confirmChannel.publishHandler = (_ex, _rk, _buf, _opts, cb) => {
      cb?.(new Error('message nacked'), {});
      return true;
    };
    await expect(manager.publishConfirmed('places', 'BookingConfirmed', payload, props)).rejects.toThrow(
      'message nacked',
    );

    // Confirm timeout
    conn.confirmChannel.publishHandler = () => true;
    const pending = manager.publishConfirmed('places', 'BookingConfirmed', payload, props, 5_000);
    const assertion = expect(pending).rejects.toThrow(/timed out after 5000ms/);
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;

    await manager.close();
  });

  it('cancels pending reconnect timers and consumer cleanups on close()', async () => {
    vi.useFakeTimers();

    let attempts = 0;
    const { logger } = createMemoryLogger();

    const manager = new RabbitMQManager({
      url: 'amqp://localhost:5672',
      logger,
      backoff: { random: () => 1 },
      connect: async () => {
        attempts += 1;
        throw new Error('broker down');
      },
    });

    await manager.start();
    expect(attempts).toBe(1);

    await manager.close();
    await manager.close(); // idempotent

    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempts).toBe(1);
    await expect(manager.start()).rejects.toThrow(/closed/i);
  });

  it('recovers when a disconnect occurs mid-performConnect() and the reconnect timer fires before cleanup settles', async () => {
    vi.useFakeTimers();

    let releaseConfirmChannel!: () => void;
    const confirmChannelReady = new Promise<void>((resolve) => {
      releaseConfirmChannel = resolve;
    });

    const firstConn = new FakeConnection();
    firstConn.createConfirmChannel = async () => {
      await confirmChannelReady;
      return firstConn.confirmChannel as unknown as ConfirmChannel;
    };
    const secondConn = new FakeConnection();

    let attempts = 0;
    const { logger } = createMemoryLogger();
    const manager = new RabbitMQManager({
      url: 'amqp://localhost:5672',
      logger,
      backoff: { random: () => 1 },
      connect: async () => {
        attempts += 1;
        return (attempts === 1 ? firstConn : secondConn) as unknown as ChannelModel;
      },
    });

    const startPromise = manager.start();
    // Let connectFn resolve and attach listeners, then pause inside createConfirmChannel()
    await Promise.resolve();
    await Promise.resolve();
    expect(attempts).toBe(1);

    // Trigger disconnect while attempt 1 is still mid-performConnect()
    firstConn.emit('close');
    expect(manager.isConnected()).toBe(false);

    // Fire the scheduled reconnect timer while attempt 1's connectInFlight is still pending
    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempts).toBe(1);

    // Now let attempt 1 finish cleanup; the queued .finally() must trigger attempt 2
    releaseConfirmChannel();
    await startPromise;
    await vi.waitFor(() => {
      expect(attempts).toBe(2);
      expect(manager.isConnected()).toBe(true);
    });
    expect(firstConn.closed).toBe(true);
    expect(manager.getConfirmChannel()).toBe(secondConn.confirmChannel);

    await manager.close();
  });

  it('handles registerConsumer() failures and stale completions when already connected', async () => {
    vi.useFakeTimers();

    const connections: FakeConnection[] = [];
    const { logger } = createMemoryLogger();
    const manager = new RabbitMQManager({
      url: 'amqp://localhost:5672',
      logger,
      backoff: { random: () => 1 },
      connect: async () => {
        const conn = new FakeConnection();
        connections.push(conn);
        return conn as unknown as ChannelModel;
      },
    });

    await manager.start();

    // If setup throws while connected, the consumer is removed and not retried on reconnect
    let failingSetupCalls = 0;
    await expect(
      manager.registerConsumer(async () => {
        failingSetupCalls += 1;
        throw new Error('consume failed');
      }),
    ).rejects.toThrow('consume failed');
    expect(failingSetupCalls).toBe(1);

    // If a disconnect happens while setup is in flight, the stale cleanup runs immediately
    let releaseSetup!: () => void;
    const setupGate = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });
    let staleCleanupCalls = 0;
    let totalSetupCalls = 0;
    const registerPromise = manager.registerConsumer(async () => {
      totalSetupCalls += 1;
      if (totalSetupCalls === 1) {
        await setupGate;
        return () => {
          staleCleanupCalls += 1;
        };
      }
      return () => {};
    });

    // Disconnect bumps generation before the first setup resolves
    connections[0]?.emit('close');
    releaseSetup();
    const unregister = await registerPromise;
    expect(staleCleanupCalls).toBe(1);

    // Reconnect re-attaches the surviving consumer but never the failed one
    await vi.advanceTimersByTimeAsync(1_000);
    expect(manager.isConnected()).toBe(true);
    expect(failingSetupCalls).toBe(1);
    expect(totalSetupCalls).toBe(2);

    await unregister();
    await manager.close();
  });
});
