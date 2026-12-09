# Contributing & AI Workflow

All Delivery 2 implementation tracks (`#61`–`#65` and their sub-issues) merge into `main` via pull requests. Because the team uses coding agents across different editors/CLIs, everyone follows the same skill-driven workflow using [`mattpocock/skills`](https://github.com/mattpocock/skills).

## 1. Install `mattpocock/skills` (30-second setup)

Pick the command for the coding agent you use:

- **Claude Code:**
  ```sh
  claude plugin install mattpocock-skills@claude-plugins-official
  ```
- **Codex:**
  ```sh
  codex plugin marketplace add mattpocock/skills
  codex plugin add mattpocock-skills@mattpocock
  ```
- **GitHub Copilot (CLI / VS Code):**
  ```sh
  copilot plugin marketplace add mattpocock/skills
  copilot plugin install mattpocock-skills@mattpocock
  ```
  In VS Code, you can alternatively run **Chat: Install Plugin From Source** with `https://github.com/mattpocock/skills`.
- **Gemini CLI:**
  ```sh
  gemini skills install https://github.com/mattpocock/skills.git --path skills/engineering
  gemini skills install https://github.com/mattpocock/skills.git --path skills/productivity
  ```
- **Cursor, OpenCode, Windsurf, or any other agent:**
  ```sh
  npx skills@latest add mattpocock/skills -a <agent>  # omit -a to choose interactively
  ```

> **Do not run `/setup-matt-pocock-skills`.** This repo already has `AGENTS.md`, `GLOSSARY.md`, `CODING_STANDARDS.md`, `docs/adr/`, and `docs/agents/` committed and configured.

Verify you also have the GitHub CLI authenticated (`gh auth status`) so skills can read issues and open PRs.

## 2. How to work a Delivery 2 track

1. **Claim one parent track (`#62`, `#63`, `#64`, or `#65`)** by assigning yourself on GitHub. Each parent track maps to your demo Q&A ownership area.
2. **Wait for blockers to merge.** All Track B–E sub-issues depend on Track A (`#61`), and some sub-issues depend on earlier slices in the same track. Pull the latest `main` before creating your branch.
3. **Work one sub-issue per fresh agent session** on a feature branch (never push directly to `main`):
   ```sh
   git checkout main && git pull --ff-only
   git checkout -b feat/issue-<number>-<short-slug>
   ```
4. **Invoke `/implement` explicitly** (never just paste a vague summary). `implement` has `disable-model-invocation: true`, so **you** must trigger it:
   - Start with `/implement #<sub-issue>` and include any suggested prompt comment posted on that sub-issue.
   - `/implement` fetches the GitHub issue, drives `tdd` where appropriate, runs typechecking and tests, and automatically runs `/code-review` (two parallel subagents: **Standards** against `CODING_STANDARDS.md` + Fowler smells, and **Spec** against the issue, `openapi.yaml`, and ADRs) before committing.
5. **Fix review findings and verify locally** before opening a PR:
   - Address any hard violations from `/code-review`.
   - Confirm typecheck, tests, coverage, and `npx @redocly/cli lint openapi.yaml` pass.
   - Open your PR with `/pr` (referencing `Closes #<sub-issue>` or `Part of #<parent>` as appropriate).
6. **Own your diff for the demo Q&A.** Read and understand the SQL queries, transactions, auth checks, or Docker/CI configs your agent produced before merging.

## 3. Repo-local checks and skills

This repository also ships two project-specific skills under `.agents/skills/` (symlinked into `.claude/skills/` for Claude Code):

- **Delivery 2 rubric audit (`/delivery-2-check`):** `.agents/skills/delivery-2-check/SKILL.md` and `.agents/skills/delivery-2-check/check.sh`.
- **Report consistency check (`/consistency-check`):** `.agents/skills/consistency-check/SKILL.md` and `.agents/skills/consistency-check/check.sh`.

On Windows, enable Developer Mode and clone with `git clone -c core.symlinks=true` so `.claude/skills/*` symlinks check out properly.
