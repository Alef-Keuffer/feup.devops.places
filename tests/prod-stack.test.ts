import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';

// The production stack (ADR-0013 decision 1): `docker-compose.yml` plus `docker-compose.prod.yml`.
const exec = promisify(execFile);
const repo = fileURLToPath(new URL('..', import.meta.url));
// Only `.env.example` feeds interpolation, so a variable it lacks shows up as a Compose warning.
const isolatedEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };

interface ComposeService {
  ports?: { published?: string; target: number; host_ip?: string }[];
  environment?: Record<string, string | null>;
  depends_on?: Record<string, unknown>;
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

  it('runs exactly PostgreSQL, two Places replicas, Nginx and Caddy', () => {
    const { services } = config;
    expect(Object.keys(services).sort()).toEqual(['caddy', 'nginx', 'places-1', 'places-2', 'postgres']);
  });

  it('reads only variables that .env.example lists', () => {
    const { stderr } = config;
    expect(stderr).not.toMatch(/variable is not set/);
  });

  it('publishes only Caddy, so nothing bypasses the internal allowlist', () => {
    const { services } = config;
    for (const name of ['postgres', 'nginx', 'places-1', 'places-2']) {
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

  it('points the replicas at the external broker and drops the local observability endpoints', () => {
    const { services } = config;
    for (const name of ['places-1', 'places-2']) {
      const service = services[name];
      expect(Object.keys(service?.depends_on ?? {})).toEqual(['postgres']);
      expect(service?.environment?.RABBITMQ_URL).toMatch(/^amqps:\/\/g5-places:/);
      expect(service?.environment?.REVIEWS_URL).toBe('https://reviews-service-fhmv.onrender.com');
      expect(service?.environment?.LOKI_URL ?? '').toBe('');
      expect(service?.environment?.OTEL_EXPORTER_OTLP_ENDPOINT ?? '').toBe('');
    }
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
        'run', '-d', '--name', `${id}-caddy`, '--network', id, '--ip', '51.21.190.200',
        '-e', 'PUBLIC_HOST=public.localhost', '-e', 'INTERNAL_HOST=internal.localhost',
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
