import { describe, expect, it, vi } from "vitest";
import { streamSimple as mistralStreamSimple } from "../src/api/mistral-conversations.ts";
import {
	AGY_ERR,
	buildAuthorizeUrl,
	challengeFor,
	encodeParams,
	errorFromCallback,
	extractSubmittedAuthCode,
	generatePKCE,
	generateState,
	queryEscape,
	REDIRECT_URI,
} from "../src/auth/oauth/agy.ts";
import {
	ACCOUNT_CONTEXT_PATH,
	BrowserSignInError,
	browserAuthAccountBase,
	browserAuthRequiresOriginRewrite,
	browserMethods,
	DEFAULT_OIDC_ISSUER,
	DEFAULT_OIDC_REDIRECT_URI,
	GateError,
	generateCodeChallenge,
	generateCodeVerifier,
	HttpBrowserSignInGateway,
	isPathUnderBasePath,
	isValidCustomDomain,
	isWorkspaceApiKeyCreationDenied,
	loadOidcConfigFromEnv,
	MSG_EXCHANGE_FAILED,
	MSG_POLL_FAILED,
	MSG_TIMED_OUT,
	needsOidcRefresh,
	normalizeOrigin,
	normalizeUrlOrigin,
	OIDC_REFRESH_SKEW_SECONDS,
	OidcError,
	oidcEnabled,
	originKey,
	POLL_INTERVAL_MS,
	pinnedConsoleApiBase,
	registeredWebOrigin,
	requireBrowserSignIn,
	requireOidcEnabled,
	requireSignOutAvailable,
	requireStoredOidcIdentity,
	resolveBrowserAuthUrls,
	resolveSignInProvider,
	sameOidcIdentity,
	storedOidcBindingMatches,
	VIBE_CONSOLE_ORIGIN,
	type VibeClock,
	type VibeProviderDescriptor,
	validateOidcUrl,
	validateUrlAgainstBaseUrl,
	WHOAMI_PATH,
	WORKSPACE_NOT_ELIGIBLE_MESSAGE,
	waitForCompletion,
	whoamiPathFor,
	whoamiUrlFor,
} from "../src/auth/oauth/vibe.ts";
import { antigravityHeaders } from "../src/providers/agy/client/client.ts";
import { VIBE_USER_AGENT, VIBE_VERSION } from "../src/providers/vibe-catalog.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

class FakeClock implements VibeClock {
	current: number;
	sleeps: number[] = [];

	constructor(startMs = Date.UTC(2026, 0, 1)) {
		this.current = startMs;
	}

	now(): number {
		return this.current;
	}

	async sleep(ms: number): Promise<void> {
		this.sleeps.push(ms);
		this.current += ms;
	}
}

describe("Antigravity OAuth parity (agy.exe)", () => {
	it("matches RFC 7636 B.1 PKCE S256 vector and 32-byte verifier / 16-byte state", () => {
		expect(challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
			"E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
		);
		const { verifier, challenge } = generatePKCE();
		expect(verifier).toHaveLength(43);
		expect(challenge).toHaveLength(43);
		expect(generateState()).toHaveLength(22);
	});

	it("matches Go url.QueryEscape and url.Values.Encode alphabetical sorting", () => {
		expect(queryEscape("a b/c:d")).toBe("a+b%2Fc%3Ad");
		expect(encodeParams({ state: "s", redirect_uri: "r", client_id: "c" })).toBe(
			"client_id=c&redirect_uri=r&state=s",
		);
	});

	it("serializes authorize URL with antigravity.google/oauth-callback in Go-sorted order", () => {
		const url = buildAuthorizeUrl({
			clientId: "test-client",
			scopes: ["openid", "email", "https://www.googleapis.com/auth/cloud-platform"],
			state: "xyz",
			challenge: "abc",
		});
		expect(REDIRECT_URI).toBe("https://antigravity.google/oauth-callback");
		expect(url).toBe(
			"https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&client_id=test-client&code_challenge=abc" +
				"&code_challenge_method=S256&prompt=consent" +
				"&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code" +
				"&scope=openid+email+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform&state=xyz",
		);
	});

	it("extractSubmittedAuthCode handles bare code, callback URL, state mismatch, empty, and access_denied", () => {
		expect(extractSubmittedAuthCode("4/0AeanS0abc_-123").code).toBe("4/0AeanS0abc_-123");
		expect(extractSubmittedAuthCode("https://antigravity.google/oauth-callback?code=abc&state=s1", "s1")).toEqual({
			code: "abc",
			state: "s1",
			viaUrl: true,
		});

		expect(() =>
			extractSubmittedAuthCode("https://antigravity.google/oauth-callback?code=abc&state=s2", "s1"),
		).toThrow(AGY_ERR.badState);
		expect(() => extractSubmittedAuthCode("   ")).toThrow(AGY_ERR.noCode);
		expect(() => extractSubmittedAuthCode("https://antigravity.google/oauth-callback?error=access_denied")).toThrow(
			AGY_ERR.cancelled,
		);
		expect(errorFromCallback("https://antigravity.google/oauth-callback?error=access_denied")).toBe(
			AGY_ERR.cancelled,
		);
	});
});

describe("Mistral Vibe Mechanism A parity (browser sign-in -> API key)", () => {
	const apiBase = `${VIBE_CONSOLE_ORIGIN}/api`;

	it("uses 64-byte verifier (86 chars), 43-char S256 challenge, and rejects non-ASCII (D-7)", () => {
		const verifier = generateCodeVerifier();
		expect(verifier).toHaveLength(86);
		expect(verifier).not.toContain("=");
		const challenge = generateCodeChallenge(verifier);
		expect(challenge).toHaveLength(43);
		expect(challenge).not.toContain("=");
		expect(() => generateCodeChallenge("\u00e9")).toThrow(TypeError);
	});

	it("reproduces G4 403+int 9004 verbatim and D-1 string '9004' fallthrough", async () => {
		const fetchInt = vi.fn(async () => jsonResponse({ error_code: 9004 }, 403));
		const gwInt = new HttpBrowserSignInGateway({ fetchImpl: fetchInt as unknown as typeof fetch });
		await expect(gwInt.exchange("proc-1", "et", "cv")).rejects.toMatchObject({
			message: WORKSPACE_NOT_ELIGIBLE_MESSAGE,
			code: "exchange_failed",
		});

		const fetchStr = vi.fn(async () => jsonResponse({ error_code: "9004" }, 403));
		const gwStr = new HttpBrowserSignInGateway({ fetchImpl: fetchStr as unknown as typeof fetch });
		await expect(gwStr.exchange("proc-1", "et", "cv")).rejects.toMatchObject({
			message: MSG_EXCHANGE_FAILED,
			code: "exchange_failed",
		});
		expect(isWorkspaceApiKeyCreationDenied(403, '{"error_code":9004}')).toBe(true);
		expect(isWorkspaceApiKeyCreationDenied(403, '{"error_code":"9004"}')).toBe(false);
	});

	it("reproduces D-2 unescaped processId interpolation and double-exchange attempt", async () => {
		const urls: string[] = [];
		const fetchMock = vi.fn(async (input: unknown) => {
			urls.push(String(input));
			if (urls.length === 1) return jsonResponse({ api_key: "K1" }, 200);
			return jsonResponse({ error_code: 9004 }, 403);
		});
		const gw = new HttpBrowserSignInGateway({ fetchImpl: fetchMock as unknown as typeof fetch });
		expect(await gw.exchange("../escape", "et", "cv")).toBe("K1");
		await expect(gw.exchange("../escape", "et", "cv")).rejects.toThrow(WORKSPACE_NOT_ELIGIBLE_MESSAGE);
		expect(urls).toEqual([
			`${apiBase}/vibe/sign-in/../escape/exchange`,
			`${apiBase}/vibe/sign-in/../escape/exchange`,
		]);
	});

	it("reproduces D-5 410 as expired result while 409/500 throw POLL_FAILED", async () => {
		const pollUrl = `${apiBase}/vibe/sign-in/p1`;
		const gw410 = new HttpBrowserSignInGateway({
			fetchImpl: vi.fn(async () => new Response("", { status: 410 })) as unknown as typeof fetch,
		});
		expect(await gw410.poll(pollUrl)).toEqual({ status: "expired" });

		for (const status of [409, 500]) {
			const gwErr = new HttpBrowserSignInGateway({
				fetchImpl: vi.fn(async () => new Response("", { status })) as unknown as typeof fetch,
			});
			await expect(gwErr.poll(pollUrl)).rejects.toMatchObject({
				message: MSG_POLL_FAILED,
				code: "poll_failed",
			});
		}
	});

	it("reproduces D-6 fixed 3s poll interval and 3 failures = 2 sleeps on fake clock", async () => {
		const clock = new FakeClock();
		const attempt = {
			processId: "p1",
			signInUrl: `${VIBE_CONSOLE_ORIGIN}/sign-in/p1`,
			pollUrl: `${apiBase}/vibe/sign-in/p1`,
			expiresAt: clock.now() + 300_000,
		};
		const gw = new HttpBrowserSignInGateway({
			fetchImpl: vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch,
		});
		await expect(waitForCompletion(attempt, gw, { clock })).rejects.toMatchObject({ code: "poll_failed" });
		expect(clock.sleeps).toEqual([POLL_INTERVAL_MS, POLL_INTERVAL_MS]);

		// Already expired times out without polling
		const expiredClock = new FakeClock();
		const expiredAttempt = { ...attempt, expiresAt: expiredClock.now() - 1 };
		const fetchNever = vi.fn();
		const gwNever = new HttpBrowserSignInGateway({ fetchImpl: fetchNever as unknown as typeof fetch });
		await expect(waitForCompletion(expiredAttempt, gwNever, { clock: expiredClock })).rejects.toMatchObject({
			message: MSG_TIMED_OUT,
			code: "timed_out",
		});
		expect(fetchNever).not.toHaveBeenCalled();
	});

	it("enforces G3 origin + path validation and D-3 raw-path rewrite", () => {
		expect(() =>
			validateUrlAgainstBaseUrl("https://evil.example/sign-in/p1", {
				baseUrl: VIBE_CONSOLE_ORIGIN,
				message: MSG_POLL_FAILED,
				code: "poll_failed",
			}),
		).toThrow(BrowserSignInError);

		// D-3: validation decodes %2F to '/', passes prefix check, rewrite keeps raw %2F
		const raw = "https://internal.example/api%2Fvibe%2Fsign-in%2Fp";
		expect(isPathUnderBasePath("/api%2Fvibe%2Fsign-in%2Fp", "/api")).toBe(true);
		const rewritten = validateUrlAgainstBaseUrl(raw, {
			baseUrl: apiBase,
			message: MSG_POLL_FAILED,
			code: "poll_failed",
			allowOriginRewrite: true,
		});
		expect(rewritten).toBe("https://console.mistral.ai/api%2Fvibe%2Fsign-in%2Fp");

		expect(() =>
			validateUrlAgainstBaseUrl(`${apiBase}/../escape`, {
				baseUrl: apiBase,
				message: MSG_POLL_FAILED,
				code: "poll_failed",
				allowOriginRewrite: true,
			}),
		).toThrow(BrowserSignInError);

		expect(normalizeUrlOrigin(new URL("https://a.example:443/x"))).toEqual(["https", "a.example", 443]);
	});

	it("enforces G1 admin pin, split-horizon account base, G2 browser sign-in gate, and whoami split", () => {
		const provider: VibeProviderDescriptor = {
			name: "mistral",
			browserAuthBaseUrl: VIBE_CONSOLE_ORIGIN,
			browserAuthApiBaseUrl: apiBase,
			browserAuthAllowOriginRewrite: false,
			supportsBrowserSignIn: true,
		};
		const requested: VibeProviderDescriptor = {
			name: "custom",
			browserAuthBaseUrl: "https://other.example",
			browserAuthApiBaseUrl: "https://other.example/api",
			browserAuthAllowOriginRewrite: false,
			supportsBrowserSignIn: true,
		};
		const pinned = resolveSignInProvider(provider, "https://pinned.example", requested);
		expect(pinned.browserAuthBaseUrl).toBe("https://pinned.example");

		expect(normalizeOrigin("console.mistral.ai/")).toBe(VIBE_CONSOLE_ORIGIN);
		expect(originKey("https://host:notaport")).toEqual(["https", "host", 443]);
		expect(browserAuthRequiresOriginRewrite(VIBE_CONSOLE_ORIGIN, "https://api.mistral.ai/api")).toBe(true);
		expect(resolveBrowserAuthUrls("console.mistral.ai/")).toEqual([VIBE_CONSOLE_ORIGIN, apiBase]);
		expect(browserAuthAccountBase("https://console.example/prefix", "https://console.example/prefix/api")).toBe(
			"https://console.example/prefix",
		);
		expect(browserAuthAccountBase(VIBE_CONSOLE_ORIGIN, "https://api.example/deep/path")).toBe("https://api.example");
		expect(pinnedConsoleApiBase("https://console.mistral.ai/", "https://api.example/api", VIBE_CONSOLE_ORIGIN)).toBe(
			"https://api.example/api",
		);
		expect(isValidCustomDomain("http://localhost:8080")).toBe(true);
		expect(isValidCustomDomain("console.mistral.ai:/")).toBe(false);

		const unsupported = { ...provider, supportsBrowserSignIn: false };
		expect(browserMethods(unsupported, true)).toEqual([]);
		expect(() => requireBrowserSignIn(unsupported)).toThrow(GateError);
		expect(() => requireSignOutAvailable("api_key_env", false)).toThrow(
			"Sign out is not available for auth state: api_key_env",
		);

		expect(whoamiPathFor("api_key")).toBe(WHOAMI_PATH);
		expect(whoamiPathFor("id_token")).toBe(ACCOUNT_CONTEXT_PATH);
		expect(whoamiUrlFor(VIBE_CONSOLE_ORIGIN, "api_key")).not.toBe(whoamiUrlFor(VIBE_CONSOLE_ORIGIN, "id_token"));
	});
});

describe("Mistral Vibe Mechanism B parity (CLI OIDC)", () => {
	it("enforces G5 flag set membership without strip()", () => {
		expect(oidcEnabled({})).toBe(false);
		expect(oidcEnabled({ VIBE_CLI_OIDC_ENABLED: "1" })).toBe(true);
		expect(oidcEnabled({ VIBE_CLI_OIDC_ENABLED: "TRUE" })).toBe(true);
		expect(oidcEnabled({ VIBE_CLI_OIDC_ENABLED: "yes" })).toBe(false);
		expect(oidcEnabled({ VIBE_CLI_OIDC_ENABLED: " true" })).toBe(false);
		expect(() => requireOidcEnabled({})).toThrow("CLI OIDC experiment is disabled");
	});

	it("loads defaults, overrides, G7 URL policy, G8 openid token check, G6 binding, and 30s skew", () => {
		const cfg = loadOidcConfigFromEnv({ VIBE_CLI_OIDC_ENABLED: "1" });
		expect(cfg.issuer).toBe(DEFAULT_OIDC_ISSUER);
		expect(cfg.clientId).toBe("829da7e7-628f-4795-829a-8cca609c76d4");
		expect(cfg.redirectUri).toBe(DEFAULT_OIDC_REDIRECT_URI);
		expect(registeredWebOrigin("https://chat.mistral.ai")).toEqual({
			issuer: DEFAULT_OIDC_ISSUER,
			audience: "https://api.mistral.ai",
		});

		expect(() =>
			loadOidcConfigFromEnv({ VIBE_CLI_OIDC_ENABLED: "1", VIBE_CLI_OIDC_SCOPE: "email openidfoo" }),
		).toThrow("OIDC scope must include openid");

		expect(() => validateOidcUrl("http://idp.example/authorize")).toThrow(
			"OIDC URLs must use HTTPS (HTTP is allowed only on loopback)",
		);
		expect(() => validateOidcUrl("http://127.0.0.1/callback", { loopback: true })).toThrow(
			"OIDC redirect must use HTTP on a loopback IP with a fixed port",
		);
		expect(validateOidcUrl("http://127.0.0.1:8766/callback", { loopback: true })).toBe(
			"http://127.0.0.1:8766/callback",
		);

		// G6 silent vs raising
		const triple: [string, string, string] = [cfg.issuer, cfg.clientId, cfg.audience];
		expect(storedOidcBindingMatches(triple, cfg)).toBe(true);
		expect(storedOidcBindingMatches([cfg.issuer, "other", cfg.audience], cfg)).toBe(false);
		expect(() => requireStoredOidcIdentity(null, cfg)).toThrow("OIDC re-login required: no stored credentials");
		expect(() => requireStoredOidcIdentity([cfg.issuer, "other", cfg.audience], cfg)).toThrow(OidcError);

		// Inclusive 30s refresh skew
		expect(OIDC_REFRESH_SKEW_SECONDS).toBe(30);
		expect(needsOidcRefresh(1030, 1000)).toBe(true);
		expect(needsOidcRefresh(1030.1, 1000)).toBe(false);

		// 4-field identity
		expect(
			sameOidcIdentity(
				{ issuer: "i", clientId: "c", audience: "a", subject: "s1" },
				{ issuer: "i", clientId: "c", audience: "a", subject: "s1" },
			),
		).toBe(true);
		expect(
			sameOidcIdentity(
				{ issuer: "i", clientId: "c", audience: "a", subject: "s1" },
				{ issuer: "i", clientId: "c", audience: "a", subject: "s2" },
			),
		).toBe(false);
	});
});

describe("Vibe 3.2.0 & Agy 1.5.22 wire parity", () => {
	it("emits agy 1.5.22 User-Agent, x-goog-api-client, and X-Aicode-Trajectory-Id without consumer X-Goog-User-Project", () => {
		const h = antigravityHeaders("tok", "aicode-consumers", "traj-456");
		expect(h["User-Agent"]).toContain("antigravity/cli/1.5.22");
		expect(h["x-goog-api-client"]).toContain("gl-go/");
		expect(h["X-Goog-User-Project"]).toBeUndefined();
		expect(h["X-Aicode-Trajectory-Id"]).toBe("traj-456");
	});

	it("emits Vibe 3.2.0 metadata, stream_options, x-affinity, and UA on chat completions", async () => {
		let capturedHeaders: Record<string, string> = {};
		let capturedBody: Record<string, unknown> = {};
		const mockFetch: typeof fetch = async (_input, init) => {
			capturedHeaders = init?.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : {};
			capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			return new Response("data: [DONE]\n\n", { status: 200, headers: { "Content-Type": "text/event-stream" } });
		};
		const s = mistralStreamSimple(
			{
				type: "chat",
				id: "deepseek-v4-1-flash-1017",
				name: "DeepSeek V4.1 Flash",
				provider: "vibe",
				api: "mistral-conversations",
				baseUrl: "https://api.mistral.ai",
				reasoning: true,
				input: ["text"],
				cost: { input: 0.4, output: 2.0, cacheRead: 0.04, cacheWrite: 0 },
				contextWindow: 256_000,
				maxTokens: 64_000,
			},
			normalizeContext({
				systemPrompt: "hi",
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			}),
			{ apiKey: "vibe-test-key", fetch: mockFetch, sessionId: "sess-test-1" },
		);
		for await (const _ of s) {
			// drain
		}
		expect(capturedHeaders["user-agent"]).toBe(VIBE_USER_AGENT);
		expect(capturedHeaders["x-affinity"]).toBe("sess-test-1");
		expect(capturedBody.prompt_cache_key).toBeUndefined();
		expect(capturedBody.stream_options).toEqual({ include_usage: true, stream_tool_calls: true });
		const meta = capturedBody.metadata as Record<string, unknown> | undefined;
		expect(meta?.call_source).toBe("vibe_code");
		expect(meta?.host_kind).toBe("local");
		expect(meta?.client_name).toBe("vibe-cli");
		expect(meta?.version).toBe(VIBE_VERSION);
		expect(meta?.agent_entrypoint).toBe("cli");
		expect(meta?.session_id).toBe("sess-test-1");
	});
});
