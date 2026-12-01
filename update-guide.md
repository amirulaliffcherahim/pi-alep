# Upstream Pi Update Guide (`master` branch only)

## Golden Rules

1. **All custom `pi-alep` work lives on `master` only.**
2. **NEVER push or open a PR to `main`.** `main` tracks upstream Pi cleanly so diffs stay obvious.
3. **Never hardcode OAuth client secrets or tokens in code.** Local `agy` OAuth credentials live outside git in `~/.pi/agent/agy-oauth.json` (or `ANTIGRAVITY_CLIENT_ID` / `ANTIGRAVITY_CLIENT_SECRET` env vars).

---

## What `pi-alep` (`master`) owns vs upstream (`main`)

Keep these custom additions intact whenever porting upstream updates:

- **Providers (`packages/ai`)**: Only `agy`, `vibe`, `deepseek`, `nine-router` (plus `faux` for tests). Upstream providers removed intentionally.
- **OAuth adapters (`packages/ai/src/auth/oauth/`)**: `agy.ts` (OOB paste-back via `antigravity.google/oauth-callback`, 2-account rotation, runtime-loaded client creds) and `vibe.ts` (Mechanism A browser sign-in + Mechanism B OIDC behind `VIBE_CLI_OIDC_ENABLED`).
- **Built-in extensions (`packages/coding-agent/src/extensions/`)**: `advice`, `ask-user-question`, `codemode`, `mcp`, `todo`, `tool-search` (`llama` removed).
- **Custom interactive features (`packages/coding-agent`)**:
  - `/copy` (raw Markdown) & `/copy chat` (WhatsApp/Teams normalized via `src/utils/copy-format.ts`)
  - Live git diff-stat footer (`footer-data-provider.ts` + `interactive-mode.ts` `tool_execution_end` hook)
  - `/usage` quota & spend history (`src/core/usage.ts`, `usage-history.ts`)
  - Telegram bot mode (`src/modes/telegram/`)
  - Slash command cleanup (`/share`, `/tree`, `/bug` removed; `/export` is JSONL-only)

---

## Step-by-Step: Pulling an Upstream Pi Update Safely

1. **Fetch upstream into `main` (without touching `master`):**
   ```bash
   git fetch upstream main
   git checkout main
   git merge --ff-only upstream/main
   ```
   *(If `upstream` remote is not added yet: `git remote add upstream <upstream-pi-repo-url>`.)*

2. **Inspect what upstream changed since our last sync:**
   ```bash
   git checkout master
   git log --oneline master..main
   git diff --stat master..main -- packages/coding-agent packages/tui packages/agent packages/ai/src/auth packages/ai/src/api
   ```

3. **Cherry-pick or port only what we want:**
   - **Clean bugfixes / core improvements** (TUI, agent loop, MCP, codemode, session handling, keybindings):
     ```bash
     git cherry-pick <commit-sha>
     ```
   - **Skip** commits that only touch deleted upstream providers (`anthropic`, `openai`, `bedrock`, `llama`, etc.) — do not re-introduce them.
   - **Merge conflicts**: Keep `pi-alep`'s provider list (`packages/ai/src/providers/all.ts`, `packages/ai/catalog/providers/index.ts`), built-in extensions (`packages/coding-agent/src/extensions/index.ts`), and slash commands (`packages/coding-agent/src/core/slash-commands.ts`).

4. **Verify before pushing `master`:**
   ```bash
   npm run check
   npm run build
   ```
   Run targeted tests for any touched package:
   ```bash
   cd packages/ai && node ../../node_modules/vitest/dist/cli.js --run test/agy-vibe-oauth-parity.test.ts test/oauth-auth.test.ts
   cd packages/coding-agent && node ../../node_modules/vitest/dist/cli.js --run test/copy-format.test.ts test/ask-user-question-builtin.test.ts test/advice-builtin.test.ts
   ```

5. **Push ONLY to `origin master`:**
   ```bash
   git push origin master
   ```
   Never run `git push origin main` or create PRs targeting `main`.
