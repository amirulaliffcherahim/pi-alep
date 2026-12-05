import { describe, expect, it, vi } from "vitest";
import { streamSimple as streamMistral } from "../src/api/mistral-conversations.ts";
import type { FetchFunction, ImageContent, Model, UserMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const MODEL: Model<"mistral-conversations"> = {
	id: "test-model",
	name: "Test Model",
	api: "mistral-conversations",
	provider: "test-provider",
	baseUrl: "https://upstream.test/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 10_000,
	maxTokens: 1_000,
};

/** One turn carrying `count` images, which is what a single paste or screenshot sweep looks like. */
function turnWithImages(count: number): UserMessage {
	const content = Array.from(
		{ length: count },
		(_, index): ImageContent => ({
			type: "image",
			mimeType: "image/png",
			data: `image-${index}`,
		}),
	);
	return { role: "user", content: [{ type: "text", text: "compare these" }, ...content], timestamp: 1 };
}

/** Captures the request body of one streaming call and fails it, so nothing has to be parsed. */
function captureRequest(): { body: () => Record<string, unknown>; fetch: FetchFunction } {
	let captured: Record<string, unknown> = {};
	const fetch = vi.fn<FetchFunction>(async (_input, init) => {
		captured = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		return new Response(JSON.stringify({ error: { message: "upstream rejected request" } }), {
			status: 401,
			headers: { "content-type": "application/json" },
		});
	});
	return { body: () => captured, fetch };
}

function imageUrls(body: Record<string, unknown>): string[] {
	const messages = Array.isArray(body.messages) ? body.messages : [];
	const urls: string[] = [];
	for (const message of messages) {
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const chunk of content) {
			if ((chunk as { type?: string }).type !== "image_url") continue;
			const value = chunk as { image_url?: unknown; imageUrl?: unknown };
			urls.push(String(value.image_url ?? value.imageUrl ?? ""));
		}
	}
	return urls;
}

function sentTexts(body: Record<string, unknown>): string[] {
	const messages = Array.isArray(body.messages) ? body.messages : [];
	return messages.flatMap((message) => {
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") return [content];
		if (!Array.isArray(content)) return [];
		return content
			.filter((chunk) => (chunk as { type?: string }).type === "text")
			.map((chunk) => String((chunk as { text?: unknown }).text ?? ""));
	});
}

describe("Mistral request image cap", () => {
	it("sends only the newest 20 images of one large turn", async () => {
		const { body, fetch } = captureRequest();

		await streamMistral(MODEL, normalizeContext({ messages: [turnWithImages(25)] }), {
			apiKey: "test-key",
			fetch,
		}).result();

		const urls = imageUrls(body());
		expect(urls).toHaveLength(20);
		expect(urls[0]).toContain("image-5");
		expect(urls[urls.length - 1]).toContain("image-24");
		expect(sentTexts(body()).some((text) => text.includes("only the newest 20 images are sent"))).toBe(true);
	});

	it("keeps every image when the turn stays under the cap", async () => {
		const { body, fetch } = captureRequest();

		await streamMistral(MODEL, normalizeContext({ messages: [turnWithImages(20)] }), {
			apiKey: "test-key",
			fetch,
		}).result();

		expect(imageUrls(body())).toHaveLength(20);
	});
});
