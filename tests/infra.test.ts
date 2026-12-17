import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const fromRepo = (relativePath: string) => readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');

function parseDotEnv(content: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return env;
}

describe('E.3 container, Compose, observability, and secrets configuration', () => {
  it('ships a multi-stage Node 24 Alpine Dockerfile running as non-root node user', () => {
    const dockerfile = fromRepo('Dockerfile');
    expect(dockerfile).toMatch(/FROM node:24-alpine AS builder/);
    expect(dockerfile).toMatch(/FROM node:24-alpine AS runtime/);
    expect(dockerfile).toContain('npm run build');
    expect(dockerfile).toContain('npm ci --omit=dev');
    expect(dockerfile).toContain('COPY --from=builder /app/dist ./dist');
    expect(dockerfile).toContain('COPY migrations ./migrations');
    expect(dockerfile).toMatch(/^\s*USER node\s*$/m);
    expect(dockerfile).toContain('CMD ["node", "--import", "./dist/tracing.js", "dist/server.js"]');
  });

  it('configures dual-port Nginx with active health failover on both upstreams', () => {
    const nginx = fromRepo('nginx/nginx.conf');
    expect(nginx).toMatch(/upstream places_public\s*\{[\s\S]*places-1:3000 max_fails=1 fail_timeout=5s;[\s\S]*places-2:3000 max_fails=1 fail_timeout=5s;/);
    expect(nginx).toMatch(/upstream places_internal\s*\{[\s\S]*places-1:3001 max_fails=1 fail_timeout=5s;[\s\S]*places-2:3001 max_fails=1 fail_timeout=5s;/);
    expect(nginx).toContain('proxy_next_upstream error timeout http_502 http_503 http_504;');
    expect(nginx).not.toContain('non_idempotent');
    expect(nginx).toMatch(/listen 8080;[\s\S]*proxy_pass http:\/\/places_public;/);
    expect(nginx).toMatch(/listen 8081;[\s\S]*proxy_pass http:\/\/places_internal;/);
  });

  it('defines standalone HA Compose services, named volumes, and zero hardcoded credentials', () => {
    const compose = fromRepo('docker-compose.yml');

    for (const volume of ['postgres_data:', 'rabbitmq_data:', 'loki_data:', 'tempo_data:', 'grafana_data:']) {
      expect(compose).toContain(volume);
    }
    for (const service of ['postgres:', 'rabbitmq:', 'places-1:', 'places-2:', 'nginx:', 'prometheus:', 'loki:', 'tempo:', 'grafana:']) {
      expect(compose).toContain(service);
    }
    expect(compose).toContain('image: places:local');
    expect(compose).toContain('stop_grace_period: 15s');
    expect(compose).toContain('image: postgres:17-alpine');
    expect(compose).toContain('image: rabbitmq:4-management-alpine');
    expect(compose).toContain('restart: on-failure');
    expect(compose).toContain('/health/ready');
    expect(compose).toContain('LOKI_URL: http://loki:3100');
    expect(compose).toContain('OTEL_EXPORTER_OTLP_ENDPOINT: http://tempo:4318');
    expect(compose).toContain('OTEL_SERVICE_NAME: places');

    // Secrets hygiene: every credential in Compose comes from env interpolation.
    expect(compose).toContain('POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}');
    expect(compose).toContain('RABBITMQ_DEFAULT_PASS: ${RABBITMQ_PASSWORD}');
    expect(compose).toContain('GF_SECURITY_ADMIN_PASSWORD: ${GRAFANA_ADMIN_PASSWORD}');
    expect(compose).not.toMatch(/POSTGRES_PASSWORD:\s*[^$\s]/);
    expect(compose).not.toMatch(/RABBITMQ_DEFAULT_PASS:\s*[^$\s]/);
    expect(compose).not.toMatch(/GF_SECURITY_ADMIN_PASSWORD:\s*[^$\s]/);
  });

  it('restarts production replicas after a host reboot, where a graceful shutdown exits 0', () => {
    const prod = fromRepo('docker-compose.prod.yml');
    expect(prod).toMatch(/x-places-prod: &places-prod\n(?:\s+#.*\n)*\s+restart: unless-stopped\n/);
    expect(prod).toContain('places-1: *places-prod');
    expect(prod).toContain('places-2: *places-prod');
  });

  it('configures Prometheus 5s direct replica scrapes and Grafana datasources + dashboard JSON', () => {
    const prometheus = fromRepo('observability/prometheus/prometheus.yml');
    expect(prometheus).toContain('scrape_interval: 5s');
    expect(prometheus).toContain('places-1:3001');
    expect(prometheus).toContain('places-2:3001');
    expect(prometheus).not.toContain('nginx');

    const datasources = fromRepo('observability/grafana/provisioning/datasources/datasources.yml');
    expect(datasources).toContain('url: http://prometheus:9090');
    expect(datasources).toContain('url: http://loki:3100');
    expect(datasources).toContain('url: http://tempo:3200');
    expect(datasources).toContain('datasourceUid: tempo');
    expect(datasources).toContain('trace_id');

    const tempoConfig = fromRepo('observability/tempo/tempo-config.yml');
    expect(tempoConfig).toContain('0.0.0.0:4318');
    expect(tempoConfig).toContain('0.0.0.0:4317');

    const dashboardsProvisioning = fromRepo('observability/grafana/provisioning/dashboards/dashboards.yml');
    expect(dashboardsProvisioning).toContain('path: /etc/grafana/dashboards');

    const dashboard = JSON.parse(fromRepo('observability/grafana/dashboards/places-overview.json')) as {
      panels: Array<{ title: string; type: string; targets?: Array<{ expr?: string }> }>;
    };
    const exprs = dashboard.panels.flatMap((panel) => (panel.targets ?? []).map((t) => t.expr ?? ''));
    const routeFilter = 'route!~"/health/.*|/metrics"';
    expect(exprs.some((expr) => expr.includes('http_requests_total') && expr.includes(routeFilter))).toBe(true);
    expect(exprs.some((expr) => expr.includes('http_request_errors_total') && expr.includes(routeFilter))).toBe(true);
    expect(
      exprs.some(
        (expr) =>
          expr.includes('histogram_quantile(0.95') &&
          expr.includes('http_request_duration_seconds_bucket') &&
          expr.includes(routeFilter),
      ),
    ).toBe(true);
    expect(exprs.some((expr) => expr.includes('places_outbox_pending'))).toBe(true);
    expect(
      dashboard.panels.some(
        (panel) =>
          panel.title === 'R2 · Replicas Up' &&
          panel.type === 'stat' &&
          (panel.targets ?? []).some((t) => t.expr === 'up{job="places"}'),
      ),
    ).toBe(true);
    expect(dashboard.panels.some((panel) => panel.type === 'logs' && (panel.targets ?? []).some((t) => (t.expr ?? '').includes('{application="places"}')))).toBe(true);
  });

  it('uses no template variable on the Overview, since its shared (public) dashboard sends $var uninterpolated', () => {
    const raw = fromRepo('observability/grafana/dashboards/places-overview.json');
    const dashboard = JSON.parse(raw) as { templating?: { list: unknown[] } };
    expect(dashboard.templating?.list ?? []).toEqual([]);
    expect(raw).not.toMatch(/\$\{?[a-z_]/);
  });

  it('groups the messaging counters and gauges under an "I6 · Messaging" Overview row', () => {
    const dashboard = JSON.parse(fromRepo('observability/grafana/dashboards/places-overview.json')) as {
      panels: Array<{ title: string; type: string; gridPos: { y: number }; targets?: Array<{ expr?: string }> }>;
    };
    const row = dashboard.panels.find((panel) => panel.type === 'row' && panel.title === 'I6 · Messaging');
    expect(row).toBeDefined();
    const nextRowY = Math.min(
      ...dashboard.panels.filter((panel) => panel.type === 'row' && panel.gridPos.y > row!.gridPos.y).map((panel) => panel.gridPos.y),
    );
    const rowPanels = dashboard.panels.filter(
      (panel) => panel.type !== 'row' && panel.gridPos.y > row!.gridPos.y && panel.gridPos.y < nextRowY,
    );
    const rowExprs = rowPanels.flatMap((panel) => (panel.targets ?? []).map((t) => t.expr ?? ''));
    for (const metric of [
      'places_messages_published_total',
      'places_messages_consumed_total',
      'places_rabbitmq_connected',
      'places_outbox_pending',
    ]) {
      expect(rowExprs.some((expr) => expr.includes(metric))).toBe(true);
    }
    expect(rowPanels.every((panel) => panel.title.startsWith('I6 · '))).toBe(true);
  });

  it('provisions a Request trace dashboard that finds the logs and trace of one request from var-correlation_id', () => {
    type Target = { expr?: string; query?: string; queryType?: string; datasource: { uid: string } };
    const dashboard = JSON.parse(fromRepo('observability/grafana/dashboards/places-request-trace.json')) as {
      uid: string;
      templating: { list: Array<{ name: string; type: string; hide: number; query: string; current: { value: string } }> };
      panels: Array<{
        title: string;
        type: string;
        targets: Target[];
        fieldConfig?: { overrides: Array<{ properties: Array<{ id: string; value: Array<{ url: string }> }> }> };
      }>;
    };
    // The URL /d/places-request-trace?var-correlation_id=<id> is what the report and graders use.
    expect(dashboard.uid).toBe('places-request-trace');
    expect(dashboard.templating.list).toContainEqual(expect.objectContaining({ name: 'correlation_id', type: 'textbox', hide: 0 }));
    const panel = (title: string) => dashboard.panels.find((p) => p.title === title);

    expect(panel('O2 · Logs')).toMatchObject({
      type: 'logs',
      targets: [{ datasource: { uid: 'loki' }, expr: '{application="places"} |= "$correlation_id"' }],
    });
    const matching = panel('O2 · Matching traces');
    expect(matching).toMatchObject({
      type: 'table',
      targets: [{ datasource: { uid: 'tempo' }, queryType: 'traceql', query: '{ span.correlation_id = "$correlation_id" }' }],
    });
    // Grafana's traces panel renders only a trace ID lookup, so a click on a Trace ID sets var-trace_id.
    const links = matching!.fieldConfig!.overrides.flatMap((o) => o.properties.filter((p) => p.id === 'links').flatMap((p) => p.value));
    expect(links.map((l) => l.url)).toContainEqual(
      expect.stringMatching(/^\/d\/places-request-trace\?var-correlation_id=\$\{correlation_id\}&var-trace_id=\$\{__value\.raw\}/),
    );
    const trace = dashboard.panels.find((p) => p.type === 'traces');
    expect(trace).toMatchObject({
      targets: [{ datasource: { uid: 'tempo' }, queryType: 'traceql', query: '$trace_id' }],
    });
    // With var-trace_id in the URL the spans draw on load; without it the title says what to click.
    expect(trace!.title).toMatch(/^O2 · Trace · .*click a trace ID in O2 · Matching traces/i);
    // Grafana's Tempo backend fails an empty trace ID lookup with a red "trace id is required", and a
    // hex-only value is looked up as an ID, so the default is a TraceQL search that matches nothing.
    const traceId = dashboard.templating.list.find((v) => v.name === 'trace_id');
    expect(traceId).toMatchObject({ type: 'textbox', hide: 2 });
    expect(traceId!.query).toMatch(/^\{.*\}$/);
    expect(traceId!.current.value).toBe(traceId!.query);
  });

  it.each(['places-overview.json', 'places-request-trace.json'])('prefixes every %s row and panel title with a rubric ID from the grading rubric', (file) => {
    const rubricIds = new Set(
      [...fromRepo('docs/project-grading-rubric.md').matchAll(/^- \*\*([A-Z]\d+) \(/gm)].map((match) => match[1]),
    );
    const dashboard = JSON.parse(fromRepo(`observability/grafana/dashboards/${file}`)) as {
      panels: Array<{ title: string; panels?: Array<{ title: string }> }>;
    };
    const titles = dashboard.panels.flatMap((panel) => [panel.title, ...(panel.panels ?? []).map((p) => p.title)]);
    expect(titles.length).toBeGreaterThan(0);
    for (const title of titles) {
      expect(title).toMatch(/^[A-Z]\d+ · \S/);
      expect(rubricIds).toContain(title.split(' · ')[0]);
    }
  });

  it('keeps .env ignored and provides a valid .env.example pointing at Group 4 live JWKS/issuer', () => {
    const gitignoreLines = fromRepo('.gitignore').split(/\r?\n/);
    expect(gitignoreLines).toContain('.env');
    expect(gitignoreLines).toContain('.env.*');
    expect(gitignoreLines).toContain('!.env.example');

    const env = parseDotEnv(fromRepo('.env.example'));
    expect(env.POSTGRES_USER).toBeTruthy();
    expect(env.POSTGRES_PASSWORD).toBeTruthy();
    expect(env.POSTGRES_DB).toBeTruthy();
    expect(env.RABBITMQ_USER).toBeTruthy();
    expect(env.RABBITMQ_PASSWORD).toBeTruthy();
    expect(env.GRAFANA_PORT).toBe('3000');
    expect(env.JWT_PUBLIC_KEY_PEM).toBe('');

    const config = loadConfig(env);
    expect(config.jwt.audience).toBe('dcn-event-platform');
    expect(config.jwt.issuer).toMatch(/^https:\/\/.+\.execute-api\..+\.amazonaws\.com$/);
    expect(config.jwt.jwksUri).toBe(`${config.jwt.issuer}/.well-known/jwks.json`);
  });
});
