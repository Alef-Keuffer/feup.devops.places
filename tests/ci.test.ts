import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import vitestConfig from '../vitest.config.js';

const fromRepo = (relativePath: string) => readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');

describe('E.4 CI workflow and coverage configuration', () => {
  it('configures .github/workflows/ci.yml on push and pull_request with all required gates', () => {
    const ci = fromRepo('.github/workflows/ci.yml');

    expect(ci).toMatch(/^on:\s*\n\s+push:\s*\n\s+pull_request:/m);
    expect(ci).toContain('tsc --noEmit');
    expect(ci).toContain('@redocly/cli lint openapi.yaml');
    expect(ci).toContain('image: postgres:17');
    expect(ci).toContain('vitest run --coverage');
    expect(ci).toContain('docker build .');
    expect(ci).toContain('fetch-depth: 0');
    expect(ci).toContain('gitleaks git');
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

  it('deliberately fails the CI test gate before the fix commit (I7 demo)', () => {
    expect('ci-gate-before-fix').toBe('ci-gate-green');
  });
});
