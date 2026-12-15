import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const workflowPath = new URL('../.github/workflows/demo-smoke.yml', import.meta.url);
const readWorkflow = () => readFileSync(workflowPath, 'utf8');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Extracts the `run: |` block of the step with the given `id:` from demo-smoke.yml. */
function stepScript(workflow: string, id: string): string {
  const lines = workflow.split('\n');
  const idIndex = lines.findIndex((line) => line.trim() === `id: ${id}`);
  if (idIndex === -1) throw new Error(`step id '${id}' not found`);
  const runIndex = lines.findIndex((line, i) => i > idIndex && /^\s+run:\s*\|/.test(line));
  if (runIndex === -1) throw new Error(`run block for step '${id}' not found`);
  const runIndent = lines[runIndex]!.match(/^(\s*)/)![1]!.length;
  const scriptLines: string[] = [];
  for (let i = runIndex + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') {
      scriptLines.push('');
      continue;
    }
    const indent = line.match(/^(\s*)/)![1]!.length;
    if (indent <= runIndent) break;
    scriptLines.push(line.slice(runIndent + 2));
  }
  return scriptLines.join('\n');
}

function runWindowCheck(script: string, fakeDate: string, eventName: string): Promise<{ code: number; stdout: string; output: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'demo-smoke-test-'));
  tempDirs.push(dir);
  const dateBin = join(dir, 'date');
  writeFileSync(dateBin, `#!/usr/bin/env bash\necho "${fakeDate}"\n`);
  chmodSync(dateBin, 0o755);
  const outputFile = join(dir, 'github_output');
  writeFileSync(outputFile, '');

  return new Promise((resolve) => {
    execFile(
      'bash',
      ['-euo', 'pipefail', '-c', script],
      {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ''}`,
          GITHUB_EVENT_NAME: eventName,
          GITHUB_OUTPUT: outputFile,
        },
      },
      (err, stdout) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout,
          output: readFileSync(outputFile, 'utf8'),
        });
      },
    );
  });
}

describe('demo-smoke.yml workflow (#135)', () => {
  it('runs on a daily schedule and workflow_dispatch with read-only permissions', () => {
    const wf = readWorkflow();
    expect(wf).toMatch(/^on:\s*\n\s+schedule:\s*\n(?:\s+#.*\n)*\s+-\s+cron:\s*'\d+\s+\d+\s+\*\s+\*\s+\*'/m);
    expect(wf).toMatch(/^\s+workflow_dispatch:/m);
    expect(wf).toMatch(/^permissions:\s*\n\s+contents:\s*read/m);
    expect(wf).toMatch(/^concurrency:\s*\n\s+group:/m);
    expect(wf).toContain('runs-on: ubuntu-24.04');
    expect(wf).toContain('actions/checkout@v7');
    expect(wf).toContain('actions/setup-node@v7');
    expect(wf).toContain("node-version: '24'");
  });

  it('rehearses only the prod stack and preserves demo.sh default DEMO_PROD_URL when unset', () => {
    const wf = readWorkflow();
    expect(wf).toContain('scripts/demo.sh rehearse prod');
    expect(wf).toContain('DEMO_PROD_URL: ${{ vars.DEMO_PROD_URL }}');
    expect(wf).toContain('unset DEMO_PROD_URL');
    expect(wf).toContain('DEMO_RATED_VENUE_ID: ${{ vars.DEMO_RATED_VENUE_ID }}');
  });

  it('reads demo account passwords strictly from GitHub secrets', () => {
    const wf = readWorkflow();
    expect(wf).toMatch(/DEMO_VENUE_MANAGER_PASSWORD:\s*\$\{\{\s*secrets\.DEMO_VENUE_MANAGER_PASSWORD\s*\}\}/);
    expect(wf).toMatch(/DEMO_PROMOTER_PASSWORD:\s*\$\{\{\s*secrets\.DEMO_PROMOTER_PASSWORD\s*\}\}/);
    expect(wf).not.toContain('vars.DEMO_VENUE_MANAGER_PASSWORD');
    expect(wf).not.toContain('vars.DEMO_PROMOTER_PASSWORD');
    expect(wf).toContain('DEMO_VENUE_MANAGER_EMAIL:');
    expect(wf).toContain('DEMO_PROMOTER_EMAIL:');
  });

  it('runs scheduled rehearsals through 2026-12-21, skips scheduled runs after 2026-12-21, and always allows workflow_dispatch', async () => {
    const wf = readWorkflow();
    expect(wf).toContain("if: steps.window.outputs.run == 'true'");
    const script = stepScript(wf, 'window');

    const onLastDay = await runWindowCheck(script, '2026-12-21', 'schedule');
    expect(onLastDay.code).toBe(0);
    expect(onLastDay.output).toContain('run=true');

    const afterWindow = await runWindowCheck(script, '2026-12-22', 'schedule');
    expect(afterWindow.code).toBe(0);
    expect(afterWindow.output).toContain('run=false');
    expect(afterWindow.stdout).toContain('2026-12-21');

    const manualAfterWindow = await runWindowCheck(script, '2026-12-22', 'workflow_dispatch');
    expect(manualAfterWindow.code).toBe(0);
    expect(manualAfterWindow.output).toContain('run=true');
  });
});
