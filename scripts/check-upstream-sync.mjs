#!/usr/bin/env node
/**
 * Compare this fork against the upstream pi release and report what a merge would cost.
 *
 * Usage:
 *   node scripts/check-upstream-sync.mjs               # latest stable upstream release
 *   node scripts/check-upstream-sync.mjs --against v1.8.0
 *   node scripts/check-upstream-sync.mjs --json        # machine-readable report
 *   node scripts/check-upstream-sync.mjs --no-fetch    # use already-fetched refs
 *
 * Exit codes: 0 = up to date, 1 = update available, 2 = error.
 *
 * Read-only: fetches upstream refs, never touches the working tree. Conflicts come from
 * `git merge-tree` (git >= 2.38), so no worktree and no index are created.
 */

import { execFileSync, spawnSync } from "node:child_process";

const UPSTREAM_URL = "https://github.com/earendil-works/pi.git";
const UPSTREAM_REMOTE = "upstream";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const noFetch = args.includes("--no-fetch");
const againstIndex = args.indexOf("--against");
const against = againstIndex === -1 ? undefined : args[againstIndex + 1];

function git(gitArgs, options = {}) {
	return execFileSync("git", gitArgs, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options }).trim();
}

function tryGit(gitArgs) {
	try {
		return git(gitArgs);
	} catch {
		return undefined;
	}
}

function fail(message) {
	process.stderr.write(`${message}\n`);
	process.exit(2);
}

function semver(tag) {
	const match = /^v(\d+)\.(\d+)\.(\d+)$/u.exec(tag);
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function compareSemver(a, b) {
	for (let i = 0; i < 3; i += 1) {
		if (a[i] !== b[i]) return a[i] - b[i];
	}
	return 0;
}

/** Package a changed path belongs to: `packages/<name>`, `apps/<name>`, or `(root)`. */
function scopeOf(path) {
	const match = /^(?:packages|apps)\/([^/]+)\//u.exec(path);
	return match ? `${path.split("/")[0]}/${match[1]}` : "(root)";
}

function groupScopes(paths) {
	const counts = new Map();
	for (const path of paths) {
		const scope = scopeOf(path);
		counts.set(scope, (counts.get(scope) ?? 0) + 1);
	}
	return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function changedFiles(from, to) {
	const out = tryGit(["diff", "--name-only", from, to]);
	return out ? out.split("\n").filter(Boolean) : [];
}

/** Lines from the newest upstream release's notes, limited to the sections a merge cares about. */
function changelogHighlights(tag) {
	const files = ["packages/coding-agent/CHANGELOG.md", "packages/ai/CHANGELOG.md", "packages/tui/CHANGELOG.md"];
	const wanted = ["New Features", "Breaking Changes"];
	const entries = [];
	const seen = new Set();
	for (const file of files) {
		const body = tryGit(["show", `${tag}:${file}`]);
		if (!body) continue;
		const lines = body.split("\n");
		const start = lines.findIndex((line) => line.startsWith("## ["));
		if (start === -1) continue;
		let section;
		for (const line of lines.slice(start + 1)) {
			if (line.startsWith("## [")) break;
			const heading = /^### (.+)$/u.exec(line);
			if (heading) {
				section = heading[1].trim();
				continue;
			}
			if (!section || !wanted.includes(section)) continue;
			const bullet = /^- (.+)$/u.exec(line);
			if (!bullet) continue;
			const text = bullet[1].replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1").replace(/\*\*/gu, "");
			const display = text.length > 160 ? `${text.slice(0, 157)}...` : text;
			// The same note repeats across package changelogs, often reworded at the tail.
			const key = display.slice(0, 120);
			if (seen.has(key)) continue;
			seen.add(key);
			entries.push({ file, section, text: display });
		}
	}
	return entries;
}

function ensureUpstream() {
	if (!tryGit(["remote", "get-url", UPSTREAM_REMOTE])) git(["remote", "add", UPSTREAM_REMOTE, UPSTREAM_URL]);
	if (noFetch) return;
	try {
		git(["fetch", "--force", "--tags", UPSTREAM_REMOTE], { stdio: ["ignore", "pipe", "pipe"] });
	} catch (error) {
		fail(`git fetch ${UPSTREAM_REMOTE} failed: ${error.stderr || error.message}`);
	}
}

function resolveTarget() {
	if (against) {
		const commit = tryGit(["rev-parse", "--verify", `${against}^{commit}`]);
		if (!commit) fail(`Unknown ref: ${against}`);
		return { ref: against, commit };
	}
	const tags = git(["tag", "-l", "v*"])
		.split("\n")
		.filter((tag) => semver(tag));
	if (tags.length === 0) fail(`No upstream release tags found; run without --no-fetch to fetch ${UPSTREAM_URL}.`);
	tags.sort((a, b) => compareSemver(semver(a), semver(b)));
	const ref = tags[tags.length - 1];
	return { ref, commit: git(["rev-parse", "--verify", `${ref}^{commit}`]) };
}

/** Conflicted paths a merge of `targetCommit` into HEAD would leave. Exit 1 is "merged with conflicts". */
function conflictTrial(targetCommit) {
	const result = spawnSync("git", ["merge-tree", "--write-tree", "--name-only", "HEAD", targetCommit], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.status !== 0 && result.status !== 1) fail(`git merge-tree failed: ${result.stderr || result.status}`);
	const [treeLine, ...rest] = result.stdout.split("\n");
	if (!/^[0-9a-f]{40,64}$/u.test(treeLine?.trim() ?? "")) fail("Unexpected git merge-tree output.");
	const blank = rest.indexOf("");
	return { tree: treeLine.trim(), paths: (blank === -1 ? rest : rest.slice(0, blank)).filter(Boolean) };
}

function buildReport() {
	ensureUpstream();
	const target = resolveTarget();
	const head = git(["rev-parse", "HEAD"]);
	const base = tryGit(["merge-base", head, target.commit]);
	if (!base) fail("No common history with upstream; this is not a fork of pi.");
	const behindCommits = Number(git(["rev-list", "--count", `${base}..${target.commit}`]));
	const ours = changedFiles(base, head);
	const theirs = changedFiles(base, target.commit);
	const theirsSet = new Set(theirs);
	const overlap = ours.filter((path) => theirsSet.has(path));
	const trial = conflictTrial(target.commit);
	return {
		upstream: { ref: target.ref, commit: target.commit },
		fork: { head, base, baseTag: tryGit(["describe", "--tags", "--abbrev=0", base]) ?? base.slice(0, 12) },
		updateAvailable: behindCommits > 0,
		behindCommits,
		upstreamFiles: theirs.length,
		forkFiles: ours.length,
		overlapFiles: overlap.length,
		conflicts: trial.paths,
		conflictScopes: groupScopes(trial.paths),
		overlapScopes: groupScopes(overlap),
		highlights: changelogHighlights(target.ref),
	};
}

function printReport(report) {
	const lines = [`upstream ${report.upstream.ref} (${report.upstream.commit.slice(0, 10)})`];
	if (!report.updateAvailable) {
		lines.push("fork is up to date with that release");
		process.stdout.write(`${lines.join("\n")}\n`);
		return;
	}
	lines.push(`fork base ${report.fork.baseTag} (${report.fork.base.slice(0, 10)}), ${report.behindCommits} commits behind`);
	lines.push(
		`upstream touched ${report.upstreamFiles} files; fork touched ${report.forkFiles}; overlap ${report.overlapFiles}; merge conflicts ${report.conflicts.length}`,
	);
	if (report.overlapScopes.length > 0) {
		lines.push("", "overlap by scope:");
		for (const [scope, count] of report.overlapScopes.slice(0, 12)) lines.push(`  ${String(count).padStart(3)}  ${scope}`);
	}
	if (report.conflicts.length > 0) {
		lines.push("", "conflicts:");
		for (const path of report.conflicts) lines.push(`  ${path}`);
	}
	for (const section of [...new Set(report.highlights.map((entry) => entry.section))]) {
		lines.push("", `${section} in ${report.upstream.ref}:`);
		for (const entry of report.highlights.filter((item) => item.section === section)) lines.push(`  - ${entry.text}`);
	}
	process.stdout.write(`${lines.join("\n")}\n`);
}

const report = buildReport();
process.stdout.write(asJson ? `${JSON.stringify(report, null, 2)}\n` : `${printReport(report) ?? ""}`);
process.exit(report.updateAvailable ? 1 : 0);
