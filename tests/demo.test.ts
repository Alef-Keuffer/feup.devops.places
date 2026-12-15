import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

// The runbook of record decision 4 (docs/grilling/2026-12-15-integration-and-demo.md), in its order, with
// the stack and rubric item of each step (docs/project-grading-rubric.md, "Final demo"). The framework's
// own `health` check sits before the local checks.
const RUNBOOK = [
  ['scenario', 'prod', 'G1,G2'],
  ['health', 'local', '-'],
  ['ops', 'local', 'I1,A2'],
  ['openapi', 'local', 'I2'],
  ['security', 'local', 'I3'],
  ['event', 'local', 'I6'],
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

/** Starts a fake listener on a free port and returns its URL. */
async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A fake listener that answers `/health/live` with the given status and body, and 404 elsewhere. */
function fakeListener(status: number, body: string): Promise<string> {
  return listen((req, res) => {
    res.writeHead(req.url === '/health/live' ? status : 404, { 'content-type': 'application/json' });
    res.end(req.url === '/health/live' ? body : '{}');
  });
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

/** A fake local stack that answers the requests of the `traffic` step; `publicVenues` is its public `/venues` status. */
async function fakeTrafficStack(publicVenues = 401): Promise<Record<string, string>> {
  const internal = await listen((req, res) => {
    const service = req.headers['x-service-name'];
    const path = (req.url ?? '').split('?')[0];
    const status =
      path === '/health/live' || (path === '/venues' && service === 'events') ? 200 : path === '/bookings' && service === 'tickets' ? 403 : 404;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(path === '/health/live' ? '{"status":"ok"}' : '{}');
  });
  const pub = await listen((req, res) => {
    res.writeHead(req.url === '/venues' ? publicVenues : 404);
    res.end('{}');
  });
  return { DEMO_LOCAL_INTERNAL_URL: internal, DEMO_LOCAL_PUBLIC_URL: pub };
}

describe('demo.sh traffic', () => {
  it('sends successful and failing requests and points at the Grafana panels', async () => {
    const { code, stdout } = await demo(['traffic'], await fakeTrafficStack());
    expect(stdout).toContain('/d/places-overview');
    expect(stdout).toContain('PASS traffic');
    expect(code).toBe(0);
  });

  it('fails loudly when a request does not answer the status it should', async () => {
    const { code, stderr } = await demo(['traffic'], await fakeTrafficStack(200));
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/FAIL GET .*\/venues\n  expected: 401 \n  actual:   200/);
  });
});

describe('demo.sh r1 and r2', () => {
  it.each(['r1', 'r2'])('%s stops nothing when this repository\'s Compose stack is not reachable', async (step) => {
    const stack = await fakeStack(200, '{"status":"ok"}');
    const { code, stderr } = await demo([step], { ...stack, DOCKER_HOST: 'unix:///nonexistent/docker.sock' });
    expect(code).not.toBe(0);
    expect(stderr).toContain('cannot list the local Compose stack');
  });
});

describe('demo.sh rehearse', () => {
  it('runs only the steps marked safe to repeat', async () => {
    const stack = await fakeStack(200, '{"status":"ok"}');
    const plan = await demo(['plan']);
    const safe = planRows(plan.stdout).filter((r) => r[3] === 'yes').map((r) => r[0]);
    expect(safe).toContain('health');
    expect(safe.length).toBeLessThan(RUNBOOK.length);

    const { code, stdout } = await demo(['rehearse'], stack);
    expect(code).toBe(0);
    expect([...stdout.matchAll(/^RUN (\S+)/gm)].map((m) => m[1])).toEqual(safe);
  });
});

// ---- Architecture walkthrough and integrated deployment (#132) ----

type Handler = (method: string, url: string, body: string) => [number, unknown];

/** A fake HTTP service: answers each request with what `handle` returns, as JSON. */
async function fakeHttp(handle: Handler): Promise<string> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const [status, out] = handle(req.method ?? 'GET', req.url ?? '/', body);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A local stack whose internal listener answers `/health/live` and then `internal`. */
async function localStack(internal: Handler = () => [404, {}]): Promise<Record<string, string>> {
  return {
    DEMO_LOCAL_PUBLIC_URL: await fakeListener(404, '{}'),
    DEMO_LOCAL_INTERNAL_URL: await fakeHttp((m, u, b) => (u === '/health/live' ? [200, { status: 'ok' }] : internal(m, u, b))),
  };
}

/**
 * A fake `docker` on PATH. `docker compose ... ps --format ...` prints `ps` (one "service state exit-code" per
 * line), `docker compose ... config --services` prints `services`, and every call is logged to `log`.
 */
function fakeDocker(ps: string, services = ''): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  tempDirs.push(dir);
  const log = join(dir, 'calls');
  writeFileSync(join(dir, 'ps'), ps);
  writeFileSync(join(dir, 'services'), services);
  writeFileSync(
    join(dir, 'docker'),
    `#!/usr/bin/env bash
echo "$*" >> '${log}'
case "$*" in
  *"config --services"*) cat '${dir}/services' ;;
  *--format*) cat '${dir}/ps' ;;
  *" ps"*) echo "NAME SERVICE STATUS"; cat '${dir}/ps' ;;
esac
`,
  );
  chmodSync(join(dir, 'docker'), 0o755);
  return { PATH: `${dir}:${process.env.PATH}`, FAKE_DOCKER_LOG: log };
}

const LOCAL_SERVICES = 'postgres\nrabbitmq\nrabbitmq-init\nplaces-1\nplaces-2\nnginx\n';
const LOCAL_PS = 'postgres running 0\nrabbitmq running 0\nrabbitmq-init exited 0\nplaces-1 running 0\nplaces-2 running 0\nnginx running 0\n';

describe('demo.sh diagram (A1)', () => {
  it('shows docker compose ps and passes when every service of the Compose runs', async () => {
    const env = { ...(await localStack()), ...fakeDocker(LOCAL_PS, LOCAL_SERVICES) };
    const { code, stdout } = await demo(['diagram'], env);
    expect(stdout).toContain('places-2 running');
    expect(stdout).toContain('PASS diagram');
    expect(code).toBe(0);
  });

  it('fails naming each service that is not running or not started', async () => {
    const ps = LOCAL_PS.replace('places-2 running 0', 'places-2 exited 1').replace('nginx running 0\n', '');
    const env = { ...(await localStack()), ...fakeDocker(ps, LOCAL_SERVICES) };
    const { code, stderr } = await demo(['diagram'], env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('places-2');
    expect(stderr).toContain('nginx');
  });
});

describe('demo.sh integrated (G3)', () => {
  it("refuses to run when G4's integrated stack is not up", async () => {
    const env = { DEMO_INTEGRATED_URL: await fakeListener(404, '{}'), ...fakeDocker('') };
    const { code, stderr } = await demo(['integrated'], env);
    expect(code).not.toBe(0);
    expect(stderr).toContain("stack 'integrated' is not up");
  });

  it("shows docker compose ps of G4's dcn-integration project and passes when every service runs", async () => {
    const docker = fakeDocker('gateway running 0\ng5-places running 0\ng2-event-service running 0\n');
    const env = { DEMO_INTEGRATED_URL: await fakeListener(404, '{}'), ...docker };
    const { code, stdout } = await demo(['integrated'], env);
    expect(stdout).toContain('g5-places running');
    expect(stdout).toContain('PASS integrated');
    expect(code).toBe(0);
    expect(readFileSync(docker.FAKE_DOCKER_LOG!, 'utf8')).toContain('compose -p dcn-integration ps');
  });

  it('fails naming a service of the integrated stack that is not running', async () => {
    const docker = fakeDocker('gateway running 0\ng5-places restarting 1\n');
    const env = { DEMO_INTEGRATED_URL: await fakeListener(404, '{}'), ...docker };
    const { code, stderr } = await demo(['integrated'], env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('g5-places');
  });
});

const VENUE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('demo.sh data (A3)', () => {
  async function reviews(): Promise<string> {
    return fakeHttp((_m, u) =>
      u === '/api/v1/ratings/venues'
        ? [200, [
            { venueId: OTHER, average: 3, count: 1, stampedAt: '2026-12-01T00:00:00Z' },
            { venueId: VENUE, average: 4.5, count: 2, stampedAt: '2026-12-01T00:00:00Z' },
          ]]
        : [404, {}],
    );
  }

  it("shows refreshRatings' call to G1 and passes when the Venue's Rating in Places matches it", async () => {
    const stack = await localStack((_m, u) => (u === `/venues/${VENUE}` ? [200, { id: VENUE, rating: 4.5 }] : [404, {}]));
    const { code, stdout } = await demo(['data'], { ...stack, DEMO_REVIEWS_URL: await reviews() });
    expect(stdout).toContain('/api/v1/ratings/venues');
    expect(stdout).toContain(VENUE);
    expect(stdout).toContain('PASS data');
    expect(code).toBe(0);
  });

  it("fails when the Venue's Rating in Places differs from G1's", async () => {
    const stack = await localStack((_m, u) => (u === `/venues/${VENUE}` ? [200, { id: VENUE, rating: 2 }] : [404, {}]));
    const { code, stderr } = await demo(['data'], { ...stack, DEMO_REVIEWS_URL: await reviews() });
    expect(code).not.toBe(0);
    expect(stderr).toContain('4.5');
  });

  it('refuses to run when the stack fetches Ratings from nowhere', async () => {
    const env = { ...(await localStack()), ...fakeDocker(''), DEMO_REVIEWS_URL: '' };
    const { code, stderr } = await demo(['data'], env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('REVIEWS_URL');
  });

  it('fails when G1 answers no list of Ratings', async () => {
    const env = { ...(await localStack()), DEMO_REVIEWS_URL: await fakeHttp(() => [200, { error: 'x' }]) };
    const { code, stderr } = await demo(['data'], env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('no list of Ratings');
  });

  it('fails when no Venue rated at G1 exists on the stack', async () => {
    const stack = await localStack();
    const { code, stderr } = await demo(['data'], { ...stack, DEMO_REVIEWS_URL: await reviews() });
    expect(code).not.toBe(0);
    expect(stderr).toContain('no Venue rated at G1');
  });
});

/** An unsigned JWT carrying `claims`; Places is not asked to verify it here. */
function jwt(claims: object): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part(claims)}.sig`;
}

describe('demo.sh tokens (A5)', () => {
  async function users(promoterRoles: string): Promise<Record<string, string>> {
    const url = await fakeHttp((m, u, b) => {
      if (m !== 'POST' || u !== '/users/login') return [404, {}];
      const { email } = JSON.parse(b) as { email: string };
      const roles = email === 'vm@demo' ? 'client,venue-manager' : promoterRoles;
      return [200, { access_token: jwt({ sub: email, roles }), token_type: 'Bearer' }];
    });
    return {
      DEMO_USERS_URL: url,
      DEMO_VENUE_MANAGER_EMAIL: 'vm@demo',
      DEMO_VENUE_MANAGER_PASSWORD: 'x',
      DEMO_PROMOTER_EMAIL: 'p@demo',
      DEMO_PROMOTER_PASSWORD: 'y',
    };
  }

  it('logs in as a Venue Manager and a Promoter and shows the role each token carries', async () => {
    const env = { ...(await localStack()), ...(await users('client,promoter')) };
    const { code, stdout } = await demo(['tokens'], env);
    expect(stdout).toContain('client,venue-manager');
    expect(stdout).toContain('client,promoter');
    expect(stdout).toContain('PASS tokens');
    expect(code).toBe(0);
  });

  it('fails when a token lacks its role', async () => {
    const env = { ...(await localStack()), ...(await users('client')) };
    const { code, stderr } = await demo(['tokens'], env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('promoter');
  });

  it('refuses to run without the demo accounts', async () => {
    const env = { ...(await localStack()), ...(await users('client,promoter')), DEMO_PROMOTER_PASSWORD: '' };
    const { code, stderr } = await demo(['tokens'], env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('DEMO_PROMOTER_PASSWORD');
  });
});

describe('demo.sh communication (A4)', () => {
  const BOOKING = '33333333-3333-4333-8333-333333333333';

  async function env(eventArrives: boolean): Promise<Record<string, string>> {
    const calls: string[] = [];
    const stack = await localStack((m, u, b) => {
      calls.push(`${m} ${u}`);
      if (m === 'GET' && u.startsWith('/venues')) return [200, [{ id: VENUE }]];
      if (m === 'POST' && u === '/bookings') return [201, { id: BOOKING, ...JSON.parse(b) }];
      return [404, {}];
    });
    const rabbit = await fakeHttp((m, u) => {
      if (m === 'POST' && u.endsWith('/get')) {
        return [200, eventArrives ? [{ routing_key: 'BookingConfirmed', payload: JSON.stringify({ bookingId: BOOKING }) }] : []];
      }
      return [m === 'DELETE' ? 204 : 201, {}];
    });
    return { ...stack, DEMO_LOCAL_RABBITMQ_URL: rabbit, DEMO_EVENT_TIMEOUT: '1' };
  }

  it("shows G2's POST /bookings and the BookingConfirmed event it causes", async () => {
    const { code, stdout } = await demo(['communication'], await env(true));
    expect(stdout).toContain('POST /bookings');
    expect(stdout).toContain('201');
    expect(stdout).toContain('BookingConfirmed');
    expect(stdout).toContain(BOOKING);
    expect(stdout).toContain('PASS communication');
    expect(code).toBe(0);
  });

  it('fails when no BookingConfirmed event arrives', async () => {
    const { code, stderr } = await demo(['communication'], await env(false));
    expect(code).not.toBe(0);
    expect(stderr).toContain('BookingConfirmed');
  });
});
