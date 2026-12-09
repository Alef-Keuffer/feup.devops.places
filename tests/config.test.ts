import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const valid = {
  DATABASE_URL: 'postgres://places:places@localhost:5432/places',
  JWKS_URI: 'https://auth.example.test/.well-known/jwks.json',
  JWT_ISSUER: 'https://auth.example.test',
};

describe('loadConfig', () => {
  it('applies defaults for ports and audience', () => {
    expect(loadConfig(valid)).toEqual({
      databaseUrl: valid.DATABASE_URL,
      publicPort: 3000,
      internalPort: 3001,
      jwt: { jwksUri: valid.JWKS_URI, issuer: valid.JWT_ISSUER, audience: 'dcn-event-platform' },
    });
  });

  it('reads ports and the optional public key from the environment', () => {
    const config = loadConfig({
      ...valid,
      PUBLIC_PORT: '8080',
      INTERNAL_PORT: '8081',
      JWT_AUDIENCE: 'other',
      JWT_PUBLIC_KEY_PEM: '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----',
    });
    expect(config.publicPort).toBe(8080);
    expect(config.internalPort).toBe(8081);
    expect(config.jwt.audience).toBe('other');
    expect(config.jwt.publicKeyPem).toContain('BEGIN PUBLIC KEY');
  });

  it('accepts a public key in place of a JWKS URI', () => {
    const { JWKS_URI: _, ...withoutJwks } = valid;
    const config = loadConfig({ ...withoutJwks, JWT_PUBLIC_KEY_PEM: 'pem' });
    expect(config.jwt.jwksUri).toBeUndefined();
    expect(config.jwt.publicKeyPem).toBe('pem');
  });

  it('treats empty variables as unset', () => {
    const config = loadConfig({ ...valid, PUBLIC_PORT: '', JWT_PUBLIC_KEY_PEM: '' });
    expect(config.publicPort).toBe(3000);
    expect(config.jwt).not.toHaveProperty('publicKeyPem');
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
  ])('rejects invalid %s', (name, value) => {
    expect(() => loadConfig({ ...valid, [name]: value })).toThrow(name);
  });
});
