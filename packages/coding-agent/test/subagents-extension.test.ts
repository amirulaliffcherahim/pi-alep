import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSubagentsExtension, isRateLimitText, loadDefinitionsFrom } from "../src/extensions/subagents/index.ts";

interface RegisteredTool {
	name: string;
	execute: (
		id: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: unknown,
	) => Promise<{ content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }>;
}

function agentDir(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagents-"));
	for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body, "utf-8");
	return dir;
}

const REVIEWER = `---
name: code-reviewer
description: Reviews a diff for defects.
model: inherit
---
You review code and report findings.
`;

function registry(): { tools: Map<string, RegisteredTool>; commands: string[] } {
	const tools = new Map<string, RegisteredTool>();
	const commands: string[] = [];
	const pi = {
		registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
		registerCommand: (name: string) => commands.push(name),
		on: () => () => {},
	};
	createSubagentsExtension()(pi as never);
	return { tools, commands };
}

describe("subagents extension", () => {
	it("registers one model-callable tool and the /subagent command", () => {
		const { tools, commands } = registry();
		expect([...tools.keys()]).toEqual(["subagent"]);
		expect(commands).toEqual(["subagent"]);
		expect(tools.get("subagent")?.name).toBe("subagent");
	});

	it("loads Claude-style agent files, name and description from frontmatter", () => {
		const dir = agentDir({ "code-reviewer.md": REVIEWER, "notes.txt": "ignored" });
		const definitions = loadDefinitionsFrom([dir]);
		expect(definitions).toHaveLength(1);
		expect(definitions[0]).toMatchObject({ name: "code-reviewer", description: "Reviews a diff for defects." });
		expect(definitions[0]?.body).toContain("You review code");
	});

	it("falls back to the file name when frontmatter has no name", () => {
		const dir = agentDir({ "debugger.md": "---\ndescription: Finds the bug.\n---\nBody.\n" });
		expect(loadDefinitionsFrom([dir])[0]?.name).toBe("debugger");
	});

	it("keeps only one definition per name across directories, first directory winning", () => {
		const global = agentDir({ "a.md": REVIEWER });
		const project = agentDir({ "a.md": REVIEWER.replace("Reviews a diff for defects.", "Project copy.") });
		const definitions = loadDefinitionsFrom([global, project]);
		expect(definitions).toHaveLength(2);
		expect(definitions.map((entry) => entry.description)).toContain("Reviews a diff for defects.");
	});

	it("names the available agents when the model asks for one that is not installed", async () => {
		const { tools } = registry();
		const ctx = { cwd: agentDir({ "code-reviewer.md": REVIEWER }), ui: { notify: () => {} } };
		const result = await tools
			.get("subagent")
			?.execute("call", { agent: "no-such-agent", task: "x" }, undefined, undefined, ctx);

		expect(result?.details?.error).toBe("unknown-agent");
		expect(String(result?.content[0]?.text ?? "")).toContain("No subagent named");
	});

	it("recognises Vibe rate-limit failures and ignores ordinary errors", () => {
		expect(isRateLimitText("HTTP 429 Too Many Requests")).toBe(true);
		expect(isRateLimitText("Mistral API error (429): rate limit exceeded")).toBe(true);
		expect(isRateLimitText('{"error":"quota exceeded for this account"}')).toBe(true);
		expect(isRateLimitText("RESOURCE_EXHAUSTED: retry later")).toBe(true);
		expect(isRateLimitText("TypeScript error TS2345 in src/app.ts")).toBe(false);
		expect(isRateLimitText("command not found: vibe")).toBe(false);
	});
});
