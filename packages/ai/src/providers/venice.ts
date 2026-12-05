import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider, type RefreshModelsContext } from "../models.ts";
import type { Model, OpenAICompletionsCompat } from "../types.ts";
import { isModelType } from "../utils/model-operations.ts";

export const VENICE_PROVIDER_ID = "venice";
export const VENICE_BASE_URL = "https://api.venice.ai/api/v1";

type VeniceChatModel = Model<"openai-completions">;

const VENICE_COMPAT: OpenAICompletionsCompat = {
	supportsStore: false,
	maxTokensField: "max_tokens",
};

// Pricing from https://api.venice.ai/api/v1/models (USD per 1M tokens).
const BASELINE_MODELS: VeniceChatModel[] = [
	{
		type: "chat",
		id: "e2ee-deepseek-v4-1-flash-1017-abliterated",
		name: "DeepSeek V4.1 Flash 1017 Abliterated (E2EE)",
		provider: VENICE_PROVIDER_ID,
		api: "openai-completions",
		baseUrl: VENICE_BASE_URL,
		reasoning: true,
		input: ["text"],
		cost: { input: 0.375, output: 1.5, cacheRead: 0.0075, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 131_072,
		compat: VENICE_COMPAT,
	},
	{
		type: "chat",
		id: "venice-uncensored-1-2",
		name: "Venice Uncensored 1.2",
		provider: VENICE_PROVIDER_ID,
		api: "openai-completions",
		baseUrl: VENICE_BASE_URL,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0.2, output: 0.9, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
		compat: VENICE_COMPAT,
	},
];

interface VeniceModelSpec {
	name?: string;
	availableContextTokens?: number;
	maxCompletionTokens?: number;
	pricing?: {
		input?: { usd?: number };
		cache_input?: { usd?: number };
		output?: { usd?: number };
	};
	capabilities?: {
		supportsVision?: boolean;
		supportsReasoning?: boolean;
	};
}

interface VeniceModelsResponse {
	data?: Array<{ id?: string; type?: string; model_spec?: VeniceModelSpec }>;
}

function usd(value: { usd?: number } | undefined): number {
	return typeof value?.usd === "number" && Number.isFinite(value.usd) ? value.usd : 0;
}

function toVeniceModel(id: string, spec: VeniceModelSpec, baseUrl: string): VeniceChatModel {
	const known = BASELINE_MODELS.find((model) => model.id === id);
	if (known) return { ...known, baseUrl };
	const capabilities = spec.capabilities ?? {};
	return {
		type: "chat",
		id,
		name: spec.name?.trim() || id,
		provider: VENICE_PROVIDER_ID,
		api: "openai-completions",
		baseUrl,
		reasoning: capabilities.supportsReasoning === true,
		input: capabilities.supportsVision === true ? ["text", "image"] : ["text"],
		cost: {
			input: usd(spec.pricing?.input),
			output: usd(spec.pricing?.output),
			cacheRead: usd(spec.pricing?.cache_input),
			cacheWrite: 0,
		},
		contextWindow:
			typeof spec.availableContextTokens === "number" && spec.availableContextTokens > 0
				? spec.availableContextTokens
				: 128_000,
		maxTokens:
			typeof spec.maxCompletionTokens === "number" && spec.maxCompletionTokens > 0
				? spec.maxCompletionTokens
				: 8_192,
		compat: VENICE_COMPAT,
	};
}

export function veniceProvider(): Provider<"openai-completions"> {
	return createProvider<"openai-completions">({
		id: VENICE_PROVIDER_ID,
		name: "Venice AI",
		baseUrl: VENICE_BASE_URL,
		auth: { apiKey: envApiKeyAuth("Venice AI API key", ["VENICE_API_KEY"]) },
		models: BASELINE_MODELS,
		api: openAICompletionsApi(),
		fetchModels: async (context: RefreshModelsContext): Promise<VeniceChatModel[]> => {
			const cached = (context.stored?.models ?? []).filter(
				(model): model is VeniceChatModel => model.provider === VENICE_PROVIDER_ID && isModelType(model, "chat"),
			);
			const fallback = cached.length > 0 ? cached : BASELINE_MODELS;
			if (!context.allowNetwork || context.signal.aborted) return fallback;

			const apiKey =
				context.credential?.type === "api_key" && context.credential.key
					? context.credential.key
					: process.env.VENICE_API_KEY?.trim();
			if (!apiKey) return fallback;

			const baseUrl = (context.baseUrl ?? VENICE_BASE_URL).replace(/\/+$/u, "");
			try {
				const response = await fetch(`${baseUrl}/models?type=text`, {
					headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
					signal: context.signal,
				});
				if (!response.ok) {
					if (context.force) {
						throw new Error(`Venice model catalog failed: HTTP ${response.status} ${response.statusText}`.trim());
					}
					return fallback;
				}
				const payload = (await response.json()) as VeniceModelsResponse;
				const rows = Array.isArray(payload.data) ? payload.data : [];
				const discovered: VeniceChatModel[] = [];
				const seen = new Set<string>();
				for (const row of rows) {
					const id = typeof row.id === "string" ? row.id.trim() : "";
					// Only chat models; skip embeddings, TTS, and image APIs.
					if (!id || seen.has(id) || (row.type && row.type !== "text")) continue;
					seen.add(id);
					discovered.push(toVeniceModel(id, row.model_spec ?? {}, baseUrl));
				}
				return discovered.length > 0 ? discovered : fallback;
			} catch (error) {
				if (context.force) throw error;
				return fallback;
			}
		},
	});
}
