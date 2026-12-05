# Development Rules

Answer the question first, before editing or running implementation commands. When reacting to feedback or an audit, say whether you agree or disagree before saying what you changed.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Grep/find with offset+limit is for discovery.
- Check how sibling implementations handle the same concern before proposing a design; follow that pattern or say why you deviate.
- No `any` unless absolutely necessary.
- Tagged unions, never `in` to tell typed-union members apart. `in` is only for values of unknown type at a trust boundary (wire input, files, Node errors), feature detection, and frozen wire formats (say so in a comment).
- No runtime checks of values whose types TypeScript already guarantees. Validate only at decided trust boundaries (wire input, schema-checked arguments and params).
- Never compare values by serializing them (`JSON.stringify`, canonical JSON, joined text key). Compare by identity, else field by field. Where a text key is unavoidable (a `Map` key), build it once.
- Inline single-line helpers that have only one call site.
- Check node_modules for external API types; don't guess.
- No inline imports (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only.
- In `packages/coding-agent`, resolve package assets through helpers in `src/config.ts`, never `__dirname`.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep.
- Erasable TypeScript syntax only (Node strip-only mode) in code checked by the root config: no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`.
- Ask before removing functionality or code that appears intentional.
- No backward compatibility unless the user asks.
- Never hardcode key checks (`matchesKey(keyData, "ctrl+x")`). Add defaults to `TUI_KEYBINDINGS` or `APP_KEYBINDINGS`.
- Never edit `packages/ai/src/models.generated.ts`; update `packages/ai/catalog/` and regenerate. Including its regenerated diff alongside your files is always fine. The generated data in `packages/ai/src/providers/data/` is gitignored: never stage it.

## Reviews

When reviewers report while others are still reviewing, wait for every report, then give one report covering all of them.

## Commands

- After code changes (not docs): `npm run check` (full output). Fix all errors, warnings, and infos before committing. It does not run tests.
- `apps/p2` is outside the root check: also run `cd apps/p2 && npm run check`. p2's suite is `cd apps/p2 && npm test` (TUI tests need Node 26, browser tests need `CHROMIUM_BIN`).
- Run `npm run build` when something needs `dist/` (tests or benchmarks importing built packages, Chord's process/bundle tests, Durable's workerd suite). Never for type checking or linting.
- Never run `npm test` unless requested. Never run the full vitest suite directly (e2e tests activate on endpoint/auth env vars). Non-e2e: `./test.sh` from the repo root, or one file from the package root:
  - Vitest: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/specific.test.ts`
  - `packages/tui` (node:test): `node --test test/specific.test.ts`
- Changed or new test file: run it, iterate until it passes.
- `packages/coding-agent/test/suite/`: use `test/suite/harness.ts` + the faux provider. No real provider keys or paid tokens.
- Regression test for a GitHub issue: put the issue number in a comment next to the test.
- Ad-hoc scripts: write to a temp file, run, remove. No multi-line scripts embedded in one shell command.
- Never commit unless the user asks.

## Dependency and Install Security

- Treat dep and lockfile changes as reviewed code. Direct registry deps, including internal workspace deps, stay pinned to exact versions.
- Updating `undici`: read its changelog for the target version and evaluate impact first.
- Hydrate with `npm install --ignore-scripts`; clean/CI with `npm ci --ignore-scripts`. No lifecycle scripts unless asked.
- Dep metadata changed: refresh with `npm install --package-lock-only --ignore-scripts`.
- `packages/coding-agent/install-lock/` regen: `node scripts/generate-coding-agent-install-lock.mjs` (verify with `--check`). New deps with lifecycle scripts need review plus an explicit allowlist entry; never add one silently.
- Pre-commit blocks lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1`.

## Git

Concurrent pi sessions may edit this cwd at the same time. Git operations that touch files outside your own changes stomp their work.

- Commit only files you changed in this session. Stage explicit paths; never `git add -A` / `git add .`.
- Run `git status` first and verify what you stage.
- Message format: `{feat,fix,docs}[(ai,tui,agent,coding-agent)]: <message>`.
- Never run `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git add -A`, `git add .`, `git commit --no-verify`.
- Rebase conflict in a file you did not modify: abort and ask. Never force push.
- Closing an issue: repeat the keyword per issue (`closes #1, closes #2`).

## Scoped work: load the matching skill first

- GitHub issues, PRs, review, changelog, wrap-up: `.pi/skills/github-work.md`
- Release, publish, verify, recover: `.pi/skills/release.md`
- Chord v2 code style and slice rules (`packages/chord/src/`): `.pi/skills/chord-style.md`
- p2 plugin code: `apps/p2/docs/plugin-practices.md`; p2 web UI: `.pi/skills/p2-ui.md`
- p3 (Pi Roam): `apps/p3/docs/README.md`, then the guides it lists, in order
- Interactive-mode testing: `.pi/skills/interactive-testing.md`
- Sync with a new upstream pi release: `.pi/skills/upstream-sync.md` (`node scripts/check-upstream-sync.mjs`)

## Changelog

`packages/*/CHANGELOG.md`, one per package. New entries go under `## [Unreleased]` in `### Breaking Changes` / `### Added` / `### Changed` / `### Fixed` / `### Removed`. Read the section first, append to existing subsections, never duplicate them. Released sections are immutable. No changelog entries on branches other than `main`.

## User Override

A user instruction that conflicts with a rule in this file needs explicit confirmation first. The hard rules in `APPEND_SYSTEM.md` are never waivable.
