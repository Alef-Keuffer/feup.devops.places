import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http, { type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// The runbook of record decision 4 (docs/grilling/2026-12-15-integration-and-demo.md), in its order, with
// the stack and rubric item of each step (docs/project-grading-rubric.md, "Final demo"). The framework's
// own `health` check sits before the local checks.
const RUNBOOK = [
  ['scenario', 'prod', 'G1,G2'],
  ['health', 'local', '-'],
  ['ops', 'local', 'I1,A2'],
  ['compose', 'local', 'I5'],
  ['openapi', 'local', 'I2'],
  ['security', 'local', 'I3'],
  ['event', 'local', 'I6,A4'],
  ['r1', 'local', 'R1'],
  ['r2', 'local', 'R2'],
  ['traffic', 'local', 'O1'],
  ['o2', 'local', 'O2'],
  ['ci', 'local', 'I7,I4,I8'],
  ['diagram', 'local', 'A1'],
  ['data', 'local', 'A3'],
  ['communication', 'local', 'A4'],
  ['tokens', 'local', 'A5'],
  ['integrated', 'integrated', 'G3'],
];

// A port nothing listens on: the stack behind it is down.
const DOWN_URL = 'http://127.0.0.1:9';

/** The rows of `demo.sh plan`, as [step, stack, item, safe, ...what it runs]. */
function planRows(stdout: string): string[][] {
  return stdout.trim().split('\n').slice(1).map((line) => line.trim().split(/\s+/));
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

// Async on purpose: a synchronous spawn would block the fake stack's event loop.
function demo(args: string[], env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve) => {
    execFile('bash', ['scripts/demo.sh', ...args], { env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

const servers: Server[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake listener that answers `/health/live` with the given status and body, and 404 elsewhere. */
async function fakeListener(status: number, body: string): Promise<string> {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/health/live' ? status : 404, { 'content-type': 'application/json' });
    res.end(req.url === '/health/live' ? body : '{}');
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A fake local stack: its internal listener answers `/health/live` as given, its public listener is up. */
async function fakeStack(status: number, body: string): Promise<Record<string, string>> {
  return {
    DEMO_LOCAL_INTERNAL_URL: await fakeListener(status, body),
    DEMO_LOCAL_PUBLIC_URL: await fakeListener(404, '{}'),
  };
}

describe('demo.sh plan', () => {
  it('prints every step in the rubric demo order, with its stack and rubric item', async () => {
    const { code, stdout } = await demo(['plan']);
    expect(code).toBe(0);
    const rows = planRows(stdout);
    expect(rows.map((r) => r.slice(0, 3))).toEqual(RUNBOOK);
  });
});

describe('demo.sh <step>', () => {
  it('passes the health step when the local stack answers as expected', async () => {
    const stack = await fakeStack(200, '{"status":"ok"}');
    const { code, stdout } = await demo(['health'], stack);
    expect(stdout).toContain('PASS health');
    expect(code).toBe(0);
  });

  it('refuses to run, naming the stack, when that stack is down', async () => {
    const { code, stderr } = await demo(['health'], { DEMO_LOCAL_INTERNAL_URL: DOWN_URL, DEMO_LOCAL_PUBLIC_URL: DOWN_URL });
    expect(code).not.toBe(0);
    expect(stderr).toContain("stack 'local' is not up");
  });

  it('refuses a local step when only the public listener is down', async () => {
    const stack = await fakeStack(200, '{"status":"ok"}');
    const { code, stderr } = await demo(['health'], { ...stack, DEMO_LOCAL_PUBLIC_URL: DOWN_URL });
    expect(code).not.toBe(0);
    expect(stderr).toContain("stack 'local' is not up");
  });

  it('refuses a prod step when no production URL is configured', async () => {
    const { code, stderr } = await demo(['scenario'], { DEMO_PROD_URL: '' });
    expect(code).not.toBe(0);
    expect(stderr).toContain("stack 'prod' is not up");
  });

  it('fails loudly, showing expected against actual, when the assertion fails', async () => {
    const stack = await fakeStack(503, '{"status":"unavailable"}');
    const { code, stderr } = await demo(['health'], stack);
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/expected: 200 .*"status":"ok"/);
    expect(stderr).toMatch(/actual: {3}503 .*"status":"unavailable"/);
  });

  it('rejects an unknown step', async () => {
    const { code, stderr } = await demo(['nope']);
    expect(code).not.toBe(0);
    expect(stderr).toContain("unknown step 'nope'");
  });
});

const VENUE_ID = '11111111-1111-4111-8111-111111111111';
const BOOKING_ID = '22222222-2222-4222-8222-222222222222';
const VENUE = JSON.stringify({ id: VENUE_ID, venueManagerId: '33333333-3333-4333-8333-333333333333', name: 'Demo Hall', listed: true, roomCount: 0 });
const problem = (status: number) => JSON.stringify({ type: 'about:blank', title: 'x', status });

interface FakePlaces {
  env: Record<string, string>;
  /** One line per request: `<listener> <method> <path> <credential>`. */
  calls: string[];
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => resolve(body));
  });
}

async function listen(handler: (req: IncomingMessage, body: string) => [number, string]): Promise<string> {
  const server = http.createServer(async (req, res) => {
    const [status, body] = handler(req, await readBody(req));
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/**
 * A fake local stack that answers the demo's requests as Places does: `vm` is a venue-manager token,
 * `wrong` a token without the role. Publishing `EventCancelled` for the booked Event removes its Booking.
 */
async function fakePlaces(opts: { unknownVenueStatus?: number } = {}): Promise<FakePlaces> {
  const calls: string[] = [];
  let bookedEventId: string | undefined;
  const handler = (listener: string) => (req: IncomingMessage, body: string): [number, string] => {
    const [path, query = ''] = (req.url ?? '').split('?');
    const credential = req.headers.authorization ?? req.headers['x-service-name'] ?? '-';
    calls.push(`${listener} ${req.method} ${path} ${credential}`);
    const auth = req.headers.authorization;
    const route = `${req.method} ${path}`;
    if (route === 'GET /health/live') return [200, '{"status":"ok"}'];
    if (route === 'POST /api/exchanges/%2F/events/publish') {
      const payload = JSON.parse(JSON.parse(body).payload);
      if (payload.type === 'EventCancelled' && payload.payload.eventId === bookedEventId) bookedEventId = undefined;
      return [200, '{"routed":true}'];
    }
    if (route === 'POST /venues') {
      if (auth === undefined) return [401, problem(401)];
      if (auth !== 'Bearer vm') return [403, problem(403)];
      return [201, VENUE];
    }
    if (route === 'GET /venues') return [200, `[${VENUE}]`];
    if (route === `GET /venues/${VENUE_ID}`) return [200, VENUE];
    if (route === `GET /venues/${VENUE_ID}/availability`) return [200, '{"available":false,"takenDays":["2030-06-10"]}'];
    if (route.startsWith('GET /venues/')) return [opts.unknownVenueStatus ?? 404, problem(opts.unknownVenueStatus ?? 404)];
    if (route === 'POST /bookings') {
      bookedEventId = JSON.parse(body).eventId;
      return [201, JSON.stringify({ id: BOOKING_ID, eventId: bookedEventId, amount: '1500.00' })];
    }
    if (route === 'GET /bookings') {
      const eventId = new URLSearchParams(query).get('eventId');
      return [200, eventId !== null && eventId === bookedEventId ? `[{"id":"${BOOKING_ID}","eventId":"${eventId}"}]` : '[]'];
    }
    return [404, '{}'];
  };
  return {
    calls,
    env: {
      DEMO_LOCAL_PUBLIC_URL: await listen(handler('public')),
      DEMO_LOCAL_INTERNAL_URL: await listen(handler('internal')),
      DEMO_LOCAL_RABBITMQ_URL: await listen(handler('rabbitmq')),
      DEMO_VENUE_MANAGER_TOKEN: 'vm',
      DEMO_WRONG_ROLE_TOKEN: 'wrong',
      // The broker login falls back to places:places; a developer's shell must not change it.
      RABBITMQ_USER: '',
      RABBITMQ_PASSWORD: '',
    },
  };
}

/**
 * Fake `docker`, `gh` and `gitleaks` on PATH: each logs its arguments to `log`. `gitleaks` exits with
 * `leaks` (1 means it found a secret).
 */
function fakeTools(leaks = 0): { env: Record<string, string>; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'demo-tools-'));
  tempDirs.push(dir);
  const log = join(dir, 'log');
  writeFileSync(log, '');
  const tool = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  tool('docker', 'exit 0');
  tool(
    'gh',
    `case "$*" in
  "run list"*"--status failure"*) echo 902 ;;
  "run list"*"--branch main"*) [ -n "$FAKE_MAIN_RED" ] || echo 901 ;;
  "run list"*) echo 901 ;;
  "run view"*) echo "run $3: ci.yml" ;;
  "issue list"*) echo "57 OPEN Grilling Session 3" ;;
  "pr list"*) echo "147 feat/issue-129-demo-framework MERGED" ;;
esac`,
  );
  tool('gitleaks', `exit ${leaks}`);
  return { env: { PATH: `${dir}:${process.env.PATH}` }, log };
}

describe('demo.sh local checks', () => {
  it('ops runs a command and a query against the API', async () => {
    const places = await fakePlaces();
    const { code, stdout, stderr } = await demo(['ops'], places.env);
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(stdout).toContain('PASS ops');
    expect(places.calls).toEqual(
      expect.arrayContaining([
        'public POST /venues Bearer vm',
        `internal GET /venues/${VENUE_ID} events`,
        'internal POST /bookings events',
        `public GET /venues/${VENUE_ID}/availability Bearer vm`,
      ]),
    );
  });

  it('refuses a step that needs a token when none is set, before calling the API', async () => {
    const places = await fakePlaces();
    const { code, stderr } = await demo(['ops'], { ...places.env, DEMO_VENUE_MANAGER_TOKEN: '' });
    expect(code).not.toBe(0);
    expect(stderr).toContain('DEMO_VENUE_MANAGER_TOKEN');
    expect(places.calls.filter((c) => c.includes('/venues'))).toEqual([]);
  });

  it('compose restarts the stack with down and up, and the Venue made before survives', async () => {
    const places = await fakePlaces();
    const tools = fakeTools();
    const { code, stdout } = await demo(['compose'], { ...places.env, ...tools.env });
    expect(code).toBe(0);
    expect(stdout).toContain('PASS compose');
    const docker = readFileSync(tools.log, 'utf8').trim().split('\n');
    expect(docker).toEqual(['docker compose down', 'docker compose up -d --wait']);
    expect(places.calls.at(-1)).toBe(`internal GET /venues/${VENUE_ID} events`);
  });

  it('openapi passes when the statuses are the ones openapi.yaml lists', async () => {
    const places = await fakePlaces();
    const { code, stdout } = await demo(['openapi'], places.env);
    expect(code).toBe(0);
    expect(stdout).toContain('PASS openapi');
  });

  it('openapi fails when getVenue of no Venue answers anything but 404', async () => {
    const places = await fakePlaces({ unknownVenueStatus: 418 });
    const { code, stderr } = await demo(['openapi'], places.env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('FAIL');
  });

  it('security shows 401 without a token, 403 with the wrong role, then 201', async () => {
    const places = await fakePlaces();
    const { code, stdout } = await demo(['security'], places.env);
    expect(code).toBe(0);
    expect(stdout).toContain('PASS security');
    expect(places.calls.filter((c) => c.startsWith('public POST /venues'))).toEqual([
      'public POST /venues -',
      'public POST /venues Bearer wrong',
      'public POST /venues Bearer vm',
    ]);
  });

  it('event publishes EventCancelled and shows Places remove the Booking', async () => {
    const places = await fakePlaces();
    const { code, stdout } = await demo(['event'], places.env);
    expect(code).toBe(0);
    expect(stdout).toContain('PASS event');
    // Basic auth as places:places, the .env.example broker user.
    expect(places.calls).toContain(`rabbitmq POST /api/exchanges/%2F/events/publish Basic ${btoa('places:places')}`);
    const publish = places.calls.findIndex((c) => c.includes('/events/publish'));
    // The step reads the Event's Booking before the event (the step asserts it is there) and after (gone).
    expect(places.calls.slice(0, publish)).toContain('internal GET /bookings events');
    expect(places.calls.slice(publish)).toContain('internal GET /bookings events');
  });

  it('ci shows the CI runs, the secret scan, the issues and the merged pull requests', async () => {
    const places = await fakePlaces();
    const tools = fakeTools();
    const { code, stdout } = await demo(['ci'], { ...places.env, ...tools.env });
    expect(code).toBe(0);
    expect(stdout).toContain('PASS ci');
    const log = readFileSync(tools.log, 'utf8');
    expect(log).toContain('gh run view 901');
    expect(log).toContain('gh run view 902');
    expect(log).toContain('gitleaks git');
    expect(log).toMatch(/gh issue list/);
    expect(log).toMatch(/gh pr list --state merged/);
  });

  it('ci fails when the latest run on main is not green', async () => {
    const places = await fakePlaces();
    const tools = fakeTools();
    const { code, stderr } = await demo(['ci'], { ...places.env, ...tools.env, FAKE_MAIN_RED: '1' });
    expect(code).not.toBe(0);
    expect(stderr).toContain('not green');
  });

  it('ci fails when the secret scan finds a leak', async () => {
    const places = await fakePlaces();
    const tools = fakeTools(1);
    const { code, stderr } = await demo(['ci'], { ...places.env, ...tools.env });
    expect(code).not.toBe(0);
    expect(stderr).toContain('secret scan');
  });
});

describe('demo.sh rehearse', () => {
  it('runs only the steps marked safe to repeat', async () => {
    const places = await fakePlaces();
    const tools = fakeTools();
    const plan = await demo(['plan']);
    const safe = planRows(plan.stdout).filter((r) => r[3] === 'yes').map((r) => r[0]);
    expect(safe).toContain('health');
    expect(safe.length).toBeLessThan(RUNBOOK.length);

    const { code, stdout } = await demo(['rehearse'], { ...places.env, ...tools.env });
    expect(code).toBe(0);
    expect([...stdout.matchAll(/^RUN (\S+)/gm)].map((m) => m[1])).toEqual(safe);
  });
});
