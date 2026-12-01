import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { InMemoryCodingAgentModelsStore } from "../src/core/models-store.ts";

describe("builtin provider live catalog refresh", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("includes gemini-4-carbon in agy seeded catalog", async () => {
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			modelsStore: new InMemoryCodingAgentModelsStore(),
			allowModelNetwork: false,
		});

		const carbon = runtime.getModel("agy", "gemini-4-carbon");
		expect(carbon).toBeDefined();
		expect(carbon?.name).toBe("Gemini 4 Carbon (agy)");
		expect(carbon?.maxTokens).toBe(65536);
	});

	it("uses vibe native fetchModels instead of pi.dev remote catalog overlay", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("vibe", async () => ({
			type: "oauth",
			access: "vibe-test-token",
			refresh: "vibe-test-token",
			expires: Date.now() + 60_000,
			apiKey: "vibe-test-token",
		}));

		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("/v1/model-catalog?surface=vibe-code")) {
				return new Response(
					JSON.stringify({
						models: [
							{
								id: "deepseek-v4-1-flash-1017",
								label: "DeepSeek V4.1 Flash",
								max_context_length: 256000,
								parameters: { reasoning: ["none", "low", "high", "max"] },
								capabilities: { vision: true },
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		});

		const runtime = await ModelRuntime.create({
			credentials,
			modelsPath: null,
			modelsStore: new InMemoryCodingAgentModelsStore(),
			allowModelNetwork: true,
		});

		expect(fetchMock).toHaveBeenCalledWith(
			"https://api.mistral.ai/v1/model-catalog?surface=vibe-code",
			expect.objectContaining({
				headers: expect.objectContaining({ Authorization: "Bearer vibe-test-token" }),
			}),
		);
		expect(runtime.getModel("vibe", "deepseek-v4-1-flash-1017")).toBeDefined();
		expect(runtime.getAvailableSnapshot().some((m) => m.provider === "vibe")).toBe(true);
	});
});
