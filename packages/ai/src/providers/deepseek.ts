import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider, type RefreshModelsContext } from "../models.ts";
import type { Model, OpenAICompletionsCompat } from "../types.ts";
import { isModelType } from "../utils/model-operations.ts";
import { DEEPSEEK_MODELS } from "./deepseek.models.ts";

const DEEPSEEK_PROVIDER_ID = "deepseek";
const DEEPSEEK_BASE_URL = "https://api.deepseek.com";

type DeepSeekChatModel = Model<"openai-completions">;

const DEEPSEEK_COMPAT: OpenAICompletionsCompat = {
	supportsStore: false,
	supportsDeveloperRole: false,
	maxTokensField: "max_tokens",
	requiresReasoningContentOnAssistantMessages: true,
	thinkingFormat: "deepseek",
	supportsStrictMode: true,
};

const DEFAULT_DEEPSEEK_COST = { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 };

interface DeepSeekModelsResponse {
	data?: Array<{ id?: string }>;
}

const BASELINE_MODELS: DeepSeekChatModel[] = Object.values(DEEPSEEK_MODELS);
const BASELINE_BY_ID = new Map<string, DeepSeekChatModel>(BASELINE_MODELS.map((m) => [m.id, m]));

export function deepseekProvider(): Provider<"openai-completions"> {
	return createProvider<"openai-completions">({
		id: DEEPSEEK_PROVIDER_ID,
		name: "DeepSeek",
		baseUrl: DEEPSEEK_BASE_URL,
		auth: { apiKey: envApiKeyAuth("DeepSeek API key", ["DEEPSEEK_API_KEY"]) },
		models: BASELINE_MODELS,
		api: openAICompletionsApi(),
		fetchModels: async (context: RefreshModelsContext): Promise<DeepSeekChatModel[]> => {
			const cached = (context.stored?.models ?? []).filter(
				(model): model is DeepSeekChatModel =>
					model.provider === DEEPSEEK_PROVIDER_ID && isModelType(model, "chat"),
			);
			const fallback = cached.length > 0 ? cached : BASELINE_MODELS;
			if (!context.allowNetwork || context.signal.aborted) return fallback;

			const apiKey =
				context.credential?.type === "api_key" && context.credential.key
					? context.credential.key
					: process.env.DEEPSEEK_API_KEY?.trim();
			if (!apiKey) return fallback;

			const baseUrl = (context.baseUrl ?? DEEPSEEK_BASE_URL).replace(/\/+$/u, "");
			try {
				const response = await fetch(`${baseUrl}/v1/models`, {
					headers: {
						Authorization: `Bearer ${apiKey}`,
						Accept: "application/json",
					},
					signal: context.signal,
				});
				if (!response.ok) {
					if (context.force) {
						throw new Error(
							`DeepSeek model catalog failed: HTTP ${response.status} ${response.statusText}`.trim(),
						);
					}
					return fallback;
				}
				const payload = (await response.json()) as DeepSeekModelsResponse;
				const rows = Array.isArray(payload.data) ? payload.data : [];
				const discovered: DeepSeekChatModel[] = [];
				const seen = new Set<string>();
				for (const row of rows) {
					const id = typeof row.id === "string" ? row.id.trim() : "";
					if (!id || seen.has(id)) continue;
					seen.add(id);
					const known = BASELINE_BY_ID.get(id);
					discovered.push(
						known
							? { ...known, baseUrl }
							: {
									type: "chat",
									id,
									name: `DeepSeek (${id})`,
									provider: DEEPSEEK_PROVIDER_ID,
									api: "openai-completions",
									baseUrl,
									reasoning: true,
									input: ["text"],
									cost: { ...DEFAULT_DEEPSEEK_COST },
									contextWindow: 128_000,
									maxTokens: 64_000,
									compat: DEEPSEEK_COMPAT,
								},
					);
				}
				return discovered.length > 0 ? discovered : fallback;
			} catch (error) {
				if (context.force) throw error;
				return fallback;
			}
		},
	});
}
