import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const valid = {
  DATABASE_URL: 'postgres://places:places@localhost:5432/places',
  JWKS_URI: 'https://auth.example.test/.well-known/jwks.json',
  JWT_ISSUER: 'https://auth.example.test',
};

describe('loadConfig', () => {
  it('applies defaults for ports, audience, and ratings refresh interval', () => {
    expect(loadConfig(valid)).toEqual({
      databaseUrl: valid.DATABASE_URL,
      publicPort: 3000,
      internalPort: 3001,
      jwt: { jwksUri: valid.JWKS_URI, issuer: valid.JWT_ISSUER, audience: 'dcn-event-platform' },
      ratingsRefreshIntervalMs: 300_000,
    });
  });

  it('reads ports, ratings refresh settings, and the optional public key from the environment', () => {
    const config = loadConfig({
      ...valid,
      PUBLIC_PORT: '8080',
      INTERNAL_PORT: '8081',
      JWT_AUDIENCE: 'other',
      JWT_PUBLIC_KEY_PEM: '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----',
      REVIEWS_URL: 'http://reviews.internal:8000',
      RATINGS_REFRESH_INTERVAL_MS: '60000',
      RABBITMQ_URL: 'amqp://places:secret@rabbitmq:5672',
      LOKI_URL: 'http://loki:3100',
    });
    expect(config.publicPort).toBe(8080);
    expect(config.internalPort).toBe(8081);
    expect(config.jwt.audience).toBe('other');
    expect(config.jwt.publicKeyPem).toContain('BEGIN PUBLIC KEY');
    expect(config.reviewsUrl).toBe('http://reviews.internal:8000');
    expect(config.ratingsRefreshIntervalMs).toBe(60_000);
    expect(config.rabbitmqUrl).toBe('amqp://places:secret@rabbitmq:5672');
    expect(config.lokiUrl).toBe('http://loki:3100');
  });

  it('accepts amqps URLs for RABBITMQ_URL', () => {
    const config = loadConfig({
      ...valid,
      RABBITMQ_URL: 'amqps://user:pass@broker.example.test:5671/vhost',
    });
    expect(config.rabbitmqUrl).toBe('amqps://user:pass@broker.example.test:5671/vhost');
  });

  it('accepts a public key in place of a JWKS URI', () => {
    const { JWKS_URI: _, ...withoutJwks } = valid;
    const config = loadConfig({ ...withoutJwks, JWT_PUBLIC_KEY_PEM: 'pem' });
    expect(config.jwt.jwksUri).toBeUndefined();
    expect(config.jwt.publicKeyPem).toBe('pem');
  });

  it('treats empty variables as unset', () => {
    const config = loadConfig({
      ...valid,
      PUBLIC_PORT: '',
      JWT_PUBLIC_KEY_PEM: '',
      REVIEWS_URL: '',
      RATINGS_REFRESH_INTERVAL_MS: '',
      RABBITMQ_URL: '',
      LOKI_URL: '',
    });
    expect(config.publicPort).toBe(3000);
    expect(config.jwt).not.toHaveProperty('publicKeyPem');
    expect(config).not.toHaveProperty('reviewsUrl');
    expect(config).not.toHaveProperty('rabbitmqUrl');
    expect(config).not.toHaveProperty('lokiUrl');
    expect(config.ratingsRefreshIntervalMs).toBe(300_000);
  });

  it('names every missing required variable', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL[\s\S]*JWT_ISSUER/);
  });

  it('requires a JWKS URI or a public key', () => {
    const { JWKS_URI: _, ...withoutJwks } = valid;
    expect(() => loadConfig(withoutJwks)).toThrow(/JWKS_URI or JWT_PUBLIC_KEY_PEM/);
  });

  it.each([
    ['PUBLIC_PORT', 'abc'],
    ['INTERNAL_PORT', '70000'],
    ['JWKS_URI', 'not a url'],
    ['REVIEWS_URL', 'not a url'],
    ['RABBITMQ_URL', 'not a url'],
    ['RABBITMQ_URL', 'http://localhost:5672'],
    ['RABBITMQ_URL', 'https://localhost:5672'],
    ['LOKI_URL', 'not a url'],
    ['RATINGS_REFRESH_INTERVAL_MS', '0'],
    ['RATINGS_REFRESH_INTERVAL_MS', '-5'],
    ['RATINGS_REFRESH_INTERVAL_MS', 'abc'],
    ['RATINGS_REFRESH_INTERVAL_MS', '12.5'],
  ])('rejects invalid %s', (name, value) => {
    expect(() => loadConfig({ ...valid, [name]: value })).toThrow(name);
  });
});
