import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// scripts/pm-evidence.sh (I8, report Sec. "Project management (I8)") run on a throwaway Git history,
// with a fake `gh` that plays GitHub's merged pull requests and issues.
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'pm-evidence.sh');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Identities as the real history has them; .mailmap merges the aliases.
const ALEF = ['Alef Keuffer', 'alef@example.org'];
const ALEF_NOREPLY = ['Alef Keuffer', '56977642+Alef-Keuffer@users.noreply.github.com'];
const DANIELLA = ['ddaniellaleon', 'daniella.deleon@utp.ac.pa'];
// GitHub recorded Daniella's web merges under Alef's no-reply address with her name.
const DANIELLA_WEB = ['Daniella De León', '56977642+Alef-Keuffer@users.noreply.github.com'];
const AFONSO = ['Afonso Pimenta', 'afonsocpimenta04@gmail.com'];
const AFONSO_NOREPLY = ['Afonso Pimenta', '161599758+APimenta4@users.noreply.github.com'];
const SERGIO = ['Sergio Almeida', 'sergioalmeida29.05@gmail.com'];
const ALMAHMUD = ['almahmudsarker', 'almahmuds427@gmail.com'];

/** A Git repository whose main branch is built by the helpers below. */
function history() {
  const dir = temp('pm-history-');
  const git = (args: string[], who = ALEF) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: who[0],
        GIT_AUTHOR_EMAIL: who[1],
        GIT_COMMITTER_NAME: who[0],
        GIT_COMMITTER_EMAIL: who[1],
      },
    }).trim();
  git(['init', '-q', '-b', 'main']);
  const h = {
    dir,
    git,
    /** A change committed straight to main. */
    direct(subject: string, who = ALEF) {
      git(['commit', '-q', '--allow-empty', '-m', subject], who);
      return h;
    },
    /** A squash merge: one commit on main whose subject ends in (#n). */
    squash(n: number, who = ALEF) {
      return h.direct(`feat: change ${n} (#${n})`, who);
    },
    /** A merge commit of a branch with one commit, as GitHub's merge button writes it. */
    merge(n: number, who = ALEF, merger = who) {
      git(['checkout', '-q', '-b', `pr-${n}`]);
      git(['commit', '-q', '--allow-empty', '-m', `feat: branch work for ${n}`], who);
      git(['checkout', '-q', 'main']);
      git(['merge', '-q', '--no-ff', `pr-${n}`, '-m', `Merge pull request #${n} from org/pr-${n}`], merger);
      return h;
    },
    head: () => git(['rev-parse', 'HEAD']),
  };
  return h;
}

interface Issue {
  number: number;
  state: string;
  assignees: string[];
}

const ALL_ASSIGNED: Issue[] = [
  { number: 1, state: 'closed', assignees: ['Alef-Keuffer', 'daaniellaleon'] },
  { number: 2, state: 'open', assignees: ['almahmudsarker', 'SergioAlmeida29', 'APimenta4'] },
];

/**
 * A fake `gh` on PATH. It answers `--jq` filters with the output the real filter gives: GitHub's main sha,
 * one number per merged PR, "number state login,login" per issue, and the repository's address.
 */
function fakeGh(opts: { mainSha?: string; merged: number[]; issues?: Issue[] }): Record<string, string> {
  const dir = temp('pm-gh-');
  writeFileSync(join(dir, 'merged'), opts.merged.map((n) => `${n}\n`).join(''));
  writeFileSync(
    join(dir, 'issues'),
    (opts.issues ?? ALL_ASSIGNED).map((i) => `${i.number} ${i.state} ${i.assignees.join(',')}\n`).join(''),
  );
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/sh
case "$*" in
  "api repos/{owner}/{repo}/commits/main"*) echo '${opts.mainSha ?? ''}' ;;
  "api repos/{owner}/{repo} --jq .html_url") echo 'https://github.com/org/repo' ;;
  "api --paginate repos/{owner}/{repo}/pulls?state=closed"*) cat '${dir}/merged' ;;
  "api --paginate repos/{owner}/{repo}/issues?state=all"*) cat '${dir}/issues' ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`,
  );
  chmodSync(join(dir, 'gh'), 0o755);
  return { PATH: `${dir}:${process.env.PATH}` };
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function pm(cwd: string, args: string[], env: Record<string, string>): Promise<Run> {
  return new Promise((resolve) => {
    execFile('bash', [SCRIPT, ...args], { cwd, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

/** The table row for a history, as [PRs, changes, share, passes]. */
function tableRow(stdout: string, label: string): string[] {
  const line = stdout.split('\n').find((l) => l.startsWith(label));
  expect(line, `row ${label}`).toBeDefined();
  return line!.slice(label.length).trim().split(/\s+/);
}

/** Each member committed through one PR, after the initial commit and the Delivery 2 base. */
function everyMemberThroughPrs() {
  const h = history().direct('Initial commit').merge(1);
  const base = h.head();
  h.merge(2, DANIELLA).squash(3, SERGIO).squash(4, ALMAHMUD).merge(5, AFONSO);
  return { h, base };
}

describe('pm-evidence.sh', () => {
  it('counts merge commits and squash merges GitHub lists as merged, and every other first-parent commit as direct', async () => {
    const h = history()
      .direct('Initial commit')
      .merge(1)
      .squash(2, SERGIO)
      .direct('docs: record a reply')
      // #3 is an issue, not a merged PR: an uncertain match.
      .direct('docs: grilling session (#3)', ALMAHMUD)
      .merge(4, DANIELLA)
      .squash(5, AFONSO)
      // A second change naming #5 does not count #5 twice.
      .direct('fix: follow-up (#5)');
    const base = h.git(['rev-parse', 'HEAD~4']);
    const { code, stdout, stderr } = await pm(h.dir, ['main'], {
      ...fakeGh({ merged: [1, 2, 4, 5] }),
      PM_DELIVERY2_BASE: base,
    });
    // 4 of 8 changes; the branch commits inside the merges are not changes of their own.
    expect(tableRow(stdout, 'Full history')).toEqual(['4', '8', '50.00%', 'no']);
    // After the base: (#3), #4, #5 and the follow-up.
    expect(tableRow(stdout, `Delivery 2 (after ${base})`)).toEqual(['2', '4', '50.00%', 'no']);
    const direct = stdout.slice(stdout.indexOf('Direct changes'), stdout.indexOf('Uncertain'));
    expect(direct).toContain('docs: record a reply');
    expect(direct).toContain('Initial commit');
    expect(direct).not.toContain('branch work');
    const uncertain = stdout.slice(stdout.indexOf('Uncertain'), stdout.indexOf('Commits per member'));
    expect(uncertain).toContain('docs: grilling session (#3)');
    expect(uncertain).toContain('fix: follow-up (#5)');
    expect(code).not.toBe(0);
    expect(stderr).toContain('not more than 80%');
  });

  it('fails at exactly 80% and passes just above it', async () => {
    // The initial commit and four PRs, one per other member: 4/5 at main~1; one more PR makes 5/6.
    const h = history().direct('Initial commit').merge(1, DANIELLA).squash(2, SERGIO).squash(3, ALMAHMUD).merge(4, AFONSO).squash(5);
    const base = h.git(['rev-parse', 'main~4']);
    const gh = fakeGh({ merged: [1, 2, 3, 4, 5] });
    const at80 = await pm(h.dir, ['main~1'], { ...gh, PM_DELIVERY2_BASE: base });
    expect(tableRow(at80.stdout, 'Full history')).toEqual(['4', '5', '80.00%', 'no']);
    expect(at80.code).not.toBe(0);
    expect(at80.stderr).toBe('pm-evidence.sh: the full history\'s share of changes through pull requests is not more than 80%\n');
    const above = await pm(h.dir, ['main'], { ...gh, PM_DELIVERY2_BASE: base });
    expect(tableRow(above.stdout, 'Full history')).toEqual(['5', '6', '83.33%', 'yes']);
    expect(above.stderr).toBe('');
    expect(above.code).toBe(0);
  });

  it('merges each member\'s aliases with .mailmap and counts no commit twice', async () => {
    const { h, base } = everyMemberThroughPrs();
    h.squash(6, AFONSO_NOREPLY).merge(7, DANIELLA, DANIELLA_WEB).squash(8, ALEF_NOREPLY);
    const { code, stdout } = await pm(h.dir, ['main'], { ...fakeGh({ merged: [1, 2, 3, 4, 5, 6, 7, 8] }), PM_DELIVERY2_BASE: base });
    expect(code).toBe(0);
    // Alef: initial, PR 1's branch commit and merge, and #8 under his no-reply address. Daniella: two branch commits, her merge of
    // #2, and her web merge of #7 under Alef's no-reply address. Afonso: #5's two commits and #6.
    expect(stdout).toContain('Alef Keuffer (@Alef-Keuffer): commits 4,');
    expect(stdout).toContain('Daniella De León (@daaniellaleon): commits 4,');
    expect(stdout).toContain('Afonso da Cruz Pimenta (@APimenta4): commits 3,');
    expect(stdout).toContain('Sergio Miguel Cardoso Almeida (@SergioAlmeida29): commits 1,');
    expect(stdout).toContain('Al Mahmud Sarker (@almahmudsarker): commits 1,');
    expect(stdout).not.toContain('not members');
    // A representative message of each member, merges left out.
    expect(stdout).toContain('e.g. feat: change 6 (#6)');
    expect(stdout).not.toMatch(/e\.g\. Merge pull request/);
  });

  it('fails when a member has no commits', async () => {
    const h = history().direct('Initial commit').merge(1).squash(2, DANIELLA).squash(3, SERGIO).squash(4, ALMAHMUD).squash(5);
    const { code, stdout, stderr } = await pm(h.dir, ['main'], {
      ...fakeGh({ merged: [1, 2, 3, 4, 5] }),
      PM_DELIVERY2_BASE: h.git(['rev-parse', 'main~3']),
    });
    expect(stdout).toMatch(/Afonso da Cruz Pimenta \(@APimenta4\): commits 0,.*\n {4}gap: no commits/);
    expect(code).not.toBe(0);
    expect(stderr).toContain('a member has no commits');
  });

  it('lists issues without an assignee and members with no issue, without failing', async () => {
    const { h, base } = everyMemberThroughPrs();
    const issues: Issue[] = [
      { number: 1, state: 'closed', assignees: ['Alef-Keuffer', 'daaniellaleon', 'APimenta4', 'SergioAlmeida29'] },
      { number: 8, state: 'closed', assignees: [] },
      { number: 9, state: 'open', assignees: [] },
    ];
    const { code, stdout } = await pm(h.dir, ['main'], { ...fakeGh({ merged: [1, 2, 3, 4, 5], issues }), PM_DELIVERY2_BASE: base });
    expect(code).toBe(0);
    expect(stdout).toContain('Issues: 3, 1 with an assignee.');
    expect(stdout).toContain('gap: without an assignee: #8 (closed) #9 (open)');
    expect(stdout).toMatch(/Al Mahmud Sarker \(@almahmudsarker\): commits 1, issues assigned 0\n(.*\n)? {4}gap: no issue assigned/);
  });

  it('refuses an incomplete history: a shallow clone, or an origin/main behind GitHub\'s main', async () => {
    const { h, base } = everyMemberThroughPrs();
    const gh = fakeGh({ merged: [1, 2, 3, 4, 5], mainSha: h.head() });
    h.git(['update-ref', 'refs/remotes/origin/main', 'main~1']);
    const stale = await pm(h.dir, [], { ...gh, PM_DELIVERY2_BASE: base });
    expect(stale.code).not.toBe(0);
    expect(stale.stderr).toContain(`GitHub's main is ${h.head()}: run git fetch`);

    h.git(['update-ref', 'refs/remotes/origin/main', 'main']);
    const fresh = await pm(h.dir, [], { ...gh, PM_DELIVERY2_BASE: base });
    expect(fresh.code).toBe(0);
    expect(fresh.stdout).toContain('(origin/main)');

    const clone = temp('pm-shallow-');
    execFileSync('git', ['clone', '-q', '--depth', '2', `file://${h.dir}`, clone]);
    const shallow = await pm(clone, [], { ...gh, PM_DELIVERY2_BASE: base });
    expect(shallow.code).not.toBe(0);
    expect(shallow.stderr).toContain('the clone is shallow');
  });

  it('prints the report\'s figures as Markdown, in the two parts report/pm-evidence.lua fills, and shows a share below 80% without failing', async () => {
    const h = history().direct('Initial commit').merge(1).squash(2, DANIELLA).direct('docs: grilling session (#9)', SERGIO);
    const base = h.git(['rev-parse', 'main~2']);
    const issues: Issue[] = [
      { number: 1, state: 'closed', assignees: ['Alef-Keuffer'] },
      { number: 9, state: 'open', assignees: [] },
    ];
    const { code, stdout, stderr } = await pm(h.dir, ['--markdown', 'main'], {
      ...fakeGh({ merged: [1, 2], issues }),
      PM_DELIVERY2_BASE: base,
    });
    expect(stderr).toBe('');
    expect(code).toBe(0);
    const [share, members, rest] = stdout.split('\n<!-- pm-members -->\n');
    expect(rest).toBeUndefined();
    const short = h.git(['rev-parse', '--short', 'main']);
    expect(share).toContain(`at revision [\`${short}\`](https://github.com/org/repo/commit/${h.head()}):`);
    expect(share).toContain('| Full history | 2 | 4 | 50.00% |');
    expect(share).toContain(`| Delivery 2 (after \`${base}\`) | 1 | 2 | 50.00% |`);
    expect(share).toMatch(/^: Changes that reached `main` through pull requests, at `\w+` on \d+ \w+ \d{4}\. \\label\{tab:pr-share\}$/m);
    expect(share).toMatch(/2 reached `main` directly\. Uncertain matches among them: \[`\w{7}`\]\(https:\/\/github\.com\/org\/repo\/commit\/\w{40}\) `` docs: grilling session \(#9\) ``\.\n$/);
    expect(members).toContain('Alef Keuffer 3, Daniella De León 1, Al Mahmud Sarker 0, Sergio Miguel Cardoso Almeida 1 and Afonso da Cruz Pimenta 0.');
    expect(members).toContain('Assigned issues: Alef Keuffer 1, Daniella De León 0,');
    expect(members).toContain('`` feat: change 2 (#2) `` (Daniella De León);');
    expect(members).toContain('Of 2 issues, 1 have an assignee. The 1 without one are [#9](https://github.com/org/repo/issues/9) (open).');
  });
});
