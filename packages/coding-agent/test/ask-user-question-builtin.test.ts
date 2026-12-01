import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import askUserQuestionExtension from "../src/extensions/ask-user-question/index.ts";
import { normalizeQuestionParams } from "../src/extensions/ask-user-question/tool/normalize-params.ts";
import { validateQuestionnaire } from "../src/extensions/ask-user-question/tool/validate-questionnaire.ts";
import { builtInExtensions } from "../src/extensions/index.ts";

describe("built-in ask-user-question extension", () => {
	it("is registered in builtInExtensions as a replaceable built-in", () => {
		const entry = builtInExtensions.find((ext) => typeof ext !== "function" && ext.name === "ask-user-question");
		expect(entry).toBeDefined();
		if (entry && typeof entry !== "function") {
			expect(entry.builtin).toBe(true);
			expect(entry.replaceable).toBe(true);
		}
	});

	it("registers the ask_user_question tool and event handlers", () => {
		const registerTool = vi.fn();
		const on = vi.fn();
		const pi = {
			registerTool,
			on,
			events: { on: vi.fn(), emit: vi.fn() },
		} as unknown as ExtensionAPI;

		askUserQuestionExtension(pi);

		expect(registerTool).toHaveBeenCalledTimes(1);
		const toolDef = registerTool.mock.calls[0]?.[0] as { name?: string };
		expect(toolDef.name).toBe("ask_user_question");
	});

	it("normalizes and validates questions while rejecting reserved labels", () => {
		const valid = normalizeQuestionParams({
			questions: [
				{
					question: "Which mode should we use?",
					header: "Mode",
					options: [
						{ label: "Fast (Recommended)", description: "Quick default" },
						{ label: "Thorough", description: "Slower deep check" },
					],
				},
			],
		});
		expect(validateQuestionnaire(valid)).toEqual({ ok: true });

		const invalid = normalizeQuestionParams({
			questions: [
				{
					question: "Pick one?",
					header: "Pick",
					options: [
						{ label: "Alpha", description: "First" },
						{ label: "Other", description: "Reserved label" },
					],
				},
			],
		});
		expect(validateQuestionnaire(invalid).ok).toBe(false);
	});
});
