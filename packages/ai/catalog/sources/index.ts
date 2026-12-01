import type { ClassifierModel, ImageModel, Model } from "../../src/types.ts";
import type { ModelsDevDecisionMetadata, ModelsDevV2Catalog } from "./models-dev.ts";
import type { AiGatewayCatalog } from "./vercel-ai-gateway.ts";

export interface OpenRouterCatalog {
	chat: Model<"openai-completions">[];
	images: ImageModel<"openrouter-images">[];
	classifiers: ClassifierModel<"openai-decisions">[];
}

export const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";

export interface RadiusCatalog {
	chat: Model<"pi-messages">[];
	images: ImageModel<"pi-image">[];
	classifiers: ClassifierModel<"pi-decision">[];
}

/** Everything fetched from upstream before the catalog is built. */
export interface CatalogSources {
	modelsDev: ModelsDevV2Catalog;
	modelsDevDecisions: Record<string, ModelsDevDecisionMetadata>;
	openRouter: OpenRouterCatalog;
	aiGateway: AiGatewayCatalog;
	/** Live NVIDIA NIM ids, keyed by both the raw and the normalized id. */
	nvidiaModelIds: Map<string, string>;
	radius: RadiusCatalog;
}

export function normalizeNvidiaModelId(modelId: string): string {
	return modelId.toLowerCase().replaceAll("_", ".");
}

/**
 * Local-only catalog sources: agy, vibe, and 9router discover models at runtime,
 * and deepseek defines its models statically. No external catalog fetch needed.
 */
export async function loadCatalogSources(_strict: boolean): Promise<CatalogSources> {
	return {
		modelsDev: {},
		modelsDevDecisions: {},
		openRouter: { chat: [], images: [], classifiers: [] },
		aiGateway: { chat: [], classifiers: [] },
		nvidiaModelIds: new Map<string, string>(),
		radius: { chat: [], images: [], classifiers: [] },
	};
}
