import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultProjectId, loadCodeAssist } from "../../providers/agy/client/client.ts";
import type { AntigravityAccount, AntigravityOAuthMultiCredentials } from "../../providers/agy/types/types.ts";
import { redactSecrets } from "../../providers/agy/utils/security.ts";
import { antigravityEnv } from "../../providers/agy/utils/util.ts";
import type { ModelAuth, OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "../types.ts";

// Recovered from agy.exe (Google Antigravity CLI, Go >=1.20). Offsets are first-byte file offsets.
export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"; // +0x04A580F2
export const AUTHORIZE_URL_V1 = "https://accounts.google.com/o/oauth2/auth"; // +0x0497FD89
export const TOKEN_URL = "https://oauth2.googleapis.com/token"; // +0x04951A1D
export const DEVICE_CODE_URL = "https://oauth2.googleapis.com/device/code"; // +0x0497FDB2
export const CLOUDCODE_PA = "https://cloudcode-pa.googleapis.com"; // +0x0494FDF3
export const CLOUDCODE_PA_SANDBOX = "https://cloudcode-pa.sandbox.googleapis.com"; // +0x0494FE7F

// Out-of-band paste-back page: browser lands here with ?code=...&state=... and displays the code.
export const REDIRECT_URI = "https://antigravity.google/oauth-callback"; // +0x0497ECD3, +0x04A59C2B

export const SCOPES = [
	"https://www.googleapis.com/auth/aicode", // +0x049682AC
	"https://www.googleapis.com/auth/cloud-platform", // +0x0499F456
	"https://www.googleapis.com/auth/userinfo.email", // +0x0499F484
	"https://www.googleapis.com/auth/userinfo.profile",
	"https://www.googleapis.com/auth/cclog", // +0x0496085D
	"https://www.googleapis.com/auth/experimentsandconfigs", // +0x049C46AA
] as const;

// Verbatim error strings from agy.exe.
export const AGY_ERR = {
	noCode: "no authorization code in callback", // +0x0493EAE3
	badState: "invalid state parameter", // +0x048C08D6
	cancelled: "Sign-in was cancelled.", // +0x048D3E74
	alreadyAuthenticated: "Already authenticated.", // +0x048D3E74
	oauthInvalidGrant: 'oauth2: "invalid_grant"', // +0x0489C6B9
	refreshFailed: "token refresh failed", // +0x048D4024
	ineligible: "Account ineligible", // +0x048B0C98
	licenseInvalid: "GEMINI_ENTERPRISE_LICENSE_NOT_VALID", // +0x0494FE16
} as const;

function readLocalAgyOAuthConfig(): { clientId?: string; clientSecret?: string } {
	try {
		const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
		const configPath = join(agentDir, "agy-oauth.json");
		if (!existsSync(configPath)) return {};
		const parsed = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>;
		return {
			clientId: typeof parsed.clientId === "string" ? parsed.clientId.trim() : undefined,
			clientSecret: typeof parsed.clientSecret === "string" ? parsed.clientSecret.trim() : undefined,
		};
	} catch {
		return {};
	}
}

export function resolveAgyClient(): { id: string; secret: string } {
	const local = readLocalAgyOAuthConfig();
	const id = antigravityEnv("CLIENT_ID")?.trim() || local.clientId || "";
	const secret = antigravityEnv("CLIENT_SECRET")?.trim() || local.clientSecret || "";
	if (!id || !secret) {
		throw new Error(
			"Antigravity OAuth client credentials not configured. Set ANTIGRAVITY_CLIENT_ID and ANTIGRAVITY_CLIENT_SECRET or create ~/.pi/agent/agy-oauth.json.",
		);
	}
	return { id, secret };
}

const UNRESERVED = /^[A-Za-z0-9\-_.~]$/;

/** Go `url.QueryEscape`: RFC 3986 unreserved kept, space -> '+', rest uppercase %XX. */
export function queryEscape(value: string): string {
	let out = "";
	for (const byte of Buffer.from(value, "utf8")) {
		const ch = String.fromCharCode(byte);
		if (UNRESERVED.test(ch)) out += ch;
		else if (byte === 0x20) out += "+";
		else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
	}
	return out;
}

/** Go `url.Values.Encode`: keys sorted alphabetically, matching fn:authclient.buildAuthCodeURL (+0x04A59BF0). */
export function encodeParams(params: Record<string, string | undefined>): string {
	return Object.keys(params)
		.filter((key) => params[key] !== undefined)
		.sort()
		.map((key) => `${queryEscape(key)}=${queryEscape(params[key]!)}`)
		.join("&");
}

/** PKCE S256 challenge: BASE64URL-NOPAD(SHA256(ASCII(verifier))). */
export function challengeFor(verifier: string): string {
	return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** 32 random bytes -> 43-char base64url verifier + S256 challenge. */
export function generatePKCE(): { verifier: string; challenge: string } {
	const verifier = randomBytes(32).toString("base64url");
	return { verifier, challenge: challengeFor(verifier) };
}

/** 16 random bytes base64url, matching fn:auth.generateState (+0x25FAA00). */
export function generateState(): string {
	return randomBytes(16).toString("base64url");
}

export function buildAuthorizeUrl(options: {
	clientId?: string;
	redirectUri?: string;
	scopes?: readonly string[];
	state: string;
	challenge: string;
	accessType?: string;
	prompt?: string;
	useV2?: boolean;
}): string {
	const base = options.useV2 === false ? AUTHORIZE_URL_V1 : AUTH_URL;
	const params = encodeParams({
		access_type: options.accessType ?? "offline",
		client_id: options.clientId ?? resolveAgyClient().id,
		code_challenge: options.challenge,
		code_challenge_method: "S256",
		prompt: options.prompt ?? "consent",
		redirect_uri: options.redirectUri ?? REDIRECT_URI,
		response_type: "code",
		scope: (options.scopes ?? SCOPES).join(" "),
		state: options.state,
	});
	return `${base}?${params}`;
}

/** Detect in-band OAuth error query parameter from a pasted callback URL. */
export function errorFromCallback(pasted: string): string | null {
	const match = /[?&]error=([^&\s]+)/.exec(pasted);
	if (!match) return null;
	if (match[1] === "access_denied") return AGY_ERR.cancelled;
	return decodeURIComponent(match[1]!);
}

/**
 * Mirrors fn:authclient.extractSubmittedAuthCode: accepts a full callback URL,
 * a bare query string, or a bare authorization code. Throws verbatim agy.exe errors.
 */
export function extractSubmittedAuthCode(
	pasted: string,
	expectedState?: string,
): { code: string; state: string | null; viaUrl: boolean } {
	const raw = pasted.trim();
	if (raw === "") throw new Error(AGY_ERR.noCode);

	if (raw.includes("code=") || raw.includes("?")) {
		const callbackError = errorFromCallback(raw);
		if (callbackError === AGY_ERR.cancelled) throw new Error(AGY_ERR.cancelled);
		let url: URL;
		try {
			url = new URL(
				raw.includes("://") ? raw : `https://antigravity.google/oauth-callback?${raw.replace(/^\?/, "")}`,
			);
		} catch {
			throw new Error(AGY_ERR.noCode);
		}
		const code = url.searchParams.get("code");
		if (!code) throw new Error(AGY_ERR.noCode);

		const state = url.searchParams.get("state");
		if (state !== null && expectedState !== undefined && state !== expectedState) {
			throw new Error(AGY_ERR.badState);
		}
		return { code, state, viaUrl: true };
	}

	const code = raw.replace(/\s+/g, "");
	if (code === "") throw new Error(AGY_ERR.noCode);
	return { code, state: null, viaUrl: false };
}

function sanitizeOAuthProviderError(text: string): string {
	const redacted = redactSecrets(text).trim();
	try {
		const parsed = JSON.parse(redacted) as { error?: string; error_description?: string };
		if (parsed.error === "invalid_grant") return AGY_ERR.oauthInvalidGrant;
		const parts = [parsed.error, parsed.error_description].filter(
			(part): part is string => typeof part === "string" && part.length > 0,
		);
		if (parts.length) return parts.join(": ").slice(0, 300);
	} catch {
		// not JSON
	}
	return redacted.slice(0, 300) || "unknown OAuth provider error";
}

async function getUserEmail(token: string): Promise<string | undefined> {
	try {
		const res = await fetch("https://www.googleapis.com/oauth2/v1/userinfo?alt=json", {
			headers: { Authorization: `Bearer ${token}` },
		});
		if (!res.ok) return undefined;
		const data = (await res.json()) as { email?: string };
		return data.email;
	} catch {
		return undefined;
	}
}

function getAgentAuthPath(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(agentDir, "auth.json");
}

function readExistingAgyAccounts(): { accounts: AntigravityAccount[]; activeIndex: number } {
	try {
		const authPath = getAgentAuthPath();
		if (!existsSync(authPath)) return { accounts: [], activeIndex: 0 };
		const raw = JSON.parse(readFileSync(authPath, "utf-8")) as Record<string, unknown>;
		const agy = raw.agy as AntigravityOAuthMultiCredentials | undefined;
		if (!agy || agy.type !== "oauth") return { accounts: [], activeIndex: 0 };
		if (Array.isArray(agy.accounts) && agy.accounts.length > 0) {
			const idx =
				typeof agy.activeIndex === "number" && agy.activeIndex >= 0 && agy.activeIndex < agy.accounts.length
					? agy.activeIndex
					: 0;
			return { accounts: agy.accounts, activeIndex: idx };
		}
		if (typeof agy.refresh === "string" && typeof agy.access === "string") {
			return {
				accounts: [
					{
						refresh: agy.refresh,
						access: agy.access,
						expires: typeof agy.expires === "number" ? agy.expires : 0,
						projectId: typeof agy.projectId === "string" ? agy.projectId : undefined,
						email: typeof agy.email === "string" ? agy.email : undefined,
					},
				],
				activeIndex: 0,
			};
		}
		return { accounts: [], activeIndex: 0 };
	} catch {
		return { accounts: [], activeIndex: 0 };
	}
}

export function normalizeAgyAccounts(credential: OAuthCredential): {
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

function buildMultiCredential(accounts: AntigravityAccount[], activeIndex: number): OAuthCredential {
	const clampedIndex = Math.max(0, Math.min(activeIndex, accounts.length - 1));
	const active = accounts[clampedIndex]!;
	return {
		type: "oauth",
		refresh: active.refresh,
		access: active.access,
		expires: active.expires,
		projectId: active.projectId,
		email: active.email,
		accounts,
		activeIndex: clampedIndex,
	};
}

export async function refreshSingleAntigravityAccount(
	account: AntigravityAccount,
	signal?: AbortSignal,
): Promise<AntigravityAccount> {
	const client = resolveAgyClient();
	const res = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: encodeParams({
			client_id: client.id,
			client_secret: client.secret,
			grant_type: "refresh_token",
			refresh_token: account.refresh,
		}),
		signal,
	});
	if (!res.ok) {
		throw new Error(`${AGY_ERR.refreshFailed}: ${sanitizeOAuthProviderError(await res.text())}`);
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

export function persistRotatedAgyAccount(activeIndex: number, updatedAccount: AntigravityAccount): void {
	try {
		const authPath = getAgentAuthPath();
		if (!existsSync(authPath)) return;
		const raw = JSON.parse(readFileSync(authPath, "utf-8")) as Record<string, unknown>;
		const agy = raw.agy as AntigravityOAuthMultiCredentials | undefined;
		if (!agy || agy.type !== "oauth") return;
		const { accounts } = normalizeAgyAccounts(agy as OAuthCredential);
		if (activeIndex < 0 || activeIndex >= accounts.length) return;
		const nextAccounts = accounts.map((acc, idx) => (idx === activeIndex ? updatedAccount : acc));
		raw.agy = buildMultiCredential(nextAccounts, activeIndex);
		writeFileSync(authPath, JSON.stringify(raw, null, 2), { encoding: "utf-8", mode: 0o600 });
	} catch {
		// Best-effort persistence; in-memory rotation still succeeds.
	}
}

export function getApiKey(credentials: OAuthCredential): string {
	const { accounts, activeIndex } = normalizeAgyAccounts(credentials);
	const active = accounts[activeIndex]!;
	return JSON.stringify({
		token: active.access,
		projectId: active.projectId || defaultProjectId(),
		activeIndex,
		accounts,
	});
}

async function promptForAuthCode(
	expectedState: string,
	interaction: ProviderAuthInteraction,
): Promise<{ code: string; state: string | null }> {
	let message = "Sign in in your browser, then paste the code or callback URL shown on antigravity.google:";
	while (true) {
		if (interaction.signal.aborted) {
			throw new Error(AGY_ERR.cancelled);
		}
		const pasted = await interaction.prompt({
			type: "manual_code",
			message,
			placeholder: "4/0A... or https://antigravity.google/oauth-callback?code=...&state=...",
		});
		if (interaction.signal.aborted) {
			throw new Error(AGY_ERR.cancelled);
		}
		try {
			return extractSubmittedAuthCode(pasted, expectedState);
		} catch (err: unknown) {
			if (err instanceof Error && err.message === AGY_ERR.cancelled) throw err;
			const detail = err instanceof Error ? err.message : String(err);
			message = `${detail}. Paste the code or callback URL from antigravity.google:`;
		}
	}
}

export const agyOAuth: OAuthAuth = {
	name: "Google Antigravity (2-account rotation)",
	isSubscription: true,
	loginLabel: "Sign in with Google Antigravity",

	async login(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
		const client = resolveAgyClient();
		const { verifier, challenge } = generatePKCE();
		const state = generateState();
		const authUrl = buildAuthorizeUrl({
			clientId: client.id,
			redirectUri: REDIRECT_URI,
			scopes: SCOPES,
			state,
			challenge,
		});

		interaction.notify({
			type: "auth_url",
			url: authUrl,
			instructions:
				"Open the URL in your browser, sign in, and copy the code from antigravity.google/oauth-callback.",
		});

		const { code } = await promptForAuthCode(state, interaction);

		const tokenResponse = await fetch(TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
			body: encodeParams({
				client_id: client.id,
				client_secret: client.secret,
				code,
				code_verifier: verifier,
				grant_type: "authorization_code",
				redirect_uri: REDIRECT_URI,
			}),
			signal: interaction.signal,
		});
		if (!tokenResponse.ok) {
			const detail = sanitizeOAuthProviderError(await tokenResponse.text());
			throw new Error(detail === AGY_ERR.oauthInvalidGrant ? detail : `Token exchange failed: ${detail}`);
		}
		const tokenData = (await tokenResponse.json()) as {
			access_token: string;
			refresh_token?: string;
			expires_in: number;
		};
		if (!tokenData.refresh_token) {
			throw new Error("No refresh token received. Re-run /login agy and allow offline access.");
		}

		const email = await getUserEmail(tokenData.access_token);
		const loaded = await loadCodeAssist(tokenData.access_token);
		const newAccount: AntigravityAccount = {
			refresh: tokenData.refresh_token,
			access: tokenData.access_token,
			expires: Date.now() + tokenData.expires_in * 1000 - 5 * 60 * 1000,
			projectId: loaded || defaultProjectId(),
			email,
		};

		const existing = readExistingAgyAccounts();
		if (existing.accounts.length === 0) {
			return buildMultiCredential([newAccount], 0);
		}

		const matchingIdx = email
			? existing.accounts.findIndex((acc) => acc.email?.toLowerCase() === email.toLowerCase())
			: -1;
		if (matchingIdx >= 0) {
			const updated = existing.accounts.map((acc, idx) => (idx === matchingIdx ? newAccount : acc));
			return buildMultiCredential(updated, existing.activeIndex);
		}

		if (existing.accounts.length === 1) {
			interaction.notify({
				type: "info",
				message: `Linked second Antigravity account (${email ?? "account 2"}). Auto-rotation on quota depletion enabled.`,
			});
			return buildMultiCredential([...existing.accounts, newAccount], existing.activeIndex);
		}

		const choice = await interaction.prompt({
			type: "select",
			message: "2 Antigravity accounts are already linked. Which slot should this login replace?",
			options: [
				{ id: "0", label: `Account 1 (${existing.accounts[0]?.email ?? "unknown"})` },
				{ id: "1", label: `Account 2 (${existing.accounts[1]?.email ?? "unknown"})` },
			],
		});
		const replaceIdx = choice === "1" ? 1 : 0;
		const updated = existing.accounts.map((acc, idx) => (idx === replaceIdx ? newAccount : acc));
		return buildMultiCredential(updated, replaceIdx);
	},

	async refresh(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
		const { accounts, activeIndex } = normalizeAgyAccounts(credential);
		const refreshed = await refreshSingleAntigravityAccount(accounts[activeIndex]!, signal);
		const updated = accounts.map((acc, idx) => (idx === activeIndex ? refreshed : acc));
		return buildMultiCredential(updated, activeIndex);
	},

	async toAuth(credential: OAuthCredential): Promise<ModelAuth> {
		return { apiKey: getApiKey(credential) };
	},
};
