import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { trace } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import { shutdownTracing, startTracing } from '../src/tracing.js';

describe('OpenTelemetry tracing', () => {
  it('no-ops gracefully when OTEL_EXPORTER_OTLP_ENDPOINT is unset or blank', async () => {
    expect(startTracing({})).toBeUndefined();
    expect(startTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: '   ' })).toBeUndefined();
    await expect(shutdownTracing()).resolves.toBeUndefined();
  });

  it('starts, exports spans to OTLP HTTP endpoint, and shuts down cleanly', async () => {
    const receivedPaths: string[] = [];
    const server = createServer((req, res) => {
      receivedPaths.push(req.url ?? '');
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
      const { port } = server.address() as AddressInfo;
      const handle = startTracing({
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
        OTEL_SERVICE_NAME: 'places-test',
      });
      expect(handle).toBeDefined();

      const span = trace.getTracer('places-test').startSpan('test-span');
      span.end();

      await handle?.shutdown();
      expect(receivedPaths).toContain('/v1/traces');
    } finally {
      server.close();
    }
  }, 15_000);
});
