import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  buildOutgoingEnvelope,
  buildPublishProperties,
  extractCorrelationId,
  parseEventCancelledMessage,
  prepareOutgoingMessage,
  serializeOutgoingEnvelope,
} from '../src/messaging/envelope.js';

const baseConfirmedPayload = () => ({
  bookingId: randomUUID(),
  eventId: randomUUID(),
  promoterId: randomUUID(),
  venueId: randomUUID(),
  venueManagerId: randomUUID(),
  firstDay: '2026-07-01',
  lastDay: '2026-07-03',
  amount: '1500.00',
});

const baseCancelledPayload = () => ({
  bookingId: randomUUID(),
  eventId: randomUUID(),
  promoterId: randomUUID(),
  venueId: randomUUID(),
  cancelledBy: 'venue-manager' as const,
});

describe('outgoing RabbitMQ envelopes', () => {
  it('builds and serializes BookingConfirmed without replacesBookingId when absent, undefined, or null', () => {
    const messageId = randomUUID();
    const occurredAt = new Date('2026-06-10T12:00:00.000Z');

    for (const extra of [{}, { replacesBookingId: undefined }, { replacesBookingId: null }]) {
      const envelope = buildOutgoingEnvelope({
        messageId,
        type: 'BookingConfirmed',
        occurredAt,
        payload: { ...baseConfirmedPayload(), ...extra },
      });

      expect(envelope.messageId).toBe(messageId);
      expect(envelope.type).toBe('BookingConfirmed');
      expect(envelope.occurredAt).toBe('2026-06-10T12:00:00.000Z');
      expect(envelope.schemaVersion).toBe(SCHEMA_VERSION);
      expect('replacesBookingId' in envelope.payload).toBe(false);

      const json = serializeOutgoingEnvelope(envelope).toString('utf8');
      expect(json).not.toContain('replacesBookingId');
    }
  });

  it('includes replacesBookingId on BookingConfirmed for a Rebooking', () => {
    const replacesBookingId = randomUUID();
    const envelope = buildOutgoingEnvelope({
      messageId: randomUUID(),
      type: 'BookingConfirmed',
      occurredAt: '2026-06-10T12:00:00Z',
      payload: { ...baseConfirmedPayload(), replacesBookingId },
    });

    expect(envelope.type).toBe('BookingConfirmed');
    if (envelope.type === 'BookingConfirmed') {
      expect(envelope.payload.replacesBookingId).toBe(replacesBookingId);
    }
  });

  it('builds and serializes BookingCancelled without reason when absent, undefined, or null', () => {
    const messageId = randomUUID();

    for (const extra of [{}, { reason: undefined }, { reason: null }]) {
      const envelope = buildOutgoingEnvelope({
        messageId,
        type: 'BookingCancelled',
        occurredAt: '2026-06-10T14:30:00.000Z',
        payload: { ...baseCancelledPayload(), ...extra },
      });

      expect(envelope.type).toBe('BookingCancelled');
      expect(envelope.schemaVersion).toBe(1);
      expect('reason' in envelope.payload).toBe(false);

      const json = serializeOutgoingEnvelope(envelope).toString('utf8');
      expect(json).not.toContain('reason');
    }
  });

  it('includes reason on BookingCancelled when provided and supports cancelledBy="events"', () => {
    const envelope = buildOutgoingEnvelope({
      messageId: randomUUID(),
      type: 'BookingCancelled',
      occurredAt: '2026-06-10T14:30:00.000Z',
      payload: {
        ...baseCancelledPayload(),
        cancelledBy: 'events',
        reason: 'Maintenance',
      },
    });

    expect(envelope.type).toBe('BookingCancelled');
    if (envelope.type === 'BookingCancelled') {
      expect(envelope.payload.cancelledBy).toBe('events');
      expect(envelope.payload.reason).toBe('Maintenance');
    }
  });

  it('rejects invalid outgoing amounts or invalid cancelledBy values', () => {
    expect(() =>
      buildOutgoingEnvelope({
        messageId: randomUUID(),
        type: 'BookingConfirmed',
        occurredAt: '2026-06-10T12:00:00Z',
        payload: { ...baseConfirmedPayload(), amount: '1500' },
      }),
    ).toThrow();

    expect(() =>
      buildOutgoingEnvelope({
        messageId: randomUUID(),
        type: 'BookingCancelled',
        occurredAt: '2026-06-10T12:00:00Z',
        payload: { ...baseCancelledPayload(), cancelledBy: 'promoter' },
      }),
    ).toThrow();
  });

  it('builds AMQP publish properties with optional x-correlation-id header', () => {
    const messageId = randomUUID();

    expect(buildPublishProperties({ messageId, type: 'BookingConfirmed' })).toEqual({
      persistent: true,
      contentType: 'application/json',
      messageId,
      type: 'BookingConfirmed',
    });

    expect(buildPublishProperties({ messageId, type: 'BookingCancelled', correlationId: null })).toEqual({
      persistent: true,
      contentType: 'application/json',
      messageId,
      type: 'BookingCancelled',
    });

    expect(buildPublishProperties({ messageId, type: 'BookingCancelled', correlationId: '   ' })).toEqual({
      persistent: true,
      contentType: 'application/json',
      messageId,
      type: 'BookingCancelled',
    });

    expect(
      buildPublishProperties({ messageId, type: 'BookingConfirmed', correlationId: 'corr-123' }),
    ).toEqual({
      persistent: true,
      contentType: 'application/json',
      messageId,
      type: 'BookingConfirmed',
      headers: { 'x-correlation-id': 'corr-123' },
    });

    expect(
      buildPublishProperties({ messageId, type: 'BookingConfirmed', correlationId: '  corr-456  ' }),
    ).toEqual({
      persistent: true,
      contentType: 'application/json',
      messageId,
      type: 'BookingConfirmed',
      headers: { 'x-correlation-id': 'corr-456' },
    });
  });

  it('prepares routingKey, Buffer content, and publish properties together', () => {
    const messageId = randomUUID();
    const prepared = prepareOutgoingMessage({
      messageId,
      type: 'BookingConfirmed',
      occurredAt: '2026-06-10T12:00:00Z',
      payload: baseConfirmedPayload(),
      correlationId: 'req-abc',
    });

    expect(prepared.routingKey).toBe('BookingConfirmed');
    expect(Buffer.isBuffer(prepared.content)).toBe(true);
    expect(JSON.parse(prepared.content.toString('utf8'))).toEqual(prepared.envelope);
    expect(prepared.properties).toEqual({
      persistent: true,
      contentType: 'application/json',
      messageId,
      type: 'BookingConfirmed',
      headers: { 'x-correlation-id': 'req-abc' },
    });
  });
});

describe('incoming EventCancelled validation', () => {
  it('accepts a valid EventCancelled envelope and strips unknown extra fields', () => {
    const messageId = randomUUID();
    const eventId = randomUUID();
    const raw = Buffer.from(
      JSON.stringify({
        messageId,
        type: 'EventCancelled',
        occurredAt: '2026-06-10T15:00:00Z',
        schemaVersion: 2,
        extraTopLevel: 'ignored',
        payload: {
          eventId,
          reason: 'Weather',
          reservationId: randomUUID(),
        },
      }),
      'utf8',
    );

    const result = parseEventCancelledMessage(raw);
    expect(result).toEqual({
      ok: true,
      envelope: {
        messageId,
        type: 'EventCancelled',
        occurredAt: '2026-06-10T15:00:00Z',
        schemaVersion: 2,
        payload: { eventId },
      },
    });
  });

  it('rejects malformed JSON', () => {
    const result = parseEventCancelledMessage('{not-json');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('invalid-json');
    }
  });

  it.each([
    [
      'wrong type',
      {
        messageId: randomUUID(),
        type: 'BookingCancelled',
        occurredAt: '2026-06-10T15:00:00Z',
        schemaVersion: 1,
        payload: { eventId: randomUUID() },
      },
    ],
    [
      'missing messageId',
      {
        type: 'EventCancelled',
        occurredAt: '2026-06-10T15:00:00Z',
        schemaVersion: 1,
        payload: { eventId: randomUUID() },
      },
    ],
    [
      'schemaVersion < 1',
      {
        messageId: randomUUID(),
        type: 'EventCancelled',
        occurredAt: '2026-06-10T15:00:00Z',
        schemaVersion: 0,
        payload: { eventId: randomUUID() },
      },
    ],
    [
      'invalid occurredAt',
      {
        messageId: randomUUID(),
        type: 'EventCancelled',
        occurredAt: 'not-a-timestamp',
        schemaVersion: 1,
        payload: { eventId: randomUUID() },
      },
    ],
    [
      'non-UUID payload.eventId',
      {
        messageId: randomUUID(),
        type: 'EventCancelled',
        occurredAt: '2026-06-10T15:00:00Z',
        schemaVersion: 1,
        payload: { eventId: 'not-a-uuid' },
      },
    ],
    [
      'missing payload.eventId',
      {
        messageId: randomUUID(),
        type: 'EventCancelled',
        occurredAt: '2026-06-10T15:00:00Z',
        schemaVersion: 1,
        payload: {},
      },
    ],
  ])('rejects invalid EventCancelled envelope (%s)', (_label, body) => {
    const result = parseEventCancelledMessage(JSON.stringify(body));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('invalid-schema');
    }
  });
});

describe('extractCorrelationId', () => {
  it('extracts correlation IDs from string or Buffer AMQP headers', () => {
    expect(extractCorrelationId({ 'x-correlation-id': 'corr-1' })).toBe('corr-1');
    expect(extractCorrelationId({ 'X-Correlation-Id': Buffer.from('corr-2', 'utf8') })).toBe('corr-2');
    expect(extractCorrelationId({ 'x-correlation-id': '  corr-3  ' })).toBe('corr-3');
    expect(extractCorrelationId({ 'x-correlation-id': '   ' })).toBeUndefined();
    expect(extractCorrelationId({ 'x-correlation-id': 123 })).toBeUndefined();
    expect(extractCorrelationId(undefined)).toBeUndefined();
  });
});
