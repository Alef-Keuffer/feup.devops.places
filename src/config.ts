import { z } from 'zod';

// Compose passes `VAR=` through as an empty string; treat that as unset.
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

const port = (fallback: number) => optional(z.coerce.number().int().min(1).max(65535)).default(fallback);

const Env = z
  .object({
    DATABASE_URL: z.string().min(1),
    PUBLIC_PORT: port(3000),
    INTERNAL_PORT: port(3001),
    JWKS_URI: optional(z.url()),
    JWT_ISSUER: z.string().min(1),
    JWT_AUDIENCE: optional(z.string()).default('dcn-event-platform'),
    JWT_PUBLIC_KEY_PEM: optional(z.string()),
    REVIEWS_URL: optional(z.url()),
    RATINGS_REFRESH_INTERVAL_MS: optional(z.coerce.number().int().min(1)).default(300_000),
    RABBITMQ_URL: optional(z.url({ protocol: /^amqps?$/ })),
    LOKI_URL: optional(z.url()),
  })
  .refine((env) => env.JWKS_URI !== undefined || env.JWT_PUBLIC_KEY_PEM !== undefined, {
    message: 'Set JWKS_URI or JWT_PUBLIC_KEY_PEM',
    path: ['JWKS_URI'],
  })
  .transform((env) => ({
    databaseUrl: env.DATABASE_URL,
    publicPort: env.PUBLIC_PORT,
    internalPort: env.INTERNAL_PORT,
    ...(env.LOKI_URL !== undefined && { lokiUrl: env.LOKI_URL }),
    jwt: {
      ...(env.JWKS_URI !== undefined && { jwksUri: env.JWKS_URI }),
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
      ...(env.JWT_PUBLIC_KEY_PEM !== undefined && { publicKeyPem: env.JWT_PUBLIC_KEY_PEM }),
    },
    ...(env.REVIEWS_URL !== undefined && { reviewsUrl: env.REVIEWS_URL }),
    ratingsRefreshIntervalMs: env.RATINGS_REFRESH_INTERVAL_MS,
    ...(env.RABBITMQ_URL !== undefined && { rabbitmqUrl: env.RABBITMQ_URL }),
  }));

export type Config = z.output<typeof Env>;

/** Validates the environment, throwing one error that names every bad variable. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = Env.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${problems.join('\n')}`);
  }
  return result.data;
}
