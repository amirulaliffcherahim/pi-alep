/**
 * Markdown file management (`MEMORY.md`, `SCRATCHPAD.md`, `daily/<YYYY-MM-DD>.md`),
 * one-way sync into SQLite FTS5, and KV-cache-safe always-on context builder.
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripPrivateTags } from "./privacy.ts";
import type { MemoryEntryInput, MemoryKind, MemoryStore } from "./store.ts";

export const ALWAYS_ON_MAX_CHARS = 1800;

export function todayDateString(now = new Date()): string {
	const yyyy = now.getFullYear();
	const mm = String(now.getMonth() + 1).padStart(2, "0");
	const dd = String(now.getDate()).padStart(2, "0");
	return `${yyyy}-${mm}-${dd}`;
}

export function ensureMemoryDirs(memoryDir: string): {
	memoryDir: string;
	dailyDir: string;
	suggestionsDir: string;
	longTermPath: string;
	scratchpadPath: string;
	dbPath: string;
} {
	const dailyDir = join(memoryDir, "daily");
	const suggestionsDir = join(memoryDir, "suggestions");
	mkdirSync(dailyDir, { recursive: true });
	mkdirSync(suggestionsDir, { recursive: true });
	return {
		memoryDir,
		dailyDir,
		suggestionsDir,
		longTermPath: join(memoryDir, "MEMORY.md"),
		scratchpadPath: join(memoryDir, "SCRATCHPAD.md"),
		dbPath: join(memoryDir, "memory.db"),
	};
}

function inferKindFromSection(heading: string, body: string, fallback: MemoryKind): MemoryKind {
	const combined = `${heading} ${body}`.toLowerCase();
	if (combined.includes("#decision")) return "decision";
	if (combined.includes("#lesson")) return "lesson";
	if (combined.includes("#preference")) return "preference";
	if (combined.includes("#bug")) return "bug";
	if (combined.includes("handoff")) return "handoff";
	if (combined.includes("#fact") || combined.includes("#state")) return "fact";
	return fallback;
}

/**
 * Split a Markdown file into heading-delimited chunks for FTS5 indexing.
 */
export function parseMarkdownSections(
	markdown: string,
	fallbackKind: MemoryKind,
	createdAt: number,
): MemoryEntryInput[] {
	const clean = stripPrivateTags(markdown);
	if (!clean) return [];

	const lines = clean.split(/\r?\n/);
	const sections: MemoryEntryInput[] = [];
	let currentHeading = "";
	let buffer: string[] = [];

	const flush = () => {
		const body = buffer.join("\n").trim();
		if (!body && !currentHeading) return;
		const content = currentHeading ? `${currentHeading}\n${body}`.trim() : body;
		if (!content) return;
		const title = (currentHeading || body.split("\n")[0] || "Memory note").replace(/^#+\s*/, "").trim();
		sections.push({
			kind: inferKindFromSection(title, content, fallbackKind),
			title: title.slice(0, 140),
			content,
			createdAt,
		});
	};

	for (const line of lines) {
		if (/^#{2,3}\s+/.test(line)) {
			flush();
			currentHeading = line.trim();
			buffer = [];
		} else {
			buffer.push(line);
		}
	}
	flush();
	return sections;
}

/**
 * Sync `MEMORY.md`, `SCRATCHPAD.md`, and `daily/*.md` into the SQLite FTS5 index.
 */
export function syncMarkdownFilesToStore(memoryDir: string, store: MemoryStore): number {
	const paths = ensureMemoryDirs(memoryDir);
	let totalIndexed = 0;

	if (existsSync(paths.longTermPath)) {
		const raw = readFileSync(paths.longTermPath, "utf8");
		const sections = parseMarkdownSections(raw, "fact", Date.now());
		totalIndexed += store.replaceSourceFileEntries("MEMORY.md", sections);
	}

	if (existsSync(paths.scratchpadPath)) {
		const raw = readFileSync(paths.scratchpadPath, "utf8");
		const sections = parseMarkdownSections(raw, "note", Date.now());
		totalIndexed += store.replaceSourceFileEntries("SCRATCHPAD.md", sections);
	}

	if (existsSync(paths.dailyDir)) {
		const dailyFiles = readdirSync(paths.dailyDir)
			.filter((f) => f.endsWith(".md"))
			.sort();
		for (const file of dailyFiles) {
			const raw = readFileSync(join(paths.dailyDir, file), "utf8");
			const match = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(file);
			const ts = match ? Date.parse(`${match[1]}T12:00:00Z`) || Date.now() : Date.now();
			const sections = parseMarkdownSections(raw, "note", ts);
			totalIndexed += store.replaceSourceFileEntries(`daily/${file}`, sections);
		}
	}

	// `/suggest` digests are part of memory: past proposals must stay searchable.
	if (existsSync(paths.suggestionsDir)) {
		const suggestionFiles = readdirSync(paths.suggestionsDir)
			.filter((f) => f.endsWith(".md"))
			.sort()
			.slice(-30);
		for (const file of suggestionFiles) {
			const raw = readFileSync(join(paths.suggestionsDir, file), "utf8");
			const sections = parseMarkdownSections(raw, "note", Date.now());
			totalIndexed += store.replaceSourceFileEntries(`suggestions/${file}`, sections);
		}
	}

	return totalIndexed;
}

export function appendToMemoryMarkdown(
	memoryDir: string,
	target: "long_term" | "daily",
	content: string,
	mode: "append" | "overwrite" = "append",
	dateStr = todayDateString(),
): { filePath: string; relativePath: string; cleaned: string } {
	const paths = ensureMemoryDirs(memoryDir);
	const cleaned = stripPrivateTags(content).trim();
	const relativePath = target === "long_term" ? "MEMORY.md" : `daily/${dateStr}.md`;
	const filePath = target === "long_term" ? paths.longTermPath : join(paths.dailyDir, `${dateStr}.md`);

	if (!cleaned) {
		return { filePath, relativePath, cleaned };
	}

	if (target === "long_term" && mode === "overwrite") {
		writeFileSync(filePath, `${cleaned}\n`, "utf8");
	} else {
		const prefix = existsSync(filePath) && readFileSync(filePath, "utf8").trim().length > 0 ? "\n\n" : "";
		appendFileSync(filePath, `${prefix}${cleaned}\n`, "utf8");
	}

	return { filePath, relativePath, cleaned };
}

export function readMemoryMarkdown(
	memoryDir: string,
	target: "long_term" | "scratchpad" | "daily" | "list",
	dateStr = todayDateString(),
): string {
	const paths = ensureMemoryDirs(memoryDir);
	if (target === "list") {
		const files = existsSync(paths.dailyDir)
			? readdirSync(paths.dailyDir)
					.filter((f) => f.endsWith(".md"))
					.sort()
					.reverse()
			: [];
		return files.length > 0 ? files.join("\n") : "(no daily logs yet)";
	}
	const filePath =
		target === "long_term"
			? paths.longTermPath
			: target === "scratchpad"
				? paths.scratchpadPath
				: join(paths.dailyDir, `${dateStr}.md`);
	if (!existsSync(filePath)) return `(${target} file does not exist yet)`;
	return readFileSync(filePath, "utf8").trim() || `(${target} file is empty)`;
}

export type ScratchpadAction = "add" | "done" | "undo" | "clear_done" | "list";

export function applyScratchpadAction(
	memoryDir: string,
	action: ScratchpadAction,
	text?: string,
): { output: string; changed: boolean } {
	const paths = ensureMemoryDirs(memoryDir);
	const raw = existsSync(paths.scratchpadPath) ? readFileSync(paths.scratchpadPath, "utf8") : "# Scratchpad\n";
	const lines = raw.split(/\r?\n/);

	if (action === "list") {
		const items = lines.filter((l) => /^- \[[ xX]\] /.test(l.trim()));
		return { output: items.length > 0 ? items.join("\n") : "(scratchpad is empty)", changed: false };
	}

	if (action === "add") {
		const cleaned = stripPrivateTags(text ?? "")
			.replace(/\s+/g, " ")
			.trim();
		if (!cleaned) return { output: "Nothing to add (empty or private-only text).", changed: false };
		const next = `${raw.trimEnd()}\n- [ ] ${cleaned}\n`;
		writeFileSync(paths.scratchpadPath, next, "utf8");
		return { output: `Added: - [ ] ${cleaned}`, changed: true };
	}

	if (action === "clear_done") {
		const kept = lines.filter((l) => !/^- \[[xX]\] /.test(l.trim()));
		const removed = lines.length - kept.length;
		writeFileSync(paths.scratchpadPath, `${kept.join("\n").trimEnd()}\n`, "utf8");
		return { output: `Cleared ${removed} completed item(s).`, changed: removed > 0 };
	}

	const needle = (text ?? "").trim().toLowerCase();
	if (!needle) return { output: `Missing text substring for '${action}'.`, changed: false };

	let changed = false;
	const updated = lines.map((line) => {
		if (changed) return line;
		const trimmed = line.trim();
		if (action === "done" && trimmed.startsWith("- [ ] ") && trimmed.toLowerCase().includes(needle)) {
			changed = true;
			return line.replace("- [ ] ", "- [x] ");
		}
		if (action === "undo" && /^- \[[xX]\] /.test(trimmed) && trimmed.toLowerCase().includes(needle)) {
			changed = true;
			return line.replace(/^- \[[xX]\] /, "- [ ] ");
		}
		return line;
	});

	if (!changed) return { output: `No matching scratchpad item found for "${text}".`, changed: false };
	writeFileSync(paths.scratchpadPath, `${updated.join("\n").trimEnd()}\n`, "utf8");
	return { output: `Updated scratchpad (${action}): "${text}"`, changed: true };
}

/**
 * Open scratchpad items (`- [ ] ...`) in file order, bounded to `limit`.
 */
export function recentOpenScratchpadItems(memoryDir: string, limit = 8): string[] {
	const paths = ensureMemoryDirs(memoryDir);
	if (!existsSync(paths.scratchpadPath)) return [];
	const items: string[] = [];
	for (const line of readFileSync(paths.scratchpadPath, "utf8").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("- [ ] ")) continue;
		items.push(trimmed);
		if (items.length >= limit) break;
	}
	return items;
}

/**
 * Build a strictly bounded, KV-cache-safe always-on memory header.
 *
 * Rules upheld:
 * - Zero timestamps, UUIDs, or volatile counters (preserves KV-cache prefix).
 * - Capped at `ALWAYS_ON_MAX_CHARS` (prevents Context Rot & Lost-in-the-Middle).
 * - Points the agent to 3-layer progressive disclosure (`memory_search` ->
 *   `memory_timeline` -> `memory_get`) instead of dumping full history.
 */
export function buildStableAlwaysOnContext(memoryDir: string, maxChars = ALWAYS_ON_MAX_CHARS): string {
	const openItems = recentOpenScratchpadItems(memoryDir, 8);

	const parts: string[] = [
		"## Memory (Progressive Disclosure)",
		"Use `memory_search` first (compact index), `memory_timeline` for surrounding context, and `memory_get` to fetch full entries only by selected IDs. Use `memory_write` for durable facts/decisions and `memory_retrieve` for compacted CCR hashes. Never persist secrets; wrap sensitive text in `<private>...</private>`.",
	];

	if (openItems.length > 0) {
		parts.push("", "### Open Scratchpad", ...openItems.slice(0, 8));
	}
	const joined = parts.join("\n");
	if (joined.length <= maxChars) return joined;
	return `${joined.slice(0, maxChars - 3)}...`;
}
