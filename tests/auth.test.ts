import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, exportSPKI, generateKeyPair, SignJWT, type JWK } from 'jose';
import type { Request } from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { authenticate, ForbiddenError, requireRole, requireService, requireUser, UnauthorizedError } from '../src/auth/index.js';

const issuer = 'https://auth.example.test';
const audience = 'dcn-event-platform';
const userId = '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d';

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
let keys: KeyPair;
let publicKeyPem: string;

beforeAll(async () => {
  keys = await generateKeyPair('RS256');
  publicKeyPem = await exportSPKI(keys.publicKey);
});

function sign(claims: Record<string, unknown> = {}, key = keys.privateKey, kid = 'k1') {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: userId, iss: issuer, aud: audience, iat: now, exp: now + 3600, roles: 'client', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid })
    .sign(key);
}

function request(headers: Record<string, string> = {}) {
  return { headers } as Request;
}

async function run(middleware: ReturnType<typeof authenticate>, req: Request) {
  await middleware(req, {} as never, () => {});
  return req;
}

const bearer = async (claims?: Record<string, unknown>) => ({ authorization: `Bearer ${await sign(claims)}` });

describe('authenticate with JWT_PUBLIC_KEY_PEM', () => {
  const pem = () => authenticate({ issuer, audience, publicKeyPem });

  it('reads the user id from sub and roles from a comma-separated string', async () => {
    const req = await run(pem(), request(await bearer({ roles: 'client,venue-manager' })));
    expect(req.user).toEqual({ id: userId, roles: ['client', 'venue-manager'] });
  });

  it('reads roles from an array', async () => {
    const req = await run(pem(), request(await bearer({ roles: ['promoter', 'venue-manager'] })));
    expect(req.user?.roles).toEqual(['promoter', 'venue-manager']);
  });

  it('ignores X-User-Id and X-User-Roles headers', async () => {
    const headers = {
      ...(await bearer({ roles: 'client' })),
      'x-user-id': '00000000-0000-4000-8000-000000000000',
      'x-user-roles': 'venue-manager',
    };
    const req = await run(pem(), request(headers));
    expect(req.user).toEqual({ id: userId, roles: ['client'] });
  });

  it.each<[string, () => Promise<Record<string, string>>]>([
    ['missing', async () => ({})],
    ['not Bearer', async () => ({ authorization: `Basic ${await sign()}` })],
    ['malformed', async () => ({ authorization: 'Bearer not.a.jwt' })],
    ['expired', async () => bearer({ exp: Math.floor(Date.now() / 1000) - 60 })],
    ['wrong iss', async () => bearer({ iss: 'https://evil.example.test' })],
    ['wrong aud', async () => bearer({ aud: 'other-platform' })],
    ['non-UUID sub', async () => bearer({ sub: 'alice' })],
    [
      'bad signature',
      async () => {
        const other = await generateKeyPair('RS256');
        return { authorization: `Bearer ${await sign({}, other.privateKey)}` };
      },
    ],
    [
      'HS256 token',
      async () => {
        const token = await new SignJWT({ sub: userId, iss: issuer, aud: audience })
          .setProtectedHeader({ alg: 'HS256' })
          .setExpirationTime('1h')
          .sign(new TextEncoder().encode(publicKeyPem));
        return { authorization: `Bearer ${token}` };
      },
    ],
  ])('rejects a %s token with 401', async (_, headers) => {
    const req = request(await headers());
    await expect(run(pem(), req)).rejects.toThrow(UnauthorizedError);
    expect(req.user).toBeUndefined();
  });
});

describe('authenticate with JWKS_URI', () => {
  let server: Server;
  let jwksUri: string;
  let jwks: { keys: JWK[] };
  let fetches = 0;

  beforeAll(async () => {
    jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] };
    server = createServer((_, res) => {
      fetches++;
      res.setHeader('content-type', 'application/json').end(JSON.stringify(jwks));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    jwksUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/.well-known/jwks.json`;
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));
  afterEach(() => vi.useRealTimers());

  it('verifies against the JWKS and caches its keys', async () => {
    fetches = 0;
    const middleware = authenticate({ issuer, audience, jwksUri });
    await run(middleware, request(await bearer()));
    const req = await run(middleware, request(await bearer()));
    expect(req.user?.id).toBe(userId);
    expect(fetches).toBe(1);
  });

  it('refreshes on an unknown kid, at most once per cooldown', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    fetches = 0;
    const middleware = authenticate({ issuer, audience, jwksUri });
    await run(middleware, request(await bearer()));

    const rotated = await generateKeyPair('RS256');
    const signRotated = () => sign({}, rotated.privateKey, 'k2');
    const unknown = await signRotated();

    // Inside the cooldown an unknown kid does not refetch the JWKS.
    await expect(run(middleware, request({ authorization: `Bearer ${unknown}` }))).rejects.toThrow(
      UnauthorizedError,
    );
    expect(fetches).toBe(1);

    jwks.keys.push({ ...(await exportJWK(rotated.publicKey)), kid: 'k2', alg: 'RS256', use: 'sig' });
    vi.setSystemTime(Date.now() + 31_000);
    const req = await run(middleware, request({ authorization: `Bearer ${await signRotated()}` }));
    expect(req.user?.id).toBe(userId);
    expect(fetches).toBe(2);
  });
});

describe('requireUser', () => {
  it('lets an authenticated user through', () => {
    const next = vi.fn();
    requireUser({ user: { id: userId, roles: ['client'] } } as Request, {} as never, next);
    expect(next).toHaveBeenCalledOnce();
  });

  it('rejects an internal service caller with 403', () => {
    expect(() => requireUser({ service: 'events' } as Request, {} as never, () => {})).toThrow(ForbiddenError);
  });

  it('rejects an unauthenticated request with 401', () => {
    expect(() => requireUser(request(), {} as never, () => {})).toThrow(UnauthorizedError);
  });
});

describe('requireRole', () => {
  const guard = requireRole('venue-manager');
  const withRoles = (roles: string[]) => ({ user: { id: userId, roles } }) as Request;

  it('lets a venue-manager through', () => {
    const next = vi.fn();
    guard(withRoles(['client', 'venue-manager']), {} as never, next);
    expect(next).toHaveBeenCalledOnce();
  });

  it.each([['client'], ['promoter'], ['admin']])('rejects %s with 403', (role) => {
    expect(() => guard(withRoles([role]), {} as never, () => {})).toThrow(ForbiddenError);
  });

  it('rejects an internal service caller with 403', () => {
    expect(() => guard({ service: 'events' } as Request, {} as never, () => {})).toThrow(ForbiddenError);
  });

  it('rejects an unauthenticated request with 401', () => {
    expect(() => guard(request(), {} as never, () => {})).toThrow(UnauthorizedError);
  });
});

describe('requireService', () => {
  const call = (guard: ReturnType<typeof requireService>, name?: string) => {
    const next = vi.fn();
    const req = request(name === undefined ? {} : { 'x-service-name': name });
    guard(req, {} as never, next);
    return { next, req };
  };

  it('accepts every allowed service and records req.service', () => {
    const events = call(requireService('events', 'tickets'), 'events');
    expect(events.next).toHaveBeenCalledOnce();
    expect(events.req.service).toBe('events');
    const tickets = call(requireService('events', 'tickets'), 'tickets');
    expect(tickets.next).toHaveBeenCalledOnce();
    expect(tickets.req.service).toBe('tickets');
  });

  it.each([['tickets'], ['billing'], ['']])('rejects %j where only events is allowed with 403', (name) => {
    expect(() => call(requireService('events'), name)).toThrow(ForbiddenError);
  });

  it('rejects a missing X-Service-Name with 401', () => {
    expect(() => call(requireService('events'))).toThrow(UnauthorizedError);
  });
});
