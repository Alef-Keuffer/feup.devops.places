import amqplib, { type Channel, type ChannelModel, type ConfirmChannel, type Options } from 'amqplib';
import type { Logger } from 'pino';
import { logger as serviceLogger } from '../logger.js';

// G4's broker lets the g5-places user declare only `places` and `g5.`-prefixed names (ADR-0009, issue #115).
export const RABBITMQ_TOPOLOGY = {
  exchanges: {
    places: 'places',
    events: 'events',
    dlx: 'g5.dlx',
  },
  queues: {
    eventCancelled: 'g5.event-cancelled',
    eventCancelledDlq: 'g5.event-cancelled.dlq',
  },
  routingKeys: {
    bookingConfirmed: 'BookingConfirmed',
    bookingCancelled: 'BookingCancelled',
    eventCancelled: 'EventCancelled',
    eventCancelledDlq: 'g5.event-cancelled.dlq',
  },
} as const;

export const DEFAULT_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_BACKOFF_MAX_MS = 30_000;
export const DEFAULT_BACKOFF_JITTER_RATIO = 0.25;
export const DEFAULT_CONFIRM_TIMEOUT_MS = 5_000;

export type RabbitMQHealthStatus = 'up' | 'degraded';

export interface MessagingLogger {
  info(msg: string, context?: Record<string, unknown>): void;
  warn(msg: string, context?: Record<string, unknown>): void;
  error(msg: string, context?: Record<string, unknown>): void;
}

/** Adapts a Pino logger to the `MessagingLogger` interface used by messaging workers. */
export function createPinoMessagingLogger(pinoLogger: Pick<Logger, 'info' | 'warn' | 'error'> = serviceLogger): MessagingLogger {
  return {
    info(msg, context) {
      if (context) pinoLogger.info(context, msg);
      else pinoLogger.info(msg);
    },
    warn(msg, context) {
      if (context) pinoLogger.warn(context, msg);
      else pinoLogger.warn(msg);
    },
    error(msg, context) {
      if (context) pinoLogger.error(context, msg);
      else pinoLogger.error(msg);
    },
  };
}

const defaultLogger: MessagingLogger = createPinoMessagingLogger();

export interface BackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

export type ConsumerCleanup = () => Promise<void> | void;
export type ConsumerSetup = (channel: Channel) => Promise<ConsumerCleanup | void> | ConsumerCleanup | void;
export type ConnectionStateListener = (connected: boolean) => void;

export interface RabbitMQManagerOptions {
  url: string;
  connect?: (url: string) => Promise<ChannelModel>;
  logger?: MessagingLogger;
  backoff?: BackoffOptions;
  onStateChange?: ConnectionStateListener;
}

interface RegisteredConsumer {
  setup: ConsumerSetup;
  cleanup?: ConsumerCleanup;
}

/**
 * Strips credentials from an AMQP URL so passwords are never written to logs (I4).
 */
export function sanitizeAmqpUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return '<invalid-amqp-url>';
  }
}

/**
 * Computes an exponential-backoff reconnect delay (`1s -> 2s -> 4s -> ...`, capped at `30s`)
 * with jitter in `[(1 - jitterRatio) * capped, capped]`, strictly never exceeding `maxDelayMs`.
 */
export function computeReconnectDelayMs(attempt: number, options?: BackoffOptions): number {
  const baseDelayMs = options?.baseDelayMs ?? DEFAULT_BACKOFF_BASE_MS;
  const maxDelayMs = options?.maxDelayMs ?? DEFAULT_BACKOFF_MAX_MS;
  const jitterRatio = Math.min(1, Math.max(0, options?.jitterRatio ?? DEFAULT_BACKOFF_JITTER_RATIO));
  const random = options?.random ?? Math.random;

  const safeAttempt = Math.max(0, Math.floor(attempt));
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** safeAttempt);
  const sample = Math.min(1, Math.max(0, random()));
  const factor = 1 - jitterRatio + sample * jitterRatio;

  return Math.max(0, Math.round(exponential * factor));
}

/**
 * Idempotently declares Places' RabbitMQ exchanges, DLX, queues, and bindings (ADR-0009, I5).
 * G2 owns `events`, so Places only checks it passively; a missing `events` fails the connect and retries.
 */
export async function assertTopology(
  channel: Pick<Channel, 'assertExchange' | 'checkExchange' | 'assertQueue' | 'bindQueue'>,
): Promise<void> {
  const { exchanges, queues, routingKeys } = RABBITMQ_TOPOLOGY;

  await channel.assertExchange(exchanges.places, 'topic', { durable: true });
  await channel.checkExchange(exchanges.events);
  await channel.assertExchange(exchanges.dlx, 'direct', { durable: true });

  await channel.assertQueue(queues.eventCancelledDlq, { durable: true });
  await channel.bindQueue(queues.eventCancelledDlq, exchanges.dlx, routingKeys.eventCancelledDlq);

  await channel.assertQueue(queues.eventCancelled, {
    durable: true,
    deadLetterExchange: exchanges.dlx,
    deadLetterRoutingKey: routingKeys.eventCancelledDlq,
  });
  await channel.bindQueue(queues.eventCancelled, exchanges.events, routingKeys.eventCancelled);
}

/**
 * Resilient RabbitMQ connection manager with automatic topology assertion, publisher confirm
 * channel management, consumer re-subscription, and exponential-backoff reconnection (ADR-0009, ADR-0012).
 */
export class RabbitMQManager {
  private readonly url: string;
  private readonly safeUrl: string;
  private readonly connectFn: (url: string) => Promise<ChannelModel>;
  private readonly logger: MessagingLogger;
  private readonly backoffOptions: BackoffOptions;
  private readonly stateListeners = new Set<ConnectionStateListener>();
  private readonly consumers = new Set<RegisteredConsumer>();

  private connection: ChannelModel | null = null;
  private confirmChannel: ConfirmChannel | null = null;
  private consumerChannel: Channel | null = null;
  private connected = false;
  private started = false;
  private closed = false;
  private generation = 0;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectInFlight: Promise<void> | null = null;

  constructor(options: RabbitMQManagerOptions) {
    this.url = options.url;
    this.safeUrl = sanitizeAmqpUrl(options.url);
    this.connectFn = options.connect ?? ((url) => amqplib.connect(url));
    this.logger = options.logger ?? defaultLogger;
    this.backoffOptions = options.backoff ?? {};
    if (options.onStateChange) {
      this.stateListeners.add(options.onStateChange);
    }
  }

  /**
   * Starts the manager and attempts the initial broker connection.
   * Resolves even when RabbitMQ is initially unreachable so HTTP/outbox buffering stays available (R1);
   * background reconnection continues automatically with exponential backoff.
   */
  async start(): Promise<void> {
    if (this.closed) {
      throw new Error('Cannot start a closed RabbitMQManager');
    }
    if (this.started) {
      if (this.connectInFlight !== null) {
        await this.connectInFlight;
      }
      return;
    }
    this.started = true;
    await this.connectOnce();
  }

  /** Returns `true` when connected to RabbitMQ with topology asserted and channels ready. */
  isConnected(): boolean {
    return this.connected && !this.closed;
  }

  /** Returns `'up'` when connected and `'degraded'` otherwise, matching `/health/ready` (ADR-0012). */
  getHealthStatus(): RabbitMQHealthStatus {
    return this.isConnected() ? 'up' : 'degraded';
  }

  /** Subscribes to connection state transitions for Prometheus (`places_rabbitmq_connected`) or logging. */
  onConnectionStateChange(listener: ConnectionStateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  /** Returns the active ConfirmChannel when connected, or `null` during broker outages. */
  getConfirmChannel(): ConfirmChannel | null {
    return this.isConnected() ? this.confirmChannel : null;
  }

  /** Returns the active consumer Channel when connected, or `null` during broker outages. */
  getConsumerChannel(): Channel | null {
    return this.isConnected() ? this.consumerChannel : null;
  }

  /**
   * Publishes a message through the ConfirmChannel and waits for broker confirmation up to `timeoutMs`.
   * Throws when disconnected, nacked, or timed out so the outbox relay stops its batch cleanly (R1).
   */
  publishConfirmed(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options: Options.Publish,
    timeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
  ): Promise<void> {
    const channel = this.getConfirmChannel();
    if (channel === null) {
      return Promise.reject(new Error('RabbitMQ is not connected'));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`RabbitMQ publish confirm timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      try {
        channel.publish(exchange, routingKey, content, options, (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          } else {
            resolve();
          }
        });
      } catch (error) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }

  /**
   * Registers a consumer setup callback that runs immediately if already connected and automatically
   * re-runs after every reconnect. Returns an unregister function that cancels the active consumer.
   */
  async registerConsumer(setup: ConsumerSetup): Promise<() => Promise<void>> {
    const entry: RegisteredConsumer = { setup };
    this.consumers.add(entry);

    if (this.isConnected() && this.consumerChannel !== null) {
      const gen = this.generation;
      let cleanup: ConsumerCleanup | void;
      try {
        cleanup = await setup(this.consumerChannel);
      } catch (error) {
        this.consumers.delete(entry);
        throw error;
      }

      if (this.closed || gen !== this.generation) {
        if (typeof cleanup === 'function') {
          try {
            await cleanup();
          } catch (error) {
            this.logger.warn('Failed to cancel stale RabbitMQ consumer', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      } else if (typeof cleanup === 'function') {
        entry.cleanup = cleanup;
      }
    }

    return async () => {
      this.consumers.delete(entry);
      const cleanup = entry.cleanup;
      entry.cleanup = undefined;
      if (cleanup) {
        try {
          await cleanup();
        } catch (error) {
          this.logger.warn('Failed to cancel RabbitMQ consumer during unregister', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    };
  }

  /** Gracefully cancels consumers, stops reconnection timers, and closes channels and connection. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1;
    this.clearReconnectTimer();
    this.setConnected(false);

    if (this.connectInFlight !== null) {
      await this.connectInFlight.catch(() => {});
    }

    for (const entry of this.consumers) {
      const cleanup = entry.cleanup;
      entry.cleanup = undefined;
      if (cleanup) {
        try {
          await cleanup();
        } catch (error) {
          this.logger.warn('Failed to cancel RabbitMQ consumer during shutdown', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    const confirmChannel = this.confirmChannel;
    const consumerChannel = this.consumerChannel;
    const connection = this.connection;
    this.confirmChannel = null;
    this.consumerChannel = null;
    this.connection = null;

    await this.safeClose(confirmChannel);
    await this.safeClose(consumerChannel);
    await this.safeClose(connection);
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return;
    this.connected = next;
    for (const listener of this.stateListeners) {
      try {
        listener(next);
      } catch (error) {
        this.logger.warn('RabbitMQ connection state listener threw', {
          connected: next,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async safeClose(resource: { close(): Promise<void> } | null): Promise<void> {
    if (resource === null) return;
    try {
      await resource.close();
    } catch {
      // Already closed or broker unreachable during teardown.
    }
  }

  private connectOnce(): Promise<void> {
    if (this.connectInFlight !== null) {
      return this.connectInFlight;
    }

    const task = this.performConnect().finally(() => {
      if (this.connectInFlight === task) {
        this.connectInFlight = null;
      }
    });
    this.connectInFlight = task;
    return task;
  }

  private async performConnect(): Promise<void> {
    if (this.closed) return;

    const gen = ++this.generation;
    let connection: ChannelModel | null = null;
    let confirmChannel: ConfirmChannel | null = null;
    let consumerChannel: Channel | null = null;

    try {
      connection = await this.connectFn(this.url);
      if (this.closed || gen !== this.generation) {
        await this.safeClose(connection);
        return;
      }

      // Attach listeners early so errors during channel creation never become uncaught exceptions.
      connection.on('error', (error: Error) => {
        if (gen !== this.generation || this.closed) return;
        this.logger.warn('RabbitMQ connection error', {
          broker: this.safeUrl,
          error: error.message,
        });
      });

      connection.on('close', () => {
        if (gen !== this.generation || this.closed) return;
        this.handleDisconnect('connection closed');
      });

      confirmChannel = await connection.createConfirmChannel();
      if (this.closed || gen !== this.generation) {
        await this.safeClose(confirmChannel);
        await this.safeClose(connection);
        return;
      }

      confirmChannel.on('error', (error: Error) => {
        if (gen !== this.generation || this.closed) return;
        this.logger.warn('RabbitMQ confirm channel error', {
          broker: this.safeUrl,
          error: error.message,
        });
      });

      confirmChannel.on('close', () => {
        if (gen !== this.generation || this.closed) return;
        this.handleDisconnect('confirm channel closed');
      });

      await assertTopology(confirmChannel);
      if (this.closed || gen !== this.generation) {
        await this.safeClose(confirmChannel);
        await this.safeClose(connection);
        return;
      }

      consumerChannel = await connection.createChannel();
      if (this.closed || gen !== this.generation) {
        await this.safeClose(consumerChannel);
        await this.safeClose(confirmChannel);
        await this.safeClose(connection);
        return;
      }

      consumerChannel.on('error', (error: Error) => {
        if (gen !== this.generation || this.closed) return;
        this.logger.warn('RabbitMQ consumer channel error', {
          broker: this.safeUrl,
          error: error.message,
        });
      });

      consumerChannel.on('close', () => {
        if (gen !== this.generation || this.closed) return;
        this.handleDisconnect('consumer channel closed');
      });

      for (const entry of this.consumers) {
        entry.cleanup = undefined;
        const cleanup = await entry.setup(consumerChannel);
        if (this.closed || gen !== this.generation) {
          await this.safeClose(consumerChannel);
          await this.safeClose(confirmChannel);
          await this.safeClose(connection);
          return;
        }
        if (typeof cleanup === 'function') {
          entry.cleanup = cleanup;
        }
      }

      this.connection = connection;
      this.confirmChannel = confirmChannel;
      this.consumerChannel = consumerChannel;
      this.reconnectAttempt = 0;
      this.setConnected(true);
      this.logger.info('Connected to RabbitMQ and asserted topology', { broker: this.safeUrl });
    } catch (error) {
      await this.safeClose(consumerChannel);
      await this.safeClose(confirmChannel);
      await this.safeClose(connection);

      if (this.closed || gen !== this.generation) {
        return;
      }

      this.connection = null;
      this.confirmChannel = null;
      this.consumerChannel = null;
      this.setConnected(false);

      this.logger.warn('Failed to connect to RabbitMQ; scheduling reconnect', {
        broker: this.safeUrl,
        attempt: this.reconnectAttempt,
        error: error instanceof Error ? error.message : String(error),
      });
      this.scheduleReconnect();
    }
  }

  private handleDisconnect(reason: string): void {
    if (this.closed) return;
    this.generation += 1;

    const oldConfirm = this.confirmChannel;
    const oldConsumer = this.consumerChannel;
    const oldConnection = this.connection;
    this.confirmChannel = null;
    this.consumerChannel = null;
    this.connection = null;

    for (const entry of this.consumers) {
      entry.cleanup = undefined;
    }

    this.setConnected(false);
    this.logger.warn('RabbitMQ disconnected; scheduling reconnect', {
      broker: this.safeUrl,
      reason,
    });

    void this.safeClose(oldConfirm);
    void this.safeClose(oldConsumer);
    void this.safeClose(oldConnection);

    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null) return;

    const delayMs = computeReconnectDelayMs(this.reconnectAttempt, this.backoffOptions);
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      if (this.connectInFlight !== null) {
        void this.connectInFlight.finally(() => {
          if (!this.closed && !this.connected && this.reconnectTimer === null) {
            void this.connectOnce();
          }
        });
        return;
      }
      void this.connectOnce();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }
}

/** Convenience factory matching the repository's `create*` style. */
export function createRabbitMQManager(options: RabbitMQManagerOptions): RabbitMQManager {
  return new RabbitMQManager(options);
}
