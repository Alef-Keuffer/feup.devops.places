import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The production stack (ADR-0013 decision 1): `docker-compose.yml` plus `docker-compose.prod.yml`.
const exec = promisify(execFile);
const repo = fileURLToPath(new URL('..', import.meta.url));
// Only `.env.example` feeds interpolation, so a variable it lacks shows up as a Compose warning.
const isolatedEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };

interface ComposeService {
  command?: string[];
  ports?: { published?: string; target: number; host_ip?: string }[];
  environment?: Record<string, string | null>;
  depends_on?: Record<string, unknown>;
}

// The Caddyfile needs every host and the observability login. The password is a throwaway, hashed at test time.
const testPassword = 'test-only';
async function caddyEnv(observabilityHost = 'observability.localhost') {
  const { stdout } = await exec('docker', ['run', '--rm', 'caddy:2.10-alpine', 'caddy', 'hash-password', '--plaintext', testPassword]);
  return [
    '-e', 'PUBLIC_HOST=public.localhost', '-e', 'INTERNAL_HOST=internal.localhost',
    '-e', `OBSERVABILITY_HOST=${observabilityHost}`, '-e', 'OBSERVABILITY_USER=grader',
    '-e', `OBSERVABILITY_PASSWORD_HASH=${stdout.trim()}`,
  ];
}

async function prodConfig() {
  const { stdout, stderr } = await exec(
    'docker',
    ['compose', '--env-file', '.env.example', '-f', 'docker-compose.yml', '-f', 'docker-compose.prod.yml', 'config', '--format', 'json'],
    { cwd: repo, env: isolatedEnv },
  );
  return { stderr, services: (JSON.parse(stdout) as { services: Record<string, ComposeService> }).services };
}

describe('production Compose stack', () => {
  // One `docker compose config` for all tests: a cold Docker CLI on a loaded CI runner can exceed the 5 s test timeout.
  let config: Awaited<ReturnType<typeof prodConfig>>;
  beforeAll(async () => {
    config = await prodConfig();
  }, 60_000);

  // ADR-0014 decision 1: the observability stack runs in production; the broker stays local-only.
  it('runs PostgreSQL, two Places replicas, Nginx, Caddy and the observability stack, but no broker', () => {
    const { services } = config;
    expect(Object.keys(services).sort()).toEqual([
      'caddy', 'grafana', 'loki', 'nginx', 'places-1', 'places-2', 'postgres', 'prometheus', 'tempo',
    ]);
  });

  it('reads only variables that .env.example lists', () => {
    const { stderr } = config;
    expect(stderr).not.toMatch(/variable is not set/);
  });

  it('publishes only Caddy, so nothing bypasses the internal allowlist', () => {
    const { services } = config;
    for (const name of ['postgres', 'nginx', 'places-1', 'places-2', 'prometheus', 'loki', 'tempo', 'grafana']) {
      expect(services[name]?.ports ?? []).toEqual([]);
    }
    expect((services.caddy?.ports ?? []).map((p) => p.target).sort()).toEqual([443, 80]);
  });

  // Over IPv6, Docker's userland proxy replaces the caller's address with the bridge gateway,
  // so the allowlist would refuse G2 and G3. IPv4 publishing keeps the real source address.
  it('publishes Caddy on IPv4 only, so the allowlist sees the caller address', () => {
    const { services } = config;
    expect((services.caddy?.ports ?? []).map((p) => p.host_ip)).toEqual(['0.0.0.0', '0.0.0.0']);
  });

  it('points the replicas at the external broker and ships their logs to Loki and traces to Tempo', () => {
    const { services } = config;
    for (const name of ['places-1', 'places-2']) {
      const service = services[name];
      expect(Object.keys(service?.depends_on ?? {}).sort()).toEqual(['loki', 'postgres', 'tempo']);
      expect(service?.environment?.RABBITMQ_URL).toMatch(/^amqps:\/\/g5-places:/);
      expect(service?.environment?.REVIEWS_URL).toBe('https://reviews-service-fhmv.onrender.com');
      expect(service?.environment?.LOKI_URL).toBe('http://loki:3100');
      expect(service?.environment?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('http://tempo:4318');
    }
  });

  // ADR-0014 decision 2: Caddy gates the observability host; Prometheus serves its UI under /prometheus/.
  it('serves the Prometheus UI under /prometheus/ on the observability host', () => {
    const { services } = config;
    expect(services.prometheus?.command).toContain('--web.external-url=https://observability.16-170-80-134.sslip.io/prometheus/');
    expect(services.prometheus?.command).toContain('--web.route-prefix=/');
    expect(services.prometheus?.command).toContain('--config.file=/etc/prometheus/prometheus.yml');
  });

  it('gives Caddy the observability host and the gate credentials from .env', () => {
    const { services } = config;
    expect(services.caddy?.environment?.OBSERVABILITY_HOST).toBe('observability.16-170-80-134.sslip.io');
    expect(services.caddy?.environment?.OBSERVABILITY_USER).toBeTruthy();
    expect(services.caddy?.environment?.OBSERVABILITY_PASSWORD_HASH).toBeTruthy();
    expect(services.grafana?.environment?.GF_SERVER_ROOT_URL).toBe('https://observability.16-170-80-134.sslip.io/');
  });

  it('records the provisioned EC2 sslip.io public and internal hosts in .env.example', () => {
    const { services } = config;
    expect(services.caddy?.environment?.PUBLIC_HOST).toBe('places.16-170-80-134.sslip.io');
    expect(services.caddy?.environment?.INTERNAL_HOST).toBe('places-internal.16-170-80-134.sslip.io');
  });
});

describe('scripts/deploy.sh', () => {
  it('documents the production EC2 host in --help and rejects wrong arity with exit code 2', async () => {
    const { stdout } = await exec('bash', ['scripts/deploy.sh', '--help'], { cwd: repo, env: isolatedEnv });
    expect(stdout).toContain('places.16-170-80-134.sslip.io');
    expect(stdout).toContain('places-internal.16-170-80-134.sslip.io');

    await expect(exec('bash', ['scripts/deploy.sh'], { cwd: repo, env: isolatedEnv })).rejects.toMatchObject({
      code: 2,
    });
  });
});

// Runs the real Caddyfile in Docker. Networks on G2's and G3's /24s let clients take their
// addresses, so the test shows both sides of the allowlist. A stand-in `nginx` names the listener it reached.
describe('Caddy production hosts', () => {
  const run = (args: string[]) => exec('docker', args, { cwd: repo });
  const id = `places-caddy-test-${process.pid}`;
  const g3Net = `${id}-g3`;
  const curl = async (ip: string, host: string, network = id, caddyIp = '51.21.190.200') => {
    const { stdout } = await run([
      'run', '--rm', '--network', network, '--ip', ip, 'curlimages/curl:8.11.1',
      '-sk', '--resolve', `${host}:443:${caddyIp}`, '-w', ' %{http_code}', `https://${host}/`,
    ]);
    return stdout;
  };

  it('sends the public host to :8080 and admits only allowlisted sources to :8081', async () => {
    const stub = 'printf ":8080 {\\n respond public\\n}\\n:8081 {\\n respond internal\\n}\\n" > /tmp/C && caddy run --adapter caddyfile --config /tmp/C';
    await run(['network', 'create', '--subnet', '51.21.190.0/24', id]);
    await run(['network', 'create', '--subnet', '13.53.98.0/24', g3Net]);
    try {
      await run(['run', '-d', '--name', `${id}-nginx`, '--network', id, '--network-alias', 'nginx', 'caddy:2.10-alpine', 'sh', '-c', stub]);
      await run([
        'run', '-d', '--name', `${id}-caddy`, '--network', id, '--ip', '51.21.190.200', ...(await caddyEnv()),
        '-v', `${repo}Caddyfile:/etc/caddy/Caddyfile:ro`, 'caddy:2.10-alpine',
      ]);
      await run(['network', 'connect', '--ip', '13.53.98.200', g3Net, `${id}-caddy`]);
      // Caddy issues its local certificates at start; wait until the public host answers.
      let first = '';
      for (let i = 0; i < 30 && !first.endsWith('200'); i++) {
        first = await curl('51.21.190.50', 'public.localhost').catch(() => '');
        if (!first.endsWith('200')) await new Promise((r) => setTimeout(r, 500));
      }
      expect(first).toBe('public 200');
      expect(await curl('51.21.190.127', 'internal.localhost')).toBe('internal 200');
      expect(await curl('13.53.98.231', 'internal.localhost', g3Net, '13.53.98.200')).toBe('internal 200');
      expect(await curl('51.21.190.50', 'internal.localhost')).toMatch(/ 403$/);
      expect(await curl('13.53.98.50', 'internal.localhost', g3Net, '13.53.98.200')).toMatch(/ 403$/);
    } finally {
      await run(['rm', '-f', `${id}-caddy`, `${id}-nginx`]).catch(() => undefined);
      await run(['network', 'rm', id, g3Net]).catch(() => undefined);
    }
  }, 120_000);
});

// ADR-0014 decision 2: one Caddy login gates Grafana (/) and the Prometheus UI (/prometheus/).
// ADR-0014 decision 3: the shared Overview's page, assets and query API stay outside the login.
// A stand-in container answers as both upstreams, echoes the path and Authorization header it got,
// and sends Grafana's default X-Frame-Options: deny.
describe('Caddy observability host', () => {
  const run = (args: string[]) => exec('docker', args, { cwd: repo });
  const id = `places-caddy-obs-test-${process.pid}`;
  const host = 'observability.localhost';
  const login = ['-u', `grader:${testPassword}`];
  const curl = async (path: string, ...args: string[]) => {
    const { stdout } = await run([
      'run', '--rm', '--network', id, 'curlimages/curl:8.11.1',
      '-sk', ...args, '--resolve', `${host}:443:172.30.99.200`, '-w', ' %{http_code}', `https://${host}${path}`,
    ]);
    return stdout;
  };
  let first = '';

  beforeAll(async () => {
    const stub =
      'printf ":3000 {\\n header X-Frame-Options deny\\n respond \\"grafana {path} auth={header.Authorization}\\"\\n}\\n:9090 {\\n respond \\"prometheus {path}\\"\\n}\\n" > /tmp/C && caddy run --adapter caddyfile --config /tmp/C';
    await run(['network', 'create', '--subnet', '172.30.99.0/24', id]);
    await run([
      'run', '-d', '--name', `${id}-upstream`, '--network', id,
      '--network-alias', 'grafana', '--network-alias', 'prometheus', 'caddy:2.10-alpine', 'sh', '-c', stub,
    ]);
    await run([
      'run', '-d', '--name', `${id}-caddy`, '--network', id, '--ip', '172.30.99.200', ...(await caddyEnv(host)),
      '-v', `${repo}Caddyfile:/etc/caddy/Caddyfile:ro`, 'caddy:2.10-alpine',
    ]);
    // Caddy issues its local certificates at start; wait until Grafana answers.
    for (let i = 0; i < 30 && !first.endsWith('200'); i++) {
      first = await curl('/', ...login).catch(() => '');
      if (!first.endsWith('200')) await new Promise((r) => setTimeout(r, 500));
    }
  }, 120_000);

  afterAll(async () => {
    await run(['rm', '-f', `${id}-caddy`, `${id}-upstream`]).catch(() => undefined);
    await run(['network', 'rm', id]).catch(() => undefined);
  }, 60_000);

  it('answers 401 without the login, and with it reaches Grafana at / and Prometheus at /prometheus/', async () => {
    // Grafana must not see the gate's Basic header, or it tries it as a Grafana login and refuses the request.
    expect(first).toBe('grafana / auth= 200');
    expect(await curl('/prometheus/targets', ...login)).toBe('prometheus /targets 200');
    expect(await curl('/')).toMatch(/ 401$/);
    expect(await curl('/prometheus/')).toMatch(/ 401$/);
    expect(await curl('/', '-u', 'grader:wrong')).toMatch(/ 401$/);
  }, 60_000);

  // The paths a shared dashboard's page loads, recorded from Grafana 11.5.2 in a browser.
  it('serves the shared Overview with no login, and keeps the rest of Grafana behind it', async () => {
    const token = '2398b82aba1cd004e8066e3d955395d3'; // gitleaks:allow (a public URL by design)
    for (const path of [
      `/public-dashboards/${token}`,
      '/public/build/app.js',
      `/api/public/dashboards/${token}`,
      `/api/public/dashboards/${token}/panels/1/query`,
      '/api/plugins/grafana-lokiexplore-app/settings',
    ]) {
      expect(await curl(path)).toBe(`grafana ${path} auth= 200`);
      // A grader who logged in sends the gate's Basic header here too; Grafana must not see it.
      expect(await curl(path, ...login)).toBe(`grafana ${path} auth= 200`);
    }
    // Anything else stays gated, including other plugin routes that run queries.
    for (const path of ['/d/places-overview', '/api/ds/query', '/api/plugins/loki/resources/labels', '/api/dashboards/uid/places-overview']) {
      expect(await curl(path)).toMatch(/ 401$/);
    }
  }, 60_000);

  // Only the shared page may be framed, and only by the grader panel's GitHub Pages origin.
  it('lets GitHub Pages frame the shared Overview, but not gated Grafana', async () => {
    const headers = async (path: string, ...args: string[]) =>
      (await curl(path, '-o', '/dev/null', '-D', '-', ...args)).toLowerCase();
    const shared = await headers('/public-dashboards/2398b82aba1cd004e8066e3d955395d3');
    expect(shared).not.toContain('x-frame-options');
    expect(shared).toContain('content-security-policy: frame-ancestors https://alef-keuffer.github.io');
    expect(await headers('/d/places-overview', ...login)).toContain('x-frame-options: deny');
  }, 60_000);
});

// ADR-0014 decision 3: the script that makes the Overview a shared dashboard, run inside a real Grafana
// provisioned from the committed dashboards, as the runbook runs it on the production host.
describe('scripts/share-overview.sh', () => {
  const run = (args: string[], input?: string) =>
    new Promise<string>((resolve, reject) => {
      const child = execFile('docker', args, { cwd: repo }, (error, stdout, stderr) =>
        error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout),
      );
      if (input !== undefined) child.stdin?.end(input);
    });
  const id = `places-share-test-${process.pid}`;

  it('makes the Overview public at its fixed token, and is safe to run again', async () => {
    const script = readFileSync(`${repo}scripts/share-overview.sh`, 'utf8');
    await run([
      'run', '-d', '--name', id, '-e', 'GF_SECURITY_ADMIN_USER=admin', '-e', 'GF_SECURITY_ADMIN_PASSWORD=test-only',
      '-e', 'GF_AUTH_ANONYMOUS_ENABLED=true', '-e', 'GF_AUTH_ANONYMOUS_ORG_ROLE=Viewer',
      '-e', 'GF_SERVER_ROOT_URL=https://observability.16-170-80-134.sslip.io/',
      '-v', `${repo}observability/grafana/provisioning/dashboards:/etc/grafana/provisioning/dashboards:ro`,
      '-v', `${repo}observability/grafana/dashboards:/etc/grafana/dashboards:ro`,
      'grafana/grafana:11.5.2',
    ]);
    try {
      const anonymous = () =>
        run(['exec', id, 'curl', '-s', 'http://localhost:3000/api/public/dashboards/2398b82aba1cd004e8066e3d955395d3']);
      let ready = '';
      for (let i = 0; i < 60 && !ready.includes('places-overview'); i++) {
        ready = await run(['exec', id, 'curl', '-s', '-u', 'admin:test-only', 'http://localhost:3000/api/search']).catch(() => '');
        if (!ready.includes('places-overview')) await new Promise((r) => setTimeout(r, 1000));
      }
      expect(await anonymous()).toContain('publicdashboards.notFound');

      const url = 'https://observability.16-170-80-134.sslip.io/public-dashboards/2398b82aba1cd004e8066e3d955395d3';
      expect(await run(['exec', '-i', id, 'sh', '-s'], script)).toContain(url);
      expect(await run(['exec', '-i', id, 'sh', '-s'], script)).toContain(url);

      const shared = JSON.parse(await anonymous()) as { dashboard: { title: string }; meta: { publicDashboardEnabled: boolean } };
      expect(shared.dashboard.title).toBe('Places — HA & Observability Overview');
      expect(shared.meta.publicDashboardEnabled).toBe(true);
    } finally {
      await run(['rm', '-f', id]).catch(() => undefined);
    }
  }, 120_000);
});
