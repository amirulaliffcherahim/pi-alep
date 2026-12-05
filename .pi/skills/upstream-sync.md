---
name: upstream-sync
description: Compare pi-alep against a new upstream pi release, judge merge cost, and merge it without breaking the fork's providers, extensions, and Windows behavior.
---

# Syncing pi-alep with an upstream pi release

pi-alep is a fork. `origin` is `amirulaliffcherahim/pi-alep`; `upstream` is `earendil-works/pi`.
The fork base is the upstream commit the alep commits sit on (find it with
`git merge-base HEAD upstream/main`).

## 1. Report

```bash
node scripts/check-upstream-sync.mjs                 # newest upstream release tag
node scripts/check-upstream-sync.mjs --against v1.8.0
node scripts/check-upstream-sync.mjs --json          # machine-readable
```

Exit `0` = up to date, `1` = update available, `2` = error. The script fetches
`upstream` tags, finds the merge base, and reports commits behind, files upstream
touched, files the fork touched, the overlap, and the exact conflict list from
`git merge-tree` (read-only, no worktree). `.github/workflows/upstream-sync.yml`
runs it weekly and opens a tracking issue.

Read the printed `New Features` / `Breaking Changes` before deciding.

## 2. Judge the cost

Conflict categories, from cheap to expensive:

- **modify/delete from a deliberate fork deletion.** The fork removed ~278 files in
  `packages/ai` (per-provider catalogs replaced by data-driven ones) and the
  `llama.cpp` extension. Upstream still edits those paths. Keep them deleted:
  `git rm` the path, never take upstream's side.
- **test files.** Same cause plus renamed APIs. Delete when the fork deleted the
  file, otherwise take upstream and fix imports.
- **real content conflicts.** Fork changes and upstream changes in one file. These
  need a hand merge; the usual ones are `packages/ai/src/types.ts`
  (`KnownProvider`), `packages/coding-agent/src/core/model-resolver.ts`
  (`defaultModelPerProvider`), `interactive-mode.ts`, `AGENTS.md`.

Anything that touches the fork's additions needs the fork to win: the `agy`,
`vibe`, `9router`, `venice`, and `deepseek` providers, the `memory`, `todo`,
`ask-user-question`, `advice`, `guardrails`, `attachments`, and `image`
extensions, `/usage`, `/copy`, `/export`, `/import`, `/image`, and the telegram mode.

## 3. Trial merge

Never trial-merge in the main checkout while another session may be editing it.

```bash
git worktree add --detach /tmp/sync-trial HEAD
cd /tmp/sync-trial
git merge --no-commit --no-ff upstream-v1.8.0   # or the fetched tag
git diff --name-only --diff-filter=U
```

`git merge-tree` (as the script does) gives the same list without a worktree; use the
worktree when resolving.

## 4. Resolve

```bash
git checkout --ours  <path>   # fork side (deletions, fork additions)
git checkout --theirs <path>  # upstream side (test churn we did not make)
git rm <path>                 # deliberate fork deletion upstream still edits
```

Then hand-merge the real conflicts. Rules that keep the fork working:

- `KnownProvider` keeps every fork provider id, plus whatever upstream added.
- `PREFERRED_PROVIDER_IDS` stays `["vibe", "agy", "deepseek", "9router", "venice"]`
  unless upstream renamed the mechanism itself.
- `defaultModelPerProvider` keeps an entry per fork provider; drop entries for
  providers the fork deleted, because the models no longer exist.
- The fork's `catalog/providers/index.ts` keeps only `agy`, `vibe`, `deepseek`,
  `nine-router`, `venice`. A merge that re-adds the 42 deleted catalogs undoes a
  deliberate decision.

## 5. Regenerate and verify

```bash
cd packages/ai && npm run generate-models && cd ../..   # after any catalog or types change
npm run check                                           # biome + tsc + entry graphs + install lock
npm run build                                           # only when you need dist/
node packages/coding-agent/dist/bundle/cli.js --list-models
```

Then run the built-in tests for what you touched, for example
`cd packages/coding-agent && node ../../node_modules/vitest/dist/cli.js --run test/model-resolver.test.ts`,
plus one live provider call if a provider file changed:

```bash
node packages/coding-agent/dist/bundle/cli.js --provider venice --model venice-uncensored-1-2 -p "Reply with exactly: OK"
```

## 6. Windows-specific checks

Upstream breaking changes hit this host first:

- `getShellConfig()` returns `commandTransport: "env"` for `bash.exe`; anything that
  spawns a shell from it must set `SHELL_COMMAND_ENV_VAR` instead of appending the
  command to `args`.
- The Git Bash >8 KB command fix and the `cross-spawn` 7.1.2 CVE fix are in `1.8.0`;
  do not pin those deps back.
- `SessionManager.open(path)` without `sessionDir` changed which folder `/new`,
  `/fork`, and `/clone` write into.

## 7. Land it

Commit the merge on `master`, then push. Message form:
`merge(upstream): pi v1.8.0` plus a body listing resolved-by-deletion files and every
fork behavior that changed.
