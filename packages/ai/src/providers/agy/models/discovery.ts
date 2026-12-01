import type { Api, Credential, Model, ModelsStoreEntry, RefreshModelsContext } from "../../../index.ts";
import { DEFAULT_ENDPOINT, fetchAvailableModelsCatalog, getAgyApiKey, parseApiKey } from "../client/client.ts";
import { ANTIGRAVITY_API, type AntigravityModelConfig } from "../types/types.ts";
import { antigravityEnv, isRecord, syncHashHex } from "../utils/util.ts";
import { type AntigravityCatalog, buildAntigravityCatalog, resolvedCatalog } from "./grouping.ts";
import {
	ANTIGRAVITY_MODELS,
	ANTIGRAVITY_ROUTING,
	applyAntigravityCatalog,
	getCurrentAntigravityCatalog,
	PROVIDER_ID,
	registerDiscoveredModelEnums,
	restoreDynamicModelEnums,
	snapshotDynamicModelEnums,
} from "./models.ts";

export const DEFAULT_CATALOG_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
export const ANTIGRAVITY_PERSIST_KEY = "pi-agy";
export const CATALOG_SCHEMA_VERSION = 4;

type PersistedAntigravityCatalog = {
	catalog: AntigravityCatalog;
	checkedAt: number;
	modelEnums: Record<string, string>;
	schemaVersion: number;
	credentialKey: string;
};

export function getCatalogRefreshIntervalMs(): number {
	const envVal = antigravityEnv("CATALOG_REFRESH_INTERVAL_MS") ?? antigravityEnv("REFRESH_INTERVAL_MS");
	if (envVal) {
		const parsed = Number.parseInt(envVal, 10);
		if (!Number.isNaN(parsed) && parsed >= 0) return parsed;
	}
	return DEFAULT_CATALOG_REFRESH_INTERVAL_MS;
}

const fallbackCatalog = (): AntigravityCatalog => ({
	models: ANTIGRAVITY_MODELS,
	routing: { ...ANTIGRAVITY_ROUTING },
});

/** Restore provider state supplied by Pi before checking offline mode or refresh TTL. */
export function hydrateAntigravityCatalog(stored: unknown): number {
	if (!isRecord(stored)) return 0;
	const persisted = stored[ANTIGRAVITY_PERSIST_KEY];
	if (!isRecord(persisted)) return 0;

	if (isStringMap(persisted.modelEnums)) restoreDynamicModelEnums(persisted.modelEnums);
	if (isCatalog(persisted.catalog)) applyAntigravityCatalog(persisted.catalog);
	return typeof persisted.checkedAt === "number" && persisted.checkedAt > 0 ? persisted.checkedAt : 0;
}

/**
 * The backend's recommended-model list is tier-dependent: a model that is live but not
 * recommended for this account (Gemini 4 Hydrogen on free tier) is absent from discovery,
 * and replacing the catalog wholesale would make it unselectable again. Keep every seeded
 * model that discovery omitted.
 */
function withSeededModels(catalog: AntigravityCatalog): AntigravityCatalog {
	const present = new Set(catalog.models.map((model) => model.id));
	const missing = ANTIGRAVITY_MODELS.filter((model) => !present.has(model.id));
	if (missing.length === 0) return catalog;
	const routing = { ...catalog.routing };
	for (const model of missing) {
		const seeded = ANTIGRAVITY_ROUTING[model.id];
		if (seeded) routing[model.id] = seeded;
	}
	return { models: [...catalog.models, ...missing], routing };
}

export async function discoverAntigravityModels(apiKey: string, signal?: AbortSignal): Promise<AntigravityCatalog> {
	const creds = parseApiKey(apiKey);
	const available = await fetchAvailableModelsCatalog(creds.token, creds.projectId, signal);
	const models = available.data.models;
	if (!models || Object.keys(models).length === 0) {
		throw new Error("Antigravity returned an empty or unrecognized model catalog");
	}
	registerDiscoveredModelEnums(models);
	return buildAntigravityCatalog(models, fallbackCatalog(), available.data.agentModelSorts);
}

export async function refreshAntigravityModels(context: RefreshModelsContext): Promise<AntigravityModelConfig[]> {
	const checkedAt = hydrateAntigravityCatalog(context.stored);
	const current = getCurrentAntigravityCatalog();
	if (!context.allowNetwork) return current.models;

	const apiKey = apiKeyFromCredential(context.credential);
	if (!apiKey || context.signal.aborted) return current.models;

	// A different account/project or pre-upgrade cache must not suppress a fresh
	// discovery. Keep hydration above so offline startup still has usable models.
	const credentialKey = syncHashHex(
		JSON.stringify([
			context.credential?.type === "oauth" ? context.credential.refresh : apiKey,
			parseApiKey(apiKey).projectId,
		]),
	);
	const stored: unknown = context.stored;
	const persisted = isRecord(stored) ? stored[ANTIGRAVITY_PERSIST_KEY] : undefined;
	const sameSource =
		isRecord(persisted) &&
		persisted.schemaVersion === CATALOG_SCHEMA_VERSION &&
		persisted.credentialKey === credentialKey;
	const now = Date.now();
	if (
		!context.force &&
		sameSource &&
		checkedAt > 0 &&
		now >= checkedAt &&
		now - checkedAt < getCatalogRefreshIntervalMs()
	) {
		return current.models;
	}

	try {
		const discovered = await discoverAntigravityModels(apiKey, context.signal);
		if (context.signal.aborted) return current.models;
		const next = withSeededModels(resolvedCatalog(discovered, current));
		if (next.models.length > 0 && discovered.models.length > 0) {
			applyAntigravityCatalog(next);
			const refreshedAt = Date.now();
			await context.publish({
				persist: {
					models: toStoredModels(next.models),
					[ANTIGRAVITY_PERSIST_KEY]: {
						catalog: next,
						checkedAt: refreshedAt,
						modelEnums: snapshotDynamicModelEnums(),
						schemaVersion: CATALOG_SCHEMA_VERSION,
						credentialKey,
					} satisfies PersistedAntigravityCatalog,
				} as unknown as ModelsStoreEntry,
			});
			return next.models;
		}
	} catch (error) {
		// Keep last-known-good models; a failed refresh must not wipe the catalog.
		// Forced/manual refreshes must still report the failure to their caller.
		if (context.force) throw error;
	}

	return getCurrentAntigravityCatalog().models;
}

function isCatalog(value: unknown): value is AntigravityCatalog {
	return isRecord(value) && Array.isArray(value.models) && value.models.length > 0 && isRecord(value.routing);
}

function isStringMap(value: unknown): value is Record<string, string> {
	return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function apiKeyFromCredential(credential: Credential | undefined): string | undefined {
	if (!credential) return undefined;
	if (credential.type === "api_key") {
		return typeof credential.key === "string" && credential.key ? credential.key : undefined;
	}
	if (credential.type === "oauth" && typeof credential.access === "string") {
		return getAgyApiKey(credential);
	}
	return undefined;
}

function toStoredModels(models: AntigravityModelConfig[]): Model<Api>[] {
	return models.map((model) => ({
		type: "chat",
		...model,
		api: ANTIGRAVITY_API,
		provider: PROVIDER_ID,
		baseUrl: DEFAULT_ENDPOINT,
	}));
}
