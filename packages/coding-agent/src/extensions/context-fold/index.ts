/**
 * Built-in `context-fold` extension for pi-alep.
 *
 * `/compact` replaces folded turns with one summary, and the detail behind that summary survives
 * only in the session file. These two tools make the folded part reachable again, so compaction
 * stops being one-way:
 * - `context_search` finds folded turns by keyword (every session entry, not just what the model
 *   still sees), returning the entry ids.
 * - `context_restore` returns one entry verbatim, so exact code, command output or wording can be
 *   recovered instead of guessed.
 *
 * `compress` and `decompress` go the other way: the model folds a range of turns it has finished
 * with into its own summary, and the entries stay in the session untouched, so the fold is a change
 * of view rather than a deletion.
 *
 * The archive is the session branch itself, so nothing is copied and nothing new is persisted.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";

/** Enough of one message to judge a match without paying for the whole entry. */
const SNIPPET_CHARS = 160;
/** Restored entries are bounded so one restore cannot blow the context it is trying to save. */
const RESTORE_MAX_CHARS = 8000;

const SearchParams = Type.Object({
	query: Type.String({ description: "Case-insensitive text to find in earlier session entries" }),
	role: Type.Optional(
		Type.Union(
			[
				Type.Literal("any"),
				Type.Literal("user"),
				Type.Literal("assistant"),
				Type.Literal("tool"),
				Type.Literal("summary"),
			],
			{ description: "Restrict matches by author or kind. Defaults to any." },
		),
	),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "Maximum matches. Defaults to 10." })),
});

const RestoreParams = Type.Object({
	entry_id: Type.String({ description: "Entry id from context_search, for example 3f2a91c7" }),
});

const CompressParams = Type.Object({
	from_entry_id: Type.String({ description: "First session entry of the range, from context_search" }),
	to_entry_id: Type.String({ description: "Last session entry of the range, inclusive" }),
	summary: Type.String({
		minimum: 1,
		description:
			"The summary that replaces the range in the conversation. Keep what later turns depend on: decisions, ids, paths, commands and their results, open questions.",
	}),
});

const DecompressParams = Type.Object({
	from_entry_id: Type.String({ description: "First entry of the range to restore" }),
	to_entry_id: Type.String({ description: "Last entry of the range, inclusive" }),
});

type Role = "user" | "assistant" | "tool" | "summary";

interface EntryText {
	id: string;
	role: Role;
	text: string;
}

function blockText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const typed = block as { type?: string; text?: string; thinking?: string; name?: string; arguments?: unknown };
		if (typed.type === "text" && typeof typed.text === "string") parts.push(typed.text);
		else if (typed.type === "thinking" && typeof typed.thinking === "string") parts.push(typed.thinking);
		else if (typed.type === "toolCall")
			parts.push(`${typed.name ?? "tool"}(${JSON.stringify(typed.arguments ?? {})})`);
	}
	return parts.join("\n");
}

/**
 * Custom agent messages carry no `content`, so they are skipped. `in` is the trust boundary here:
 * `AgentMessage` is the known pi message union plus whatever a host registered.
 */
function messageText(message: AgentMessage): { role: Role; text: string } | undefined {
	if (!("content" in message)) return undefined;
	const role: Role = message.role === "user" ? "user" : message.role === "toolResult" ? "tool" : "assistant";
	return { role, text: blockText((message as { content: unknown }).content) };
}

/** Every textual piece of the session branch, in order, with the id needed to restore it. */
function branchTexts(entries: readonly SessionEntry[]): EntryText[] {
	const texts: EntryText[] = [];
	for (const entry of entries) {
		if (entry.type === "message") {
			const read = messageText(entry.message);
			if (read?.text.trim()) texts.push({ id: entry.id, role: read.role, text: read.text });
			continue;
		}
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			const summary = typeof entry.summary === "string" ? entry.summary : "";
			if (summary.trim()) texts.push({ id: entry.id, role: "summary", text: summary });
		}
	}
	return texts;
}

/** The message entries between two ids, inclusive, in branch order. Undefined when the range is invalid. */
function resolveRange(entries: readonly SessionEntry[], fromId: string, toId: string): SessionEntry[] | undefined {
	const fromIndex = entries.findIndex((entry) => entry.id === fromId);
	const toIndex = entries.findIndex((entry) => entry.id === toId);
	if (fromIndex < 0 || toIndex < 0 || fromIndex > toIndex) return undefined;
	return entries.slice(fromIndex, toIndex + 1);
}

/** Folding only touches finished turns: the newest message entry stays visible. */
function foldsOnlyFinishedTurns(entries: readonly SessionEntry[], range: SessionEntry[]): boolean {
	const lastMessage = [...entries].reverse().find((entry) => entry.type === "message");
	if (!lastMessage) return false;
	return !range.some((entry) => entry.id === lastMessage.id);
}

function snippet(text: string): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length > SNIPPET_CHARS ? `${flat.slice(0, SNIPPET_CHARS)}…` : flat;
}

export function createContextFoldExtension(): (pi: ExtensionAPI) => void {
	return (pi) => {
		pi.registerTool({
			name: "context_search",
			label: "Context Search",
			description:
				"Search every entry of this session, including turns that /compact folded away, and return entry ids. Use it when the user refers to something from earlier that is no longer in the visible conversation, then read the match with context_restore.",
			promptSnippet: "Search earlier session turns, including ones compaction folded away",
			parameters: SearchParams,
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const wanted = params.role ?? "any";
				const limit = params.limit ?? 10;
				const query = params.query.toLowerCase();
				const texts = branchTexts(ctx.sessionManager.getBranch());
				const matches = texts.filter(
					(entry) => (wanted === "any" || entry.role === wanted) && entry.text.toLowerCase().includes(query),
				);
				if (matches.length === 0) {
					return {
						content: [{ type: "text", text: `No session entry matches "${params.query}".` }],
						details: { count: 0 },
					};
				}
				const lines = matches.slice(0, limit).map((entry) => `${entry.id} [${entry.role}] ${snippet(entry.text)}`);
				const hidden = matches.length - Math.min(matches.length, limit);
				return {
					content: [
						{
							type: "text",
							text: `${matches.length} match${matches.length === 1 ? "" : "es"}, showing ${Math.min(matches.length, limit)} (restore with context_restore <entry id>):\n${lines.join("\n")}${hidden > 0 ? `\n… ${hidden} more` : ""}`,
						},
					],
					details: { count: matches.length, ids: matches.slice(0, limit).map((entry) => entry.id) },
				};
			},
		});

		pi.registerTool({
			name: "context_restore",
			label: "Context Restore",
			description:
				"Return one session entry verbatim by the id context_search gave, including turns compaction summarized away. The text is truncated at 8000 characters.",
			promptSnippet: "Read one earlier session entry verbatim by id",
			parameters: RestoreParams,
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const entry = ctx.sessionManager.getBranch().find((candidate) => candidate.id === params.entry_id);
				if (!entry) {
					return {
						content: [{ type: "text", text: `No session entry with id ${params.entry_id}.` }],
						details: { found: false },
					};
				}
				const body = branchTexts([entry])[0]?.text ?? "";
				if (!body) {
					return {
						content: [{ type: "text", text: `Entry ${params.entry_id} carries no text.` }],
						details: { found: false },
					};
				}
				const truncated = body.length > RESTORE_MAX_CHARS;
				return {
					content: [
						{
							type: "text",
							text: `${params.entry_id}:\n${truncated ? `${body.slice(0, RESTORE_MAX_CHARS)}…` : body}`,
						},
					],
					details: { found: true, truncated, chars: body.length },
				};
			},
		});

		pi.registerTool({
			name: "compress",
			label: "Compress Context",
			description:
				"Fold a range of finished turns into a summary you write, so the conversation keeps the decisions and loses the bulk. The entries stay in the session and can be read back with context_restore or restored with decompress. Use it when earlier turns are no longer needed verbatim but their outcome still matters.",
			promptSnippet: "Fold a range of finished turns into your own summary",
			parameters: CompressParams,
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const entries = ctx.sessionManager.getBranch();
				const range = resolveRange(entries, params.from_entry_id, params.to_entry_id);
				if (!range) {
					return {
						content: [
							{
								type: "text",
								text: `Invalid range ${params.from_entry_id}..${params.to_entry_id}: both entry ids must exist, in that order.`,
							},
						],
						details: { folded: 0 },
					};
				}
				const messages = range.filter((entry) => entry.type === "message");
				if (messages.length === 0) {
					return {
						content: [{ type: "text", text: "That range carries no messages to fold." }],
						details: { folded: 0 },
					};
				}
				if (!foldsOnlyFinishedTurns(entries, range)) {
					return {
						content: [
							{
								type: "text",
								text: "That range reaches the newest message. Fold only turns that are finished; the current one has to stay visible.",
							},
						],
						details: { folded: 0 },
					};
				}
				const [first, ...rest] = messages;
				const last = messages[messages.length - 1] ?? first;
				ctx.appendContextEdit(first.id, { content: [{ type: "text", text: params.summary }] });
				for (const entry of rest) ctx.appendContextEdit(entry.id, null);
				return {
					content: [
						{
							type: "text",
							text: `Folded ${messages.length} entr${messages.length === 1 ? "y" : "ies"} into ${params.summary.length} characters. They stay restorable: decompress ${first.id} ${last.id}.`,
						},
					],
					details: { folded: messages.length, firstFoldId: first.id },
				};
			},
		});

		pi.registerTool({
			name: "decompress",
			label: "Decompress Context",
			description:
				"Put a folded range back into the conversation with its original content. Use it when the summary turned out to be too lossy for what the user now asks.",
			promptSnippet: "Restore a folded range to its original content",
			parameters: DecompressParams,
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const entries = ctx.sessionManager.getBranch();
				const range = resolveRange(entries, params.from_entry_id, params.to_entry_id);
				if (!range) {
					return {
						content: [
							{
								type: "text",
								text: `Invalid range ${params.from_entry_id}..${params.to_entry_id}: both entry ids must exist, in that order.`,
							},
						],
						details: { restored: 0 },
					};
				}
				let restored = 0;
				for (const entry of range) {
					if (entry.type !== "message") continue;
					const content = messageText(entry.message)?.text;
					if (!content) continue;
					ctx.appendContextEdit(entry.id, { content: [{ type: "text", text: content }] });
					restored += 1;
				}
				return {
					content: [
						{
							type: "text",
							text:
								restored === 0
									? "Nothing in that range had text to restore."
									: `Restored ${restored} entr${restored === 1 ? "y" : "ies"} of that range.`,
						},
					],
					details: { restored },
				};
			},
		});
	};
}

export default createContextFoldExtension();
