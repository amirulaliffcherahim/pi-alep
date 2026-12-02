---
name: github-work
description: Work on GitHub issues and PRs of this repo (investigate, fix, review, changelog, comment, commit, push, close).
---

# Working on GitHub issues and PRs

The repo's prompt templates in `.pi/prompts/` (two directories above this skill) define the workflow. Read the matching template in full and follow it. Where a template says `$ARGUMENTS` or `$@`, substitute the issue or PR number or URL from the request, and any extra instructions the user gave.

| Request | Template |
|---|---|
| Investigate, analyze, or fix an issue | `.pi/prompts/is.md` |
| Review a pull request | `.pi/prompts/pr.md` |
| Wrap up issue or PR work: changelog, final comment, commit, push, close | `.pi/prompts/wr.md` |

Rules:

- `is.md` analyzes and proposes only. Implement only when the user asks for it, then keep following AGENTS.md (checks, tests, changelog rules).
- `pr.md` never checks out or switches to the PR branch. Inspect with `gh pr view`, `gh pr diff`, `gh api`, and `git show <ref>:<path>` against fetched refs only.
- Run `wr.md` only when the user asks to wrap up, commit, or push. Post at most one final GitHub comment per session, ending with the exact disclaimer line it specifies.
- Comments: write the body to a temp file and post with `gh issue comment --body-file` / `gh pr comment --body-file`, never multi-line markdown via `--body`.
- New issues: add every matching `pkg:*` label (`pkg:agent`, `pkg:ai`, `pkg:coding-agent`, `pkg:tui`).
- Closing from a commit: repeat the keyword per issue (`closes #1, closes #2`); a shared keyword (`closes #1, #2`) only closes the first.
- When a request spans several steps, for example "fix issue X and wrap it up", read every template involved before starting.
