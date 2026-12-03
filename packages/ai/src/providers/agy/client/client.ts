import type { OAuthCredentials } from "../../../index.ts";
import {
	getCurrentAvailableModels,
	getCurrentEndpoint,
	getCurrentMatchedModelDebug,
	setLastAvailableModels,
	setLastEndpoint,
	setLastError,
	setLastMatchedModelDebug,
	setLastStatus,
} from "../diagnostics/diagnostics.ts";
import { registerDiscoveredModelEnums, registerModelEnum } from "../models/models.ts";
import type {
	AntigravityAccount,
	AntigravityApiKey,
	AntigravityOAuthMultiCredentials,
	AvailableModelsRaw,
	DynamicModelInfo,
} from "../types/types.ts";
import { antigravityFetch } from "../utils/http.ts";
import { assertSafeApiBaseUrl, safeError } from "../utils/security.ts";
import { antigravityEnv, asString, isRecord, syncHashBytes } from "../utils/util.ts";

export const DEFAULT_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
// Only real Antigravity API hosts. aicode.googleapis.com serves Google's generic HTML 404 page,
// so a failover to it surfaced as "could not find the requested resource" instead of an auth error.
export const ENDPOINT_FALLBACKS = [DEFAULT_ENDPOINT, "https://cloudcode-pa.googleapis.com"];

const PROJECT_CACHE_TTL_MS = 30 * 60 * 1000;
const projectCache = new Map<string, { projectId: string | undefined; expiresAt: number }>();

const MODEL_CACHE_TTL_MS = 30 * 60 * 1000;
const modelCache = new Map<string, { result: DynamicModelInfo | undefined; expiresAt: number }>();

/** Metadata lookups (project/model discovery) must be fast; a stalled endpoint should
 * fall through to the next candidate instead of hanging the whole request. */
const DISCOVERY_TIMEOUT_MS = 8000;

/** In-flight de-dupe: concurrent requests for the same (token, project, model) share one probe. */
const inFlightModelLookups = new Map<string, Promise<DynamicModelInfo | undefined>>();

/** UUID-shaped stable id from a seed (account email preferred over cwd). */
export function stableProjectId(seed: string): string {
	const bytes = syncHashBytes(`antigravity:${seed}`, 16);
	bytes[6] = (bytes[6] & 0x0f) | 0x50;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Fallback project id when discovery fails.
 * Prefer ANTIGRAVITY_PROJECT_ID, then a stable seed (email), never process.cwd().
 */
export function defaultProjectId(seed = "antigravity-default"): string {
	return antigravityEnv("PROJECT_ID")?.trim() || stableProjectId(seed);
}

/** @deprecated Use defaultProjectId(seed); kept for scripts that imported the old constant. */
export const DEFAULT_PROJECT_ID = defaultProjectId();

export function endpointCandidates(): string[] {
	const explicit = antigravityEnv("BASE_URL")?.trim();
	return explicit ? [assertSafeApiBaseUrl(explicit)] : ENDPOINT_FALLBACKS;
}

function agyOsType(): string {
	if (process.platform === "win32") return "windows";
	if (process.platform === "darwin") return "darwin";
	return "linux";
}

function agyArch(): string {
	if (process.arch === "x64") return "amd64";
	if (process.arch === "arm64") return "arm64";
	if (process.arch === "ia32") return "386";
	return process.arch || "amd64";
}

// Aligned with installed agy-cli 1.5.22 wire fingerprint.
const DEFAULT_USER_AGENT = `antigravity/cli/1.5.22 (aidev_client; os_type=${agyOsType()}; arch=${agyArch()}; cl=1030252320; auth_method=consumer)`;
const DEFAULT_GOOG_API_CLIENT = "gl-go/1.24.0 grpc-go/1.71.0";

/** Default User-Agent matching pure Antigravity CLI wire fingerprint. */
export function defaultUserAgent(): string {
	return DEFAULT_USER_AGENT;
}

/** HTTP headers for Antigravity API requests matching CLI wire traffic. */
export function antigravityHeaders(token: string, _projectId?: string, trajectoryId?: string): Record<string, string> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		"User-Agent": antigravityEnv("USER_AGENT") || defaultUserAgent(),
		"x-goog-api-client": antigravityEnv("GOOG_API_CLIENT") || DEFAULT_GOOG_API_CLIENT,
	};
	const trimmedTrajectory = trajectoryId?.trim();
	if (trimmedTrajectory) {
		headers["X-Aicode-Trajectory-Id"] = trimmedTrajectory;
	}
	return headers;
}

export function jsonOrTextError(text: string): string {
	try {
		const parsed = JSON.parse(text) as {
			error?: { message?: string; status?: string; code?: number };
		};
		if (parsed.error?.message) return parsed.error.message;
	} catch {
		// not JSON
	}
	return text;
}

export function normalizeAgyAccounts(credential: OAuthCredentials): {
	accounts: AntigravityAccount[];
	activeIndex: number;
} {
	const multi = credential as AntigravityOAuthMultiCredentials;
	if (Array.isArray(multi.accounts) && multi.accounts.length > 0) {
		const activeIndex =
			typeof multi.activeIndex === "number" && multi.activeIndex >= 0 && multi.activeIndex < multi.accounts.length
				? multi.activeIndex
				: 0;
		return { accounts: multi.accounts, activeIndex };
	}
	return {
		accounts: [
			{
				refresh: credential.refresh,
				access: credential.access,
				expires: credential.expires,
				projectId: typeof multi.projectId === "string" ? multi.projectId : undefined,
				email: typeof multi.email === "string" ? multi.email : undefined,
			},
		],
		activeIndex: 0,
	};
}

let rotatedActiveIndex: number | undefined;

export function setRotatedAgyActiveIndex(index: number): void {
	rotatedActiveIndex = index;
}

export function getAgyApiKey(credentials: OAuthCredentials): string {
	const { accounts, activeIndex } = normalizeAgyAccounts(credentials);
	const effectiveIndex =
		rotatedActiveIndex !== undefined && rotatedActiveIndex >= 0 && rotatedActiveIndex < accounts.length
			? rotatedActiveIndex
			: activeIndex;
	const active = accounts[effectiveIndex]!;
	return JSON.stringify({
		token: active.access,
		projectId: active.projectId || defaultProjectId(),
		activeIndex: effectiveIndex,
		accounts,
	});
}

const AGY_TOKEN_URL = "https://oauth2.googleapis.com/token";

function resolveAgyOAuthClient(): { id: string; secret: string } {
	const id = antigravityEnv("CLIENT_ID")?.trim() || "";
	const secret = antigravityEnv("CLIENT_SECRET")?.trim() || "";
	if (!id || !secret) {
		throw new Error(
			"Antigravity OAuth client credentials not configured. Set ANTIGRAVITY_CLIENT_ID and ANTIGRAVITY_CLIENT_SECRET.",
		);
	}
	return { id, secret };
}

export async function refreshSingleAntigravityAccount(
	account: AntigravityAccount,
	signal?: AbortSignal,
): Promise<AntigravityAccount> {
	const client = resolveAgyOAuthClient();
	const res = await fetch(AGY_TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: client.id,
			client_secret: client.secret,
			refresh_token: account.refresh,
			grant_type: "refresh_token",
		}).toString(),
		signal,
	});
	if (!res.ok) {
		throw new Error(`Token refresh failed: HTTP ${res.status}`);
	}
	const data = (await res.json()) as {
		access_token: string;
		refresh_token?: string;
		expires_in: number;
	};
	return {
		refresh: data.refresh_token || account.refresh,
		access: data.access_token,
		expires: Date.now() + data.expires_in * 1000 - 5 * 60 * 1000,
		projectId: account.projectId,
		email: account.email,
	};
}

export function parseApiKey(apiKeyRaw: string | undefined): AntigravityApiKey {
	if (!apiKeyRaw) {
		throw new Error("No Antigravity OAuth credentials. Run /login agy.");
	}
	try {
		const parsed = JSON.parse(apiKeyRaw) as Partial<AntigravityApiKey>;
		if (!parsed.token || !parsed.projectId) throw new Error("missing token or projectId");
		return {
			token: parsed.token,
			projectId: parsed.projectId,
			...(typeof parsed.activeIndex === "number" ? { activeIndex: parsed.activeIndex } : {}),
			...(Array.isArray(parsed.accounts) ? { accounts: parsed.accounts } : {}),
		};
	} catch (error) {
		throw new Error(`Invalid Antigravity credentials. Run /login agy. (${safeError(error)})`, { cause: error });
	}
}

export function extractProjectId(data: unknown): string | undefined {
	if (!isRecord(data)) return undefined;
	const direct =
		data.antigravityProjectId ??
		data.projectId ??
		data.backendProjectId ??
		data.userDefinedCloudaicompanionProject ??
		data.cloudaicompanionProject ??
		data.project;
	const directId = asString(direct);
	if (directId) return directId;
	if (isRecord(direct)) {
		const nestedId = asString(direct.id);
		if (nestedId) return nestedId;
	}
	for (const key of ["projects", "projectIds", "cloudaicompanionProjects"]) {
		const value = data[key];
		if (Array.isArray(value)) {
			for (const item of value) {
				const nested = extractProjectId(item);
				if (nested) return nested;
				const itemId = asString(item);
				if (itemId) return itemId;
			}
		}
	}
	return undefined;
}

async function listCloudAICompanionProjects(token: string): Promise<string | undefined> {
	for (const endpoint of endpointCandidates()) {
		try {
			const res = await antigravityFetch(`${endpoint}/v1internal:listCloudAICompanionProjects`, {
				method: "POST",
				headers: antigravityHeaders(token),
				body: JSON.stringify({}),
				signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
			});
			setLastStatus(res.status);
			setLastEndpoint(endpoint);
			if (!res.ok) continue;
			return extractProjectId(await res.json());
		} catch (error) {
			setLastError(safeError(error));
		}
	}
	return undefined;
}

function collectModelLabels(value: unknown, out: string[] = []): string[] {
	if (!value || out.length > 50) return out;
	if (typeof value === "string") {
		if (/gemini|claude|gpt-oss/i.test(value)) out.push(value);
		return out;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectModelLabels(item, out);
		return out;
	}
	if (isRecord(value)) {
		for (const key of ["id", "name", "label", "displayName", "model", "modelId"]) {
			collectModelLabels(value[key], out);
		}
		for (const nested of Object.values(value)) {
			if (nested && typeof nested === "object") collectModelLabels(nested, out);
		}
	}
	return out;
}

function summarizeModelCandidate(value: unknown): string {
	if (!isRecord(value)) return String(value ?? "none");
	const out: Record<string, unknown> = {};
	for (const [key, raw] of Object.entries(value)) {
		if (/token|auth|credential|secret|email/i.test(key)) continue;
		if (raw === null || ["string", "number", "boolean"].includes(typeof raw)) out[key] = raw;
		else if (Array.isArray(raw)) out[key] = `[array:${String(raw.length)}]`;
		else if (isRecord(raw)) {
			out[key] = `{${Object.keys(raw).slice(0, 12).join(",")}}`;
		}
	}
	return JSON.stringify(out).slice(0, 1200);
}

/** Runtime ids must not be internal placeholder enums, internal chats, or image endpoints. */
export function isUsableRuntimeModelId(id: string): boolean {
	return (
		/^[a-z0-9][a-z0-9_.-]*$/i.test(id) &&
		!/\s/.test(id) &&
		!/^MODEL_/i.test(id) &&
		!/^(chat_|tab_)/i.test(id) &&
		!/image/i.test(id)
	);
}

function dynamicModelFromInfo(modelId: string, info: unknown): DynamicModelInfo {
	if (!isRecord(info)) return { id: modelId };
	setLastMatchedModelDebug(summarizeModelCandidate({ modelId, ...info }));
	const experiments = Array.isArray(info.modelExperiments)
		? info.modelExperiments.filter((item): item is string => typeof item === "string")
		: undefined;
	const modelEnum = asString(info.model);
	if (modelEnum) {
		registerModelEnum(modelId, modelEnum);
	}
	return {
		id: modelId,
		experiments,
		apiProvider: asString(info.apiProvider),
		modelProvider: asString(info.modelProvider),
		model: modelEnum,
	};
}

/**
 * Resolve a requested runtime model against fetchAvailableModels payload.
 * The real runtime ids are the keys of `data.models`; the nested `model` field is often
 * a MODEL_PLACEHOLDER_* enum that 404s on streamGenerateContent.
 *
 * Uses deterministic key lookup (exact or case-insensitive) and exact display name match.
 * Zero regexes, zero prefix wildcards, zero fuzzy guessing.
 */
function findDynamicModel(value: unknown, requestedId: string): DynamicModelInfo | undefined {
	if (!value) return undefined;

	if (isRecord(value) && isRecord(value.models)) {
		const modelsMap = value.models;
		// 1. Direct exact key lookup
		if (isUsableRuntimeModelId(requestedId) && requestedId in modelsMap) {
			return dynamicModelFromInfo(requestedId, modelsMap[requestedId]);
		}
		// 2. Case-insensitive exact key lookup
		const lowerReq = requestedId.toLowerCase();
		for (const [modelId, info] of Object.entries(modelsMap)) {
			if (modelId.toLowerCase() === lowerReq && isUsableRuntimeModelId(modelId)) {
				return dynamicModelFromInfo(modelId, info);
			}
		}
		// 3. Exact display name lookup (for when a user references an exact model label)
		for (const [modelId, info] of Object.entries(modelsMap)) {
			if (!isUsableRuntimeModelId(modelId)) continue;
			if (isRecord(info)) {
				const label = info.label ?? info.displayName ?? info.name;
				if (typeof label === "string" && label.toLowerCase() === lowerReq) {
					return dynamicModelFromInfo(modelId, info);
				}
			}
		}
		return undefined;
	}

	if (typeof value === "string") {
		return value.toLowerCase() === requestedId.toLowerCase() && isUsableRuntimeModelId(value)
			? { id: value }
			: undefined;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = findDynamicModel(item, requestedId);
			if (found) return found;
		}
		return undefined;
	}
	if (isRecord(value)) {
		for (const nested of Object.values(value)) {
			if (nested && typeof nested === "object") {
				const found = findDynamicModel(nested, requestedId);
				if (found) return found;
			}
		}
	}
	return undefined;
}

async function fetchAvailableRuntimeModelUncached(
	token: string,
	projectId: string,
	requestedRuntimeModel: string,
): Promise<DynamicModelInfo | undefined> {
	const body = JSON.stringify({ project: projectId });
	const endpoints = endpointCandidates();
	let lastLabels = "";

	// Try endpoints in priority order (production first). If the primary endpoint
	// resolves the model, return immediately without waiting on slower sandbox endpoints.
	for (const endpoint of endpoints) {
		try {
			const res = await antigravityFetch(`${endpoint}/v1internal:fetchAvailableModels`, {
				method: "POST",
				headers: antigravityHeaders(token),
				body,
				signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
			});
			setLastStatus(res.status);
			if (!res.ok) continue;
			setLastEndpoint(endpoint);
			const data: unknown = await res.json();
			if (isRecord(data) && isRecord(data.models)) {
				registerDiscoveredModelEnums(data.models as Record<string, { model?: unknown }>);
			}
			const labels = [...new Set(collectModelLabels(data))].slice(0, 16);
			if (labels.length) lastLabels = labels.join(",");
			const found = findDynamicModel(data, requestedRuntimeModel);
			if (found) {
				if (lastLabels) setLastAvailableModels(lastLabels);
				return found;
			}
		} catch (error) {
			setLastError(safeError(error));
		}
	}

	if (lastLabels) setLastAvailableModels(lastLabels);
	return undefined;
}

export async function fetchAvailableRuntimeModel(
	token: string,
	projectId: string,
	requestedRuntimeModel: string,
): Promise<DynamicModelInfo | undefined> {
	const cacheKey = `${token}::${projectId}::${requestedRuntimeModel}`;
	const cached = modelCache.get(cacheKey);
	if (cached && cached.expiresAt > Date.now()) return cached.result;

	// De-dupe concurrent lookups for the same key (e.g. parallel requests right after
	// startup) so they share one probe instead of each firing their own round-trips.
	const inFlight = inFlightModelLookups.get(cacheKey);
	if (inFlight) return inFlight;

	const promise = fetchAvailableRuntimeModelUncached(token, projectId, requestedRuntimeModel).then((result) => {
		modelCache.set(cacheKey, { result, expiresAt: Date.now() + MODEL_CACHE_TTL_MS });
		return result;
	});
	inFlightModelLookups.set(cacheKey, promise);
	try {
		return await promise;
	} finally {
		inFlightModelLookups.delete(cacheKey);
		// Evict expired entries; bound map size to avoid unbounded growth.
		if (modelCache.size > 64) {
			const now = Date.now();
			for (const [key, entry] of modelCache) {
				if (entry.expiresAt <= now) modelCache.delete(key);
			}
		}
	}
}

export function clearModelCache(): void {
	modelCache.clear();
}

async function fetchAvailableModelsFromEndpoint(
	endpoint: string,
	token: string,
	projectId: string,
	signal?: AbortSignal,
): Promise<{ endpoint: string; status: number; data: unknown } | undefined> {
	try {
		const res = await antigravityFetch(`${endpoint}/v1internal:fetchAvailableModels`, {
			method: "POST",
			headers: antigravityHeaders(token, projectId),
			body: JSON.stringify({ project: projectId }),
			signal: catalogSignal(signal),
		});
		const text = await res.text();
		let data: unknown;
		try {
			data = JSON.parse(text) as unknown;
		} catch {
			data = { raw: text };
		}
		if (!res.ok) {
			const message =
				isRecord(data) && isRecord(data.error) && typeof data.error.message === "string"
					? data.error.message
					: text;
			setLastError(message);
			return undefined;
		}
		return { endpoint, status: res.status, data };
	} catch (error) {
		setLastError(safeError(error));
		return undefined;
	}
}

function catalogSignal(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Merge catalog payloads from one or more fetchAvailableModels responses. */
export function mergeAvailableModelsResults(
	results: Array<{ endpoint: string; status: number; data: unknown } | undefined>,
): { endpoint: string; status: number; data: AvailableModelsRaw } {
	const mergedModels: Record<string, unknown> = {};
	let defaultAgentModelId: string | undefined;
	let defaultAgentModel: string | undefined;
	let agentModelSorts: AvailableModelsRaw["agentModelSorts"];
	let lastEndpoint = "";
	let lastStatus = 0;

	for (const result of results) {
		if (
			!result ||
			!isRecord(result.data) ||
			!isRecord(result.data.models) ||
			Object.keys(result.data.models).length === 0 ||
			!Object.values(result.data.models).every(isRecord)
		)
			continue;
		setLastEndpoint(result.endpoint);
		setLastStatus(result.status);
		lastEndpoint = result.endpoint;
		lastStatus = result.status;
		const data = result.data;
		if (isRecord(data) && isRecord(data.models)) {
			Object.assign(mergedModels, data.models);
			registerDiscoveredModelEnums(data.models as Record<string, { model?: unknown }>);
		}
		if (isRecord(data) && typeof data.defaultAgentModelId === "string") {
			defaultAgentModelId = data.defaultAgentModelId;
		}
		if (isRecord(data) && typeof data.defaultAgentModel === "string") {
			defaultAgentModel = data.defaultAgentModel;
		}
		if (isRecord(data) && Array.isArray(data.agentModelSorts)) {
			agentModelSorts = data.agentModelSorts as AvailableModelsRaw["agentModelSorts"];
		}
	}

	if (!lastEndpoint) {
		throw new Error(`/v1internal:fetchAvailableModels failed: no endpoint returned a valid non-empty catalog`);
	}

	return {
		endpoint: lastEndpoint,
		status: lastStatus,
		data: {
			models: mergedModels as AvailableModelsRaw["models"],
			defaultAgentModelId,
			defaultAgentModel,
			agentModelSorts,
		},
	};
}

/**
 * Merge fetchAvailableModels across endpoint candidates so daily/sandbox-only
 * models appear alongside production catalog entries.
 */
export async function fetchAvailableModelsCatalog(
	token: string,
	projectId: string,
	signal?: AbortSignal,
): Promise<{ endpoint: string; status: number; data: AvailableModelsRaw }> {
	const results = await Promise.all(
		endpointCandidates().map((endpoint) => fetchAvailableModelsFromEndpoint(endpoint, token, projectId, signal)),
	);
	return mergeAvailableModelsResults(results);
}

async function loadCodeAssistUncached(token: string): Promise<string | undefined> {
	const body = JSON.stringify({
		metadata: {
			ideType: "ANTIGRAVITY",
		},
	});

	for (const endpoint of endpointCandidates()) {
		try {
			const res = await antigravityFetch(`${endpoint}/v1internal:loadCodeAssist`, {
				method: "POST",
				headers: antigravityHeaders(token),
				body,
				signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
			});
			setLastStatus(res.status);
			setLastEndpoint(endpoint);
			if (!res.ok) continue;
			const project = extractProjectId(await res.json());
			if (project) return project;
			return await listCloudAICompanionProjects(token);
		} catch (error) {
			setLastError(safeError(error));
		}
	}
	return undefined;
}

/** Discover project id with a short in-memory LRU cache keyed by access token. */
export async function loadCodeAssist(token: string): Promise<string | undefined> {
	const cached = projectCache.get(token);
	if (cached && cached.expiresAt > Date.now()) {
		// Refresh LRU order: delete and re-insert so newest is at the end.
		projectCache.delete(token);
		projectCache.set(token, cached);
		return cached.projectId;
	}

	const projectId = await loadCodeAssistUncached(token);
	projectCache.set(token, { projectId, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });

	// Evict oldest entry when the cache exceeds 32 entries (O(1) — Map preserves insertion order).
	if (projectCache.size > 32) {
		const oldestKey = projectCache.keys().next().value;
		if (oldestKey !== undefined) projectCache.delete(oldestKey);
	}
	return projectId;
}

export function clearProjectCache(): void {
	projectCache.clear();
}

export function resolveProjectId(opts: {
	token: string;
	credentialProjectId?: string;
	email?: string;
	warmedProject?: string | null;
}): string {
	return (
		antigravityEnv("PROJECT_ID")?.trim() ||
		opts.warmedProject ||
		opts.credentialProjectId ||
		defaultProjectId(opts.email || "antigravity-default")
	);
}

/** Build a diagnostic suffix using the active request bag. */
export function formatRequestDiagnostics(extra: { projectId: string; runtimeModel: string }): string {
	return `endpoint=${getCurrentEndpoint() || "unknown"}, project=${extra.projectId}, runtimeModel=${extra.runtimeModel}, matched=${getCurrentMatchedModelDebug() || "none"}, available=${getCurrentAvailableModels() || "unknown"}`;
}
