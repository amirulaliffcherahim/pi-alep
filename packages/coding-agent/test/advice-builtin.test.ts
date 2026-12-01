import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import adviceExtension from "../src/extensions/advice/index.ts";
import { ARCHETYPES, findArchetype } from "../src/extensions/advice/personas.ts";
import { builtInExtensions } from "../src/extensions/index.ts";

describe("built-in advice extension (advise + discuss)", () => {
	it("is registered in builtInExtensions as a replaceable built-in", () => {
		const entry = builtInExtensions.find((ext) => typeof ext !== "function" && ext.name === "advice");
		expect(entry).toBeDefined();
		if (entry && typeof entry !== "function") {
			expect(entry.builtin).toBe(true);
			expect(entry.replaceable).toBe(true);
		}
	});

	it("registers both /advise and /discuss commands plus advise and discuss tools", () => {
		const registerCommand = vi.fn();
		const registerTool = vi.fn();
		const registerMessageRenderer = vi.fn();
		const on = vi.fn();
		const pi = {
			registerCommand,
			registerTool,
			registerMessageRenderer,
			on,
		} as unknown as ExtensionAPI;

		adviceExtension(pi);

		const commands = registerCommand.mock.calls.map((c) => c[0]);
		expect(commands).toContain("advise");
		expect(commands).toContain("discuss");

		const tools = registerTool.mock.calls.map((c) => (c[0] as { name?: string }).name);
		expect(tools).toContain("advise");
		expect(tools).toContain("discuss");
	});

	it("exposes all 6 discussion archetypes", () => {
		expect(ARCHETYPES).toHaveLength(6);
		expect(findArchetype("contrarian")?.id).toBe("contrarian");
		expect(findArchetype("pragmatist")?.id).toBe("pragmatist");
	});
});
