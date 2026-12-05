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
	};
}

export default createContextFoldExtension();
