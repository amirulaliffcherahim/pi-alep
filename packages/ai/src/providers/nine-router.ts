import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider, type RefreshModelsContext } from "../models.ts";
import type { Model } from "../types.ts";
import { isModelType } from "../utils/model-operations.ts";

export const NINE_ROUTER_PROVIDER_ID = "9router";
export const NINE_ROUTER_BASE_URL = "https://llm.amirulaliff.link/v1";

type NineRouterModel = Model<"openai-completions">;

const BASELINE_MODELS: NineRouterModel[] = [
	{
		type: "chat",
		id: "free-fast",
		name: "free-fast — flint/mimo/hy4 first",
		provider: NINE_ROUTER_PROVIDER_ID,
		api: "openai-completions",
		baseUrl: NINE_ROUTER_BASE_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 32_768,
		compat: { supportsStore: false },
	},
	{
		type: "chat",
		id: "free",
		name: "free — 9router fallback chain",
		provider: NINE_ROUTER_PROVIDER_ID,
		api: "openai-completions",
		baseUrl: NINE_ROUTER_BASE_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 32_768,
		compat: { supportsStore: false },
	},
];

interface OpenAIModelsResponse {
	data?: Array<{
		id?: string;
		name?: string;
		context_length?: number;
		max_tokens?: number;
	}>;
}

export function nineRouterProvider(): Provider<"openai-completions"> {
	return createProvider<"openai-completions">({
		id: NINE_ROUTER_PROVIDER_ID,
		name: "9router (llm.amirulaliff.link)",
		baseUrl: NINE_ROUTER_BASE_URL,
		auth: { apiKey: envApiKeyAuth("9router API key", ["NINE_ROUTER_API_KEY"]) },
		models: BASELINE_MODELS,
		api: openAICompletionsApi(),
		fetchModels: async (context: RefreshModelsContext): Promise<NineRouterModel[]> => {
			const cached = (context.stored?.models ?? []).filter(
				(model): model is NineRouterModel =>
					model.provider === NINE_ROUTER_PROVIDER_ID && isModelType(model, "chat"),
			);
			const fallback = cached.length > 0 ? cached : BASELINE_MODELS;
			if (!context.allowNetwork || context.signal.aborted) return fallback;

			const baseUrl = (context.baseUrl ?? NINE_ROUTER_BASE_URL).replace(/\/+$/u, "");
			const headers: Record<string, string> = { Accept: "application/json" };
			if (context.credential?.type === "api_key" && context.credential.key) {
				headers.Authorization = `Bearer ${context.credential.key}`;
			}

			try {
				const response = await fetch(`${baseUrl}/models`, {
					headers,
					signal: context.signal,
				});
				if (!response.ok) return fallback;
				const payload = (await response.json()) as OpenAIModelsResponse;
				const rows = Array.isArray(payload.data) ? payload.data : [];
				const discovered: NineRouterModel[] = [];
				for (const row of rows) {
					const id = typeof row.id === "string" ? row.id.trim() : "";
					if (!id) continue;
					discovered.push({
						type: "chat",
						id,
						name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : id,
						provider: NINE_ROUTER_PROVIDER_ID,
						api: "openai-completions",
						baseUrl,
						reasoning: true,
						input: ["text", "image"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow:
							typeof row.context_length === "number" && row.context_length > 0 ? row.context_length : 128_000,
						maxTokens: typeof row.max_tokens === "number" && row.max_tokens > 0 ? row.max_tokens : 32_768,
						compat: { supportsStore: false },
					});
				}
				return discovered.length > 0 ? discovered : fallback;
			} catch {
				return fallback;
			}
		},
	});
}
