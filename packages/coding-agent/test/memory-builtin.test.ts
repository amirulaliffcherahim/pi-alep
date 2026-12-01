import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { builtInExtensions } from "../src/extensions/index.ts";
import { createMemoryExtension } from "../src/extensions/memory/index.ts";
import { detectVolatilePrefixTokens, stripPrivateTags } from "../src/extensions/memory/privacy.ts";
import { MemoryStore } from "../src/extensions/memory/store.ts";
import {
	buildSuggestPrompt,
	gatherEvidence,
	normalizeFailureSignature,
	parseSuggestArgs,
	writeSuggestionDigest,
} from "../src/extensions/memory/suggest.ts";
import {
	ALWAYS_ON_MAX_CHARS,
	appendToMemoryMarkdown,
	applyScratchpadAction,
	buildStableAlwaysOnContext,
	syncMarkdownFilesToStore,
} from "../src/extensions/memory/sync.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-memory-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("built-in memory extension", () => {
	it("is registered in builtInExtensions as a replaceable built-in", () => {
		const entry = builtInExtensions.find((ext) => typeof ext !== "function" && ext.name === "memory");
		expect(entry).toBeDefined();
		if (entry && typeof entry !== "function") {
			expect(entry.builtin).toBe(true);
			expect(entry.replaceable).toBe(true);
		}
	});

	it("registers all 6 memory tools and the /memory command", () => {
		const registerCommand = vi.fn();
		const registerTool = vi.fn();
		const on = vi.fn();
		const pi = { registerCommand, registerTool, on } as unknown as ExtensionAPI;

		createMemoryExtension({ memoryDir: makeTempDir() })(pi);

		const tools = registerTool.mock.calls.map((c) => (c[0] as { name?: string }).name);
		expect(tools).toEqual([
			"memory_search",
			"memory_timeline",
			"memory_get",
			"memory_write",
			"scratchpad",
			"memory_retrieve",
		]);
		expect(registerCommand.mock.calls.map((c) => c[0])).toContain("memory");
		expect(registerCommand.mock.calls.map((c) => c[0])).toContain("suggest");
	});

	it("strips nested and unclosed <private> tags in O(n) without leaking secrets", () => {
		expect(stripPrivateTags("keep <private>secret <private>nested</private> still secret</private> visible")).toBe(
			"keep  visible",
		);
		expect(stripPrivateTags("before <memory-private>unclosed secret token")).toBe("before");
		expect(stripPrivateTags("plain text with no tags")).toBe("plain text with no tags");
	});

	it("detects KV-cache-busting volatile tokens without mutating text", () => {
		const sample =
			"id=550e8400-e29b-41d4-a716-446655440000 ts=2026-12-01T10:42:39Z hash=0123456789abcdef0123456789abcdef";
		const findings = detectVolatilePrefixTokens(sample);
		expect(findings.map((f) => f.kind)).toEqual(["uuid", "iso_timestamp", "hex_hash"]);
	});

	it("supports 3-layer progressive disclosure (search -> timeline -> get) and observation dedup", () => {
		const store = new MemoryStore(":memory:");
		try {
			const e1 = store.addEntry({
				kind: "decision",
				title: "Use SQLite FTS5 for memory",
				content: "We chose native node:sqlite FTS5 with BM25 and recency decay. #decision [[memory-arch]]",
				project: "pi-alep",
				createdAt: 1_700_000_000_000,
			});
			const e2 = store.addEntry({
				kind: "observation",
				title: "edit store.ts",
				content:
					"Updated FTS5 tokenizer to porter unicode61 in packages/coding-agent/src/extensions/memory/store.ts",
				project: "pi-alep",
				createdAt: 1_700_000_010_000,
			});
			// Near-duplicate observation should deduplicate to e2.
			const e2Dup = store.addEntry({
				kind: "observation",
				title: "edit store.ts",
				content:
					"Updated FTS5 tokenizer to porter unicode61 in packages/coding-agent/src/extensions/memory/store.ts!",
				project: "pi-alep",
				createdAt: 1_700_000_020_000,
			});
			const e3 = store.addEntry({
				kind: "lesson",
				title: "Never mutate system prompt",
				content: "Mutating system prompts busts KV-cache prefix hits. #lesson",
				project: "pi-alep",
				createdAt: 1_700_000_030_000,
			});

			expect(e1 && !e1.deduplicated).toBe(true);
			expect(e2 && !e2.deduplicated).toBe(true);
			expect(e2Dup?.deduplicated).toBe(true);
			expect(e2Dup?.id).toBe(e2?.id);
			expect(e3 && !e3.deduplicated).toBe(true);

			// Layer 1: compact index search
			const hits = store.searchIndex({ query: "SQLite FTS5", project: "pi-alep", limit: 5 });
			expect(hits.length).toBeGreaterThanOrEqual(1);
			expect(hits[0].id).toBe(e1?.id);
			expect(hits[0].tags).toContain("decision");

			// Layer 2: timeline around e2
			const tl = store.timeline(e2!.id, 1, 1);
			expect(tl.map((r) => r.id)).toEqual([e1!.id, e2!.id, e3!.id]);

			// Layer 3: fetch full entries for selected IDs only
			const full = store.getByIds([e1!.id, e3!.id]);
			expect(full).toHaveLength(2);
			expect(full[0].links).toContain("memory-arch");
			expect(full[1].content).toContain("KV-cache");
		} finally {
			store.close();
		}
	});

	it("archives and retrieves CCR blobs with <private> stripping", () => {
		const store = new MemoryStore(":memory:");
		try {
			const put = store.putBlob("header line\n<private>API_KEY=secret</private>\nfooter line", "bash");
			expect(put).not.toBeNull();
			const got = store.getBlob(put!.hash);
			expect(got).not.toBeNull();
			expect(got?.content).toBe("header line\n\nfooter line");
			expect(got?.content).not.toContain("API_KEY");
		} finally {
			store.close();
		}
	});

	it("syncs Markdown memory files, manages scratchpad, and builds KV-cache-safe always-on context", () => {
		const dir = makeTempDir();
		appendToMemoryMarkdown(dir, "long_term", "### OAuth Rule\nNever hardcode OAuth client secrets. #decision");
		applyScratchpadAction(dir, "add", "Verify pi-alep built-in memory");
		applyScratchpadAction(dir, "add", "Completed task");
		applyScratchpadAction(dir, "done", "Completed task");
		writeFileSync(join(dir, "daily", "2026-12-01.md"), "### Daily Note\nBuilt SQLite FTS5 memory store.\n", "utf8");

		const store = new MemoryStore(join(dir, "memory.db"));
		try {
			const indexed = syncMarkdownFilesToStore(dir, store);
			expect(indexed).toBeGreaterThanOrEqual(3);

			const hits = store.searchIndex({ query: "OAuth client secrets" });
			expect(hits.length).toBeGreaterThanOrEqual(1);
			expect(hits[0].sourceFile).toBe("MEMORY.md");
		} finally {
			store.close();
		}

		const header = buildStableAlwaysOnContext(dir);
		expect(header.length).toBeLessThanOrEqual(ALWAYS_ON_MAX_CHARS);
		expect(header).toContain("Verify pi-alep built-in memory");
		expect(header).not.toContain("Completed task");
		// Must have zero KV-cache-busting volatile tokens!
		expect(detectVolatilePrefixTokens(header)).toEqual([]);
	});

	it("groups failures into stable signatures and builds grounded /suggest evidence", () => {
		expect(normalizeFailureSignature("bash: ENOENT /home/a/x.ts line 42 failed at 0x9f3a")).toBe(
			normalizeFailureSignature("bash: ENOENT /home/b/y.ts line 77 failed at 0x11bc"),
		);
		expect(normalizeFailureSignature("TypeError: x is undefined")).not.toBe(
			normalizeFailureSignature("SyntaxError: unexpected token"),
		);

		const dir = makeTempDir();
		appendToMemoryMarkdown(dir, "long_term", "### Rule\nPin negations in compactors. #lesson");
		applyScratchpadAction(dir, "add", "Add /suggest command");

		const store = new MemoryStore(join(dir, "memory.db"));
		try {
			const now = Date.now();
			for (const id of [1, 2, 3]) {
				store.addEntry({
					kind: "bug",
					title: "bash failed",
					content: `ENOENT /tmp/file-${id}.ts line ${id * 10} failed`,
					project: "pi-alep",
					createdAt: now + id,
				});
			}
			syncMarkdownFilesToStore(dir, store);

			const opts = { limit: 4, days: 30, evidenceOnly: false };
			const evidence = gatherEvidence(
				store,
				opts,
				"pi-alep",
				["context 1200 of 200000 tokens (1%)"],
				["- [ ] Add /suggest command"],
			);
			expect(evidence.itemCount).toBeGreaterThan(0);
			expect(evidence.recurringFailureCount).toBe(1);
			expect(evidence.markdown).toContain("[x3]");
			expect(evidence.markdown).toContain("Add /suggest command");

			const digest = writeSuggestionDigest(dir, opts, evidence, "pi-alep");
			expect(digest.startsWith("suggestions/")).toBe(true);

			const prompt = buildSuggestPrompt(evidence, opts, digest, "pi-alep");
			expect(prompt).toContain("Propose at most 4 ranked improvements");
			expect(prompt).toContain("do not edit files");
			expect(detectVolatilePrefixTokens(prompt)).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("parses /suggest flags and rejects unknown ones", () => {
		const defaults = parseSuggestArgs("");
		expect(defaults.kind).toBe("ok");
		if (defaults.kind === "ok") {
			expect(defaults.options.limit).toBe(5);
			expect(defaults.options.days).toBe(30);
		}

		const focused = parseSuggestArgs("cost --limit 9 --days 7 --evidence-only");
		expect(focused.kind).toBe("ok");
		if (focused.kind === "ok") {
			expect(focused.options.focus).toBe("cost");
			expect(focused.options.limit).toBe(8);
			expect(focused.options.days).toBe(7);
			expect(focused.options.evidenceOnly).toBe(true);
		}

		expect(parseSuggestArgs("--bogus").kind).toBe("error");
		expect(parseSuggestArgs("--limit 0").kind).toBe("error");
	});
});
