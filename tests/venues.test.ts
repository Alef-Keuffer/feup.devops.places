import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Express } from 'express';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApps } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { venueRoutes } from '../src/venues/routes.js';

const issuer = 'https://auth.example.test';
const audience = 'dcn-event-platform';
const venueManagerId = '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d';
const otherVenueManagerId = '0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
const servers: Server[] = [];
let publicBase: string;
let internalBase: string;

async function listen(app: Express) {
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:17').start();
  pool = createPool(container.getConnectionUri());
  await migrate(pool);
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  const apps = createApps({
    jwt: { issuer, audience, publicKeyPem: await exportSPKI(keys.publicKey) },
    venues: venueRoutes(pool),
  });
  publicBase = await listen(apps.public);
  internalBase = await listen(apps.internal);
}, 120_000);

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  await pool?.end();
  await container?.stop();
});

async function bearer(roles: string, sub = venueManagerId) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({ sub, iss: issuer, aud: audience, exp: now + 3600, roles })
    .setProtectedHeader({ alg: 'RS256' })
    .sign(privateKey);
  return `Bearer ${jwt}`;
}

const submission = {
  name: 'Coliseu do Porto',
  address: { street: 'Rua de Passos Manuel 137', postalCode: '4000-385', city: 'Porto' },
  coordinates: { latitude: 41.1466, longitude: -8.6058 },
  capacity: 3000,
  area: 1800.5,
  pricePerDay: '800.00',
  type: 'auditorium',
  images: ['https://img.example.test/coliseu.jpg'],
  equipment: [{ item: 'projector', quantity: 2 }],
  rooms: [
    { name: 'Salão Ático', capacity: 300, area: 250, layoutImage: 'https://img.example.test/atico.png' },
    { name: 'Sala Bebé', capacity: 80, area: 90.5, layoutImage: 'https://img.example.test/bebe.png' },
  ],
};

async function call(method: string, path: string, authorization?: string, body?: unknown) {
  return fetch(publicBase + path, {
    method,
    headers: {
      ...(authorization !== undefined && { authorization }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

describe('POST /venues (submitVenue)', () => {
  it('creates a Listed Venue with the caller as its Venue Manager', async () => {
    const res = await call('POST', '/venues', await bearer('client,venue-manager'), submission);
    expect(res.status).toBe(201);
    const venue = await res.json();
    expect(venue).toEqual({
      ...submission,
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      venueManagerId,
      listed: true,
      roomCount: 2,
    });
    expect(venue).not.toHaveProperty('rating');
  });
});
