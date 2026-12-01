/**
 * Built-in `memory` extension for pi-alep.
 *
 * Synthesizes patterns from harness2, RAGFlow, Claude-Mem, Headroom, and Caveman:
 * - 3-layer progressive disclosure (`memory_search` -> `memory_timeline` -> `memory_get`)
 * - SQLite FTS5 hybrid scoring (BM25 + recency decay + project boost) synced with Markdown files
 * - O(n) balanced `<private>` tag stripping on every write, observation, and CCR blob
 * - Content-addressed CCR store (`memory_retrieve`) for oversized tool outputs
 * - KV-cache-safe bounded always-on header (locked per session, zero volatile tokens)
 * - Detector-only prefix hygiene check (`/memory check`)
 */

import { basename, join } from "node:path";
import { Type } from "typebox";
import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { detectVolatilePrefixTokens, stripPrivateTags } from "./privacy.ts";
import { type MemoryIndexRow, type MemoryKind, MemoryStore } from "./store.ts";
import { buildSuggestPrompt, gatherEvidence, parseSuggestArgs, writeSuggestionDigest } from "./suggest.ts";
import {
	ALWAYS_ON_MAX_CHARS,
	appendToMemoryMarkdown,
	applyScratchpadAction,
	buildStableAlwaysOnContext,
	ensureMemoryDirs,
	readMemoryMarkdown,
	recentOpenScratchpadItems,
	syncMarkdownFilesToStore,
	todayDateString,
} from "./sync.ts";

export interface MemoryExtensionOptions {
	/** Override the memory directory (defaults to `<agentDir>/memory`). */
	memoryDir?: string;
}

const MemoryKindSchema = Type.Union(
	[
		Type.Literal("decision"),
		Type.Literal("fact"),
		Type.Literal("lesson"),
		Type.Literal("preference"),
		Type.Literal("bug"),
		Type.Literal("observation"),
		Type.Literal("handoff"),
		Type.Literal("note"),
	],
	{ description: "Entry kind classification" },
);
const CAPTURE_TOOLS = new Set(["edit", "write", "bash", "powershell"]);
const CCR_ARCHIVE_THRESHOLD_BYTES = 24 * 1024;
const OBSERVATION_SUMMARY_MAX = 420;

const SearchParamsSchema = Type.Object({
	query: Type.String({ description: "Search query (keywords, tags, file names, or concepts). Empty returns recent." }),
	kind: Type.Optional(MemoryKindSchema),
	project: Type.Optional(Type.String({ description: "Optional project name boost/filter" })),
	tag: Type.Optional(Type.String({ description: "Optional #tag filter (without #)" })),
	limit: Type.Optional(Type.Number({ description: "Max index rows to return (default 10, max 50)" })),
});

const TimelineParamsSchema = Type.Object({
	anchor_id: Type.Number({ description: "Entry ID from memory_search to inspect chronologically" }),
	before: Type.Optional(Type.Number({ description: "Entries before anchor (default 3)" })),
	after: Type.Optional(Type.Number({ description: "Entries after anchor (default 3)" })),
});

const GetParamsSchema = Type.Object({
	ids: Type.Optional(
		Type.Array(Type.Number(), { description: "Entry IDs from memory_search / memory_timeline to fetch in full" }),
	),
	target: Type.Optional(
		Type.Union([Type.Literal("long_term"), Type.Literal("scratchpad"), Type.Literal("daily"), Type.Literal("list")], {
			description: "Optional direct Markdown file target (MEMORY.md, SCRATCHPAD.md, daily log, or list)",
		}),
	),
	date: Type.Optional(Type.String({ description: "Date for daily target (YYYY-MM-DD). Defaults to today." })),
});

const WriteParamsSchema = Type.Object({
	target: Type.Union([Type.Literal("long_term"), Type.Literal("daily")], {
		description: "'long_term' for durable facts in MEMORY.md; 'daily' for today's daily log",
	}),
	content: Type.String({ description: "Markdown content to persist. Use #tags and [[links]] for recall." }),
	kind: Type.Optional(MemoryKindSchema),
	title: Type.Optional(Type.String({ description: "Optional short title for the search index" })),
	mode: Type.Optional(
		Type.Union([Type.Literal("append"), Type.Literal("overwrite")], {
			description: "Write mode for long_term (default: append). Daily always appends.",
		}),
	),
});

const ScratchpadParamsSchema = Type.Object({
	action: Type.Union(
		[
			Type.Literal("add"),
			Type.Literal("done"),
			Type.Literal("undo"),
			Type.Literal("clear_done"),
			Type.Literal("list"),
		],
		{
			description: "Checklist action on SCRATCHPAD.md",
		},
	),
	text: Type.Optional(Type.String({ description: "Item text for add, or substring to match for done/undo" })),
});

const RetrieveParamsSchema = Type.Object({
	hash: Type.String({ description: "16-char CCR hash from a compacted/archived tool output" }),
});

function projectNameFromCtx(ctx: ExtensionContext): string {
	return ctx.cwd ? basename(ctx.cwd) : "";
}

function formatIndexRows(rows: MemoryIndexRow[]): string {
	if (rows.length === 0) return "No matching memory entries.";
	const lines = rows.map((r) => {
		const date = new Date(r.createdAt).toISOString().slice(0, 10);
		const tagText = r.tags.length > 0 ? ` [${r.tags.map((t) => `#${t}`).join(" ")}]` : "";
		const projText = r.project ? ` (${r.project})` : "";
		return `#${r.id} | ${r.kind} | ${date}${projText} | ~${r.tokenEst} tok | score=${r.score} | ${r.title}${tagText}\n  ${r.snippet}`;
	});
	return `${lines.join("\n")}\n\nUse memory_timeline(anchor_id) for context or memory_get(ids=[...]) to fetch full entries.`;
}

function extractResultText(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n");
}

function notify(ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(msg, level);
}

/** Last `limit` user asks in this session, private-stripped and truncated. */
function recentUserPrompts(ctx: ExtensionContext, limit: number): string[] {
	const prompts: string[] = [];
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0 && prompts.length < limit; i -= 1) {
		const entry = branch[i];
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const content = entry.message.content;
		let text = "";
		if (typeof content === "string") {
			text = content;
		} else {
			for (const block of content) {
				if (block.type === "text") text += `${block.text}\n`;
			}
		}
		const clean = stripPrivateTags(text).replace(/\s+/g, " ").trim();
		if (!clean || clean.startsWith("/suggest") || clean.startsWith("/memory")) continue;
		prompts.push(clean.length > 160 ? `${clean.slice(0, 157)}...` : clean);
	}
	return prompts.reverse();
}

/** Cheap cost signals that make `/suggest` proposals concrete. */
function sessionFacts(ctx: ExtensionContext): string[] {
	const facts: string[] = [];
	const usage = ctx.getContextUsage();
	if (usage && usage.tokens !== null) {
		facts.push(`context ${usage.tokens} of ${usage.contextWindow} tokens (${usage.percent ?? 0}%)`);
	}
	const prompt = ctx.getSystemPrompt();
	facts.push(`system prompt ${prompt.length} chars (~${Math.ceil(prompt.length / 4)} tokens)`);
	facts.push(`session branch ${ctx.sessionManager.getBranch().length} entries`);
	return facts;
}

export function createMemoryExtension(options?: MemoryExtensionOptions) {
	return function memoryExtension(pi: ExtensionAPI): void {
		const resolveDir = () => options?.memoryDir ?? join(getAgentDir(), "memory");
		let store: MemoryStore | null = null;
		let sessionLockedHeader: string | null = null;

		const getStore = (): MemoryStore => {
			if (!store) {
				const paths = ensureMemoryDirs(resolveDir());
				store = new MemoryStore(paths.dbPath);
				syncMarkdownFilesToStore(paths.memoryDir, store);
			}
			return store;
		};

		// 1. Layer 1: Compact index search (progressive disclosure).
		pi.registerTool({
			name: "memory_search",
			label: "Memory Search",
			description:
				"Layer 1 progressive disclosure: search memory (MEMORY.md, SCRATCHPAD.md, daily logs, and captured observations) via SQLite FTS5 hybrid scoring. Returns compact index rows with IDs and token estimates — follow up with memory_timeline or memory_get for full bodies.",
			promptSnippet: "Search cross-session memory index (Layer 1: compact IDs, tags, and snippets)",
			promptGuidelines: [
				"Use `memory_search` first to locate relevant memory IDs before calling `memory_get` (progressive disclosure).",
				"Use `memory_write` whenever the user asks to remember something or when a durable decision/lesson is made.",
			],
			parameters: SearchParamsSchema,
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const s = getStore();
				const rows = s.searchIndex({
					query: params.query,
					kind: params.kind,
					project: params.project ?? (projectNameFromCtx(ctx) || undefined),
					tag: params.tag,
					limit: params.limit ?? 10,
				});
				return {
					content: [{ type: "text", text: formatIndexRows(rows) }],
					details: { count: rows.length, ids: rows.map((r) => r.id) },
				};
			},
		});

		// 2. Layer 2: Chronological neighborhood around an anchor ID.
		pi.registerTool({
			name: "memory_timeline",
			label: "Memory Timeline",
			description:
				"Layer 2 progressive disclosure: inspect the chronological neighborhood around a memory entry ID from memory_search.",
			promptSnippet: "View chronological memory entries before and after an anchor ID (Layer 2)",
			parameters: TimelineParamsSchema,
			async execute(_toolCallId, params) {
				const s = getStore();
				const rows = s.timeline(params.anchor_id, params.before ?? 3, params.after ?? 3);
				if (rows.length === 0) {
					return {
						content: [{ type: "text", text: `No memory entry found with id #${params.anchor_id}.` }],
						details: { anchorId: params.anchor_id, count: 0 },
					};
				}
				return {
					content: [{ type: "text", text: formatIndexRows(rows) }],
					details: { anchorId: params.anchor_id, count: rows.length },
				};
			},
		});

		// 3. Layer 3: Full fetch for selected IDs (or direct Markdown file target).
		pi.registerTool({
			name: "memory_get",
			label: "Memory Get",
			description:
				"Layer 3 progressive disclosure: fetch full content for selected memory IDs, or read a specific Markdown memory file (long_term, scratchpad, daily, list).",
			promptSnippet: "Fetch full memory entries by ID or read MEMORY.md / SCRATCHPAD.md / daily log (Layer 3)",
			parameters: GetParamsSchema,
			async execute(_toolCallId, params) {
				if (params.target) {
					const text = readMemoryMarkdown(resolveDir(), params.target, params.date);
					return {
						content: [{ type: "text", text }],
						details: { target: params.target, count: 1, ids: [] as number[] },
					};
				}
				const ids = params.ids ?? [];
				if (ids.length === 0) {
					return {
						content: [{ type: "text", text: "Provide either `ids` (from memory_search) or `target`." }],
						details: { target: undefined as string | undefined, count: 0, ids: [] as number[] },
					};
				}
				const entries = getStore().getByIds(ids);
				if (entries.length === 0) {
					return {
						content: [{ type: "text", text: `No entries found for IDs: ${ids.join(", ")}` }],
						details: { target: undefined as string | undefined, count: 0, ids: [] as number[] },
					};
				}
				const formatted = entries
					.map((e) => {
						const date = new Date(e.createdAt).toISOString().slice(0, 10);
						const meta = [e.kind, date, e.project || undefined, e.sourceFile || undefined]
							.filter(Boolean)
							.join(" | ");
						return `### #${e.id} — ${e.title}\n_${meta}_\n\n${e.content}`;
					})
					.join("\n\n---\n\n");
				return {
					content: [{ type: "text", text: formatted }],
					details: {
						target: undefined as string | undefined,
						count: entries.length,
						ids: entries.map((e) => e.id),
					},
				};
			},
		});

		// 4. Write curated durable memory (Markdown + immediate FTS5 index).
		pi.registerTool({
			name: "memory_write",
			label: "Memory Write",
			description:
				"Persist durable facts, decisions, preferences, or daily notes to Markdown (MEMORY.md or daily/<YYYY-MM-DD>.md) and index immediately into SQLite FTS5. Strips <private>...</private> spans automatically.",
			promptSnippet: "Write durable facts/decisions to MEMORY.md or daily log (auto-indexed)",
			parameters: WriteParamsSchema,
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const memoryDir = resolveDir();
				const { relativePath, cleaned } = appendToMemoryMarkdown(
					memoryDir,
					params.target,
					params.content,
					params.mode ?? "append",
				);
				if (!cleaned) {
					return {
						content: [{ type: "text", text: "Nothing written (content was empty after <private> stripping)." }],
						details: { written: false },
					};
				}
				const s = getStore();
				const kind: MemoryKind = params.kind ?? (params.target === "long_term" ? "fact" : "note");
				const added = s.addEntry({
					kind,
					title:
						params.title ??
						cleaned
							.split("\n")[0]
							.replace(/^#+\s*/, "")
							.slice(0, 120),
					content: cleaned,
					project: projectNameFromCtx(ctx),
					sourceFile: relativePath,
				});
				return {
					content: [
						{
							type: "text",
							text: `Saved to ${relativePath} (entry #${added?.id ?? "n/a"}, indexed in FTS5).`,
						},
					],
					details: { written: true, relativePath, id: added?.id },
				};
			},
		});

		// 5. Scratchpad checklist tool (compatible with existing SCRATCHPAD.md).
		pi.registerTool({
			name: "scratchpad",
			label: "Scratchpad",
			description:
				"Manage the persistent open-items checklist in SCRATCHPAD.md (add, done, undo, clear_done, list).",
			promptSnippet: "Manage persistent scratchpad checklist items",
			parameters: ScratchpadParamsSchema,
			async execute(_toolCallId, params) {
				const memoryDir = resolveDir();
				const result = applyScratchpadAction(memoryDir, params.action, params.text);
				if (result.changed && store) {
					syncMarkdownFilesToStore(memoryDir, store);
				}
				return {
					content: [{ type: "text", text: result.output }],
					details: { action: params.action, changed: result.changed },
				};
			},
		});

		// 6. Content-addressed CCR recovery tool.
		pi.registerTool({
			name: "memory_retrieve",
			label: "Memory Retrieve (CCR)",
			description:
				"Retrieve the exact original payload archived in the local content-addressed CCR store by its 16-char hash.",
			promptSnippet: "Retrieve exact archived tool output by CCR hash",
			parameters: RetrieveParamsSchema,
			async execute(_toolCallId, params) {
				const blob = getStore().getBlob(params.hash);
				if (!blob) {
					return {
						content: [{ type: "text", text: `No CCR blob found for hash "${params.hash}".` }],
						details: { found: false, hash: params.hash, bytes: 0, label: "" },
					};
				}
				return {
					content: [{ type: "text", text: blob.content }],
					details: { found: true, hash: blob.hash, bytes: blob.bytes, label: blob.label },
				};
			},
		});

		// Slash command: /memory [status|search <q>|recent|scratchpad|reindex|prune [days]|check]
		pi.registerCommand("memory", {
			description: "Inspect and manage built-in memory (status, search, recent, scratchpad, reindex, prune, check)",
			handler: async (args, ctx) => {
				const parts = args.trim().split(/\s+/).filter(Boolean);
				const sub = (parts[0] ?? "status").toLowerCase();
				const rest = parts.slice(1).join(" ").trim();
				const s = getStore();

				if (sub === "status") {
					const st = s.stats();
					notify(
						ctx,
						`Memory: ${st.totalEntries} entries (${st.curatedEntries} curated, ${st.observations} observations), ${st.ccrBlobs} CCR blobs (${Math.round(st.ccrBytes / 1024)} KB). Dir: ${resolveDir()}`,
						"info",
					);
					return;
				}
				if (sub === "search") {
					const rows = s.searchIndex({ query: rest, limit: 8 });
					notify(ctx, formatIndexRows(rows), "info");
					return;
				}
				if (sub === "recent") {
					const rows = s.searchIndex({ query: "", limit: 8 });
					notify(ctx, formatIndexRows(rows), "info");
					return;
				}
				if (sub === "scratchpad") {
					const res = applyScratchpadAction(resolveDir(), "list");
					notify(ctx, res.output, "info");
					return;
				}
				if (sub === "reindex") {
					const count = syncMarkdownFilesToStore(resolveDir(), s);
					notify(ctx, `Reindexed ${count} Markdown section(s) into memory.db.`, "info");
					return;
				}
				if (sub === "prune") {
					const days = Number.parseInt(rest || "30", 10);
					const res = s.pruneOld(Number.isFinite(days) && days > 0 ? days : 30);
					notify(
						ctx,
						`Pruned ${res.prunedObservations} old observation(s) and ${res.prunedBlobs} CCR blob(s).`,
						"info",
					);
					return;
				}
				if (sub === "check") {
					const sysPrompt = ctx.getSystemPrompt();
					const findings = detectVolatilePrefixTokens(sysPrompt);
					if (findings.length === 0) {
						notify(ctx, "KV-cache prefix check: clean (no volatile UUID/timestamp/JWT/hash tokens).", "info");
					} else {
						const summary = findings
							.slice(0, 6)
							.map((f) => `${f.kind}(${f.sample})`)
							.join(", ");
						notify(
							ctx,
							`KV-cache prefix check: ${findings.length} volatile token(s) detected (detector-only, nothing mutated): ${summary}`,
							"warning",
						);
					}
					return;
				}

				notify(
					ctx,
					"Usage: /memory [status | search <query> | recent | scratchpad | reindex | prune [days] | check]",
					"info",
				);
			},
		});

		// Slash command: /suggest [--focus <area>] [--limit <n>] [--days <n>] [--evidence-only]
		pi.registerCommand("suggest", {
			description: "Review memory evidence and propose ranked harness/workflow improvements",
			handler: async (args, ctx) => {
				const parsed = parseSuggestArgs(args);
				if (parsed.kind === "error") {
					notify(ctx, parsed.message, "warning");
					return;
				}
				const options = parsed.options;
				const memoryDir = resolveDir();
				const store = getStore();
				const project = projectNameFromCtx(ctx);
				const asks = recentUserPrompts(ctx, 6).map((ask) => `recent ask: "${ask}"`);
				const evidence = gatherEvidence(
					store,
					options,
					project,
					[...sessionFacts(ctx), ...asks],
					recentOpenScratchpadItems(memoryDir, 8),
				);

				if (evidence.itemCount === 0) {
					notify(
						ctx,
						"No memory evidence yet. Work a while so failures, lessons and decisions accumulate, then retry.",
						"info",
					);
					return;
				}

				const digestPath = writeSuggestionDigest(memoryDir, options, evidence, project);
				syncMarkdownFilesToStore(memoryDir, store);
				notify(
					ctx,
					`Evidence: ${evidence.itemCount} item(s), ${evidence.recurringFailureCount} recurring failure(s). Digest: ${digestPath}`,
					"info",
				);

				if (options.evidenceOnly) {
					notify(ctx, evidence.markdown, "info");
					return;
				}
				pi.sendUserMessage(buildSuggestPrompt(evidence, options, digestPath, project), { deliverAs: "followUp" });
			},
		});

		// Lifecycle: initialize store & sync Markdown on session_start.
		pi.on("session_start", () => {
			sessionLockedHeader = null;
			try {
				getStore();
			} catch {
				// Non-fatal: keep agent session running even if disk is read-only.
			}
		});

		// KV-cache-safe always-on context: compute once per session (zero volatile tokens, capped <= 1800 chars).
		pi.on("before_agent_start", (event) => {
			if (sessionLockedHeader === null) {
				try {
					sessionLockedHeader = buildStableAlwaysOnContext(resolveDir(), ALWAYS_ON_MAX_CHARS);
				} catch {
					sessionLockedHeader = "";
				}
			}
			if (!sessionLockedHeader) return undefined;
			if (event.systemPrompt.includes("## Memory (Progressive Disclosure)")) return undefined;
			return {
				systemPrompt: `${event.systemPrompt}\n\n${sessionLockedHeader}`,
			};
		});

		// Non-blocking episodic observation capture + automatic CCR archiving for large tool outputs.
		pi.on("tool_execution_end", (event, ctx) => {
			if (!CAPTURE_TOOLS.has(event.toolName) && !event.isError) return;
			try {
				const rawText = extractResultText(event.result);
				const cleanText = stripPrivateTags(rawText).trim();
				if (!cleanText && !event.isError) return;

				const s = getStore();
				let ccrNote = "";
				if (Buffer.byteLength(cleanText, "utf8") >= CCR_ARCHIVE_THRESHOLD_BYTES) {
					const archived = s.putBlob(cleanText, `${event.toolName} (${projectNameFromCtx(ctx)})`);
					if (archived) {
						ccrNote = ` [CCR hash=${archived.hash}, ${archived.bytes} bytes]`;
					}
				}

				// Record errors always, or compact summaries for edit/write/git-like actions.
				const shouldRecord =
					event.isError || event.toolName === "edit" || event.toolName === "write" || ccrNote.length > 0;
				if (!shouldRecord) return;

				const summary = `${cleanText.replace(/\s+/g, " ").slice(0, OBSERVATION_SUMMARY_MAX)}${ccrNote}`;
				s.addEntry({
					kind: event.isError ? "bug" : "observation",
					title: `${event.toolName}${event.isError ? " error" : ""}${ccrNote ? " (CCR archived)" : ""}`,
					content: summary || `${event.toolName} failed with no text output`,
					project: projectNameFromCtx(ctx),
				});
			} catch {
				// Never break tool execution because of background memory capture.
			}
		});

		// Record a handoff marker before compaction so open context survives across compactions.
		pi.on("session_before_compact", (event, ctx) => {
			try {
				const project = projectNameFromCtx(ctx);
				const note = `### Compaction Handoff (${event.reason}${project ? `, ${project}` : ""})\n- Session compacted (${event.branchEntries.length} branch entries). Use \`memory_search\` to recall prior decisions or tool observations.`;
				appendToMemoryMarkdown(resolveDir(), "daily", note, "append", todayDateString());
				getStore().addEntry({
					kind: "handoff",
					title: `Compaction handoff (${project || "session"})`,
					content: note,
					project,
					sourceFile: `daily/${todayDateString()}.md`,
				});
			} catch {
				// Never block compaction.
			}
		});

		pi.on("session_shutdown", () => {
			if (store) {
				store.close();
				store = null;
			}
		});
	};
}

export default createMemoryExtension();
