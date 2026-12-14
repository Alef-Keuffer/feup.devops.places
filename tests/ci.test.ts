import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import vitestConfig from '../vitest.config.js';

const fromRepo = (relativePath: string) => readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');

describe('E.4 CI workflow and coverage configuration', () => {
  it('configures .github/workflows/ci.yml on push and pull_request with all required gates', () => {
    const ci = fromRepo('.github/workflows/ci.yml');
    const pkg = JSON.parse(fromRepo('package.json')) as {
      scripts?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    expect(ci).toMatch(/^on:\s*\n\s+push:\s*\n\s+pull_request:/m);
    expect(ci).toMatch(/^concurrency:\s*\n\s+group:/m);
    expect(ci).toContain('cancel-in-progress:');
    expect(ci).toContain('tsc --noEmit');
    expect(ci).toContain('npm run lint:openapi');
    expect(ci).not.toContain('npx --yes @redocly/cli');
    expect(ci).not.toContain('services:');
    expect(ci).not.toContain('DATABASE_URL:');
    expect(ci).toContain('vitest run --coverage');
    expect(ci).toContain('docker build .');
    expect(ci).toContain('fetch-depth: 0');
    expect(ci).toContain('gitleaks git');

    expect(pkg.scripts?.['lint:openapi']).toBe('redocly lint openapi.yaml');
    expect(pkg.devDependencies?.['@redocly/cli']).toBeTruthy();
  });

  it('enforces >= 50% coverage thresholds across lines, branches, functions, and statements', () => {
    const coverage = vitestConfig.test?.coverage as {
      provider?: string;
      include?: string[];
      thresholds?: { lines?: number; branches?: number; functions?: number; statements?: number };
    };

    expect(coverage?.provider).toBe('v8');
    expect(coverage?.include).toContain('src/**/*.ts');
    expect(coverage?.thresholds).toEqual({
      lines: 50,
      branches: 50,
      functions: 50,
      statements: 50,
    });
  });
});
