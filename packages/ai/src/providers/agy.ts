import { lazyOAuth } from "../auth/helpers.ts";
import { loadAgyOAuth } from "../auth/oauth/load.ts";
import type { Provider } from "../models.ts";
import type { ImageModel, Model } from "../types.ts";
import { isModelType } from "../utils/model-operations.ts";
import {
	DEFAULT_ENDPOINT,
	defaultUserAgent,
	parseApiKey,
	refreshSingleAntigravityAccount,
} from "./agy/client/client.ts";
import { getLastDiagnostics, runWithDiagnostics } from "./agy/diagnostics/diagnostics.ts";
import { parseImageCommandArgs } from "./agy/image/core.ts";
import { ANTIGRAVITY_IMAGE_API, ANTIGRAVITY_IMAGE_MODELS, generateAntigravityImages } from "./agy/image/native.ts";
import { refreshAntigravityModels } from "./agy/models/discovery.ts";
import { getCurrentAntigravityCatalog, PROVIDER_ID } from "./agy/models/models.ts";
import { streamAntigravity } from "./agy/stream/stream.ts";
import { ANTIGRAVITY_API, type AntigravityModelConfig } from "./agy/types/types.ts";
import { fetchAccountUsage, formatUsageSummary } from "./agy/usage/usage.ts";
import { redactSecrets } from "./agy/utils/security.ts";

export {
	ANTIGRAVITY_IMAGE_MODELS,
	DEFAULT_ENDPOINT,
	defaultUserAgent,
	fetchAccountUsage,
	formatUsageSummary,
	generateAntigravityImages,
	getCurrentAntigravityCatalog,
	getLastDiagnostics,
	parseApiKey,
	parseImageCommandArgs,
	redactSecrets,
	refreshSingleAntigravityAccount,
	runWithDiagnostics,
};

type AgyModel = Model<"antigravity-api"> | ImageModel<"antigravity-images">;

function toChatModel(entry: AntigravityModelConfig): Model<"antigravity-api"> {
	return {
		type: "chat",
		id: entry.id,
		name: entry.name,
		api: ANTIGRAVITY_API,
		provider: PROVIDER_ID,
		baseUrl: DEFAULT_ENDPOINT,
		reasoning: entry.reasoning,
		input: entry.input,
		cost: entry.cost,
		contextWindow: entry.contextWindow,
		maxTokens: entry.maxTokens,
		...(entry.thinkingLevelMap ? { thinkingLevelMap: entry.thinkingLevelMap } : {}),
	};
}

function toImageModels(): ImageModel<"antigravity-images">[] {
	return ANTIGRAVITY_IMAGE_MODELS.map((entry) => ({
		type: "image",
		id: entry.id,
		name: entry.name,
		api: ANTIGRAVITY_IMAGE_API,
		provider: PROVIDER_ID,
		baseUrl: DEFAULT_ENDPOINT,
		input: entry.input,
		output: entry.output,
		cost: entry.cost,
	}));
}

/** Google Antigravity provider with 2-account OAuth rotation and live model discovery. */
export function agyProvider(): Provider<"antigravity-api"> {
	let dynamicChatModels: Model<"antigravity-api">[] | undefined;
	const imageModels = toImageModels();

	const getChatModels = (): Model<"antigravity-api">[] =>
		dynamicChatModels ?? getCurrentAntigravityCatalog().models.map(toChatModel);

	return {
		id: PROVIDER_ID,
		name: "Google Antigravity",
		auth: {
			oauth: lazyOAuth({
				name: "Google Antigravity (2-account rotation)",
				isSubscription: true,
				load: loadAgyOAuth,
			}),
		},
		getModels: getChatModels,
		getAllModels: (): AgyModel[] => [...getChatModels(), ...imageModels],
		refreshModels: async (context) => {
			const refreshed = await refreshAntigravityModels(context);
			const nextChat = refreshed.map(toChatModel);
			if (
				!(await context.publish({
					update: () => {
						dynamicChatModels = nextChat;
					},
				}))
			) {
				return;
			}
			// Keep only chat/image models from stored if refresh returned baseline
			void isModelType;
		},
		stream: streamAntigravity as never,
		streamSimple: streamAntigravity as never,
		generateImages: generateAntigravityImages as never,
	};
}
