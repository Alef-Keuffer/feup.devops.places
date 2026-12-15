import { execFile } from 'node:child_process';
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
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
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

/** A fake local stack that answers the requests of the `traffic` step; `publicVenues` is its public `/venues` status. */
async function fakeTrafficStack(publicVenues = 401): Promise<Record<string, string>> {
  const listen = async (handler: http.RequestListener): Promise<string> => {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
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
    expect(stderr).toMatch(/GET .*\/venues answered 200, expected 401/);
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
