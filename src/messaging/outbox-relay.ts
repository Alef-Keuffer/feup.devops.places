import type { Options } from 'amqplib';
import type pg from 'pg';
import { prepareOutgoingMessage, type OutgoingMessageType } from './envelope.js';
import {
  DEFAULT_CONFIRM_TIMEOUT_MS,
  RABBITMQ_TOPOLOGY,
  type MessagingLogger,
} from './rabbitmq.js';

export const OUTBOX_RELAY_LOCK_NAME = 'places_outbox_relay';
export const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_OUTBOX_BATCH_SIZE = 50;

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

export interface OutboxRow {
  seq: string;
  message_id: string;
  type: string;
  payload: Record<string, unknown>;
  correlation_id: string | null;
  occurred_at: Date | string;
}

export interface OutboxPublisher {
  isConnected(): boolean;
  publishConfirmed(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options: Options.Publish,
    timeoutMs?: number,
  ): Promise<void>;
}

export interface OutboxRelayOptions {
  pool: pg.Pool;
  publisher: OutboxPublisher;
  pollIntervalMs?: number;
  batchSize?: number;
  confirmTimeoutMs?: number;
  lockName?: string;
  logger?: MessagingLogger;
  onPendingCount?: (count: number) => void;
  onLeadershipChange?: (isLeader: boolean) => void;
  runOnStart?: boolean;
}

export interface OutboxPollResult {
  isLeader: boolean;
  published: number;
  failed: boolean;
  pendingCount: number;
}

/**
 * Single-leader Transactional Outbox relay (ADR-0006, ADR-0012).
 *
 * Holds a dedicated PostgreSQL session advisory lock (`pg_try_advisory_lock(hashtext($1))`)
 * so only one replica publishes at a time, with automatic failover when the leader's TCP
 * session drops. Polls unsent rows ordered by `seq ASC`, publishes via RabbitMQ publisher
 * confirms, and marks `sent_at = NOW()` only after broker confirmation.
 */
export class OutboxRelay {
  private readonly pool: pg.Pool;
  private readonly publisher: OutboxPublisher;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly confirmTimeoutMs: number;
  private readonly lockName: string;
  private readonly logger: MessagingLogger;
  private readonly onPendingCount?: (count: number) => void;
  private readonly onLeadershipChange?: (isLeader: boolean) => void;
  private readonly runOnStart: boolean;

  private leaderClient: pg.PoolClient | null = null;
  private leader = false;
  private pendingCount = 0;
  private started = false;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<OutboxPollResult> | null = null;

  constructor(options: OutboxRelayOptions) {
    this.pool = options.pool;
    this.publisher = options.publisher;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_OUTBOX_POLL_INTERVAL_MS;
    this.batchSize = options.batchSize ?? DEFAULT_OUTBOX_BATCH_SIZE;
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
    this.lockName = options.lockName ?? OUTBOX_RELAY_LOCK_NAME;
    this.logger = options.logger ?? defaultLogger;
    this.onPendingCount = options.onPendingCount;
    this.onLeadershipChange = options.onLeadershipChange;
    this.runOnStart = options.runOnStart ?? true;
  }

  /** Starts the periodic outbox polling loop. */
  start(): void {
    if (this.stopped) {
      throw new Error('Cannot start a stopped OutboxRelay');
    }
    if (this.started) return;
    this.started = true;

    const triggerTick = () => {
      if (this.stopped || this.inFlight !== null) return;
      void this.pollOnce().catch((error) => {
        this.logger.warn('Outbox relay tick failed unexpectedly', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };

    if (this.runOnStart) {
      triggerTick();
    }

    this.timer = setInterval(triggerTick, this.pollIntervalMs);
    this.timer.unref?.();
  }

  /** Returns `true` while this relay instance holds the PostgreSQL leader advisory lock. */
  isLeader(): boolean {
    return this.leader && !this.stopped;
  }

  /** Returns the latest observed count of unsent outbox rows (`places_outbox_pending`). */
  getPendingCount(): number {
    return this.pendingCount;
  }

  /**
   * Executes one serialized poll cycle: attempts/maintains leader lock, updates `pendingCount`,
   * and (if leader and RabbitMQ is connected) publishes up to `batchSize` rows in `seq ASC` order.
   */
  pollOnce(): Promise<OutboxPollResult> {
    if (this.inFlight !== null) {
      return this.inFlight;
    }

    const task = this.runPollOnce().finally(() => {
      if (this.inFlight === task) {
        this.inFlight = null;
      }
    });
    this.inFlight = task;
    return task;
  }

  /** Stops polling, waits for any in-flight tick, and releases the PostgreSQL advisory lock. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }

    if (this.inFlight !== null) {
      await this.inFlight.catch(() => {});
    }

    await this.releaseLeaderLock(true);
  }

  private setLeader(next: boolean): void {
    if (this.leader === next) return;
    this.leader = next;
    if (this.onLeadershipChange) {
      try {
        this.onLeadershipChange(next);
      } catch (error) {
        this.logger.warn('Outbox relay leadership listener threw', {
          isLeader: next,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private setPendingCount(count: number): void {
    this.pendingCount = count;
    if (this.onPendingCount) {
      try {
        this.onPendingCount(count);
      } catch (error) {
        this.logger.warn('Outbox relay pending count listener threw', {
          pendingCount: count,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async ensureLeaderLock(): Promise<boolean> {
    if (this.stopped) return false;
    if (this.leaderClient !== null) return true;

    let client: pg.PoolClient | null = null;
    try {
      client = await this.pool.connect();
      const { rows } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS acquired',
        [this.lockName],
      );
      const acquired = rows[0]?.acquired === true;

      if (!acquired) {
        client.release();
        this.setLeader(false);
        return false;
      }

      if (this.stopped) {
        client.release(true);
        this.setLeader(false);
        return false;
      }

      const leaderSession = client;
      const handleSessionLoss = (reason: string, error?: Error) => {
        if (this.leaderClient !== leaderSession) return;
        this.leaderClient = null;
        this.setLeader(false);
        if (!this.stopped) {
          this.logger.warn('Outbox relay leader PostgreSQL session lost', {
            lockName: this.lockName,
            reason,
            ...(error !== undefined && { error: error.message }),
          });
        }
        try {
          leaderSession.release(true);
        } catch {
          // Already released or destroyed.
        }
      };

      leaderSession.on('error', (error: Error) => handleSessionLoss('error', error));
      leaderSession.on('end', () => handleSessionLoss('end'));

      this.leaderClient = leaderSession;
      this.setLeader(true);
      this.logger.info('Acquired outbox relay leader advisory lock', { lockName: this.lockName });
      return true;
    } catch (error) {
      if (client !== null) {
        try {
          client.release(true);
        } catch {
          // Ignore release failure on broken client.
        }
      }
      this.setLeader(false);
      this.logger.warn('Failed to acquire outbox relay advisory lock', {
        lockName: this.lockName,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async releaseLeaderLock(unlockFirst: boolean): Promise<void> {
    const client = this.leaderClient;
    this.leaderClient = null;
    this.setLeader(false);
    if (client === null) return;

    if (unlockFirst) {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [this.lockName]);
      } catch {
        // Closing the session below guarantees PostgreSQL releases the session advisory lock.
      }
    }

    try {
      client.release(true);
    } catch {
      // Already released or destroyed.
    }
  }

  private async queryPendingCount(queryable: Pick<pg.Pool, 'query'>): Promise<number> {
    const { rows } = await queryable.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM outbox WHERE sent_at IS NULL',
    );
    const count = rows[0]?.count ?? 0;
    this.setPendingCount(count);
    return count;
  }

  private async runPollOnce(): Promise<OutboxPollResult> {
    if (this.stopped) {
      return { isLeader: false, published: 0, failed: false, pendingCount: this.pendingCount };
    }

    const acquired = await this.ensureLeaderLock();
    const client = this.leaderClient;

    if (!acquired || client === null) {
      try {
        await this.queryPendingCount(this.pool);
      } catch (error) {
        this.logger.warn('Failed to query outbox pending count on standby replica', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return { isLeader: false, published: 0, failed: false, pendingCount: this.pendingCount };
    }

    let published = 0;
    let failed = false;

    try {
      const pendingBefore = await this.queryPendingCount(client);
      if (pendingBefore === 0 || !this.publisher.isConnected() || this.stopped) {
        return { isLeader: this.leader, published: 0, failed: false, pendingCount: pendingBefore };
      }

      const { rows } = await client.query<OutboxRow>(
        `SELECT seq, message_id, type, payload, correlation_id, occurred_at
         FROM outbox
         WHERE sent_at IS NULL
         ORDER BY seq ASC
         LIMIT $1`,
        [this.batchSize],
      );

      for (const row of rows) {
        if (this.stopped || !this.publisher.isConnected() || this.leaderClient !== client) {
          break;
        }

        try {
          const prepared = prepareOutgoingMessage({
            messageId: row.message_id,
            type: row.type as OutgoingMessageType,
            occurredAt: row.occurred_at,
            payload: row.payload,
            correlationId: row.correlation_id,
          });

          await this.publisher.publishConfirmed(
            RABBITMQ_TOPOLOGY.exchanges.places,
            prepared.routingKey,
            prepared.content,
            prepared.properties,
            this.confirmTimeoutMs,
          );
        } catch (error) {
          failed = true;
          this.logger.warn('Failed to publish outbox message; stopping batch for retry', {
            seq: row.seq,
            messageId: row.message_id,
            type: row.type,
            ...(row.correlation_id !== null && { correlationId: row.correlation_id }),
            error: error instanceof Error ? error.message : String(error),
          });
          break;
        }

        await client.query(
          `UPDATE outbox
           SET sent_at = NOW()
           WHERE seq = $1 AND sent_at IS NULL`,
          [row.seq],
        );

        published += 1;
        this.logger.info('Published outbox message', {
          seq: row.seq,
          messageId: row.message_id,
          type: row.type,
          ...(row.correlation_id !== null && { correlationId: row.correlation_id }),
        });
      }

      if (published > 0 && this.leaderClient === client && !this.stopped) {
        await this.queryPendingCount(client);
      }
    } catch (error) {
      failed = true;
      this.logger.warn('Outbox relay PostgreSQL query failed; releasing leader session', {
        lockName: this.lockName,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.releaseLeaderLock(false);
    }

    return {
      isLeader: this.leader,
      published,
      failed,
      pendingCount: this.pendingCount,
    };
  }
}

/** Convenience factory matching the repository's `create*` style. */
export function createOutboxRelay(options: OutboxRelayOptions): OutboxRelay {
  return new OutboxRelay(options);
}
