import type { AddressInfo } from 'node:net';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { exportSPKI, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start } from '../src/server.js';

let container: StartedPostgreSqlContainer;
let running: Awaited<ReturnType<typeof start>>;

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:17').start();
  const { publicKey } = await generateKeyPair('RS256');
  // Port 0 lets the OS pick free ports; loadConfig rightly refuses it.
  running = await start({
    databaseUrl: container.getConnectionUri(),
    publicPort: 0,
    internalPort: 0,
    jwt: { issuer: 'https://auth.example.test', audience: 'dcn-event-platform', publicKeyPem: await exportSPKI(publicKey) },
  });
}, 120_000);

afterAll(async () => {
  await running?.stop();
  await container?.stop();
});

const base = (server: { address(): unknown }) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

describe('start', () => {
  it('migrates the database before listening', async () => {
    const { rows } = await running.pool.query('SELECT version FROM schema_migrations');
    expect(rows).toEqual([{ version: '001_initial_schema.sql' }]);
  });

  it('starts both listeners', async () => {
    expect((await fetch(`${base(running.internal)}/health/live`)).status).toBe(200);
    expect((await fetch(`${base(running.public)}/health/live`)).status).toBe(404);
    expect((await fetch(`${base(running.public)}/venues`)).status).toBe(401);
  });
});
