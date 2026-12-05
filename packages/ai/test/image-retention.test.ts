import { describe, expect, it } from "vitest";
import type { AssistantMessage, ImageContent, Message, UserMessage } from "../src/types.ts";
import { pruneStaleImages } from "../src/utils/transcript.ts";

function image(data: string): ImageContent {
	return { type: "image", mimeType: "image/png", data };
}

function userTurn(index: number, text: string, images: ImageContent[] = []): UserMessage {
	return { role: "user", content: [{ type: "text", text }, ...images], timestamp: index };
}

function assistantSays(index: number, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "mistral-conversations",
		provider: "vibe",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: index,
	};
}

function imagesIn(message: Message): number {
	const content = message.content;
	return typeof content === "string" ? 0 : content.filter((block) => block.type === "image").length;
}

function textIn(message: Message): string {
	const content = message.content;
	if (typeof content === "string") return content;
	return content
		.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

describe("pruneStaleImages", () => {
	it("keeps images inside the last two user turns", () => {
		const messages: Message[] = [
			userTurn(1, "first", [image("a")]),
			assistantSays(2, "ok"),
			userTurn(3, "second", [image("b")]),
			assistantSays(4, "ok"),
		];

		const pruned = pruneStaleImages(messages);

		expect(pruned).toBe(messages);
		expect(imagesIn(pruned[0] as Message)).toBe(1);
	});

	it("replaces an older image with the model's own words about it", () => {
		const messages: Message[] = [
			userTurn(1, "look at this dashboard", [image("a")]),
			assistantSays(2, "The dashboard shows three KPI cards and a purple gradient header."),
			userTurn(3, "now the settings page", [image("b")]),
			assistantSays(4, "ok"),
			userTurn(5, "and the profile page", [image("c")]),
			assistantSays(6, "ok"),
		];

		const pruned = pruneStaleImages(messages);

		expect(imagesIn(pruned[0] as Message)).toBe(0);
		expect(textIn(pruned[0] as Message)).toContain(
			"already seen earlier in this session: The dashboard shows three KPI",
		);
		// The user's own prompt stays.
		expect(textIn(pruned[0] as Message)).toContain("look at this dashboard");
		// The two newest turns keep their images.
		expect(imagesIn(pruned[2] as Message)).toBe(1);
		expect(imagesIn(pruned[4] as Message)).toBe(1);
	});

	it("drops the images of a tool result the conversation moved past", () => {
		const messages: Message[] = [
			{ role: "user", content: "run the probe", timestamp: 1 },
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				content: [{ type: "text", text: "captured screenshot" }, image("shot")],
				isError: false,
				timestamp: 2,
			},
			assistantSays(3, "The screenshot shows a login form."),
			userTurn(4, "next", [image("b")]),
			assistantSays(5, "ok"),
			userTurn(6, "next again", [image("c")]),
			assistantSays(7, "ok"),
		];

		const pruned = pruneStaleImages(messages);

		expect(imagesIn(pruned[1] as Message)).toBe(0);
		expect(textIn(pruned[1] as Message)).toContain("captured screenshot");
		expect(textIn(pruned[1] as Message)).toContain("The screenshot shows a login form.");
	});

	it("returns the same array when the transcript carries no images", () => {
		const messages: Message[] = [
			userTurn(1, "one"),
			assistantSays(2, "ok"),
			userTurn(3, "two"),
			assistantSays(4, "ok"),
		];
		expect(pruneStaleImages(messages)).toBe(messages);
	});
});
