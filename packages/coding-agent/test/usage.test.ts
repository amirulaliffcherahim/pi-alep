import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelRuntime } from "../src/core/model-runtime.ts";
import { formatRelativeReset, formatUnifiedUsageReport } from "../src/core/usage.ts";
import { collectUsageHistory } from "../src/core/usage-history.ts";

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

function makeAssistantLine(opts: {
	timestamp: string;
	provider: string;
	model: string;
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: number;
}): string {
	const cacheRead = opts.cacheRead ?? 0;
	const cacheWrite = opts.cacheWrite ?? 0;
	return JSON.stringify({
		type: "message",
		timestamp: opts.timestamp,
		message: {
			role: "assistant",
			provider: opts.provider,
			model: opts.model,
			usage: {
				input: opts.input,
				output: opts.output,
				cacheRead,
				cacheWrite,
				totalTokens: opts.input + opts.output + cacheRead + cacheWrite,
				cost: { total: opts.cost ?? 0 },
			},
		},
	});
}

describe("formatRelativeReset", () => {
	const now = Date.parse("2026-11-30T10:00:00Z");

	it("formats days, hours, minutes, past, and missing timestamps", () => {
		expect(formatRelativeReset(undefined, now)).toBe("n/a");
		expect(formatRelativeReset("2026-11-30T09:59:00Z", now)).toBe("now");
		expect(formatRelativeReset("2026-11-30T10:42:00Z", now)).toBe("42m");
		expect(formatRelativeReset("2026-11-30T13:20:00Z", now)).toBe("3h 20m");
		expect(formatRelativeReset("2026-12-07T08:00:00Z", now)).toBe("6d 22h");
	});
});

describe("collectUsageHistory", () => {
	let tempDir: string | undefined;

	afterEach(async () => {
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true });
			tempDir = undefined;
		}
	});

	it("aggregates current session, periods, models, and caches scanned files", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-usage-history-"));
		const sessionsDir = join(tempDir, "sessions");
		const cachePath = join(tempDir, "cache.json");
		await mkdir(sessionsDir, { recursive: true });

		const s1 = join(sessionsDir, "s1.jsonl");
		const s2 = join(sessionsDir, "s2.jsonl");
		const s3 = join(sessionsDir, "s3.jsonl");

		await writeFile(
			s1,
			[
				JSON.stringify({ type: "session", version: 3 }),
				makeAssistantLine({
					timestamp: "2026-11-30T08:00:00Z",
					provider: "deepseek",
					model: "deepseek-v4-pro",
					input: 10_000,
					output: 1_000,
					cacheRead: 5_000,
					cost: 0.12,
				}),
				makeAssistantLine({
					timestamp: "2026-11-30T09:00:00Z",
					provider: "agy",
					model: "gemini-4-neon",
					input: 20_000,
					output: 2_000,
					cost: 0,
				}),
			].join("\n"),
			"utf-8",
		);

		await writeFile(
			s2,
			[
				makeAssistantLine({
					timestamp: "2026-11-26T12:00:00Z",
					provider: "vibe",
					model: "deepseek-v4-1-flash-1017",
					input: 50_000,
					output: 4_000,
					cacheWrite: 2_000,
					cost: 0.25,
				}),
			].join("\n"),
			"utf-8",
		);

		await writeFile(
			s3,
			[
				makeAssistantLine({
					timestamp: "2026-09-01T12:00:00Z",
					provider: "deepseek",
					model: "deepseek-v4-pro",
					input: 100_000,
					output: 10_000,
					cost: 1.5,
				}),
			].join("\n"),
			"utf-8",
		);

		const nowMs = Date.parse("2026-11-30T10:00:00Z");
		const all = await collectUsageHistory({
			sessionsDir,
			cachePath,
			currentSessionFile: s1,
			window: "all",
			nowMs,
		});

		expect(all.currentSession?.turns).toBe(2);
		expect(all.currentSession?.input).toBe(30_000);
		expect(all.currentSession?.output).toBe(3_000);
		expect(all.currentSession?.cost).toBeCloseTo(0.12, 6);

		expect(all.today.sessions).toBe(1);
		expect(all.today.turns).toBe(2);
		expect(all.last7d.sessions).toBe(2);
		expect(all.last7d.turns).toBe(3);
		expect(all.last30d.sessions).toBe(2);
		expect(all.allTime.sessions).toBe(3);
		expect(all.allTime.turns).toBe(4);
		expect(all.allTime.cost).toBeCloseTo(1.87, 6);

		// Sorted by cost descending: deepseek-v4-pro ($1.62) > vibe ($0.25) > agy ($0.00)
		expect(all.models.map((m) => `${m.provider}/${m.model}`)).toEqual([
			"deepseek/deepseek-v4-pro",
			"vibe/deepseek-v4-1-flash-1017",
			"agy/gemini-4-neon",
		]);

		// Window filter: today only includes models used on 2026-11-30 (uses cache)
		const todayOnly = await collectUsageHistory({
			sessionsDir,
			cachePath,
			currentSessionFile: s1,
			window: "today",
			nowMs,
		});
		expect(todayOnly.models.map((m) => `${m.provider}/${m.model}`)).toEqual([
			"deepseek/deepseek-v4-pro",
			"agy/gemini-4-neon",
		]);
		expect(todayOnly.models[0]?.cost).toBeCloseTo(0.12, 6);
	});
});

describe("formatUnifiedUsageReport", () => {
	let tempDir: string | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true });
			tempDir = undefined;
		}
	});

	it("renders uniform-width quota and token history cards", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "pi-usage-report-"));
		const sessionFile = join(tempDir, "session.jsonl");
		await writeFile(
			sessionFile,
			makeAssistantLine({
				timestamp: "2026-11-30T09:00:00Z",
				provider: "deepseek",
				model: "deepseek-v4-pro",
				input: 15_000,
				output: 1_500,
				cacheRead: 8_000,
				cost: 0.42,
			}),
			"utf-8",
		);

		const agyKey = JSON.stringify({
			token: "tok-1",
			projectId: "proj-1",
			activeIndex: 0,
			accounts: [
				{
					refresh: "ref-1",
					access: "tok-1",
					expires: Date.now() + 3_600_000,
					projectId: "proj-1",
					email: "one@example.com",
				},
				{
					refresh: "ref-2",
					access: "tok-2",
					expires: Date.now() + 3_600_000,
					projectId: "proj-2",
					email: "two@example.com",
				},
			],
		});

		const runtime = {
			getAuth: vi.fn(async (provider: string) => {
				if (provider === "vibe") return { auth: { apiKey: "vibe-token" } };
				if (provider === "deepseek") return { auth: { apiKey: "ds-token" } };
				if (provider === "agy") return { auth: { apiKey: agyKey } };
				return undefined;
			}),
		} as unknown as ModelRuntime;

		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/v1/billing/subscription")) {
				return new Response(JSON.stringify({ plan_name: "EDU", vibe_payg_enabled: false }), { status: 200 });
			}
			if (url.endsWith("/v1/billing/budget")) {
				return new Response(
					JSON.stringify({
						vibe_budget: { usage_percentage: 12, reset_at: "2026-12-01T00:00:00Z" },
						api_budget: { usage_percentage: 100, reset_at: "2026-12-01T00:00:00Z" },
					}),
					{ status: 200 },
				);
			}
			if (url.includes("api.deepseek.com/user/balance")) {
				return new Response(
					JSON.stringify({
						is_available: true,
						balance_infos: [
							{ currency: "USD", total_balance: "5.31", granted_balance: "1.06", topped_up_balance: "4.25" },
						],
					}),
					{ status: 200 },
				);
			}
			if (url.includes(":loadCodeAssist")) {
				return new Response(
					JSON.stringify({
						cloudaicompanionProject: "proj-1",
						paidTier: { id: "g1-pro-tier", name: "Google AI Pro" },
					}),
					{ status: 200 },
				);
			}
			if (url.includes(":retrieveUserQuotaSummary")) {
				return new Response(
					JSON.stringify({
						groups: [
							{
								displayName: "Gemini Models",
								buckets: [
									{ bucketId: "weekly", displayName: "Weekly Limit Remaining", remainingFraction: 0.94 },
									{ bucketId: "5h", displayName: "Five Hour Limit Remaining", remainingFraction: 0.759 },
								],
							},
						],
					}),
					{ status: 200 },
				);
			}
			if (url.includes(":fetchAvailableModels")) {
				return new Response(JSON.stringify({ models: { "gemini-4-neon": { displayName: "Gemini 4 Neon" } } }), {
					status: 200,
				});
			}
			return new Response("not found", { status: 404 });
		});

		const report = await formatUnifiedUsageReport(runtime, {
			sessionsDir: tempDir,
			cachePath: join(tempDir, "cache.json"),
			currentSessionFile: sessionFile,
			nowMs: Date.parse("2026-11-30T10:00:00Z"),
		});
		expect(fetchMock).toHaveBeenCalled();

		const nonEmptyLines = report.split("\n").filter((line) => line.length > 0);
		const widths = new Set(nonEmptyLines.map((line) => visibleWidth(line)));
		expect(widths.size).toBe(1);

		const plain = stripAnsi(report);
		expect(plain).toContain("Provider Usage & Quotas");
		expect(plain).toContain("88.0% left");
		expect(plain).toContain("0.0% left");
		expect(plain).toContain("$5.31 USD");
		expect(plain).toContain("2/2 accounts · auto-rotate");
		expect(plain).toContain("Account 1 one@example.com  ACTIVE");
		expect(plain).toContain("Account 2 two@example.com  STANDBY");
		expect(plain).toContain("Weekly");
		expect(plain).toContain("5-Hour");

		expect(plain).toContain("Token History & Models (all time)");
		expect(plain).toContain("This session");
		expect(plain).toContain("All time");
		expect(plain).toContain("deepseek/deepseek-v4-pro");
		expect(plain).toContain("$0.42");

		// Wide terminal renders side-by-side 2-column layout spanning full width.
		const wideReport = await formatUnifiedUsageReport(runtime, {
			sessionsDir: tempDir,
			cachePath: join(tempDir, "cache.json"),
			currentSessionFile: sessionFile,
			nowMs: Date.parse("2026-11-30T10:00:00Z"),
			width: 180,
		});
		const wideLines = wideReport.split("\n");
		expect(stripAnsi(wideLines[0]!)).toContain("Provider Usage & Quotas");
		expect(stripAnsi(wideLines[0]!)).toContain("Token History & Models (all time)");
		expect(new Set(wideLines.map((line) => visibleWidth(line)))).toEqual(new Set([179]));
	});
});
