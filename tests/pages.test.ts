import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const fromRepo = (relativePath: string) => readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');

const repo = 'https://github.com/Alef-Keuffer/feup.devops.places';
const observability = 'https://observability.16-170-80-134.sslip.io';
const sharedOverview = `${observability}/public-dashboards/2398b82aba1cd004e8066e3d955395d3`; // gitleaks:allow (a public URL by design)

// GitHub's heading anchor: lowercase, drop punctuation other than "-" and "_", spaces to "-".
const anchor = (heading: string) => heading.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');

describe('grader panel on GitHub Pages (#195)', () => {
  const page = fromRepo('pages/index.html');
  const sections = [...page.matchAll(/<section id="([^"]+)">\s*<h2>([^<]+)<\/h2>([\s\S]*?)<\/section>/g)];

  it('has one section per rubric item with a live view, each starting with its rubric ID', () => {
    expect(sections.map(([, id]) => id)).toEqual(['o1', 'o2', 'r1', 'r2', 'i2', 'i6', 'i7', 'g1']);
    for (const [, id = '', heading] of sections) expect(heading).toMatch(new RegExp(`^${id.toUpperCase()} · `));
  });

  it('gives each section a one-line claim and a link to an existing report heading', () => {
    for (const [, id, , body = ''] of sections) {
      expect(body, id).toMatch(/<p class="claim">[^<\n]+<\/p>/);
      const report = [...body.matchAll(new RegExp(`href="${repo}/blob/main/(report/[^"#]+)#([^"]+)"`, 'g'))];
      expect(report.length, id).toBeGreaterThan(0);
      for (const [, file = '', fragment = ''] of report) {
        expect(existsSync(new URL(`../${file}`, import.meta.url)), file).toBe(true);
        const headings = [...fromRepo(file).matchAll(/^#+ (.+?)(?: \{[^}]*\})?$/gm)].map(([, h = '']) => anchor(h));
        expect(headings, `${file}#${fragment}`).toContain(fragment);
      }
    }
  });

  it('shows the live views: shared Overview, gated host, Request trace, API docs and both badges', () => {
    expect(page).toContain(`<iframe src="${sharedOverview}`);
    expect(page).toContain(`href="${sharedOverview}"`);
    expect(page).toContain(`href="${observability}/d/places-overview"`);
    expect(page).toContain(`href="${observability}/d/places-request-trace"`);
    expect(page).toContain(`href="${observability}/prometheus/targets"`);
    expect(page).toContain('href="api/"');
    for (const workflow of ['ci.yml', 'demo-smoke.yml'])
      expect(page).toContain(`src="${repo}/actions/workflows/${workflow}/badge.svg"`);
  });

  it('links to the report rubric appendix instead of copying it', () => {
    expect(page).toContain(`href="${repo}/blob/main/report/9-references-and-appendix.md#rubric-evidence"`);
    expect(page).not.toMatch(/<table/);
  });

  it('links the report PDF from the intro, next to the rubric appendix and with the README URL (#215)', () => {
    const intro = page.match(/<p class="intro">([\s\S]*?)<\/p>/)?.[1] ?? '';
    const links = [...intro.matchAll(/href="([^"]+)"/g)].map(([, href]) => href);
    expect(links).toEqual([
      `${repo}/releases/latest`,
      `${repo}/blob/main/report/9-references-and-appendix.md#rubric-evidence`,
    ]);
    expect(fromRepo('README.md')).toContain(`(${repo}/releases/latest)`);
  });

  it('holds no password', () => {
    expect(page).not.toMatch(/password|passwd|:\/\/[^/"\s]+:[^/"\s]+@/i);
  });

  it('is deployed by an Actions workflow on pushes to main, with API docs built from openapi.yaml by Redocly', () => {
    const workflow = fromRepo('.github/workflows/pages.yml');
    expect(workflow).toMatch(/^on:\s*\n\s+push:\s*\n\s+branches: \[main\]/m);
    expect(workflow).toContain('npx redocly build-docs openapi.yaml --output _site/api/index.html');
    expect(workflow).toContain('actions/upload-pages-artifact@');
    expect(workflow).toContain('actions/deploy-pages@');
    expect(workflow).toMatch(/pages: write/);
    expect(workflow).toMatch(/id-token: write/);
  });

  it('is linked from the README', () => {
    expect(fromRepo('README.md')).toContain('https://alef-keuffer.github.io/feup.devops.places/');
  });
});
