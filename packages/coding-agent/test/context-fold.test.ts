import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { createContextFoldExtension } from "../src/extensions/context-fold/index.ts";

interface RegisteredTool {
	name: string;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: unknown,
	) => Promise<{ content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }>;
}

function registry(entries: SessionEntry[]): { tools: Map<string, RegisteredTool>; ctx: unknown } {
	const tools = new Map<string, RegisteredTool>();
	const pi = {
		registerTool(tool: RegisteredTool) {
			tools.set(tool.name, tool);
		},
	};
	createContextFoldExtension()(pi as never);
	const ctx = {
		sessionManager: { getBranch: () => entries },
	};
	return { tools, ctx };
}

function message(id: string, role: "user" | "assistant", text: string): SessionEntry {
	const message =
		role === "user"
			? { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 }
			: {
					role: "assistant" as const,
					content: [{ type: "text" as const, text }],
					api: "mistral-conversations" as const,
					provider: "vibe",
					model: "test",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop" as const,
					timestamp: 2,
				};
	return { type: "message", id, timestamp: 0, message } as unknown as SessionEntry;
}

describe("context-fold", () => {
	const entries = [
		message("e1", "user", "the venice key is VENICE_API_KEY and the base URL is api.venice.ai"),
		message("e2", "assistant", "noted, I will keep the base URL out of the code"),
		{
			type: "compaction",
			id: "e3",
			timestamp: 3,
			summary: "Earlier the user asked for the venice base URL and the env var name.",
		} as unknown as SessionEntry,
		message("e4", "user", "unrelated turn about images"),
	];

	it("finds folded turns as well as visible ones", async () => {
		const { tools, ctx } = registry(entries);
		const result = await tools.get("context_search")?.execute("call", { query: "venice" }, undefined, undefined, ctx);

		expect(result?.details?.count).toBe(2);
		const text = String(result?.content[0]?.text ?? "");
		expect(text).toContain("e1 [user]");
		expect(text).toContain("e3 [summary]");
	});

	it("narrows by role", async () => {
		const { tools, ctx } = registry(entries);
		const result = await tools
			.get("context_search")
			?.execute("call", { query: "venice", role: "summary" }, undefined, undefined, ctx);

		expect(result?.details?.count).toBe(1);
		expect(String(result?.content[0]?.text ?? "")).toContain("e3 [summary]");
	});

	it("says so when nothing matches", async () => {
		const { tools, ctx } = registry(entries);
		const result = await tools
			.get("context_search")
			?.execute("call", { query: "kubernetes" }, undefined, undefined, ctx);

		expect(result?.details?.count).toBe(0);
		expect(String(result?.content[0]?.text ?? "")).toContain("No session entry matches");
	});

	it("restores an entry verbatim by id", async () => {
		const { tools, ctx } = registry(entries);
		const result = await tools.get("context_restore")?.execute("call", { entry_id: "e1" }, undefined, undefined, ctx);

		expect(result?.details?.found).toBe(true);
		expect(String(result?.content[0]?.text ?? "")).toContain("VENICE_API_KEY and the base URL is api.venice.ai");
	});

	it("reports an unknown id instead of inventing text", async () => {
		const { tools, ctx } = registry(entries);
		const result = await tools
			.get("context_restore")
			?.execute("call", { entry_id: "nope" }, undefined, undefined, ctx);

		expect(result?.details?.found).toBe(false);
		expect(String(result?.content[0]?.text ?? "")).toContain("No session entry with id nope");
	});
});
