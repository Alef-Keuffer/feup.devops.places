import { execFile } from 'node:child_process';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

// The runbook order of record decision 4 (docs/grilling/2026-12-15-integration-and-demo.md), with the
// framework's own `health` check before the local checks.
const RUNBOOK_ORDER = [
  'scenario', 'health', 'ops', 'openapi', 'security', 'event', 'r1', 'r2', 'traffic', 'o2', 'ci',
  'diagram', 'data', 'communication', 'tokens', 'integrated',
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

/** A fake local stack whose internal listener answers `/health/live` with the given status and body. */
async function fakeStack(status: number, body: string): Promise<string> {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/health/live' ? status : 404, { 'content-type': 'application/json' });
    res.end(req.url === '/health/live' ? body : '{}');
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('demo.sh plan', () => {
  it('prints every step in the rubric demo order, with its stack and rubric item', async () => {
    const { code, stdout } = await demo(['plan']);
    expect(code).toBe(0);
    const rows = planRows(stdout);
    expect(rows.map((r) => r[0])).toEqual(RUNBOOK_ORDER);
    expect(rows.find((r) => r[0] === 'scenario')?.slice(1, 3)).toEqual(['prod', 'G1,G2']);
    expect(rows.find((r) => r[0] === 'health')?.slice(1, 3)).toEqual(['local', '-']);
    expect(rows.find((r) => r[0] === 'integrated')?.slice(1, 3)).toEqual(['integrated', 'G3']);
  });
});

describe('demo.sh <step>', () => {
  it('passes the health step when the local stack answers as expected', async () => {
    const url = await fakeStack(200, '{"status":"ok"}');
    const { code, stdout } = await demo(['health'], { DEMO_LOCAL_INTERNAL_URL: url });
    expect(stdout).toContain('PASS health');
    expect(code).toBe(0);
  });

  it('refuses to run, naming the stack, when that stack is down', async () => {
    const { code, stderr } = await demo(['health'], { DEMO_LOCAL_INTERNAL_URL: DOWN_URL });
    expect(code).not.toBe(0);
    expect(stderr).toContain("stack 'local' is not up");
  });

  it('refuses a prod step when no production URL is configured', async () => {
    const { code, stderr } = await demo(['scenario'], { DEMO_PROD_URL: '' });
    expect(code).not.toBe(0);
    expect(stderr).toContain("stack 'prod' is not up");
  });

  it('fails loudly, showing expected against actual, when the assertion fails', async () => {
    const url = await fakeStack(503, '{"status":"unavailable"}');
    const { code, stderr } = await demo(['health'], { DEMO_LOCAL_INTERNAL_URL: url });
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

describe('demo.sh rehearse', () => {
  it('runs only the steps marked safe to repeat', async () => {
    const url = await fakeStack(200, '{"status":"ok"}');
    const plan = await demo(['plan']);
    const safe = planRows(plan.stdout).filter((r) => r[3] === 'yes').map((r) => r[0]);
    expect(safe).toContain('health');
    expect(safe.length).toBeLessThan(RUNBOOK_ORDER.length);

    const { code, stdout } = await demo(['rehearse'], { DEMO_LOCAL_INTERNAL_URL: url });
    expect(code).toBe(0);
    expect([...stdout.matchAll(/^RUN (\S+)/gm)].map((m) => m[1])).toEqual(safe);
  });
});
