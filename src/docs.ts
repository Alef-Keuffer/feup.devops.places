import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import swaggerUi from 'swagger-ui-express';

const openApiPath = fileURLToPath(new URL('../openapi.yaml', import.meta.url));

/**
 * Serves the raw `openapi.yaml` specification at `/openapi.yaml` and Swagger UI at `/`.
 */
export function docsRouter(): Router {
  const specYaml = readFileSync(openApiPath, 'utf8');
  const router = Router();
  router.get('/openapi.yaml', (_req, res) => {
    res.type('application/yaml; charset=utf-8').send(specYaml);
  });
  router.use(
    '/',
    swaggerUi.serve,
    swaggerUi.setup(undefined, {
      swaggerOptions: { url: '/docs/openapi.yaml' },
    }),
  );
  return router;
}
