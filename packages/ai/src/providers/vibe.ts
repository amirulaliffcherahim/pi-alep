import { mistralConversationsApi } from "../api/mistral-conversations.lazy.ts";
import { lazyOAuth } from "../auth/helpers.ts";
import { loadVibeOAuth } from "../auth/oauth/load.ts";
import { createProvider, type Provider, type RefreshModelsContext } from "../models.ts";
import type { ProviderHeaders } from "../types.ts";
import { isModelType } from "../utils/model-operations.ts";
import { fetchVibeCatalog, VIBE_BASE_URL, VIBE_USER_AGENT, type VibeChatModel } from "./vibe-catalog.ts";

export { VIBE_BASE_URL, VIBE_USER_AGENT };

const PROVIDER_ID = "vibe";
const PROVIDER_NAME = "Mistral Vibe";

/**
 * Mistral Vibe provider (OAuth-only, mirroring lazybug: live catalog from
 * `/v1/model-catalog?surface=vibe-code`, cached fallback on offline/error).
 */
export function vibeProvider(): Provider<"mistral-conversations"> {
	return createProvider<"mistral-conversations">({
		id: PROVIDER_ID,
		name: PROVIDER_NAME,
		baseUrl: VIBE_BASE_URL,
		headers: { "User-Agent": VIBE_USER_AGENT },
		auth: {
			oauth: lazyOAuth({
				name: "Mistral Vibe (account)",
				isSubscription: true,
				loginLabel: "Sign in with your Mistral account",
				load: loadVibeOAuth,
			}),
		},
		api: mistralConversationsApi(),
		models: [],
		fetchModels: async (context: RefreshModelsContext): Promise<VibeChatModel[]> => {
			const cached = (context.stored?.models ?? []).filter(
				(model): model is VibeChatModel => model.provider === PROVIDER_ID && isModelType(model, "chat"),
			);
			if (!context.allowNetwork || context.signal.aborted) return cached;

			let token: string | undefined;
			let headers: ProviderHeaders | undefined;
			const credential = context.credential;
			if (credential?.type === "api_key") {
				token = credential.key;
			} else if (credential?.type === "oauth") {
				const raw =
					(typeof credential.apiKey === "string" && credential.apiKey.trim()) ||
					(typeof credential.access === "string" && credential.access.trim()) ||
					undefined;
				token = raw;
			}
			if (!token) return cached;

			try {
				const fetched = await fetchVibeCatalog(
					token,
					context.signal,
					context.baseUrl ?? VIBE_BASE_URL,
					PROVIDER_ID,
					headers,
				);
				return fetched.length > 0 ? fetched : cached;
			} catch (error) {
				if (context.force) throw error;
				return cached;
			}
		},
	});
}
