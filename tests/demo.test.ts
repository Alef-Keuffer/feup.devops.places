import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http, { type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

// The runbook of record decision 4 (docs/grilling/2026-12-15-integration-and-demo.md), in its order, with
// the stack and rubric item of each step (docs/project-grading-rubric.md, "Final demo"). The framework's
// own `health` check sits before the local checks.
const RUNBOOK = [
  ['scenario', 'prod', 'G1,G2,I6'],
  ['health', 'local', '-'],
  ['ops', 'local', 'I1,A2'],
  ['compose', 'local', 'I5'],
  ['openapi', 'local', 'I2'],
  ['security', 'local', 'I3'],
  ['event', 'local', 'I6,A4'],
  ['r1', 'prod', 'R1'],
  ['r2', 'prod', 'R2'],
  ['traffic', 'prod', 'O1'],
  ['o2', 'prod', 'O2'],
  ['ci', 'local', 'I7,I4,I8'],
  ['diagram', 'local', 'A1'],
  ['data', 'local', 'A3'],
  ['communication', 'local', 'A4'],
  ['tokens', 'local', 'A5'],
  ['integrated', 'integrated', 'G3,A1'],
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

/**
 * Production as the O1, O2 and R2 steps see it: G4's Gateway answers (the `prod` stack is up), and
 * Places' own public host answers as Places does to the tokens `vm` (venue-manager) and `wrong`
 * (no venue-manager role), echoing X-Correlation-Id. `publicVenues` is its status for GET /venues
 * without a token. Every request to Places is logged in `calls` as `<method> <path> <token> <correlation id>`.
 * A fake `ssh` on PATH plays the EC2 host's `docker compose` for places-1 and logs each remote command.
 */
async function fakeProdPlaces(
  opts: { publicVenues?: number; echoCorrelationId?: boolean; traceresponse?: boolean; ssh?: 'ok' | 'down' } = {},
) {
  const { publicVenues = 401, echoCorrelationId = true, traceresponse = true, ssh = 'ok' } = opts;
  const calls: string[] = [];
  const places = await listen((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    const auth = req.headers.authorization ?? '-';
    const cid = req.headers['x-correlation-id'];
    calls.push(`${req.method} ${path} ${auth} ${cid ?? '-'}`);
    const status =
      req.method === 'GET' && path === '/venues'
        ? auth === 'Bearer vm' ? 200 : auth === '-' ? publicVenues : 403
        : req.method === 'POST' && path === '/venues'
          ? auth === '-' ? 401 : auth === 'Bearer vm' ? 201 : 403
          : auth === '-' ? 401 : 404;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (echoCorrelationId && typeof cid === 'string') headers['x-correlation-id'] = cid;
    if (traceresponse) headers.traceresponse = `00-${TRACE_ID}-00f067aa0ba902b7-01`;
    res.writeHead(status, headers);
    res.end(status === 200 ? '[]' : problem(status));
  });
  const dir = mkdtempSync(join(tmpdir(), 'fake-ssh-'));
  tempDirs.push(dir);
  const log = join(dir, 'log');
  const state = join(dir, 'state');
  writeFileSync(log, '');
  writeFileSync(state, 'running 0 healthy\n');
  // The remote command is ssh's last argument; demo.sh quotes it with printf %q.
  writeFileSync(
    join(dir, 'ssh'),
    `#!/bin/sh
for a; do last=$a; done
printf '%s\\n' "$last" >> '${log}'
${ssh === 'down' ? 'echo "ssh: connect to host: Operation timed out" >&2; exit 255' : ''}
case "$last" in
  *" kill places-1"*) echo 'exited 137 ' > '${state}' ;;
  *" stop places-1"*) echo 'exited 0 ' > '${state}' ;;
  *" start places-1"*) echo 'running 0 healthy' > '${state}' ;;
  *" ps --status running --services"*) printf 'places-1\nplaces-2\n' ;;
  *" logs "*) echo 'Received shutdown signal; draining Places' ;;
  *" ps "*) cat '${state}' ;;
esac
`,
  );
  chmodSync(join(dir, 'ssh'), 0o755);
  return {
    calls,
    /** The remote commands run over ssh, in order. */
    remote: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    env: {
      DEMO_PROD_URL: await fakeListener(404, '{}'),
      DEMO_PROD_PLACES_URL: places,
      DEMO_PROD_SSH: 'ec2-user@prod.test',
      DEMO_VENUE_MANAGER_TOKEN: 'vm',
      DEMO_WRONG_ROLE_TOKEN: 'wrong',
      PATH: `${dir}:${process.env.PATH}`,
    },
  };
}

const PROD_GRAFANA = 'https://observability.16-170-80-134.sslip.io';
// The W3C Trace Context example trace id.
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

describe('demo.sh traffic (O1, production)', () => {
  it("sends successful and failing requests to Places' public host and points at production Grafana", async () => {
    const prod = await fakeProdPlaces();
    const { code, stdout } = await demo(['traffic'], prod.env);
    expect(stdout).toContain('PASS traffic');
    expect(code).toBe(0);
    const count = (pattern: RegExp) => prod.calls.filter((c) => pattern.test(c)).length;
    expect(count(/^GET \/venues Bearer vm /)).toBe(30);
    expect(count(/^GET \/venues - /)).toBe(10);
    expect(count(/^POST \/venues Bearer wrong /)).toBe(10);
    expect(count(/^GET \/venues\/[0-9a-f-]{36} Bearer vm /)).toBe(10);
    expect(stdout).toContain(`${PROD_GRAFANA}/d/places-overview`);
  }, 60_000);

  it('fails loudly when a request does not answer the status it should', async () => {
    const prod = await fakeProdPlaces({ publicVenues: 200 });
    const { code, stderr } = await demo(['traffic'], prod.env);
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/FAIL GET .*\/venues\n  expected: 401 \n  actual:   200/);
  }, 60_000);

  it("refuses to run when Places' public host does not answer", async () => {
    const prod = await fakeProdPlaces();
    const { code, stderr } = await demo(['traffic'], { ...prod.env, DEMO_PROD_PLACES_URL: DOWN_URL });
    expect(code).not.toBe(0);
    expect(stderr).toContain("stack 'prod' is not up");
    expect(prod.calls).toEqual([]);
  }, 60_000);
});

describe('demo.sh o2 (O2, production)', () => {
  it('prints a Request trace link, with no credentials, for the correlation id it just sent and its trace', async () => {
    const prod = await fakeProdPlaces();
    const { code, stdout } = await demo(['o2'], prod.env);
    expect(stdout).toContain('PASS o2');
    expect(code).toBe(0);
    const sent = prod.calls.filter((c) => !c.endsWith(' -'));
    expect(sent).toHaveLength(1);
    const cid = sent[0]!.split(' ').pop()!;
    expect(sent[0]).toMatch(/^GET \/venues Bearer vm demo-/);
    const link = `${PROD_GRAFANA}/d/places-request-trace?var-correlation_id=${cid}&var-trace_id=${TRACE_ID}`;
    expect(stdout).toContain(link);
    const printed = stdout.split('\n').find((line) => line.includes('/d/places-request-trace'))!;
    expect(printed).not.toMatch(/@|password|vm/);
  }, 60_000);

  it('falls back to a correlation-id-only link when Places sends no traceresponse header', async () => {
    const prod = await fakeProdPlaces({ traceresponse: false });
    const { code, stdout } = await demo(['o2'], prod.env);
    expect(code).toBe(0);
    const printed = stdout.split('\n').find((line) => line.includes('/d/places-request-trace'))!;
    expect(printed).toMatch(/var-correlation_id=demo-\d+$/);
  }, 60_000);

  it('fails when the answer does not carry the correlation id back from Places', async () => {
    const prod = await fakeProdPlaces({ echoCorrelationId: false });
    const { code, stderr } = await demo(['o2'], prod.env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('X-Correlation-Id');
  }, 60_000);
});

describe('demo.sh r2 (R2, production)', () => {
  it('kills, then stops, places-1 on the EC2 host over ssh while every request answers 200, and restarts it', async () => {
    const prod = await fakeProdPlaces();
    const { code, stdout, stderr } = await demo(['r2'], prod.env);
    expect(stderr).toBe('');
    expect(stdout).toContain('PASS r2');
    expect(code).toBe(0);
    const actions = prod.remote().map((cmd) => / (kill|stop|start) places-1/.exec(cmd)?.[1]).filter(Boolean);
    expect(actions).toEqual(['kill', 'start', 'stop', 'start']);
    for (const cmd of prod.remote()) {
      expect(cmd).toContain('export COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml');
      expect(cmd).toMatch(/ compose (kill|stop|start|ps|logs) /);
    }
    expect(stdout).toMatch(/requests during 'prod_compose kill places-1': 40 200/);
    expect(stdout).toMatch(/requests during 'prod_compose stop places-1': 40 200/);
    expect(prod.calls.every((c) => c.startsWith('GET /venues Bearer vm') || c.startsWith('GET / '))).toBe(true);
  }, 60_000);

  it('stops nothing when the EC2 host does not answer over ssh', async () => {
    const prod = await fakeProdPlaces({ ssh: 'down' });
    const { code, stderr } = await demo(['r2'], prod.env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('cannot reach the production host over ssh');
    expect(prod.remote().some((cmd) => / (kill|stop) /.test(cmd))).toBe(false);
  }, 60_000);
});

// Addresses the fake production host gives: the two Places replicas, Nginx, and the two A records of
// Amazon MQ's endpoint (as `getent ahostsv4` lists them, one line per socket type).
const PLACES_IPS = '172.18.0.5,172.18.0.6';
const BROKER_HOST = 'b-demo.mq.eu-north-1.on.aws';
const BROKER_IPS = '13.60.1.1,13.60.1.2';

interface FakeProd {
  env: Record<string, string>;
  /** The DOCKER-USER rules the fake host holds now, one per line, as `iptables -S` prints them. */
  rules: () => string[];
  /** Every iptables and ssh invocation, in order. */
  log: () => string[];
}

/**
 * A fake production host. `ssh` runs the command it is given with bash on this machine, as sshd does
 * with the login shell, with a PATH holding fake `sudo`, `iptables`, `docker`, `getent` and `curl`.
 * The fake `iptables` keeps the DOCKER-USER chain in a file. The fake `curl` answers as Places does:
 * while a DROP rule holds, the broker is degraded and a Booking's message stays in the outbox.
 * Nginx (172.18.0.4:8081) round-robins reads between places-1 (172.18.0.5) and places-2 (172.18.0.6), whose
 * internal listeners (:3001) also answer directly. FAKE_DEGRADE=never keeps the broker up whatever the chain
 * holds; FAKE_LAG=N keeps places-1 connected for its first N reads under the rule, as a replica that has not
 * yet missed two heartbeats; FAKE_CONNECTED=1 keeps places_rabbitmq_connected at 1 on every replica;
 * FAKE_BOOKING overrides POST /bookings' status.
 */
function fakeProd(): FakeProd {
  const dir = mkdtempSync(join(tmpdir(), 'demo-prod-'));
  tempDirs.push(dir);
  const bin = join(dir, 'bin');
  const deploy = join(dir, 'deploy');
  const chain = join(dir, 'chain');
  const log = join(dir, 'log');
  execFileSync('mkdir', ['-p', bin, deploy]);
  writeFileSync(chain, '');
  writeFileSync(log, '');
  writeFileSync(join(deploy, '.env'), `PROD_RABBITMQ_URL=amqps://g5-places:s3cret@${BROKER_HOST}:5671\n`);
  const tool = (dirName: string, name: string, body: string) => {
    writeFileSync(join(dirName, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dirName, name), 0o755);
  };
  // Local `ssh`: drops options, takes the target, runs the joined command as the remote login shell would.
  const local = join(dir, 'local');
  execFileSync('mkdir', ['-p', local]);
  tool(local, 'ssh', `echo "ssh $*" >> '${log}'
while [ "\${1#-}" != "$1" ]; do case $1 in -o) shift 2 ;; *) shift ;; esac; done
[ "$1" = ec2-user@prod.example ] || { echo "ssh: unexpected target $1" >&2; exit 255; }
shift
cd && PATH='${bin}':$PATH exec bash -c "$*"`);
  tool(bin, 'sudo', `[ "$1" = -n ] && shift; exec "$@"`);
  tool(bin, 'iptables', `echo "iptables $*" >> '${log}'
case "$1 $2" in
  "-I DOCKER-USER") shift 2; echo "-A DOCKER-USER $*" > '${chain}.new'; cat '${chain}' >> '${chain}.new'; mv '${chain}.new' '${chain}' ;;
  "-D DOCKER-USER") shift 2; grep -vxF -e "-A DOCKER-USER $*" '${chain}' > '${chain}.new' || true; mv '${chain}.new' '${chain}' ;;
  "-S DOCKER-USER") echo "-N DOCKER-USER"; cat '${chain}' ;;
  *) echo "iptables: unexpected $*" >&2; exit 2 ;;
esac`);
  tool(bin, 'getent', `[ "$1 $2" = "ahostsv4 ${BROKER_HOST}" ] || exit 2
for ip in 13.60.1.2 13.60.1.1; do for t in STREAM DGRAM RAW; do echo "$ip      $t \${2}"; done; done`);
  tool(bin, 'docker', `case "$*" in
  "inspect -f "*" places-1 places-2") echo 172.18.0.5; echo 172.18.0.6 ;;
  "inspect -f "*" places-1") echo 172.18.0.5 ;;
  "inspect -f "*" places-2") echo 172.18.0.6 ;;
  "compose ps -q nginx") echo nginxid ;;
  "inspect -f "*" nginxid") echo 172.18.0.4 ;;
  "compose exec -T postgres "*) echo "sql $(tr -s '\\n ' ' ' | cut -c 1-24)" >> '${log}' ;;
  *) echo "docker: unexpected $*" >&2; exit 2 ;;
esac`);
  tool(bin, 'curl', `echo "curl $*" >> '${log}'
url=\${@: -1}; method=GET
while [ $# -gt 1 ]; do [ "$1" = -X ] && method=$2; shift; done
case $url in
  http://172.18.0.4:8081/*) path=\${url#http://172.18.0.4:8081}
    # Nginx round-robins the replicas.
    n=$(cat '${dir}/rr' 2>/dev/null || echo 0); echo $((n + 1)) > '${dir}/rr'
    replica=places-$((n % 2 + 1)) ;;
  http://172.18.0.5:3001/*) path=\${url#http://172.18.0.5:3001}; replica=places-1 ;;
  http://172.18.0.6:3001/*) path=\${url#http://172.18.0.6:3001}; replica=places-2 ;;
  *) echo "curl: unexpected $url" >&2; exit 7 ;;
esac
blocked=no; [ "$FAKE_DEGRADE" != never ] && grep -q 'DROP' '${chain}' && blocked=yes
pending=0; [ -f '${dir}/booked' ] && [ $blocked = yes ] && pending=1
down=$blocked
if [ $blocked = yes ] && [ $replica = places-1 ] && [ "$method" = GET ]; then
  reads=$(cat '${dir}/lag' 2>/dev/null || echo 0); echo $((reads + 1)) > '${dir}/lag'
  [ "$reads" -lt "\${FAKE_LAG:-0}" ] && down=no
fi
connected=1; [ $down = yes ] && [ "$FAKE_CONNECTED" != 1 ] && connected=0
case "$method $path" in
  "GET /health/ready") [ $down = yes ] && s=degraded || s=up; printf '{"status":"ok","dependencies":{"postgres":"up","rabbitmq":"%s"}}\\n200' $s ;;
  "GET /metrics") printf 'places_outbox_pending %s\\nplaces_rabbitmq_connected %s\\n\\n200' $pending $connected ;;
  "POST /bookings") touch '${dir}/booked'; printf '{"id":"${BOOKING_ID}"}\\n%s' "\${FAKE_BOOKING:-201}" ;;
  "DELETE /bookings/${BOOKING_ID}"*) printf '\\n204' ;;
  *) printf '{}\\n404' ;;
esac`);
  return {
    env: {
      PATH: `${local}:${process.env.PATH}`,
      DEMO_PROD_SSH: 'ec2-user@prod.example',
      DEMO_PROD_DIR: deploy,
    },
    rules: () => readFileSync(chain, 'utf8').split('\n').filter(Boolean),
    log: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

describe('demo.sh r1 (R1 on production)', () => {
  const RULE = `-s ${PLACES_IPS} -d ${BROKER_IPS} -p tcp --dport 5671 -m comment --comment places-demo-r1 -j DROP`;

  it('drops only the Places replicas\' traffic to Amazon MQ, books through the outage, and removes the rule', async () => {
    const prod = fakeProd();
    const gateway = await fakeListener(200, '{}');
    const { code, stdout, stderr } = await demo(['r1'], { ...prod.env, DEMO_PROD_URL: gateway });
    expect(stderr).toBe('');
    expect(code).toBe(0);
    const iptables = prod.log().filter((l) => l.startsWith('iptables -I') || l.startsWith('iptables -D'));
    expect(iptables).toEqual([`iptables -I DOCKER-USER ${RULE}`, `iptables -D DOCKER-USER ${RULE}`]);
    expect(stdout).toContain('"rabbitmq":"degraded"');
    expect(stdout).toContain('places_outbox_pending 1, places_rabbitmq_connected 0');
    expect(stdout).toContain('places_outbox_pending 0, places_rabbitmq_connected 1');
    expect(stdout).toContain('PASS r1');
    expect(prod.log().some((l) => /^curl .*-X POST .*X-Correlation-Id: demo-outage-\d+ .*\/bookings$/.test(l))).toBe(true);
    expect(prod.log().some((l) => l.startsWith('curl -s --max-time 10 -X DELETE') && l.endsWith(`/bookings/${BOOKING_ID}`))).toBe(true);
    expect(prod.rules()).toEqual([]);
  }, 60_000);

  it('waits for every replica to lose the broker, not only the one Nginx happens to ask', async () => {
    const prod = fakeProd();
    const gateway = await fakeListener(200, '{}');
    const { code, stdout, stderr } = await demo(['r1'], { ...prod.env, DEMO_PROD_URL: gateway, FAKE_LAG: '5' });
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(stdout).toContain('PASS r1');
  }, 60_000);

  it('cancels the Booking after removing the rule, and before deleting the Venue, when a check fails after booking', async () => {
    const prod = fakeProd();
    const gateway = await fakeListener(200, '{}');
    const { code, stderr } = await demo(['r1'], { ...prod.env, DEMO_PROD_URL: gateway, FAKE_CONNECTED: '1' });
    expect(code).not.toBe(0);
    expect(stderr).toContain('places_rabbitmq_connected');
    const log = prod.log();
    const unblock = log.findIndex((l) => l.startsWith('iptables -D'));
    const cancel = log.findIndex((l) => / -X DELETE /.test(l) && l.endsWith(`/bookings/${BOOKING_ID}`));
    const dropVenue = log.findIndex((l) => l.startsWith('sql DELETE FROM venue'));
    expect(unblock).toBeGreaterThan(-1);
    expect(cancel).toBeGreaterThan(unblock);
    expect(dropVenue).toBeGreaterThan(cancel);
    expect(prod.rules()).toEqual([]);
  }, 60_000);

  it('removes the rule when a check fails', async () => {
    const prod = fakeProd();
    const gateway = await fakeListener(200, '{}');
    const { code, stderr } = await demo(['r1'], { ...prod.env, DEMO_PROD_URL: gateway, FAKE_BOOKING: '500' });
    expect(code).not.toBe(0);
    expect(stderr).toContain('FAIL POST');
    expect(prod.log()).toContain(`iptables -I DOCKER-USER ${RULE}`);
    expect(prod.rules()).toEqual([]);
  }, 60_000);

  it.each(['SIGINT', 'SIGTERM'] as const)('removes the rule when the presenter interrupts it (%s)', async (signal) => {
    const prod = fakeProd();
    const gateway = await fakeListener(200, '{}');
    const child = spawn('bash', ['scripts/demo.sh', 'r1'], {
      env: { ...process.env, ...prod.env, DEMO_PROD_URL: gateway, FAKE_DEGRADE: 'never' },
      detached: true,
    });
    let stdout = '';
    child.stdout.on('data', (c) => (stdout += c));
    const exited = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    for (let i = 0; i < 200 && prod.rules().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(prod.rules()).toHaveLength(1);
    process.kill(-child.pid!, signal);
    expect(await exited).not.toBe(0);
    expect(prod.rules()).toEqual([]);
    expect(stdout).not.toContain('PASS r1');
  }, 60_000);

  it('adds no rule when the host cannot be reached', async () => {
    const prod = fakeProd();
    const gateway = await fakeListener(200, '{}');
    const { code, stderr } = await demo(['r1'], { ...prod.env, DEMO_PROD_URL: gateway, DEMO_PROD_SSH: 'nobody@elsewhere' });
    expect(code).not.toBe(0);
    expect(stderr).toContain('nobody@elsewhere');
    expect(prod.log().some((l) => l.startsWith('iptables'))).toBe(false);
  }, 60_000);
});

const VENUE_ID = '11111111-1111-4111-8111-111111111111';
const BOOKING_ID = '22222222-2222-4222-8222-222222222222';
const VENUE_BODY = JSON.stringify({ id: VENUE_ID, venueManagerId: '33333333-3333-4333-8333-333333333333', name: 'Demo Hall', listed: true, roomCount: 0 });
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
      if (auth !== 'Bearer vm' && auth !== `Bearer ${jwt({ sub: 'vm@demo', roles: 'client,venue-manager' })}`) return [403, problem(403)];
      return [201, VENUE_BODY];
    }
    if (route === 'GET /venues') return [200, `[${VENUE_BODY}]`];
    if (route === `GET /venues/${VENUE_ID}`) return [200, VENUE_BODY];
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
  const serve = (listener: string) =>
    listen(async (req, res) => {
      const [status, body] = handler(listener)(req, await readBody(req));
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body);
    });
  return {
    calls,
    env: {
      DEMO_LOCAL_PUBLIC_URL: await serve('public'),
      DEMO_LOCAL_INTERNAL_URL: await serve('internal'),
      DEMO_LOCAL_RABBITMQ_URL: await serve('rabbitmq'),
      DEMO_VENUE_MANAGER_TOKEN: 'vm',
      DEMO_WRONG_ROLE_TOKEN: 'wrong',
      // The broker login falls back to places:places; a developer's shell must not change it.
      DEMO_RABBITMQ_USER: '',
      DEMO_RABBITMQ_PASSWORD: '',
    },
  };
}

// The run the report cites for I7 (Sec. continuous-integration): its test job failed on an assertion.
const GATE_RUN = '49141166944';
const MAIN_SHA = '843313450f38ce5f603cb4dcb6b588222387f18a';

// Shaped like `gh run view --json conclusion,jobs` of the real run (steps trimmed to the failing one).
const gateRun = (testsFailed: boolean) =>
  JSON.stringify({
    conclusion: 'failure',
    jobs: [
      { name: 'Secret Scan (gitleaks)', conclusion: 'success', steps: [] },
      { name: 'Typecheck & OpenAPI Lint', conclusion: testsFailed ? 'success' : 'failure', steps: [] },
      { name: 'Docker Build', conclusion: 'success', steps: [] },
      {
        name: 'Tests & Coverage (Postgres 17)',
        conclusion: testsFailed ? 'failure' : 'success',
        steps: [
          {
            name: 'Run unit and integration tests with >= 50% coverage gate',
            conclusion: testsFailed ? 'failure' : 'success',
          },
        ],
      },
    ],
  });

/**
 * Fake `docker`, `gh` and `gitleaks` on PATH: each logs its arguments to `log`. `gitleaks` exits with
 * `leaks` (1 means it found a secret). `gh` answers like the real repository: main's latest commit has
 * green run 901, a newer failed run 903 failed only lint, and GATE_RUN failed a test. FAKE_MAIN
 * (none, running, red) and FAKE_GATE (missing, lint, nolog) change that. A fake `pm-evidence`, passed as
 * DEMO_PM_EVIDENCE, logs too and exits with FAKE_PM (default 0).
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
  writeFileSync(join(dir, 'gate.json'), gateRun(true));
  writeFileSync(join(dir, 'gate-lint.json'), gateRun(false));
  // The real run's Tests line: gh prints vitest's colour codes with a literal ^[ for the escape.
  writeFileSync(
    join(dir, 'gate.log'),
    'Tests & Coverage (Postgres 17)\tRun unit and integration tests\t^[[2m      Tests ^[[22m ^[[1m^[[31m1 failed^[[39m^[[22m^[[2m | ^[[22m^[[1m^[[32m383 passed^[[39m^[[22m^[[90m (384)^[[39m\n',
  );
  writeFileSync(join(dir, 'other.log'), 'Tests & Coverage (Postgres 17)\tRun npm ci\tnpm ERR! network timeout\n');
  tool('docker', 'exit 0');
  tool(
    'gh',
    `case "$*" in
  "api repos/{owner}/{repo}/commits/main"*) echo ${MAIN_SHA} ;;
  "run list"*"--commit ${MAIN_SHA}"*)
    case "$FAKE_MAIN" in
      none) echo '[]' ;;
      running) echo '[{"databaseId":901,"status":"in_progress","conclusion":""}]' ;;
      red) echo '[{"databaseId":901,"status":"completed","conclusion":"failure"}]' ;;
      *) echo '[{"databaseId":901,"status":"completed","conclusion":"success"}]' ;;
    esac ;;
  "run list"*"--status failure"*) echo '[{"databaseId":903}]' ;;
  "run view ${GATE_RUN} --json"*)
    case "$FAKE_GATE" in
      missing) echo 'HTTP 404: Not Found' >&2; exit 1 ;;
      lint) cat '${dir}/gate-lint.json' ;;
      *) cat '${dir}/gate.json' ;;
    esac ;;
  "run view ${GATE_RUN} --log-failed"*) if [ "$FAKE_GATE" = nolog ]; then cat '${dir}/other.log'; else cat '${dir}/gate.log'; fi ;;
  "run view"*) echo "run $3: ci.yml" ;;
  "issue list"*) echo "57 OPEN Grilling Session 3" ;;
  "pr list"*) echo "147 feat/issue-129-demo-framework MERGED" ;;
esac`,
  );
  tool('gitleaks', `exit ${leaks}`);
  // scripts/pm-evidence.sh needs the full history, which CI's shallow checkout lacks; it has its own tests.
  tool('pm-evidence', 'exit ${FAKE_PM:-0}');
  return { env: { PATH: `${dir}:${process.env.PATH}`, DEMO_PM_EVIDENCE: join(dir, 'pm-evidence') }, log };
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
    const compose = `docker compose -f ${join(import.meta.dirname, '..', 'docker-compose.yml')}`;
    expect(docker).toEqual([`${compose} down`, `${compose} up -d --wait`]);
    expect(places.calls.at(-1)).toBe(`internal GET /venues/${VENUE_ID} events`);
    // The same Venue is read on both sides of the restart, so the presenter can point at one id twice.
    const read = `GET ${places.env.DEMO_LOCAL_INTERNAL_URL}/venues/${VENUE_ID} -> 200`;
    const lines = stdout.split('\n').map((line) => line.trim());
    expect(lines.filter((line) => line === read || line.startsWith('docker compose'))).toEqual([
      read,
      'docker compose down',
      'docker compose up -d --wait',
      read,
    ]);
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

  it('ci opens the green run of main\'s latest commit and the verified failed-gate run, not a newer unrelated failure', async () => {
    const places = await fakePlaces();
    const tools = fakeTools();
    const { code, stdout } = await demo(['ci'], { ...places.env, ...tools.env });
    expect(code).toBe(0);
    expect(stdout).toContain('PASS ci');
    expect(stdout).toContain(`green: CI run 901 for main's latest commit ${MAIN_SHA}`);
    expect(stdout).toContain(`failed gate: CI run ${GATE_RUN}`);
    const log = readFileSync(tools.log, 'utf8');
    expect(log).toContain('gh run view 901');
    expect(log).toContain(`gh run view ${GATE_RUN}`);
    expect(log).not.toContain('gh run view 903');
    expect(log).toContain('gitleaks git');
    expect(log).toMatch(/gh issue list/);
    expect(log).toMatch(/gh pr list --state merged/);
    // I8 runs last, at the same main commit as the green run.
    expect(log.trim().split('\n').at(-1)).toBe(`pm-evidence ${MAIN_SHA}`);
  });

  it('ci fails when the project management check fails', async () => {
    const places = await fakePlaces();
    const tools = fakeTools();
    const { code, stderr } = await demo(['ci'], { ...places.env, ...tools.env, FAKE_PM: '1' });
    expect(code).not.toBe(0);
    expect(stderr).toContain('the project management check failed');
  });

  it.each([
    ['none', `no CI run for main's latest commit ${MAIN_SHA}`],
    ['running', `CI run 901 for main's latest commit ${MAIN_SHA} is not green: in_progress`],
    ['red', `CI run 901 for main's latest commit ${MAIN_SHA} is not green: completed failure`],
  ])('ci fails when main\'s latest commit has a %s run', async (main, message) => {
    const places = await fakePlaces();
    const tools = fakeTools();
    const { code, stderr } = await demo(['ci'], { ...places.env, ...tools.env, FAKE_MAIN: main });
    expect(code).not.toBe(0);
    expect(stderr).toContain(message);
  });

  it.each([
    [{ FAKE_GATE: 'missing' }, `failed-gate run ${GATE_RUN} is missing`],
    [{ FAKE_GATE: 'lint' }, `failed-gate run ${GATE_RUN} does not qualify: its test step did not fail`],
    [{ FAKE_GATE: 'nolog' }, `failed-gate run ${GATE_RUN} does not qualify: its log shows no failing test`],
  ])('ci fails when the failed-gate evidence is not there (%o)', async (env, message) => {
    const places = await fakePlaces();
    const tools = fakeTools();
    const { code, stderr } = await demo(['ci'], { ...places.env, ...tools.env, ...env });
    expect(code).not.toBe(0);
    expect(stderr).toContain(message);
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
    const prod = await fakeProdGateway();
    const tools = fakeTools();
    const plan = await demo(['plan']);
    const safe = planRows(plan.stdout).filter((r) => r[3] === 'yes').map((r) => r[0]);
    expect(safe).toContain('scenario');
    expect(safe).toContain('health');
    expect(safe.length).toBeLessThan(RUNBOOK.length);

    const { code, stdout } = await demo(['rehearse'], { ...places.env, ...prod.env, ...tools.env });
    expect(code).toBe(0);
    expect([...stdout.matchAll(/^RUN (\S+)/gm)].map((m) => m[1])).toEqual(safe);
  });

  it('filters to one stack when a stack name is given (rehearse prod)', async () => {
    const prod = await fakeProdGateway();
    const { code, stdout } = await demo(['rehearse', 'prod'], prod.env);
    expect(code).toBe(0);
    expect([...stdout.matchAll(/^RUN (\S+)/gm)].map((m) => m[1])).toEqual(['scenario']);
  });

  it('rejects an unknown stack name passed to rehearse', async () => {
    const { code, stderr } = await demo(['rehearse', 'bogus']);
    expect(code).not.toBe(0);
    expect(stderr).toContain("unknown stack 'bogus'");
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
function fakeDocker(ps: string, services: string | null = ''): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  tempDirs.push(dir);
  const log = join(dir, 'calls');
  writeFileSync(join(dir, 'ps'), ps);
  if (services !== null) writeFileSync(join(dir, 'services'), services);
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
  return { PATH: `${dir}:${process.env.PATH}`, FAKE_DOCKER_LOG: log, DEMO_GROUP4_DIR: dir };
}

const LOCAL_SERVICES = 'postgres\nrabbitmq\nrabbitmq-init\nplaces-1\nplaces-2\nnginx\n';
const LOCAL_PS = 'postgres running 0\nrabbitmq running 0\nrabbitmq-init exited 0\nplaces-1 running 0\nplaces-2 running 0\nnginx running 0\n';

describe('demo.sh diagram (A1)', () => {
  it('shows docker compose ps and passes when every service of the Compose runs', async () => {
    const env = { ...(await localStack()), ...fakeDocker(LOCAL_PS, LOCAL_SERVICES) };
    const { code, stdout } = await demo(['diagram'], env);
    expect(stdout).toMatch(/Places replica 2\s+places-2 running/);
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

describe('demo.sh integrated (G3, A1)', () => {
  const running = [
    'gateway', 'users', 'broker', 'g1-reviews', 'g2-event-api', 'g2-event-worker',
    'g3-ticketing', 'g3-billing', 'g5-places',
  ];

  it.each(['g3-ticketing', 'g5-places'])('rejects a shared configuration missing %s', async (missing) => {
    const configured = running.filter((name) => name !== missing);
    const docker = fakeDocker(configured.map((name) => `${name} running 0`).join('\n'), configured.join('\n'));
    const { code, stderr } = await demo(['integrated'], {
      ...docker,
      DEMO_INTEGRATED_URL: await fakeListener(404, '{}'),
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain(`missing from Compose config: ${missing}`);
  });

  it.each([
    [null, 'config --services failed'],
    ['', 'config lists no services'],
  ])('fails clearly when config returns %s', async (services, message) => {
    const { code, stderr } = await demo(['integrated'], fakeDocker('gateway running 0\n', services));
    expect(code).not.toBe(0);
    expect(stderr).toContain(message);
  });

  it('names a configured service even when its container never existed', async () => {
    const docker = fakeDocker('gateway running 0\n', 'gateway\ng3-ticketing\n');
    const { code, stderr } = await demo(['integrated'], {
      ...docker,
      DEMO_INTEGRATED_URL: await fakeListener(404, '{}'),
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain('g3-ticketing (not started)');
  });

  it("refuses to run when G4's integrated stack is not up", async () => {
    const env = { DEMO_INTEGRATED_URL: DOWN_URL, ...fakeDocker('', 'gateway\n') };
    const { code, stderr } = await demo(['integrated'], env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('gateway (not started)');
  });

  it("shows docker compose ps of G4's dcn-integration project and passes when every service runs", async () => {
    const jobs = ['broker-init', 'g1-migrate', 'g2-event-migrate', 'g2-promoter-migrate'];
    const docker = fakeDocker(
      [...running.map((name) => `${name} running 0`), ...jobs.map((name) => `${name} exited 0`)].join('\n'),
      [...running, ...jobs].join('\n'),
    );
    const env = { DEMO_INTEGRATED_URL: await fakeListener(404, '{}'), ...docker };
    const { code, stdout } = await demo(['integrated'], env);
    expect(stdout).toContain('g5-places running');
    expect(stdout).toMatch(/Tickets \(G3\)\s+g3-ticketing running/);
    expect(stdout).toContain('PASS integrated');
    expect(code).toBe(0);
    const calls = readFileSync(docker.FAKE_DOCKER_LOG!, 'utf8');
    const compose = 'compose -p dcn-integration -f compose.integration.yaml';
    expect(calls).toContain(`${compose} config --services`);
    expect(calls).toContain(`${compose} ps -a --format`);
  });

  it.each([
    ['g5-places', 'restarting 1'],
    ['g5-places', 'exited 0'],
    ['g5-places', 'exited 1'],
    ['g1-migrate', 'exited 1'],
    ['broker-init', 'exited 137'],
  ])('rejects %s in state %s', async (service, state) => {
    const docker = fakeDocker(`gateway running 0\n${service} ${state}\n`, `gateway\n${service}\n`);
    const env = { DEMO_INTEGRATED_URL: await fakeListener(404, '{}'), ...docker };
    const { code, stderr } = await demo(['integrated'], env);
    expect(code).not.toBe(0);
    expect(stderr).toContain(`${service} (${state.split(' ')[0]}`);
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

  it('obtains fresh tokens for both local security checks when none are exported', async () => {
    const places = await fakePlaces();
    const env = {
      ...places.env, ...(await users('client,promoter')),
      DEMO_VENUE_MANAGER_TOKEN: '', DEMO_WRONG_ROLE_TOKEN: '',
    };
    const { code, stdout } = await demo(['security'], env);
    expect(code).toBe(0);
    expect(stdout).toContain('PASS security');
    expect(stdout).not.toContain('.sig');
    expect(places.calls).toContain(`public POST /venues Bearer ${jwt({ sub: 'p@demo', roles: 'client,promoter' })}`);
  });

  it('does not use saved accounts with a custom Users endpoint', async () => {
    const url = await fakeListener(500, '{}');
    const { code, stderr } = await demo(['tokens'], {
      ...(await localStack()), DEMO_USERS_URL: url,
      DEMO_VENUE_MANAGER_EMAIL: '', DEMO_VENUE_MANAGER_PASSWORD: '',
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain('DEMO_VENUE_MANAGER_PASSWORD');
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

// ---- Production end-to-end scenario and Gateway check (#133) ----

const EVENT_ID = '44444444-4444-4444-8444-444444444444';
const RATED_VENUE_ID = '55555555-5555-4555-8555-555555555555';

interface FakeProdOptions {
  alreadyPromoter?: boolean;
  createCharge?: boolean;
  cancelEventOnBookingCancel?: boolean;
  cancelChargeOnBookingCancel?: boolean;
  noRatings?: boolean;
  placesRating?: number;
}

/**
 * A fake G4 AWS Gateway routing `/users/login`, Places (`/venues`), G2 (`/promoters`, `/events`),
 * G3 Billing (`/venue-charges`), and G1 Reviews (`/ratings/venues`) for the `scenario` step.
 */
async function fakeProdGateway(opts: FakeProdOptions = {}): Promise<{ env: Record<string, string>; calls: string[] }> {
  const {
    alreadyPromoter = false,
    createCharge = true,
    cancelEventOnBookingCancel = true,
    cancelChargeOnBookingCancel = true,
    noRatings = false,
    placesRating = 4.5,
  } = opts;
  const calls: string[] = [];
  const vmToken = jwt({ sub: '33333333-3333-4333-8333-333333333333', roles: 'client,venue-manager' });
  const promoterToken = jwt({ sub: '66666666-6666-4666-8666-666666666666', roles: 'client,promoter' });
  let eventStatus = 'DRAFT';
  let bookingActive = false;
  let chargeStatus: string | undefined;

  const url = await listen(async (req, res) => {
    const rawBody = await readBody(req);
    const [path, query = ''] = (req.url ?? '/').split('?');
    const auth = req.headers.authorization ?? '-';
    const roleTag = auth === `Bearer ${vmToken}` ? 'vm' : auth === `Bearer ${promoterToken}` ? 'promoter' : '-';
    calls.push(`${req.method} ${path} ${roleTag}`);

    const send = (status: number, body?: unknown) => {
      res.writeHead(status, body === undefined ? undefined : { 'content-type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };

    if (req.method === 'POST' && path === '/users/login') {
      const { email } = JSON.parse(rawBody) as { email: string };
      const access_token = email === 'vm@demo' ? vmToken : promoterToken;
      return send(200, { access_token, token_type: 'Bearer' });
    }
    if (req.method === 'POST' && path === '/venues') {
      if (roleTag !== 'vm') return send(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      return send(201, { id: VENUE_ID, venueManagerId: '33333333-3333-4333-8333-333333333333', name: 'Demo Hall', listed: true, roomCount: 0 });
    }
    if (req.method === 'POST' && path === '/promoters') {
      if (roleTag !== 'promoter') return send(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      if (alreadyPromoter) return send(409, { type: '/problems/already-promoter', title: 'Already a promoter', status: 409 });
      return send(201, { promoterId: '66666666-6666-4666-8666-666666666666' });
    }
    if (req.method === 'POST' && path === '/events') {
      if (roleTag !== 'promoter') return send(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      eventStatus = 'DRAFT';
      return send(201, { eventId: EVENT_ID });
    }
    if (req.method === 'PUT' && path === `/events/${EVENT_ID}/place`) {
      if (roleTag !== 'promoter') return send(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      bookingActive = true;
      if (createCharge) chargeStatus = 'PENDING';
      return send(200, { eventId: EVENT_ID, placeId: VENUE_ID, reservationId: BOOKING_ID, placeName: 'Demo Hall', city: 'Porto' });
    }
    if (req.method === 'POST' && path === `/events/${EVENT_ID}/publish`) {
      if (roleTag !== 'promoter') return send(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      eventStatus = 'PUBLISHED';
      return send(204);
    }
    if (req.method === 'GET' && path === '/venue-charges') {
      if (roleTag !== 'promoter') return send(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      const eventId = new URLSearchParams(query).get('eventId');
      const items =
        eventId === EVENT_ID && chargeStatus !== undefined
          ? [{ chargeId: '77777777-7777-4777-8777-777777777777', bookingId: BOOKING_ID, eventId: EVENT_ID, status: chargeStatus }]
          : [];
      return send(200, { items, page: 1, pageSize: 20, total: items.length });
    }
    if (req.method === 'DELETE' && path === `/venues/${VENUE_ID}/bookings/${BOOKING_ID}`) {
      if (roleTag !== 'vm') return send(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      bookingActive = false;
      if (cancelEventOnBookingCancel) eventStatus = 'CANCELLED';
      if (cancelChargeOnBookingCancel && chargeStatus !== undefined) chargeStatus = 'CANCELLED';
      return send(204);
    }
    if (req.method === 'GET' && path === `/events/${EVENT_ID}`) {
      return send(200, { eventId: EVENT_ID, status: eventStatus });
    }
    if (req.method === 'GET' && path === `/venues/${VENUE_ID}/bookings`) {
      if (roleTag !== 'vm') return send(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      return send(200, bookingActive ? [{ id: BOOKING_ID, eventId: EVENT_ID }] : []);
    }
    if (req.method === 'GET' && path === `/venues/${VENUE_ID}`) {
      if (roleTag !== 'vm') return send(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      return send(200, { id: VENUE_ID, venueManagerId: '33333333-3333-4333-8333-333333333333', name: 'Demo Hall', listed: true, roomCount: 0 });
    }
    if (req.method === 'GET' && path === `/venues/${RATED_VENUE_ID}`) {
      if (roleTag !== 'vm') return send(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      return send(200, { id: RATED_VENUE_ID, name: 'Rated Hall', rating: placesRating });
    }
    if (req.method === 'GET' && path === '/ratings/venues') {
      return send(200, noRatings ? [] : [{ venueId: RATED_VENUE_ID, average: 4.5, count: 2, stampedAt: '2026-12-15T00:00:00Z' }]);
    }
    if (req.method === 'DELETE' && path === `/venues/${VENUE_ID}`) {
      if (roleTag !== 'vm') return send(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      return send(204);
    }
    return send(404, {});
  });

  return {
    calls,
    env: {
      DEMO_PROD_URL: url,
      DEMO_VENUE_MANAGER_EMAIL: 'vm@demo',
      DEMO_VENUE_MANAGER_PASSWORD: 'vm-secret-password',
      DEMO_PROMOTER_EMAIL: 'p@demo',
      DEMO_PROMOTER_PASSWORD: 'promoter-secret-password',
      DEMO_EVENT_TIMEOUT: '1',
    },
  };
}

describe('demo.sh scenario (G1, G2)', () => {
  it('runs all nine steps through the AWS Gateway, verifies Rating and cleans up the Venue', async () => {
    const prod = await fakeProdGateway({ alreadyPromoter: true });
    const { code, stdout, stderr } = await demo(['scenario'], prod.env);
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(stdout).toContain('PASS scenario');
    expect(prod.calls).toEqual(
      expect.arrayContaining([
        'POST /users/login -',
        'POST /venues vm',
        'POST /promoters promoter',
        'POST /events promoter',
        `PUT /events/${EVENT_ID}/place promoter`,
        `POST /events/${EVENT_ID}/publish promoter`,
        'GET /venue-charges promoter',
        `DELETE /venues/${VENUE_ID}/bookings/${BOOKING_ID} vm`,
        `GET /events/${EVENT_ID} promoter`,
        `GET /venues/${VENUE_ID}/bookings vm`,
        `GET /venues/${VENUE_ID} vm`,
        'GET /ratings/venues -',
        `GET /venues/${RATED_VENUE_ID} vm`,
        `DELETE /venues/${VENUE_ID} vm`,
      ]),
    );
  });

  it('ties both peer reactions to the one Booking and Event it cancelled (I6)', async () => {
    const prod = await fakeProdGateway();
    const { code, stdout } = await demo(['scenario'], prod.env);
    expect(code).toBe(0);
    expect(stdout).toContain(`Booking ${BOOKING_ID} of Event ${EVENT_ID} on Venue ${VENUE_ID}`);
    const after = stdout.slice(stdout.indexOf(`DELETE ${prod.env.DEMO_PROD_URL}/venues/${VENUE_ID}/bookings/${BOOKING_ID} -> 204`));
    expect(after).toContain(`G2 Event ${EVENT_ID} is CANCELLED`);
    expect(after).toContain(`G3 Billing venue charge for Booking ${BOOKING_ID} is CANCELLED`);
  });

  it('passes when G1 has no rated Venues yet', async () => {
    const prod = await fakeProdGateway({ noRatings: true });
    const { code, stdout } = await demo(['scenario'], prod.env);
    expect(code).toBe(0);
    expect(stdout).toContain('PASS scenario');
  });

  it('fails when Places cached Rating differs from G1', async () => {
    const prod = await fakeProdGateway({ placesRating: 2.0 });
    const { code, stderr } = await demo(['scenario'], prod.env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('4.5');
  });

  it('fails when G3 Billing never creates the venue charge', async () => {
    const prod = await fakeProdGateway({ createCharge: false });
    const { code, stderr } = await demo(['scenario'], prod.env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('venue charge');
  });

  it('fails when G2 Event never transitions to CANCELLED', async () => {
    const prod = await fakeProdGateway({ cancelEventOnBookingCancel: false });
    const { code, stderr } = await demo(['scenario'], prod.env);
    expect(code).not.toBe(0);
    expect(stderr).toContain('CANCELLED');
  });

  it('refuses to run without demo account credentials from the environment', async () => {
    const prod = await fakeProdGateway();
    const { code, stderr } = await demo(['scenario'], { ...prod.env, DEMO_VENUE_MANAGER_PASSWORD: '' });
    expect(code).not.toBe(0);
    expect(stderr).toContain('DEMO_VENUE_MANAGER_PASSWORD');
    expect(stderr).toContain('FAIL scenario (prod)');
    expect(prod.calls.filter((c) => c.startsWith('POST /venues'))).toEqual([]);
  });

  it('rehearse prod fails naming the failing step when scenario fails', async () => {
    const prod = await fakeProdGateway({ cancelEventOnBookingCancel: false });
    const { code, stdout, stderr } = await demo(['rehearse', 'prod'], prod.env);
    expect(code).not.toBe(0);
    expect(stdout).toContain('RUN scenario (prod)');
    expect(stderr).toContain('FAIL scenario (prod)');
  });
});

describe('docs/demo-runbook.md', () => {
  const runbookPath = 'docs/demo-runbook.md';

  it('points to demo.sh plan and repeats none of its step descriptions', async () => {
    const content = readFileSync(runbookPath, 'utf8');
    expect(content).toContain('demo.sh plan');

    const { code, stdout } = await demo(['plan']);
    expect(code).toBe(0);
    const descriptions = stdout
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(/\s+/).slice(4).join(' '));
    for (const description of descriptions) {
      expect(content).not.toContain(description);
    }
  });

  it('covers all three stacks, dashboards, and demo.sh rehearse in the pre-demo checklist', () => {
    const content = readFileSync(runbookPath, 'utf8');
    expect(content).toMatch(/production/i);
    expect(content).toMatch(/local/i);
    expect(content).toMatch(/integrated/i);
    expect(content).toMatch(/Grafana/i);
    expect(content).toContain('demo.sh rehearse');
  });

  it('assigns a timing and a speaker to every step of demo.sh plan and totals 20 minutes', async () => {
    const content = readFileSync(runbookPath, 'utf8');
    const { code, stdout } = await demo(['plan']);
    expect(code).toBe(0);
    const steps = planRows(stdout).map((row) => row[0]!);

    // Match markdown table rows of the form: | `step` | ... | M:SS | ... | Speaker |
    const tableRows = content
      .split('\n')
      .filter((line) => /^\|\s*`[a-z0-9_-]+`\s*\|/.test(line))
      .map((line) =>
        line
          .split('|')
          .slice(1, -1)
          .map((cell) => cell.trim()),
      );

    const listedSteps = tableRows.map((cells) => cells[0]!.replace(/^`|`$/g, ''));
    expect(listedSteps).toEqual(steps);

    let checksSeconds = 0;
    let scenarioSeconds = 0;
    for (const cells of tableRows) {
      const step = cells[0]!.replace(/^`|`$/g, '');
      const durationCell = cells[1] ?? '';
      const speakerCell = cells[3] ?? '';
      const match = /^(\d+):(\d{2})$/.exec(durationCell);
      expect(match, `step ${step} duration '${durationCell}' should be M:SS`).not.toBeNull();
      expect(speakerCell.length, `step ${step} must name a speaker`).toBeGreaterThan(0);

      const seconds = Number(match![1]) * 60 + Number(match![2]);
      if (step === 'scenario') {
        scenarioSeconds += seconds;
      } else {
        checksSeconds += seconds;
      }
    }

    // 5 min scenario + 10 min checks (+ 5 min Q&A = 20 min total).
    expect(scenarioSeconds).toBe(5 * 60);
    expect(checksSeconds).toBe(10 * 60);
    expect(content).toMatch(/Questions.*5:00|5\s*min.*Questions|5:00.*Q&A/i);
  });

  it('includes a Q&A ownership map naming members and marking team-fillable entries', () => {
    const content = readFileSync(runbookPath, 'utf8');
    expect(content).toMatch(/##\s+Q&A ownership map/i);
    expect(content).toContain('Alef Keuffer');
    expect(content).toContain('Afonso da Cruz Pimenta');
    expect(content).toContain('Daniella De Leon');
    expect(content).toMatch(/TBD|team to (fill|confirm)/i);
  });
});

describe('presenter controls', () => {
  function preview(...args: string[]) {
    return execFileSync('bash', ['scripts/present.sh', '--preview', ...args], { encoding: 'utf8' })
      .split('\n').filter((line) => line.startsWith('places $ ')).map((line) => line.split(' ').pop());
  }

  it('previews the short talk and can resume without repeating production', () => {
    expect(preview()).toEqual(['scenario', 'r1', 'r2', 'traffic', 'o2']);
    expect(preview('--from', 'traffic')).toEqual(['traffic', 'o2']);
  });

  it('keeps the complete presentation in runbook order', () => {
    expect(preview('--full')).toEqual(RUNBOOK.map(([name]) => name));
  });

  it('names the rubric items each cue evidences', () => {
    const cues = execFileSync('bash', ['scripts/present.sh', '--preview', '--full'], { encoding: 'utf8' })
      .split('\n').filter((line) => line.startsWith('# ['));
    expect(cues[0]).toContain('[prod] Rubric G1, G2, I6: ');
    expect(cues[1]).not.toContain('Rubric'); // health has no item
  });
});
