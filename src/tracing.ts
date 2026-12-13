import { register } from 'node:module';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

export interface TracingHandle {
  shutdown(): Promise<void>;
}

let hookRegistered = false;

/**
 * Starts the OpenTelemetry NodeSDK when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
 * Returns a handle whose `shutdown()` flushes buffered spans, or `undefined` when tracing is disabled.
 */
export function startTracing(env: NodeJS.ProcessEnv = process.env): TracingHandle | undefined {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!endpoint) return undefined;

  if (!hookRegistered) {
    register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
    hookRegistered = true;
  }

  const tracesUrl = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() || `${endpoint.replace(/\/+$/, '')}/v1/traces`;
  const sdk = new NodeSDK({
    serviceName: env.OTEL_SERVICE_NAME?.trim() || 'places',
    traceExporter: new OTLPTraceExporter({ url: tracesUrl }),
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
      }),
    ],
  });

  sdk.start();
  return sdk;
}

let activeTracing = startTracing();

/** Flushes buffered OpenTelemetry spans and shuts down the active SDK, if any. */
export async function shutdownTracing(): Promise<void> {
  const handle = activeTracing;
  activeTracing = undefined;
  if (!handle) return;
  await handle.shutdown();
}
