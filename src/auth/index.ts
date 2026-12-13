import { createPublicKey } from 'node:crypto';
import type { RequestHandler } from 'express';
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import type { Config } from '../config.js';

/** No valid Bearer JWT or `X-Service-Name`: the error handler answers `401`. */
export class UnauthorizedError extends Error {
  readonly status = 401;
}

/** Authenticated, but not allowed to call the operation: the error handler answers `403`. */
export class ForbiddenError extends Error {
  readonly status = 403;
}

// `client` and `admin` are Group 4's token values, not Places domain terms (GLOSSARY Avoid list).
export type Role = 'client' | 'promoter' | 'venue-manager' | 'admin';
export type ServiceName = 'events' | 'tickets';

export interface User {
  id: string;
  roles: string[];
}

declare global {
  namespace Express {
    interface Request {
      user?: User;
      service?: ServiceName;
    }
  }
}

const Claims = z.object({
  sub: z.uuid(),
  // Group 4 sends a comma-separated string; accept an array too.
  roles: z.union([z.string(), z.array(z.string())]).optional(),
});

function keySource(jwt: Config['jwt']): JWTVerifyGetKey {
  // The PEM override wins, so offline dev and tests never reach the network.
  if (jwt.publicKeyPem !== undefined) {
    const key = createPublicKey(jwt.publicKeyPem);
    return async () => key;
  }
  if (jwt.jwksUri !== undefined) return createRemoteJWKSet(new URL(jwt.jwksUri));
  throw new Error('Set JWKS_URI or JWT_PUBLIC_KEY_PEM');
}

/**
 * Verifies the `Authorization: Bearer` RS256 JWT (signature, `iss`, `aud`, `exp`) and sets `req.user`.
 * `X-User-Id` and `X-User-Roles` are never read.
 */
export function authenticate(jwt: Config['jwt']): RequestHandler {
  const getKey = keySource(jwt);
  const options = {
    algorithms: ['RS256'],
    issuer: jwt.issuer,
    audience: jwt.audience,
    requiredClaims: ['exp', 'sub'],
  };
  return async (req, _res, next) => {
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (token === undefined) throw new UnauthorizedError('Missing Bearer token');
    let payload;
    try {
      ({ payload } = await jwtVerify(token, getKey, options));
    } catch (error) {
      if (error instanceof errors.JOSEError) throw new UnauthorizedError('Invalid Bearer token');
      throw error;
    }
    const claims = Claims.safeParse(payload);
    if (!claims.success) throw new UnauthorizedError('Invalid Bearer token claims');
    const { sub, roles = [] } = claims.data;
    const list = typeof roles === 'string' ? roles.split(',') : roles;
    req.user = { id: sub, roles: list.map((r) => r.trim()).filter((r) => r !== '') };
    next();
  };
}

/**
 * For operations whose `security` is `bearerAuth` alone: an authenticated internal service
 * (`X-Service-Name`) is not allowed (`403`), and an unauthenticated caller gets `401` (ADR-0011).
 */
export const requireUser: RequestHandler = (req, _res, next) => {
  if (req.user !== undefined) return next();
  if (req.service !== undefined) throw new ForbiddenError('Requires a Bearer JWT');
  throw new UnauthorizedError('Missing Bearer token');
};

/** Requires `authenticate` first; `403` for internal services or users without `role` (`admin` grants nothing). */
export function requireRole(role: Role): RequestHandler {
  return (req, _res, next) => {
    if (req.user === undefined) {
      if (req.service !== undefined) throw new ForbiddenError('Requires a Bearer JWT');
      throw new UnauthorizedError('Missing Bearer token');
    }
    if (!req.user.roles.includes(role)) throw new ForbiddenError(`Requires the ${role} role`);
    next();
  };
}

/** Accepts only internal callers whose `X-Service-Name` is one of `allowed` (`403` for Bearer users). */
export function requireService(...allowed: ServiceName[]): RequestHandler {
  return (req, _res, next) => {
    const name = req.headers['x-service-name'];
    if (name === undefined) {
      if (req.user !== undefined) throw new ForbiddenError('Requires X-Service-Name');
      throw new UnauthorizedError('Missing X-Service-Name');
    }
    if (!allowed.includes(name as ServiceName)) {
      throw new ForbiddenError('X-Service-Name is not allowed on this operation');
    }
    req.service = name as ServiceName;
    next();
  };
}
