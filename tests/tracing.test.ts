import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { trace } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import { shutdownTracing, startTracing } from '../src/tracing.js';

const execFileAsync = promisify(execFile);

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

  it('instruments ESM Express requests and injects trace_id/span_id into Pino logs via --import', async () => {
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
      const script = `
        import { once } from 'node:events';
        import express from 'express';
        import pino from 'pino';
        import { shutdownTracing } from './src/tracing.ts';

        const logs = [];
        const logger = pino({}, { write(msg) { logs.push(JSON.parse(msg)); } });
        const app = express();
        app.get('/ping', (_req, res) => {
          logger.info('handling ping');
          res.json({ ok: true });
        });
        const srv = app.listen(0, '127.0.0.1');
        await once(srv, 'listening');
        const addr = srv.address();
        await fetch('http://127.0.0.1:' + addr.port + '/ping');
        srv.close();
        await shutdownTracing();
        process.stdout.write(JSON.stringify(logs[0] ?? {}));
      `;

      const { stdout } = await execFileAsync(
        process.execPath,
        ['--import', './src/tracing.ts', '--input-type=module', '-e', script],
        {
          env: {
            ...process.env,
            OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
            OTEL_SERVICE_NAME: 'places-esm-test',
          },
        },
      );

      const logEntry = JSON.parse(stdout) as Record<string, unknown>;
      expect(logEntry.msg).toBe('handling ping');
      expect(logEntry.trace_id).toMatch(/^[0-9a-f]{32}$/);
      expect(logEntry.span_id).toMatch(/^[0-9a-f]{16}$/);
      expect(receivedPaths).toContain('/v1/traces');
    } finally {
      server.close();
    }
  }, 15_000);
});
