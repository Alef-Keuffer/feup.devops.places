import type { Options } from 'amqplib';
import { z } from 'zod';

export const SCHEMA_VERSION = 1 as const;

const AMOUNT_PATTERN = /^(0|[1-9][0-9]*)\.[0-9]{2}$/;

export const BookingConfirmedPayloadSchema = z.object({
  bookingId: z.guid(),
  eventId: z.guid(),
  promoterId: z.guid(),
  venueId: z.guid(),
  venueManagerId: z.guid(),
  firstDay: z.iso.date(),
  lastDay: z.iso.date(),
  amount: z.string().regex(AMOUNT_PATTERN, 'Expected EUR amount with two decimal places'),
  replacesBookingId: z.guid().optional(),
});

export const BookingCancelledPayloadSchema = z.object({
  bookingId: z.guid(),
  eventId: z.guid(),
  promoterId: z.guid(),
  venueId: z.guid(),
  cancelledBy: z.enum(['events', 'venue-manager']),
  reason: z.string().optional(),
});

export const BookingConfirmedEnvelopeSchema = z.object({
  messageId: z.guid(),
  type: z.literal('BookingConfirmed'),
  occurredAt: z.iso.datetime({ offset: true }),
  schemaVersion: z.literal(SCHEMA_VERSION),
  payload: BookingConfirmedPayloadSchema,
});

export const BookingCancelledEnvelopeSchema = z.object({
  messageId: z.guid(),
  type: z.literal('BookingCancelled'),
  occurredAt: z.iso.datetime({ offset: true }),
  schemaVersion: z.literal(SCHEMA_VERSION),
  payload: BookingCancelledPayloadSchema,
});

export const OutgoingEnvelopeSchema = z.discriminatedUnion('type', [
  BookingConfirmedEnvelopeSchema,
  BookingCancelledEnvelopeSchema,
]);

export type BookingConfirmedEnvelope = z.output<typeof BookingConfirmedEnvelopeSchema>;
export type BookingCancelledEnvelope = z.output<typeof BookingCancelledEnvelopeSchema>;
export type OutgoingEnvelope = z.output<typeof OutgoingEnvelopeSchema>;
export type OutgoingMessageType = OutgoingEnvelope['type'];

/**
 * Incoming `EventCancelled` payload schema.
 * Unknown extra fields (e.g. `reason`, `reservationId` from Group 2) are accepted and stripped
 * per the Robustness principle (ADR-0009).
 */
export const EventCancelledPayloadSchema = z.object({
  eventId: z.guid(),
});

/**
 * Incoming `EventCancelled` envelope schema.
 * Accepts any `schemaVersion >= 1` and ignores unknown extra fields.
 */
export const EventCancelledEnvelopeSchema = z.object({
  messageId: z.guid(),
  type: z.literal('EventCancelled'),
  occurredAt: z.iso.datetime({ offset: true }),
  schemaVersion: z.number().int().min(1),
  payload: EventCancelledPayloadSchema,
});

export type EventCancelledEnvelope = z.output<typeof EventCancelledEnvelopeSchema>;

export interface OutgoingEnvelopeInput {
  messageId: string;
  type: OutgoingMessageType;
  occurredAt: Date | string;
  payload: Record<string, unknown>;
  correlationId?: string | null;
}

export interface PublishPropertiesParams {
  messageId: string;
  type: OutgoingMessageType;
  correlationId?: string | null;
}

export interface PreparedOutgoingMessage {
  routingKey: OutgoingMessageType;
  content: Buffer;
  properties: Options.Publish;
  envelope: OutgoingEnvelope;
}

export type EventCancelledParseResult =
  | { ok: true; envelope: EventCancelledEnvelope }
  | { ok: false; reason: 'invalid-json' | 'invalid-schema'; error: string };

function omitNullishOptionalField(
  payload: Record<string, unknown>,
  field: string,
): Record<string, unknown> {
  const value = payload[field];
  if (value !== undefined && value !== null) {
    return payload;
  }
  const { [field]: _, ...rest } = payload;
  return rest;
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean as T;
}

/**
 * Builds and validates an outgoing RabbitMQ envelope matching Groups 2 & 3 (`schemaVersion: 1`).
 * Never emits absent optional fields (`reason`, `replacesBookingId`) as `null` or `undefined`.
 */
export function buildOutgoingEnvelope(input: OutgoingEnvelopeInput): OutgoingEnvelope {
  const occurredAt = input.occurredAt instanceof Date ? input.occurredAt.toISOString() : input.occurredAt;
  const sanitizedPayload =
    input.type === 'BookingConfirmed'
      ? omitNullishOptionalField(input.payload, 'replacesBookingId')
      : omitNullishOptionalField(input.payload, 'reason');

  const parsed = OutgoingEnvelopeSchema.parse({
    messageId: input.messageId,
    type: input.type,
    occurredAt,
    schemaVersion: SCHEMA_VERSION,
    payload: sanitizedPayload,
  });

  if (parsed.type === 'BookingConfirmed') {
    return {
      ...parsed,
      payload: stripUndefined(parsed.payload),
    };
  }
  return {
    ...parsed,
    payload: stripUndefined(parsed.payload),
  };
}

/** Serializes a validated outgoing envelope to a UTF-8 JSON Buffer. */
export function serializeOutgoingEnvelope(envelope: OutgoingEnvelope): Buffer {
  return Buffer.from(JSON.stringify(envelope), 'utf8');
}

/** Builds AMQP publish properties with persistent delivery, JSON contentType, and optional correlation ID. */
export function buildPublishProperties(params: PublishPropertiesParams): Options.Publish {
  const trimmedCorrelationId = typeof params.correlationId === 'string' ? params.correlationId.trim() : '';
  const correlationId = trimmedCorrelationId.length > 0 ? trimmedCorrelationId : undefined;

  return {
    persistent: true,
    contentType: 'application/json',
    messageId: params.messageId,
    type: params.type,
    ...(correlationId !== undefined && {
      headers: {
        'x-correlation-id': correlationId,
      },
    }),
  };
}

/** Builds, validates, and serializes an outgoing message together with its AMQP publish properties. */
export function prepareOutgoingMessage(input: OutgoingEnvelopeInput): PreparedOutgoingMessage {
  const envelope = buildOutgoingEnvelope(input);
  const content = serializeOutgoingEnvelope(envelope);
  const properties = buildPublishProperties({
    messageId: envelope.messageId,
    type: envelope.type,
    ...(input.correlationId !== undefined && { correlationId: input.correlationId }),
  });

  return {
    routingKey: envelope.type,
    content,
    properties,
    envelope,
  };
}

/**
 * Parses and validates an incoming `EventCancelled` AMQP message body.
 * Returns a discriminated result so the consumer can NACK invalid messages straight to the DLQ.
 */
export function parseEventCancelledMessage(raw: Buffer | string): EventCancelledParseResult {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');

  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      reason: 'invalid-json',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const parsed = EventCancelledEnvelopeSchema.safeParse(decoded);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`);
    return {
      ok: false,
      reason: 'invalid-schema',
      error: details.join('; '),
    };
  }

  return { ok: true, envelope: parsed.data };
}

/** Extracts `x-correlation-id` from AMQP message headers (handling string or Buffer values). */
export function extractCorrelationId(headers?: Record<string, unknown>): string | undefined {
  if (!headers) return undefined;

  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'x-correlation-id');
  if (!entry) return undefined;

  const rawValue = entry[1];
  const value =
    typeof rawValue === 'string'
      ? rawValue
      : Buffer.isBuffer(rawValue)
        ? rawValue.toString('utf8')
        : undefined;

  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
