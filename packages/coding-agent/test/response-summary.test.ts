import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { parseDiffNumstat } from "../src/core/footer-data-provider.ts";
import { maskEmail } from "../src/core/usage.ts";
import { formatResponseSummary } from "../src/modes/interactive/interactive-mode.ts";

function makeAssistant(usage: Partial<AssistantMessage["usage"]>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "openai-completions",
		provider: "vibe",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			...usage,
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("formatResponseSummary", () => {
	it("formats single-turn TPS, tokens, cache r/w, total, and duration", () => {
		const msg = makeAssistant({
			output: 241,
			input: 15043,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15284,
		});
		expect(formatResponseSummary([msg], 6570)).toBe(
			"TPS 36.7 tok/s. out 241, in 15,043, cache r/w 0/0, total 15,284, 6.6s",
		);
	});

	it("sums usage across multi-turn assistant messages", () => {
		const m1 = makeAssistant({ output: 100, input: 1000, cacheRead: 500, cacheWrite: 200, totalTokens: 1800 });
		const m2 = makeAssistant({ output: 150, input: 1200, cacheRead: 700, cacheWrite: 0, totalTokens: 2050 });
		expect(formatResponseSummary([m1, m2], 5000)).toBe(
			"TPS 50.0 tok/s. out 250, in 2,200, cache r/w 1,200/200, total 3,850, 5.0s",
		);
	});

	it("returns undefined when there are no assistant messages or zero usage", () => {
		expect(formatResponseSummary([], 1000)).toBeUndefined();
		expect(formatResponseSummary([makeAssistant({})], 1000)).toBeUndefined();
	});
});

describe("footer helpers", () => {
	it("parses git diff --numstat totals and skips binary entries", () => {
		const out = "12\t3\tpackages/a.ts\n-\t-\timage.png\n5\t10\tpackages/b.ts\n";
		expect(parseDiffNumstat(out)).toEqual({ inserted: 17, deleted: 13 });
	});

	it("redacts email local part while keeping domain", () => {
		expect(maskEmail("yukisakidaki@gmail.com")).toBe("yuk***ki@gmail.com");
		expect(maskEmail("abc@x.io")).toBe("a***@x.io");
	});
});
