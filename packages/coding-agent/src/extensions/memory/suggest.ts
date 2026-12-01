/**
 * Evidence gathering and proposal prompt for the `/suggest` self-improvement command.
 *
 * Implements the harness2 `Propose` stage cheaply: pull grounded evidence out of
 * memory (recurring failures, lessons, preferences, token-waste signals, recent
 * asks), write an auditable digest, and hand the agent a ranked-proposal task.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryIndexRow, MemoryStore } from "./store.ts";
import { todayDateString } from "./sync.ts";

export interface SuggestRunOptions {
	focus?: string;
	limit: number;
	days: number;
	evidenceOnly: boolean;
}

export type SuggestArgsResult = { kind: "ok"; options: SuggestRunOptions } | { kind: "error"; message: string };

export interface SuggestEvidence {
	markdown: string;
	itemCount: number;
	recurringFailureCount: number;
}

const MAX_PROPOSALS = 8;
const SECTION_LIMIT = 6;
const MAX_SIGNATURES = 5;
const SNIPPET_CHARS = 120;

/**
 * Collapse a failure message to a stable signature so repeated failures group
 * together regardless of ids, paths, numbers, or hex values.
 */
export function normalizeFailureSignature(text: string): string {
	return text
		.toLowerCase()
		.replace(/#\d+/g, "")
		.replace(/0x[0-9a-f]+/g, "<hex>")
		.replace(/\b[0-9a-f]{8,}\b/g, "<id>")
		.replace(/(?:[a-z]:)?[\\/][\w./-]{2,}/gi, "<path>")
		.replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
		.replace(/[^a-z<> ]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 90);
}

function short(text: string, max = SNIPPET_CHARS): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function formatRows(rows: MemoryIndexRow[]): string[] {
	return rows.map((r) => {
		const tags = r.tags.length > 0 ? ` [${r.tags.map((t) => `#${t}`).join(" ")}]` : "";
		return `- #${r.id} ${r.kind} · ~${r.tokenEst} tok${tags} · ${short(r.title, 90)} — ${short(r.snippet, SNIPPET_CHARS)}`;
	});
}

function recurringFailures(store: MemoryStore, opts: SuggestRunOptions): { lines: string[]; count: number } {
	const sinceMs = Date.now() - opts.days * 24 * 60 * 60 * 1000;
	const rows = store.searchIndex({ query: "", kind: "bug", sinceMs, limit: 50 });
	if (rows.length === 0) return { lines: [], count: 0 };

	const groups = new Map<string, { ids: number[]; sample: string }>();
	for (const row of rows) {
		const signature = normalizeFailureSignature(`${row.title} ${row.snippet}`);
		if (!signature) continue;
		const group = groups.get(signature);
		if (group) group.ids.push(row.id);
		else groups.set(signature, { ids: [row.id], sample: short(`${row.title}: ${row.snippet}`, 130) });
	}

	const ranked = [...groups.values()].sort((a, b) => b.ids.length - a.ids.length).slice(0, MAX_SIGNATURES);
	const lines = ranked.map((g) => `- [x${g.ids.length}] ${g.sample} — ids ${g.ids.map((id) => `#${id}`).join(", ")}`);
	return { lines, count: ranked.filter((g) => g.ids.length > 1).length };
}

/**
 * Assemble a bounded evidence bundle from the memory store plus caller-supplied
 * session facts (recent asks, context pressure). Never exceeds a few KB.
 */
export function gatherEvidence(
	store: MemoryStore,
	opts: SuggestRunOptions,
	project: string,
	sessionFacts: string[],
	openScratchpad: string[],
): SuggestEvidence {
	const sinceMs = Date.now() - opts.days * 24 * 60 * 60 * 1000;
	const failures = recurringFailures(store, opts);
	const lessons = store.searchIndex({ query: "", kind: "lesson", sinceMs, limit: SECTION_LIMIT });
	const decisions = store.searchIndex({ query: "", kind: "decision", sinceMs, limit: SECTION_LIMIT });
	const preferences = store.searchIndex({ query: "", kind: "preference", sinceMs, limit: SECTION_LIMIT });
	const waste = store.searchIndex({ query: "CCR hash archived", sinceMs, limit: 3 });
	const stats = store.stats();

	const sections: string[] = [`# Memory Evidence`, `Window: last ${opts.days} days · project: ${project || "(none)"}`];

	if (sessionFacts.length > 0) {
		sections.push("", "## Session pressure", ...sessionFacts.map((f) => `- ${f}`));
	}

	sections.push("", `## Recurring failures (${failures.lines.length} signature(s))`);
	sections.push(...(failures.lines.length > 0 ? failures.lines : ["- none recorded"]));

	sections.push("", `## Lessons (${lessons.length})`);
	sections.push(...(lessons.length > 0 ? formatRows(lessons) : ["- none recorded"]));

	sections.push("", `## Decisions (${decisions.length})`);
	sections.push(...(decisions.length > 0 ? formatRows(decisions) : ["- none recorded"]));

	sections.push("", `## Stated preferences (${preferences.length})`);
	sections.push(...(preferences.length > 0 ? formatRows(preferences) : ["- none recorded"]));

	sections.push("", `## Token-waste signals (${waste.length})`);
	sections.push(...(waste.length > 0 ? formatRows(waste) : ["- none recorded"]));

	sections.push("", `## Open scratchpad (${openScratchpad.length})`);
	sections.push(...(openScratchpad.length > 0 ? openScratchpad.map((item) => `- ${item}`) : ["- empty"]));

	sections.push(
		"",
		`## Store totals`,
		`- entries: ${stats.totalEntries} (${stats.curatedEntries} curated, ${stats.observations} observations)`,
		`- CCR blobs: ${stats.ccrBlobs} (${Math.round(stats.ccrBytes / 1024)} KB archived)`,
	);

	const itemCount =
		failures.lines.length +
		lessons.length +
		decisions.length +
		preferences.length +
		waste.length +
		openScratchpad.length;

	return {
		markdown: sections.join("\n"),
		itemCount,
		recurringFailureCount: failures.count,
	};
}

/**
 * Build the proposal task. Enforces evidence grounding, ACE-style itemised
 * deltas, explicit risk/probe fields, and a no-edit proposal turn.
 */
export function buildSuggestPrompt(
	evidence: SuggestEvidence,
	opts: SuggestRunOptions,
	digestPath: string,
	project: string,
): string {
	const focus = opts.focus ? `\nFocus: ${opts.focus}. Deprioritise everything outside it.` : "";
	return [
		"Improve your own harness. The evidence below was pulled from persistent memory (SQLite FTS5 over MEMORY.md, SCRATCHPAD.md, daily logs, and captured tool observations). Treat it as ground truth; never invent evidence.",
		"",
		evidence.markdown,
		"",
		`## Task${focus}`,
		`Propose at most ${opts.limit} ranked improvements for this harness (${project || "current workspace"}).`,
		"",
		"Rules:",
		"1. Every proposal must cite at least one evidence id (#12) or open scratchpad item. No evidence, no proposal: write `Insufficient evidence.` and stop instead of guessing.",
		"2. One idea per bullet, ACE style: itemised add/remove deltas, never a monolithic prompt rewrite.",
		"3. Label each proposal `Area: harness` (system prompt, APPEND_SYSTEM.md, STANDARDS.md, skills, tools, keybindings, built-in extensions under packages/coding-agent) or `Area: workflow` (AGENTS.md rules, reusable scripts, recurring commands).",
		"4. Each proposal needs: **Problem** (evidence ids), **Change** (exact file and exact text to add or remove), **Effect** (cost / tokens / correctness / latency), **Risk** (what it could break, how to revert), **Probe** (cheapest check that it helped).",
		"5. Rank by impact x confidence / effort. Skip anything already covered by an existing rule.",
		"6. End with one line: `Recommended next step: <the single change to do first>`.",
		"",
		"This is a proposal turn: do not edit files. Wait for approval.",
		`Evidence digest saved at ${digestPath} so a later run can diff against it.`,
	].join("\n");
}

/**
 * Persist the evidence bundle under `memory/suggestions/` for auditing and diffing.
 */
export function writeSuggestionDigest(
	memoryDir: string,
	opts: SuggestRunOptions,
	evidence: SuggestEvidence,
	project: string,
): string {
	const dir = join(memoryDir, "suggestions");
	mkdirSync(dir, { recursive: true });
	const slug =
		(opts.focus ?? "all")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "") || "all";
	const fileName = `${todayDateString()}-${slug}.md`;
	const header = [
		`<!-- /suggest · ${new Date().toISOString()} · project: ${project || "(none)"} · window: ${opts.days}d -->`,
		"",
		evidence.markdown,
		"",
	].join("\n");
	writeFileSync(join(dir, fileName), header, "utf8");
	return `suggestions/${fileName}`;
}

/**
 * Parse `/suggest` arguments: `--focus <area>`, `--limit <n>`, `--days <n>`,
 * `--evidence-only`. Bare text is shorthand for `--focus`.
 */
export function parseSuggestArgs(raw: string): SuggestArgsResult {
	const options: SuggestRunOptions = { limit: 5, days: 30, evidenceOnly: false };
	let rest = ` ${raw} `;

	const takeValue = (flag: string): string | undefined => {
		const m = new RegExp(`\\s--${flag}(?:=|\\s+)(\\S+)`, "i").exec(rest);
		if (!m) return undefined;
		rest = rest.replace(m[0], " ");
		return m[1];
	};

	const focus = takeValue("focus");
	const limitRaw = takeValue("limit");
	const daysRaw = takeValue("days");
	if (/\s--evidence-only(?=\s|$)/i.test(rest)) {
		options.evidenceOnly = true;
		rest = rest.replace(/\s--evidence-only(?=\s|$)/i, " ");
	}

	if (focus) options.focus = focus.slice(0, 60);
	if (limitRaw !== undefined) {
		const parsed = Number.parseInt(limitRaw, 10);
		if (!Number.isFinite(parsed) || parsed < 1) {
			return { kind: "error", message: `--limit needs a positive number, got "${limitRaw}".` };
		}
		options.limit = Math.min(parsed, MAX_PROPOSALS);
	}
	if (daysRaw !== undefined) {
		const parsed = Number.parseInt(daysRaw, 10);
		if (!Number.isFinite(parsed) || parsed < 1) {
			return { kind: "error", message: `--days needs a positive number, got "${daysRaw}".` };
		}
		options.days = Math.min(parsed, 3650);
	}

	const leftover = rest.trim();
	if (leftover.startsWith("--")) {
		return {
			kind: "error",
			message: `Unknown flag "${leftover.split(/\s+/)[0]}". Supported: --focus <area>, --limit <n>, --days <n>, --evidence-only.`,
		};
	}
	if (leftover && !options.focus) options.focus = leftover.replace(/\s+/g, " ").slice(0, 60);
	return { kind: "ok", options };
}
