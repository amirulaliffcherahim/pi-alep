import { createHash, createPublicKey, createVerify, type JsonWebKey, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { VIBE_USER_AGENT } from "../../providers/vibe-catalog.ts";
import type { ModelAuth, OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "../types.ts";

/**
 * Mistral Vibe account auth, ported with 1:1 wire/gate parity from `mistral-vibe 3.1.2`:
 * - Mechanism A (`vibe/setup/auth/browser_sign_in.py`, `http_browser_sign_in_gateway.py`,
 *   `onboarding_context.py`, `acp/auth.py`): PKCE browser sign-in -> bare API key.
 * - Mechanism B (`vibe/setup/auth/_oidc_*.py`, `vibe/utils/oidc_marker.py`): CLI OIDC
 *   code flow, gated behind `VIBE_CLI_OIDC_ENABLED` (default off).
 *
 * Invariant for Mechanism A: verifier is bound to the server-side sign-in process by
 * `process_id` and redeemed once at exchange for a bare `api_key`. No OAuth token
 * endpoint, no form-encoded `grant_type`, no token set.
 */

// --- Defaults (vibe/core/config/_defaults.py:10-19) ---
export const VIBE_CONSOLE_ORIGIN = "https://console.mistral.ai";
export const DEFAULT_VIBE_BASE_URL = "https://chat.mistral.ai";
export const DEFAULT_MISTRAL_BROWSER_AUTH_BASE_URL = VIBE_CONSOLE_ORIGIN;
export const DEFAULT_MISTRAL_BROWSER_AUTH_API_BASE_URL = `${VIBE_CONSOLE_ORIGIN}/api`;
export const CUSTOM_CONSOLE_URL_ENV_VAR = "VIBE_CUSTOM_CONSOLE_URL"; // onboarding_context.py:103

// --- Timing & retry constants (browser_sign_in.py:58,67) ---
export const POLL_INTERVAL_MS = 3_000;
export const MAX_CONSECUTIVE_POLL_FAILURES = 3;
const CREDENTIAL_TTL_MS = 365 * 24 * 60 * 60 * 1_000;

// --- HTTP / error constants (http_browser_sign_in_gateway.py:41-47) ---
export const HTTP_FORBIDDEN = 403;
export const HTTP_GONE = 410;
export const API_KEYS_CREATE_UNAUTHORIZED_ERROR_CODE = 9_004;

export const WORKSPACE_NOT_ELIGIBLE_MESSAGE =
	"Your current workspace can't be used for Mistral Vibe. " +
	"Sign in again and select another workspace in the browser, " +
	"or contact your administrator.";

export const MSG_START_FAILED = "Failed to start browser sign-in.";
export const MSG_POLL_FAILED = "Browser sign-in status could not be retrieved.";
export const MSG_UNKNOWN_STATE = "Browser sign-in returned an unknown state.";
export const MSG_EXCHANGE_FAILED = "Failed to exchange browser sign-in for an API key.";
export const MSG_MISSING_API_KEY = "Browser sign-in exchange did not return an API key.";
export const MSG_MISSING_EXCHANGE_TOKEN = "Sign-in worked, but setup couldn't finish.";
export const MSG_EXPIRED = "Browser sign-in expired.";
export const MSG_DENIED = "Browser sign-in was denied.";
export const MSG_PROVIDER_ERROR = "Browser sign-in failed.";
export const MSG_TIMED_OUT = "Browser sign-in timed out.";
export const MSG_BROWSER_SIGN_IN_UNAVAILABLE = "Browser sign-in is not available for the configured provider.";

export type BrowserSignInErrorCode =
	| "start_failed"
	| "poll_failed"
	| "unknown_state"
	| "exchange_failed"
	| "missing_api_key"
	| "missing_exchange_token"
	| "expired"
	| "denied"
	| "provider_error"
	| "timed_out"
	| "open_browser_failed";

export class BrowserSignInError extends Error {
	code: BrowserSignInErrorCode | undefined;

	constructor(message: string, code?: BrowserSignInErrorCode) {
		super(message);
		this.name = "BrowserSignInError";
		this.code = code;
	}
}

export class GateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GateError";
	}
}

export type PollStatus = "pending" | "completed" | "expired" | "denied" | "error";

export interface BrowserSignInProcess {
	processId: string;
	signInUrl: string;
	pollUrl: string;
	expiresAt: number;
}

export interface BrowserSignInAttempt extends BrowserSignInProcess {
	codeVerifier: string;
}

export interface BrowserSignInPollResult {
	status: PollStatus;
	exchangeToken?: string;
	message?: string;
}

export interface VibeProviderDescriptor {
	name: string;
	browserAuthBaseUrl: string | null;
	browserAuthApiBaseUrl: string | null;
	browserAuthAllowOriginRewrite: boolean;
	supportsBrowserSignIn: boolean;
}

export interface VibeClock {
	now(): number;
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const DEFAULT_PORTS: Record<string, number> = { http: 80, https: 443 };
const POLL_STATUSES = new Set<string>(["pending", "completed", "expired", "denied", "error"]);

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(new Error("Vibe sign-in cancelled"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export const realClock: VibeClock = {
	now: () => Date.now(),
	sleep: defaultSleep,
};

// --- PKCE (browser_sign_in.py:201-212) ---
export const VERIFIER_BYTES = 64;

/** 64 random bytes -> 86-char base64url no padding (`secrets.token_urlsafe(64)`). */
export function generateCodeVerifier(): string {
	return randomBytes(VERIFIER_BYTES).toString("base64url");
}

/** D-7: encodes verifier as ASCII (rejects non-ASCII like Python's `.encode("ascii")`). */
export function generateCodeChallenge(verifier: string): string {
	for (let i = 0; i < verifier.length; i++) {
		if (verifier.charCodeAt(i) > 0x7f) {
			throw new TypeError("PKCE verifier must be ASCII");
		}
	}
	return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function generatePkcePair(): { verifier: string; challenge: string } {
	const verifier = generateCodeVerifier();
	return { verifier, challenge: generateCodeChallenge(verifier) };
}

// --- Origin & path validation: Gate G3 (browser_sign_in_gateway.py:12-23, http_browser_sign_in_gateway.py:245-315) ---
export function normalizeUrlOrigin(url: URL): [string, string, number | undefined] {
	const scheme = url.protocol.replace(/:$/, "").toLowerCase();
	const explicitPort = url.port ? Number.parseInt(url.port, 10) : undefined;
	const effectivePort = explicitPort ?? DEFAULT_PORTS[scheme];
	return [scheme, url.hostname.toLowerCase(), effectivePort];
}

export function normalizeUrlPath(rawPath: string): string {
	if (!rawPath) return "/";
	let decoded = rawPath;
	try {
		decoded = decodeURIComponent(rawPath);
	} catch {
		decoded = rawPath;
	}
	return path.posix.normalize(decoded);
}

export function isPathUnderBasePath(rawPath: string, basePath: string): boolean {
	const normalizedPath = normalizeUrlPath(rawPath);
	const normalizedBase = normalizeUrlPath(basePath).replace(/\/+$/, "");
	if (!normalizedBase) return true;
	if (normalizedPath === normalizedBase) return true;
	return normalizedPath.startsWith(`${normalizedBase}/`);
}

/**
 * Gate G3: origin + path validation on server-returned `sign_in_url` and `poll_url`.
 * `allowOriginRewrite` is NOT a bypass: foreign origin is rewritten onto `baseUrl`'s
 * scheme + host while preserving raw path/query/fragment (D-3). Path containment is
 * always enforced on decoded + normalized paths.
 */
export function validateUrlAgainstBaseUrl(
	value: string,
	options: {
		baseUrl: string;
		message: string;
		code: BrowserSignInErrorCode;
		allowOriginRewrite?: boolean;
	},
): string {
	let currentUrl: URL;
	let baseUrl: URL;
	try {
		currentUrl = new URL(value);
		baseUrl = new URL(options.baseUrl);
	} catch {
		throw new BrowserSignInError(options.message, options.code);
	}

	const [cScheme, cHost, cPort] = normalizeUrlOrigin(currentUrl);
	const [bScheme, bHost, bPort] = normalizeUrlOrigin(baseUrl);
	const originMatches = cScheme === bScheme && cHost === bHost && cPort === bPort;

	if (!originMatches && !options.allowOriginRewrite) {
		throw new BrowserSignInError(options.message, options.code);
	}

	if (!isPathUnderBasePath(currentUrl.pathname, baseUrl.pathname)) {
		throw new BrowserSignInError(options.message, options.code);
	}

	if (originMatches) return value;

	// D-3: preserve raw path/query/fragment from `value`, replacing only scheme + netloc.
	const schemeIdx = value.indexOf("://");
	const afterScheme = schemeIdx >= 0 ? value.slice(schemeIdx + 3) : value;
	const slashIdx = afterScheme.search(/[/?#]/);
	const rawSuffix = slashIdx >= 0 ? afterScheme.slice(slashIdx) : "";
	return `${baseUrl.protocol}//${baseUrl.host}${rawSuffix}`;
}

// --- Split-horizon & admin pin: Gate G1 (onboarding_context.py:29-144, acp/auth.py:404-460) ---
export function normalizeOrigin(value: string): string {
	let origin = value.trim();
	if (!origin.includes("://")) {
		origin = `https://${origin}`;
	}
	return origin.replace(/\/+$/, "");
}

export function originKey(value: string): [string, string, number | undefined] {
	const normalized = normalizeOrigin(value);
	try {
		return normalizeUrlOrigin(new URL(normalized));
	} catch {
		// onboarding_context.py:71-75: malformed port degrades instead of crashing ACP auth.
		const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/:?#]+)/.exec(normalized);
		const scheme = schemeMatch?.[1]?.toLowerCase() ?? "https";
		const host = schemeMatch?.[2]?.toLowerCase() ?? "";
		return [scheme, host, DEFAULT_PORTS[scheme]];
	}
}

export function browserAuthRequiresOriginRewrite(browserBaseUrl: string, apiBaseUrl: string): boolean {
	const [s1, h1, p1] = originKey(browserBaseUrl);
	const [s2, h2, p2] = originKey(apiBaseUrl);
	return s1 !== s2 || h1 !== h2 || p1 !== p2;
}

export function resolveBrowserAuthUrls(domain: string, apiBaseUrl?: string | null): [string, string] {
	const base = normalizeOrigin(domain);
	if (apiBaseUrl) {
		return [base, normalizeOrigin(apiBaseUrl)];
	}
	return [base, `${base}/api`];
}

export function browserAuthAccountBase(browserBaseUrl: string, apiBaseUrl?: string | null): string {
	const browserBase = normalizeOrigin(browserBaseUrl);
	if (!apiBaseUrl || !browserAuthRequiresOriginRewrite(browserBaseUrl, apiBaseUrl)) {
		return browserBase;
	}
	const parsed = new URL(normalizeOrigin(apiBaseUrl));
	return `${parsed.protocol}//${parsed.host}`;
}

export function pinnedConsoleApiBase(
	browserBaseUrl: string | null,
	apiBaseUrl: string | null,
	pin: string,
): string | null {
	if (browserBaseUrl !== null && apiBaseUrl !== null && normalizeOrigin(browserBaseUrl) === pin) {
		return apiBaseUrl;
	}
	return null;
}

export function isValidCustomDomain(value: string): boolean {
	const origin = value.trim();
	if (!origin) return false;
	if (!origin.includes("://") && origin.includes(":/")) return false;
	try {
		const parsed = new URL(normalizeOrigin(origin));
		return (
			(parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname) && !parsed.username
		);
	} catch {
		return false;
	}
}

/**
 * Gate G1 (acp/auth.py:404-412):
 * An administrator-pinned console URL wins over any requested target so users cannot
 * point Vibe at a different deployment. A split-horizon API base configured for the
 * pinned console is preserved.
 */
export function resolveSignInProvider(
	provider: VibeProviderDescriptor,
	pinnedConsoleUrl: string | null,
	requested?: VibeProviderDescriptor | null,
): VibeProviderDescriptor {
	if (pinnedConsoleUrl === null) {
		return requested ?? provider;
	}
	const pin = normalizeOrigin(pinnedConsoleUrl);
	const preservedApi = pinnedConsoleApiBase(provider.browserAuthBaseUrl, provider.browserAuthApiBaseUrl, pin);
	const [baseUrl, apiBase] = resolveBrowserAuthUrls(pin, preservedApi);
	return {
		...provider,
		browserAuthBaseUrl: baseUrl,
		browserAuthApiBaseUrl: apiBase,
		browserAuthAllowOriginRewrite: browserAuthRequiresOriginRewrite(baseUrl, apiBase),
	};
}

/** Gate G2 (acp/auth.py:213-216): no provider support -> no methods offered. */
export function browserMethods(provider: VibeProviderDescriptor, delegated: boolean): string[] {
	if (!provider.supportsBrowserSignIn) return [];
	return delegated ? ["browser-auth", "browser-auth-delegated"] : ["browser-auth"];
}

/** Gate G2 (acp/auth.py:463-470): local refusal when provider does not support browser sign-in. */
export function requireBrowserSignIn(provider: VibeProviderDescriptor): void {
	if (!provider.supportsBrowserSignIn) {
		throw new GateError(MSG_BROWSER_SIGN_IN_UNAVAILABLE);
	}
}

/** Sign-out refusal (acp/auth.py:275-278). */
export function requireSignOutAvailable(authStateKind: string, signOutAvailable: boolean): void {
	if (!signOutAvailable) {
		throw new GateError(`Sign out is not available for auth state: ${authStateKind}`);
	}
}

// --- Identity routing (whoami.py:3-4, 39-40) ---
export const WHOAMI_PATH = "/api/vibe/whoami";
export const ACCOUNT_CONTEXT_PATH = "/api/vibe/account-context";

export type VibeCredentialKind = "api_key" | "id_token";

export function whoamiPathFor(kind: VibeCredentialKind): string {
	return kind === "api_key" ? WHOAMI_PATH : ACCOUNT_CONTEXT_PATH;
}

export function whoamiUrlFor(accountBase: string, kind: VibeCredentialKind): string {
	return `${accountBase.replace(/\/+$/, "")}${whoamiPathFor(kind)}`;
}

export function whoamiHeadersFor(credential: string): Record<string, string> {
	return { Authorization: `Bearer ${credential}` };
}

// --- Gate G4 (http_browser_sign_in_gateway.py:331-343) ---
/** D-1: strict integer equality against 9004; string "9004" deliberately falls through. */
export function isWorkspaceApiKeyCreationDenied(status: number, bodyText: string): boolean {
	if (status !== HTTP_FORBIDDEN) return false;
	try {
		const parsed: unknown = JSON.parse(bodyText);
		return (
			typeof parsed === "object" &&
			parsed !== null &&
			!Array.isArray(parsed) &&
			(parsed as Record<string, unknown>).error_code === API_KEYS_CREATE_UNAUTHORIZED_ERROR_CODE
		);
	} catch {
		return false;
	}
}

function parseJsonObjectOrThrow(text: string, message: string, code: BrowserSignInErrorCode): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new BrowserSignInError(message, code);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new BrowserSignInError(message, code);
	}
	return parsed as Record<string, unknown>;
}

// --- Mechanism A Gateway (http_browser_sign_in_gateway.py:51-247) ---
export interface VibeGatewayOptions {
	browserBaseUrl?: string;
	apiBaseUrl?: string;
	allowOriginRewrite?: boolean;
	fetchImpl?: typeof fetch;
}

export class HttpBrowserSignInGateway {
	private readonly browserBaseUrl: string;
	private readonly apiBaseUrl: string;
	private readonly allowOriginRewrite: boolean;
	private readonly fetchImpl: typeof fetch;

	constructor(options: VibeGatewayOptions = {}) {
		this.browserBaseUrl = (options.browserBaseUrl ?? DEFAULT_MISTRAL_BROWSER_AUTH_BASE_URL).replace(/\/+$/, "");
		this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_MISTRAL_BROWSER_AUTH_API_BASE_URL).replace(/\/+$/, "");
		this.allowOriginRewrite = options.allowOriginRewrite ?? false;
		this.fetchImpl = options.fetchImpl ?? fetch;
	}

	async createProcess(codeChallenge: string, signal?: AbortSignal): Promise<BrowserSignInProcess> {
		let response: Response;
		try {
			response = await this.fetchImpl(`${this.apiBaseUrl}/vibe/sign-in`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify({ code_challenge: codeChallenge, code_challenge_method: "S256" }),
				signal,
			});
		} catch (err) {
			if (signal?.aborted) throw err;
			throw new BrowserSignInError(MSG_START_FAILED, "start_failed");
		}

		if (!response.ok) {
			throw new BrowserSignInError(MSG_START_FAILED, "start_failed");
		}

		const payload = parseJsonObjectOrThrow(await response.text(), MSG_START_FAILED, "start_failed");
		const processId = typeof payload.process_id === "string" ? payload.process_id : undefined;
		const rawSignInUrl = typeof payload.sign_in_url === "string" ? payload.sign_in_url : undefined;
		const rawPollUrl = typeof payload.poll_url === "string" ? payload.poll_url : undefined;
		const rawExpiresAt = typeof payload.expires_at === "string" ? payload.expires_at : undefined;
		if (!processId || !rawSignInUrl || !rawPollUrl || !rawExpiresAt) {
			throw new BrowserSignInError(MSG_START_FAILED, "start_failed");
		}
		const expiresAt = Date.parse(rawExpiresAt);
		if (!Number.isFinite(expiresAt)) {
			throw new BrowserSignInError(MSG_START_FAILED, "start_failed");
		}

		const signInUrl = validateUrlAgainstBaseUrl(rawSignInUrl, {
			baseUrl: this.browserBaseUrl,
			message: MSG_START_FAILED,
			code: "start_failed",
			allowOriginRewrite: this.allowOriginRewrite,
		});
		const pollUrl = validateUrlAgainstBaseUrl(rawPollUrl, {
			baseUrl: this.apiBaseUrl,
			message: MSG_START_FAILED,
			code: "start_failed",
			allowOriginRewrite: this.allowOriginRewrite,
		});

		return { processId, signInUrl, pollUrl, expiresAt };
	}

	async poll(pollUrl: string, signal?: AbortSignal): Promise<BrowserSignInPollResult> {
		const validatedPollUrl = validateUrlAgainstBaseUrl(pollUrl, {
			baseUrl: this.apiBaseUrl,
			message: MSG_POLL_FAILED,
			code: "poll_failed",
			allowOriginRewrite: this.allowOriginRewrite,
		});

		let response: Response;
		try {
			response = await this.fetchImpl(validatedPollUrl, {
				method: "GET",
				headers: { Accept: "application/json" },
				signal,
			});
		} catch (err) {
			if (signal?.aborted) throw err;
			throw new BrowserSignInError(MSG_POLL_FAILED, "poll_failed");
		}

		// D-5: 410 is a normal expired result; every other non-2xx raises POLL_FAILED.
		if (response.status === HTTP_GONE) {
			return { status: "expired" };
		}
		if (!response.ok) {
			throw new BrowserSignInError(MSG_POLL_FAILED, "poll_failed");
		}

		const payload = parseJsonObjectOrThrow(await response.text(), MSG_POLL_FAILED, "poll_failed");
		const status = typeof payload.status === "string" ? payload.status : undefined;
		if (!status || !POLL_STATUSES.has(status)) {
			throw new BrowserSignInError(MSG_UNKNOWN_STATE, "unknown_state");
		}
		return {
			status: status as PollStatus,
			exchangeToken: typeof payload.exchange_token === "string" ? payload.exchange_token : undefined,
			message: typeof payload.message === "string" ? payload.message : undefined,
		};
	}

	async exchange(
		processId: string,
		exchangeToken: string,
		codeVerifier: string,
		signal?: AbortSignal,
	): Promise<string> {
		let response: Response;
		try {
			// D-2: processId interpolated unescaped, matching http_browser_sign_in_gateway.py:213.
			response = await this.fetchImpl(`${this.apiBaseUrl}/vibe/sign-in/${processId}/exchange`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify({ exchange_token: exchangeToken, code_verifier: codeVerifier }),
				signal,
			});
		} catch (err) {
			if (signal?.aborted) throw err;
			throw new BrowserSignInError(MSG_EXCHANGE_FAILED, "exchange_failed");
		}

		const text = await response.text();
		if (!response.ok) {
			if (isWorkspaceApiKeyCreationDenied(response.status, text)) {
				throw new BrowserSignInError(WORKSPACE_NOT_ELIGIBLE_MESSAGE, "exchange_failed");
			}
			throw new BrowserSignInError(MSG_EXCHANGE_FAILED, "exchange_failed");
		}

		const payload = parseJsonObjectOrThrow(text, MSG_EXCHANGE_FAILED, "exchange_failed");
		const apiKey = typeof payload.api_key === "string" && payload.api_key.length > 0 ? payload.api_key : undefined;
		if (apiKey) return apiKey;
		throw new BrowserSignInError(MSG_MISSING_API_KEY, "missing_api_key");
	}
}

// --- Poll loop (browser_sign_in.py:129-177) ---
export async function waitForCompletion(
	attempt: BrowserSignInProcess,
	gateway: HttpBrowserSignInGateway,
	options: {
		clock?: VibeClock;
		pollIntervalMs?: number;
		maxConsecutivePollFailures?: number;
		signal?: AbortSignal;
	} = {},
): Promise<string> {
	const clock = options.clock ?? realClock;
	const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
	const maxFailures = options.maxConsecutivePollFailures ?? MAX_CONSECUTIVE_POLL_FAILURES;
	const signal = options.signal;

	let consecutiveFailures = 0;

	while (clock.now() < attempt.expiresAt) {
		signal?.throwIfAborted();
		let payload: BrowserSignInPollResult;
		try {
			payload = await gateway.poll(attempt.pollUrl, signal);
		} catch (err) {
			if (signal?.aborted) throw err;
			if (!(err instanceof BrowserSignInError) || err.code !== "poll_failed") {
				throw err;
			}
			consecutiveFailures += 1;
			if (consecutiveFailures >= maxFailures) {
				throw err;
			}
			// D-6: sleep happens after increment, so the aborting failure never sleeps.
			await sleepUntilNextPollOrTimeout(attempt.expiresAt, clock, pollIntervalMs, signal);
			continue;
		}

		consecutiveFailures = 0;
		switch (payload.status) {
			case "pending":
				await sleepUntilNextPollOrTimeout(attempt.expiresAt, clock, pollIntervalMs, signal);
				break;
			case "completed":
				if (payload.exchangeToken) return payload.exchangeToken;
				throw new BrowserSignInError(MSG_MISSING_EXCHANGE_TOKEN, "missing_exchange_token");
			case "expired":
				throw new BrowserSignInError(MSG_EXPIRED, "expired");
			case "denied":
				throw new BrowserSignInError(MSG_DENIED, "denied");
			case "error":
				throw new BrowserSignInError(payload.message || MSG_PROVIDER_ERROR, "provider_error");
		}
	}

	throw new BrowserSignInError(MSG_TIMED_OUT, "timed_out");
}

async function sleepUntilNextPollOrTimeout(
	expiresAt: number,
	clock: VibeClock,
	pollIntervalMs: number,
	signal?: AbortSignal,
): Promise<void> {
	const remainingMs = expiresAt - clock.now();
	if (remainingMs <= 0) {
		throw new BrowserSignInError(MSG_TIMED_OUT, "timed_out");
	}
	await clock.sleep(Math.min(pollIntervalMs, remainingMs), signal);
}

// =============================================================================
// Mechanism B — CLI OIDC (gated behind VIBE_CLI_OIDC_ENABLED)
// Mirrors vibe/setup/auth/_oidc_{config,client,service,credentials}.py
// =============================================================================

export const OIDC_FLAG = "VIBE_CLI_OIDC_ENABLED"; // utils/oidc_marker.py:19
export const DEFAULT_OIDC_ISSUER = "https://auth.mistral.ai"; // _oidc_config.py:31
export const DEFAULT_OIDC_SCOPE = "openid offline_access email profile"; // _oidc_config.py:91
export const DEFAULT_OIDC_REDIRECT_URI = "http://127.0.0.1:8766/callback"; // _oidc_config.py:110
export const OIDC_REFRESH_SKEW_SECONDS = 30; // _oidc_service.py:221
export const OIDC_OVERALL_TIMEOUT_MS = 300_000; // _oidc_service.py:79
export const OIDC_KEYRING_SERVICE = "ai.mistral.vibe.oidc"; // _oidc_credentials.py:15
export const OIDC_KEYRING_ENTRY = "cli-oidc:v1:tokens"; // _oidc_credentials.py:16
export const OIDC_DISABLE_KEYRING_ENV_VAR = "VIBE_TEST_DISABLE_KEYRING"; // _oidc_credentials.py:17

export const OIDC_UNEXPECTED_ERROR_DETAIL =
	"OIDC sign-in failed; check issuer, client registration and KeyRing availability";

export interface OidcRegistration {
	clientId: string;
	audience: string;
	webOrigins: readonly string[];
}

export const OIDC_REGISTRATIONS: Record<string, OidcRegistration> = {
	"https://auth.globalaegis.net": {
		clientId: "3484b11e-2029-4a52-b289-dc826fc03c00",
		audience: "https://api.globalaegis.net",
		webOrigins: ["https://chat.globalaegis.net", "https://console.globalaegis.net"],
	},
	"https://auth.mistral.ai": {
		clientId: "829da7e7-628f-4795-829a-8cca609c76d4",
		audience: "https://api.mistral.ai",
		webOrigins: ["https://chat.mistral.ai", "https://console.mistral.ai"],
	},
};

export interface OidcConfig {
	issuer: string;
	clientId: string;
	audience: string;
	redirectUri: string;
	scope: string;
}

export interface OidcMetadata {
	issuer: string;
	authorization_endpoint: string;
	token_endpoint: string;
	jwks_uri: string;
	userinfo_endpoint?: string;
	revocation_endpoint?: string;
	id_token_signing_alg_values_supported?: string[];
}

export class OidcError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OidcError";
	}
}

/** Gate G5 (utils/oidc_marker.py:19): exact `{"1", "true"}` case-insensitive, no `.trim()`. */
export function oidcEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env[OIDC_FLAG] ?? "").toLowerCase();
	return raw === "1" || raw === "true";
}

/** Gate G5 (_oidc_config.py:56-58): checked at entry AND mid-flow. */
export function requireOidcEnabled(env: NodeJS.ProcessEnv = process.env): void {
	if (!oidcEnabled(env)) {
		throw new OidcError("CLI OIDC experiment is disabled");
	}
}

export function registeredWebOrigin(origin: string): { issuer: string; audience: string } | null {
	for (const [issuer, reg] of Object.entries(OIDC_REGISTRATIONS)) {
		if (reg.webOrigins.includes(origin)) {
			return { issuer, audience: reg.audience };
		}
	}
	return null;
}

/** Gate G7 (_oidc_config.py:61-82): HTTPS only (HTTP allowed on loopback); redirect must be loopback HTTP + fixed port. */
export function validateOidcUrl(value: string, options: { loopback?: boolean } = {}): string {
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new OidcError("Invalid OIDC URL port");
	}
	const host = parsed.hostname;
	const local = host === "127.0.0.1" || host === "[::1]" || host === "::1";
	const invalidOrigin = !host || Boolean(parsed.username) || Boolean(parsed.password);
	const scheme = parsed.protocol.replace(/:$/, "");
	const invalidScheme = scheme !== "https" && !(local && scheme === "http");
	if (invalidOrigin || invalidScheme || parsed.search || parsed.hash) {
		throw new OidcError("OIDC URLs must use HTTPS (HTTP is allowed only on loopback)");
	}
	if (options.loopback && (!local || scheme !== "http" || !parsed.port)) {
		throw new OidcError("OIDC redirect must use HTTP on a loopback IP with a fixed port");
	}
	return value;
}

/** Load Mechanism B config from env (_oidc_config.py:98-132). Enforces G5, G7, G8. */
export function loadOidcConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OidcConfig {
	requireOidcEnabled(env);
	const issuer = env.VIBE_CLI_OIDC_ISSUER ?? DEFAULT_OIDC_ISSUER;
	const registration = OIDC_REGISTRATIONS[issuer];
	const clientId = env.VIBE_CLI_OIDC_CLIENT_ID ?? registration?.clientId ?? "";
	if (!issuer || !clientId) {
		throw new OidcError("Set VIBE_CLI_OIDC_CLIENT_ID for the configured issuer");
	}
	const redirectUri = env.VIBE_CLI_OIDC_REDIRECT_URI ?? DEFAULT_OIDC_REDIRECT_URI;
	const audience = env.VIBE_CLI_OIDC_AUDIENCE ?? registration?.audience ?? "";
	validateOidcUrl(issuer);
	validateOidcUrl(redirectUri, { loopback: true });
	if (audience) {
		validateOidcUrl(audience);
	}
	const scope = env.VIBE_CLI_OIDC_SCOPE ?? DEFAULT_OIDC_SCOPE;
	// Gate G8 (_oidc_config.py:124-125): token match, not substring.
	if (!scope.split(/\s+/).includes("openid")) {
		throw new OidcError("OIDC scope must include openid");
	}
	return { issuer, clientId, audience, redirectUri, scope };
}

/** Gate G6 silent shape (_cli_oidc_platform_credentials.py:238-247). */
export function storedOidcBindingMatches(
	stored: readonly [string, string, string] | null,
	config: OidcConfig,
): boolean {
	return (
		stored !== null && stored[0] === config.issuer && stored[1] === config.clientId && stored[2] === config.audience
	);
}

/** Gate G6 raising shape (_oidc_service.py:225-234). */
export function requireStoredOidcIdentity(
	stored: readonly [string, string, string] | null,
	config: OidcConfig,
): readonly [string, string, string] {
	if (stored === null) {
		throw new OidcError("OIDC re-login required: no stored credentials");
	}
	if (!storedOidcBindingMatches(stored, config)) {
		throw new OidcError("OIDC re-login required: credential configuration changed");
	}
	return stored;
}

/** Inclusive 30s refresh skew (_oidc_service.py:221 `expires_at <= time.time() + 30`). */
export function needsOidcRefresh(expiresAtSeconds: number, nowSeconds = Date.now() / 1000): boolean {
	return expiresAtSeconds <= nowSeconds + OIDC_REFRESH_SKEW_SECONDS;
}

/** Four-field identity equality (_oidc_credentials.py:70-78). */
export function sameOidcIdentity(
	a: { issuer: string; clientId: string; audience: string; subject: string },
	b: { issuer: string; clientId: string; audience: string; subject: string },
): boolean {
	return a.issuer === b.issuer && a.clientId === b.clientId && a.audience === b.audience && a.subject === b.subject;
}

const SUPPORTED_OIDC_ALGS: Record<string, string> = {
	RS256: "RSA-SHA256",
	RS384: "RSA-SHA384",
	RS512: "RSA-SHA512",
	ES256: "SHA256",
	ES384: "SHA384",
	ES512: "SHA512",
};

function onIssuerOrigin(config: OidcConfig, url: string): boolean {
	const issuerUrl = new URL(config.issuer);
	const parsed = new URL(url);
	return parsed.protocol === issuerUrl.protocol && parsed.host === issuerUrl.host;
}

export async function discoverOidcMetadata(
	config: OidcConfig,
	fetchImpl: typeof fetch = fetch,
	signal?: AbortSignal,
): Promise<OidcMetadata> {
	const res = await fetchImpl(`${config.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, {
		method: "GET",
		signal,
	});
	if (!res.ok) throw new OidcError(`OIDC discovery failed: HTTP ${res.status}`);
	const metadata = (await res.json()) as OidcMetadata;
	if (metadata.issuer !== config.issuer) {
		throw new OidcError("OIDC discovery issuer mismatch");
	}
	for (const endpoint of [
		metadata.authorization_endpoint,
		metadata.token_endpoint,
		metadata.jwks_uri,
		metadata.userinfo_endpoint,
	]) {
		if (endpoint !== undefined) validateOidcUrl(endpoint);
	}
	if (metadata.userinfo_endpoint !== undefined && !onIssuerOrigin(config, metadata.userinfo_endpoint)) {
		throw new OidcError("OIDC UserInfo must belong to the issuer origin");
	}
	return metadata;
}

function verifyIdTokenJwt(
	idToken: string,
	jwks: { keys?: Array<JsonWebKey & { kid?: string; alg?: string }> },
	allowedAlgs: string[],
	config: OidcConfig,
	expectedNonce: string | undefined,
): { sub: string; exp: number; nonce?: string } {
	const parts = idToken.split(".");
	if (parts.length !== 3) throw new OidcError("OIDC token response is invalid");
	const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
	const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")) as { alg?: string; kid?: string };
	const claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
		iss?: string;
		aud?: string | string[];
		sub?: string;
		exp?: number;
		nbf?: number;
		nonce?: string;
	};
	if (!header.alg || !allowedAlgs.includes(header.alg)) {
		throw new OidcError("OIDC issuer has no supported ID-token signing algorithm");
	}
	const verifyAlg = SUPPORTED_OIDC_ALGS[header.alg]!;
	const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
	const signature = Buffer.from(sigB64, "base64url");
	const candidates = (jwks.keys ?? []).filter((k) => !header.kid || !k.kid || k.kid === header.kid);
	let verified = false;
	for (const jwk of candidates) {
		try {
			const key = createPublicKey({ key: jwk, format: "jwk" });
			const verifier = createVerify(verifyAlg);
			verifier.update(signingInput);
			verifier.end();
			const ok = header.alg.startsWith("ES")
				? verifier.verify({ key, dsaEncoding: "ieee-p1363" }, signature)
				: verifier.verify(key, signature);
			if (ok) {
				verified = true;
				break;
			}
		} catch {
			// try next key
		}
	}
	if (!verified) throw new OidcError("OIDC ID token signature verification failed");

	const nowSec = Date.now() / 1000;
	const leeway = 30; // _oidc_client.py:180 claims.validate(leeway=30)
	if (claims.iss !== config.issuer) throw new OidcError("OIDC ID token issuer mismatch");
	const audList = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
	if (!audList.includes(config.clientId)) throw new OidcError("OIDC ID token audience mismatch");
	if (typeof claims.exp !== "number" || claims.exp + leeway < nowSec) {
		throw new OidcError("OIDC ID token expired");
	}
	if (typeof claims.nbf === "number" && claims.nbf - leeway > nowSec) {
		throw new OidcError("OIDC ID token not yet valid");
	}
	if (expectedNonce !== undefined && claims.nonce !== expectedNonce) {
		throw new OidcError("OIDC ID token nonce mismatch");
	}
	if (typeof claims.sub !== "string" || !claims.sub) {
		throw new OidcError("OIDC identity has no subject");
	}
	return { sub: claims.sub, exp: claims.exp, nonce: claims.nonce };
}

function startOidcLoopbackCallback(
	redirectUri: string,
	expectedState: string,
	signal: AbortSignal,
): Promise<{ waitForCode: () => Promise<string>; close: () => void }> {
	const parsedRedirect = new URL(redirectUri);
	const host = parsedRedirect.hostname;
	const port = Number.parseInt(parsedRedirect.port, 10);
	const expectedPath = parsedRedirect.pathname || "/";

	return new Promise((resolve, reject) => {
		let settled = false;
		let resolveCode!: (code: string) => void;
		let rejectCode!: (err: Error) => void;
		const codePromise = new Promise<string>((res, rej) => {
			resolveCode = res;
			rejectCode = rej;
		});

		const finish = (fn: () => void): void => {
			if (settled) return;
			settled = true;
			fn();
		};

		const server: Server = createServer((req, res) => {
			const reqUrl = new URL(req.url ?? "/", redirectUri);
			if (reqUrl.pathname !== expectedPath) {
				res.writeHead(404);
				res.end();
				return;
			}
			const state = reqUrl.searchParams.get("state");
			const code = reqUrl.searchParams.get("code");
			if (state !== expectedState || !code) {
				res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
				res.end(
					"<!doctype html><html><body><h1>Sign-in failed</h1><p>Return to your terminal and try again.</p></body></html>",
				);
				return;
			}
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(
				"<!doctype html><html><body><h1>Signed in</h1><p>You can close this window and return to your terminal.</p></body></html>",
			);
			finish(() => resolveCode(code));
		});

		const close = (): void => {
			signal.removeEventListener("abort", onAbort);
			server.close();
		};
		const onAbort = (): void => {
			finish(() => rejectCode(new OidcError("OIDC sign-in cancelled")));
			close();
		};
		signal.addEventListener("abort", onAbort, { once: true });

		server.on("error", (err) => reject(err));
		server.listen(port, host, () => {
			resolve({ waitForCode: () => codePromise, close });
		});
	});
}

async function loginVibeOidc(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
	const config = loadOidcConfigFromEnv();
	const metadata = await discoverOidcMetadata(config, fetch, interaction.signal);
	requireOidcEnabled(); // _oidc_service.py:83

	const verifier = generateCodeVerifier();
	const challenge = generateCodeChallenge(verifier);
	const nonce = randomBytes(32).toString("base64url");
	const state = randomBytes(32).toString("base64url");

	const callback = await startOidcLoopbackCallback(config.redirectUri, state, interaction.signal);
	try {
		const authUrl = new URL(metadata.authorization_endpoint);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("client_id", config.clientId);
		authUrl.searchParams.set("redirect_uri", config.redirectUri);
		authUrl.searchParams.set("scope", config.scope);
		authUrl.searchParams.set("state", state);
		authUrl.searchParams.set("nonce", nonce);
		authUrl.searchParams.set("code_challenge", challenge);
		authUrl.searchParams.set("code_challenge_method", "S256");
		if (config.audience) authUrl.searchParams.set("audience", config.audience);

		interaction.notify({
			type: "auth_url",
			url: authUrl.toString(),
			instructions: "Sign in to Mistral in your browser. pi captures the loopback OIDC callback automatically.",
		});

		const code = await callback.waitForCode();
		requireOidcEnabled(); // _oidc_service.py:104

		const tokenRes = await fetch(metadata.token_endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				client_id: config.clientId,
				code,
				redirect_uri: config.redirectUri,
				code_verifier: verifier,
			}).toString(),
			signal: interaction.signal,
		});
		if (!tokenRes.ok) throw new OidcError("OIDC token response is invalid");
		const raw = (await tokenRes.json()) as {
			access_token?: string;
			refresh_token?: string;
			id_token?: string;
			token_type?: string;
			expires_in?: number;
		};
		if (
			(raw.token_type ?? "").toLowerCase() !== "bearer" ||
			!raw.access_token ||
			typeof raw.expires_in !== "number" ||
			!Number.isFinite(raw.expires_in) ||
			raw.expires_in <= 0
		) {
			throw new OidcError("OIDC token response is invalid");
		}
		if (!raw.id_token) throw new OidcError("OIDC response did not include an ID token");

		const jwksRes = await fetch(metadata.jwks_uri, { signal: interaction.signal });
		if (!jwksRes.ok) throw new OidcError(`OIDC JWKS fetch failed: HTTP ${jwksRes.status}`);
		const jwks = (await jwksRes.json()) as { keys?: Array<JsonWebKey & { kid?: string; alg?: string }> };
		const allowed = (metadata.id_token_signing_alg_values_supported ?? ["RS256"]).filter(
			(alg) => alg in SUPPORTED_OIDC_ALGS,
		);
		if (allowed.length === 0) {
			throw new OidcError("OIDC issuer has no supported ID-token signing algorithm");
		}
		const verified = verifyIdTokenJwt(raw.id_token, jwks, allowed, config, nonce);
		requireOidcEnabled(); // _oidc_service.py:116

		return {
			type: "oauth",
			access: raw.access_token,
			refresh: raw.refresh_token ?? "",
			expires: Date.now() + raw.expires_in * 1000,
			oidc: true,
			issuer: config.issuer,
			clientId: config.clientId,
			audience: config.audience,
			subject: verified.sub,
			idToken: raw.id_token,
			nonce,
			idTokenExpiresAt: verified.exp,
		};
	} finally {
		callback.close();
	}
}

async function refreshVibeOidc(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
	const config = loadOidcConfigFromEnv();
	const storedIdentity: [string, string, string] | null =
		typeof credential.issuer === "string" &&
		typeof credential.clientId === "string" &&
		typeof credential.audience === "string"
			? [credential.issuer, credential.clientId, credential.audience]
			: null;
	requireStoredOidcIdentity(storedIdentity, config);

	const refreshToken = asString(credential.refresh);
	if (!refreshToken) throw new OidcError("OIDC re-login required: no refresh token");

	const metadata = await discoverOidcMetadata(config, fetch, signal);
	const tokenRes = await fetch(metadata.token_endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: new URLSearchParams({
			grant_type: "refresh_token",
			client_id: config.clientId,
			refresh_token: refreshToken,
		}).toString(),
		signal,
	});
	if (!tokenRes.ok) throw new OidcError("OIDC token response is invalid");
	const raw = (await tokenRes.json()) as {
		access_token?: string;
		refresh_token?: string;
		id_token?: string;
		token_type?: string;
		expires_in?: number;
	};
	if (
		(raw.token_type ?? "").toLowerCase() !== "bearer" ||
		!raw.access_token ||
		typeof raw.expires_in !== "number" ||
		!Number.isFinite(raw.expires_in) ||
		raw.expires_in <= 0
	) {
		throw new OidcError("OIDC token response is invalid");
	}

	let subject = typeof credential.subject === "string" ? credential.subject : "";
	let idToken = typeof credential.idToken === "string" ? credential.idToken : undefined;
	let idTokenExpiresAt = typeof credential.idTokenExpiresAt === "number" ? credential.idTokenExpiresAt : undefined;
	if (raw.id_token) {
		const jwksRes = await fetch(metadata.jwks_uri, { signal });
		if (!jwksRes.ok) throw new OidcError(`OIDC JWKS fetch failed: HTTP ${jwksRes.status}`);
		const jwks = (await jwksRes.json()) as { keys?: Array<JsonWebKey & { kid?: string; alg?: string }> };
		const allowed = (metadata.id_token_signing_alg_values_supported ?? ["RS256"]).filter(
			(alg) => alg in SUPPORTED_OIDC_ALGS,
		);
		const verified = verifyIdTokenJwt(
			raw.id_token,
			jwks,
			allowed,
			config,
			typeof credential.nonce === "string" ? credential.nonce : undefined,
		);
		if (subject && verified.sub !== subject) {
			throw new OidcError("OIDC refresh changed the authenticated identity");
		}
		subject = verified.sub;
		idToken = raw.id_token;
		idTokenExpiresAt = verified.exp;
	}

	return {
		...credential,
		type: "oauth",
		access: raw.access_token,
		refresh: raw.refresh_token || refreshToken,
		expires: Date.now() + raw.expires_in * 1000,
		subject,
		idToken,
		idTokenExpiresAt,
	};
}

// =============================================================================
// OAuthAuth adapter entry points (Mechanism A default; Mechanism B when gated on)
// =============================================================================

function resolveActiveBrowserProvider(): VibeProviderDescriptor {
	const base: VibeProviderDescriptor = {
		name: "mistral",
		browserAuthBaseUrl: DEFAULT_MISTRAL_BROWSER_AUTH_BASE_URL,
		browserAuthApiBaseUrl: DEFAULT_MISTRAL_BROWSER_AUTH_API_BASE_URL,
		browserAuthAllowOriginRewrite: false,
		supportsBrowserSignIn: true,
	};
	const pin = process.env[CUSTOM_CONSOLE_URL_ENV_VAR]?.trim() || null;
	return resolveSignInProvider(base, pin);
}

export async function loginVibeAccount(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
	if (oidcEnabled()) {
		return loginVibeOidc(interaction);
	}

	const provider = resolveActiveBrowserProvider();
	requireBrowserSignIn(provider);
	const gateway = new HttpBrowserSignInGateway({
		browserBaseUrl: provider.browserAuthBaseUrl ?? DEFAULT_MISTRAL_BROWSER_AUTH_BASE_URL,
		apiBaseUrl: provider.browserAuthApiBaseUrl ?? DEFAULT_MISTRAL_BROWSER_AUTH_API_BASE_URL,
		allowOriginRewrite: provider.browserAuthAllowOriginRewrite,
	});

	const { verifier, challenge } = generatePkcePair();
	const processInfo = await gateway.createProcess(challenge, interaction.signal);
	const attempt: BrowserSignInAttempt = { ...processInfo, codeVerifier: verifier };

	interaction.notify({
		type: "auth_url",
		url: attempt.signInUrl,
		instructions:
			"Sign in to Mistral in your browser and pick the workspace for Vibe. pi finishes on its own when the browser is done.",
	});

	const exchangeToken = await waitForCompletion(attempt, gateway, { signal: interaction.signal });
	interaction.notify({ type: "progress", message: "Exchanging browser sign-in for a Vibe credential…" });
	const apiKey = await gateway.exchange(attempt.processId, exchangeToken, attempt.codeVerifier, interaction.signal);

	return {
		type: "oauth",
		access: apiKey,
		refresh: apiKey,
		expires: Date.now() + CREDENTIAL_TTL_MS,
		apiKey,
	};
}

/** Mechanism A returns a long-lived API key; Mechanism B refreshes via OIDC token endpoint. */
export async function refreshVibeAccount(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
	signal.throwIfAborted();
	if (credential.oidc === true && oidcEnabled()) {
		return refreshVibeOidc(credential, signal);
	}
	const apiKey = asString(credential.apiKey) ?? asString(credential.access);
	if (!apiKey) throw new Error("Mistral Vibe credential has no API key; run /login vibe again");
	return { ...credential, type: "oauth", access: apiKey, refresh: apiKey, expires: Date.now() + CREDENTIAL_TTL_MS };
}

export function vibeOAuthToAuth(credential: OAuthCredential): ModelAuth {
	const headers = { "User-Agent": VIBE_USER_AGENT };
	if (credential.oidc === true && typeof credential.idToken === "string" && credential.idToken) {
		return { apiKey: credential.idToken, headers };
	}
	const apiKey = asString(credential.apiKey) ?? asString(credential.access);
	if (!apiKey) throw new Error("Mistral Vibe credential has no API key; run /login vibe again");
	return { apiKey, headers };
}

export const vibeOAuth: OAuthAuth = {
	name: "Mistral Vibe (account)",
	isSubscription: true,
	loginLabel: "Sign in with your Mistral account",
	login: loginVibeAccount,
	refresh: refreshVibeAccount,
	toAuth: async (credential) => vibeOAuthToAuth(credential),
};
