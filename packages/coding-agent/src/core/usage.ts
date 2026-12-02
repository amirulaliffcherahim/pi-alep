import {
	fetchAccountUsage,
	parseApiKey,
	redactSecrets,
	refreshSingleAntigravityAccount,
	runWithDiagnostics,
} from "@earendil-works/pi-ai/providers/agy";
import { VIBE_BASE_URL, VIBE_USER_AGENT } from "@earendil-works/pi-ai/providers/vibe";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "./keybindings.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import {
	collectUsageHistory,
	type ModelUsageRow,
	parseUsageHistoryWindow,
	type TokenTotals,
	type UsageHistorySummary,
	type UsageHistoryWindow,
} from "./usage-history.ts";

interface VibeUsageResult {
	authenticated: boolean;
	plan?: string;
	paygEnabled?: boolean;
	budgetUsedPct?: number;
	budgetTotal?: number;
	budgetResetAt?: string;
	apiBudgetUsedPct?: number;
	apiBudgetTotal?: number;
	apiBudgetResetAt?: string;
	error?: string;
}

interface DeepSeekBalanceInfo {
	currency: string;
	total: string;
	granted: string;
	toppedUp: string;
}

interface DeepSeekUsageResult {
	authenticated: boolean;
	available?: boolean;
	balances?: DeepSeekBalanceInfo[];
	error?: string;
}

async function fetchVibeUsage(runtime: ModelRuntime): Promise<VibeUsageResult> {
	const resolved = await runtime.getAuth("vibe");
	const token = resolved?.auth.apiKey;
	if (!token) return { authenticated: false, error: "not logged in (run /login vibe)" };

	const headers: Record<string, string> = {
		Authorization: `Bearer ${token}`,
		"User-Agent": VIBE_USER_AGENT,
		Accept: "application/json",
		...(resolved?.auth.headers ?? {}),
	};

	const out: VibeUsageResult = { authenticated: true };
	try {
		const subResp = await fetch(`${VIBE_BASE_URL}/v1/billing/subscription`, { headers });
		if (subResp.ok) {
			const data = (await subResp.json()) as { plan_name?: string; vibe_payg_enabled?: boolean };
			if (typeof data.plan_name === "string" && data.plan_name) out.plan = data.plan_name;
			if (typeof data.vibe_payg_enabled === "boolean") out.paygEnabled = data.vibe_payg_enabled;
		}
	} catch {
		// best-effort
	}

	try {
		const budgetResp = await fetch(`${VIBE_BASE_URL}/v1/billing/budget`, { headers });
		if (budgetResp.ok) {
			const data = (await budgetResp.json()) as {
				vibe_budget?: {
					usage_percentage?: number;
					initial_budget?: number;
					reset_at?: string;
					payg_enabled?: boolean;
				};
				api_budget?: {
					usage_percentage?: number;
					initial_budget?: number;
					reset_at?: string;
				};
			};
			if (data.vibe_budget) {
				out.budgetUsedPct = data.vibe_budget.usage_percentage;
				out.budgetTotal = data.vibe_budget.initial_budget;
				out.budgetResetAt = data.vibe_budget.reset_at;
				if (typeof data.vibe_budget.payg_enabled === "boolean") {
					out.paygEnabled = data.vibe_budget.payg_enabled;
				}
			}
			if (data.api_budget) {
				out.apiBudgetUsedPct = data.api_budget.usage_percentage;
				out.apiBudgetTotal = data.api_budget.initial_budget;
				out.apiBudgetResetAt = data.api_budget.reset_at;
			}
		} else {
			out.error = `budget HTTP ${budgetResp.status}`;
		}
	} catch (err) {
		out.error = err instanceof Error ? err.message : String(err);
	}

	return out;
}

async function fetchDeepSeekUsage(runtime: ModelRuntime): Promise<DeepSeekUsageResult> {
	const resolved = await runtime.getAuth("deepseek");
	const token = resolved?.auth.apiKey;
	if (!token) return { authenticated: false, error: "not logged in (run /login deepseek)" };

	try {
		const resp = await fetch("https://api.deepseek.com/user/balance", {
			headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
		});
		if (!resp.ok) {
			return { authenticated: true, error: `HTTP ${resp.status}` };
		}
		const data = (await resp.json()) as {
			is_available?: boolean;
			balance_infos?: Array<{
				currency?: string;
				total_balance?: string;
				granted_balance?: string;
				topped_up_balance?: string;
			}>;
		};
		const balances: DeepSeekBalanceInfo[] = (data.balance_infos ?? []).map((b) => ({
			currency: b.currency || "USD",
			total: b.total_balance ?? "0",
			granted: b.granted_balance ?? "0",
			toppedUp: b.topped_up_balance ?? "0",
		}));
		return { authenticated: true, available: Boolean(data.is_available), balances };
	} catch (err) {
		return { authenticated: true, error: err instanceof Error ? err.message : String(err) };
	}
}

type AgyAccountUsageData = Awaited<ReturnType<typeof fetchAccountUsage>>;

interface AgyAccountEntry {
	index: number;
	email?: string;
	active: boolean;
	usage?: AgyAccountUsageData;
	error?: string;
}

interface AgyUsageResult {
	authenticated: boolean;
	accounts: AgyAccountEntry[];
	error?: string;
}

// Gruvbox / Warm Earth palette matching footer.ts.
const USAGE_PALETTE = {
	border: [168, 153, 132],
	title: [235, 219, 178],
	good: [184, 187, 38],
	warn: [250, 189, 47],
	crit: [251, 73, 52],
	accent: [131, 165, 152],
	orange: [254, 128, 25],
	muted: [146, 131, 116],
	text: [235, 219, 178],
} as const;

const DEFAULT_BOX_WIDTH = 78;
const SIDE_BY_SIDE_MIN_WIDTH = 142;
const BAR_WIDTH = 20;

function rgb(color: readonly [number, number, number], text: string): string {
	return `\x1b[38;2;${color[0]};${color[1]};${color[2]}m${text}\x1b[39m`;
}

function boldRgb(color: readonly [number, number, number], text: string): string {
	return `\x1b[1;38;2;${color[0]};${color[1]};${color[2]}m${text}\x1b[0m`;
}

function healthColor(remainingFraction: number | undefined): readonly [number, number, number] {
	if (remainingFraction === undefined) return USAGE_PALETTE.muted;
	if (remainingFraction >= 0.6) return USAGE_PALETTE.good;
	if (remainingFraction >= 0.25) return USAGE_PALETTE.warn;
	return USAGE_PALETTE.crit;
}

function renderBar(remainingFraction: number | undefined, width = BAR_WIDTH): string {
	if (remainingFraction === undefined) {
		return rgb(USAGE_PALETTE.muted, "░".repeat(width));
	}
	const clamped = Math.max(0, Math.min(1, remainingFraction));
	const filled = Math.round(clamped * width);
	const empty = width - filled;
	return `${rgb(healthColor(clamped), "█".repeat(filled))}${rgb(USAGE_PALETTE.muted, "░".repeat(empty))}`;
}

export function formatRelativeReset(resetAt?: string, nowMs = Date.now()): string {
	if (!resetAt) return "n/a";
	const ts = Date.parse(resetAt);
	if (!Number.isFinite(ts)) return resetAt;
	const delta = ts - nowMs;
	if (delta <= 0) return "now";
	const totalMin = Math.round(delta / 60_000);
	const days = Math.floor(totalMin / (60 * 24));
	const hours = Math.floor((totalMin % (60 * 24)) / 60);
	const mins = totalMin % 60;
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${mins}m`;
	return `${mins}m`;
}

function shortenGroupLabel(name: string): string {
	return name.replace(/\bClaude and GPT models\b/i, "Claude & GPT");
}

function shortenBucketLabel(name: string): string {
	if (/^weekly\b/i.test(name)) return "Weekly";
	if (/^five\s+hour\b/i.test(name)) return "5-Hour";
	return name;
}

function formatMetricRow(
	label: string,
	remainingFraction: number | undefined,
	resetAt?: string,
	indent = "  ",
	barWidth = BAR_WIDTH,
): string {
	const labelCol = rgb(USAGE_PALETTE.text, label.padEnd(13));
	const bar = renderBar(remainingFraction, barWidth);
	const pct =
		remainingFraction === undefined
			? rgb(USAGE_PALETTE.muted, "    ?% left")
			: rgb(healthColor(remainingFraction), `${(remainingFraction * 100).toFixed(1).padStart(5)}% left`);
	const reset = rgb(USAGE_PALETTE.muted, `resets ${formatRelativeReset(resetAt)}`);
	return `${indent}${labelCol} ${bar}  ${pct}   ${reset}`;
}

function renderBoxLines(title: string, bodyLines: string[], width = DEFAULT_BOX_WIDTH): string[] {
	const boxWidth = Math.max(36, width);
	const innerWidth = boxWidth - 4;
	const border = (s: string) => rgb(USAGE_PALETTE.border, s);
	const titleSegment = ` ${boldRgb(USAGE_PALETTE.title, title)} `;
	const fillLen = Math.max(0, boxWidth - 3 - visibleWidth(titleSegment));
	const top = `${border("╭─")}${titleSegment}${border(`${"─".repeat(fillLen)}╮`)}`;
	const bottom = border(`╰${"─".repeat(boxWidth - 2)}╯`);

	const lines = [top];
	for (const line of bodyLines) {
		const clipped = visibleWidth(line) > innerWidth ? truncateToWidth(line, innerWidth, "…") : line;
		const pad = Math.max(0, innerWidth - visibleWidth(clipped));
		lines.push(`${border("│")} ${clipped}${" ".repeat(pad)} ${border("│")}`);
	}
	lines.push(bottom);
	return lines;
}

function zipCardsSideBySide(
	leftLines: string[],
	rightLines: string[],
	leftW: number,
	rightW: number,
	gap = 2,
): string[] {
	const border = (s: string) => rgb(USAGE_PALETTE.border, s);
	const blankLeft = `${border("│")}${" ".repeat(Math.max(0, leftW - 2))}${border("│")}`;
	const blankRight = `${border("│")}${" ".repeat(Math.max(0, rightW - 2))}${border("│")}`;

	const l = [...leftLines];
	const r = [...rightLines];
	const targetHeight = Math.max(l.length, r.length);
	while (l.length < targetHeight) l.splice(l.length - 1, 0, blankLeft);
	while (r.length < targetHeight) r.splice(r.length - 1, 0, blankRight);

	const spacer = " ".repeat(gap);
	const out: string[] = [];
	for (let i = 0; i < targetHeight; i++) {
		out.push(`${l[i]}${spacer}${r[i]}`);
	}
	return out;
}

function formatProviderHeader(dotColor: readonly [number, number, number], name: string, meta?: string): string {
	const dot = rgb(dotColor, "●");
	const left = `${dot} ${boldRgb(USAGE_PALETTE.text, name)}`;
	if (!meta) return left;
	return `${left}  ${rgb(USAGE_PALETTE.muted, "·")}  ${meta}`;
}

async function fetchAgyUsage(runtime: ModelRuntime): Promise<AgyUsageResult> {
	const agyResolved = await runtime.getAuth("agy");
	const agyApiKey = agyResolved?.auth.apiKey;
	if (!agyApiKey) return { authenticated: false, accounts: [] };

	try {
		const parsed = parseApiKey(agyApiKey);
		const rawAccounts =
			parsed.accounts && parsed.accounts.length > 0
				? parsed.accounts
				: [{ refresh: "", access: parsed.token, expires: Date.now() + 60_000, projectId: parsed.projectId }];
		const activeIdx = parsed.activeIndex ?? 0;

		const accounts = await Promise.all(
			rawAccounts.map(async (initialAcc, idx): Promise<AgyAccountEntry> => {
				let acc = initialAcc;
				if (acc.refresh && acc.expires <= Date.now() + 60_000) {
					try {
						acc = await refreshSingleAntigravityAccount(acc);
					} catch {
						// keep existing token
					}
				}
				const payload = JSON.stringify({
					token: acc.access,
					projectId: acc.projectId || parsed.projectId,
				});
				try {
					const usage = await runWithDiagnostics(() => fetchAccountUsage(payload));
					return { index: idx, email: acc.email, active: idx === activeIdx, usage };
				} catch (err) {
					return {
						index: idx,
						email: acc.email,
						active: idx === activeIdx,
						error: redactSecrets(err instanceof Error ? err.message : String(err)),
					};
				}
			}),
		);

		return { authenticated: true, accounts };
	} catch (err) {
		return {
			authenticated: true,
			accounts: [],
			error: redactSecrets(err instanceof Error ? err.message : String(err)),
		};
	}
}

function renderAgySection(agy: AgyUsageResult, barWidth = BAR_WIDTH): string[] {
	const lines: string[] = [];
	if (!agy.authenticated) {
		lines.push(
			formatProviderHeader(
				USAGE_PALETTE.muted,
				"agy (Google Antigravity)",
				rgb(USAGE_PALETTE.muted, "not logged in"),
			),
		);
		lines.push(
			`  ${rgb(USAGE_PALETTE.muted, "Run /login agy to connect (supports up to 2 accounts with auto-rotation)")}`,
		);
		return lines;
	}

	const count = agy.accounts.length;
	const hasErrors = Boolean(agy.error) || agy.accounts.some((a) => Boolean(a.error));
	const minRem = agy.accounts
		.flatMap((a) => a.usage?.groups ?? [])
		.flatMap((g) => g.buckets)
		.reduce<number | undefined>(
			(min, b) => (min === undefined || b.remainingFraction < min ? b.remainingFraction : min),
			undefined,
		);
	const dotColor = hasErrors ? USAGE_PALETTE.crit : healthColor(minRem ?? 1);
	const accountHint =
		count >= 2
			? rgb(USAGE_PALETTE.good, `${count}/2 accounts · auto-rotate`)
			: `${rgb(USAGE_PALETTE.accent, `${count}/2 account`)} ${rgb(USAGE_PALETTE.muted, "(/login agy to add 2nd)")}`;
	lines.push(formatProviderHeader(dotColor, "agy (Google Antigravity)", accountHint));

	if (agy.error) {
		lines.push(`  ${rgb(USAGE_PALETTE.crit, `Error: ${agy.error}`)}`);
		return lines;
	}

	for (const acc of agy.accounts) {
		const badge = acc.active ? boldRgb(USAGE_PALETTE.good, "ACTIVE") : rgb(USAGE_PALETTE.muted, "STANDBY");
		const emailPart = acc.email ? ` ${rgb(USAGE_PALETTE.text, acc.email)}` : "";
		const planPart = acc.usage?.planLabel ? `  ${rgb(USAGE_PALETTE.accent, acc.usage.planLabel)}` : "";
		lines.push(`  ${boldRgb(USAGE_PALETTE.title, `Account ${acc.index + 1}`)}${emailPart}  ${badge}${planPart}`);

		if (acc.error) {
			lines.push(`    ${rgb(USAGE_PALETTE.crit, `Error: ${acc.error}`)}`);
			continue;
		}
		const usage = acc.usage;
		if (!usage || usage.groups.length === 0) {
			const note = usage?.quotaSummaryError
				? `Quota summary unavailable: ${usage.quotaSummaryError.slice(0, 80)}`
				: "No quota groups returned.";
			lines.push(`    ${rgb(USAGE_PALETTE.muted, note)}`);
			continue;
		}
		for (const group of usage.groups) {
			lines.push(`    ${rgb(USAGE_PALETTE.accent, shortenGroupLabel(group.displayName))}`);
			for (const bucket of group.buckets) {
				lines.push(
					formatMetricRow(
						shortenBucketLabel(bucket.displayName),
						bucket.remainingFraction,
						bucket.resetTime,
						"      ",
						barWidth,
					),
				);
			}
		}
	}

	return lines;
}

const MAX_HISTORY_MODELS = 10;

function formatCompactTokens(n: number): string {
	if (n < 1_000) return String(Math.round(n));
	if (n < 10_000) return `${(n / 1_000).toFixed(2)}k`;
	if (n < 1_000_000) return `${(n / 1_000).toFixed(1)}k`;
	if (n < 10_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n < 10_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
	return `${(n / 1_000_000_000).toFixed(1)}B`;
}

function formatCompactCount(n: number): string {
	if (n < 1_000) return String(Math.round(n));
	return `${(n / 1_000).toFixed(1)}k`;
}

function formatUsd(cost: number): string {
	if (cost <= 0) return "$0.00";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

function formatWindowTitle(window: UsageHistoryWindow): string {
	if (window === "today") return "today";
	if (window === "7d") return "last 7d";
	if (window === "30d") return "last 30d";
	return "all time";
}

function formatPeriodRow(label: string, totals: TokenTotals, highlight = false): string {
	const name = highlight ? boldRgb(USAGE_PALETTE.title, label.padEnd(12)) : rgb(USAGE_PALETTE.text, label.padEnd(12));
	const sess = rgb(USAGE_PALETTE.muted, formatCompactCount(totals.sessions).padStart(6));
	const turns = rgb(USAGE_PALETTE.muted, formatCompactCount(totals.turns).padStart(7));
	const inp = rgb(USAGE_PALETTE.good, formatCompactTokens(totals.input).padStart(9));
	const out = rgb(USAGE_PALETTE.accent, formatCompactTokens(totals.output).padStart(9));
	const cache = rgb(USAGE_PALETTE.warn, formatCompactTokens(totals.cacheRead + totals.cacheWrite).padStart(9));
	const total = rgb(USAGE_PALETTE.text, formatCompactTokens(totals.total).padStart(10));
	const cost = rgb(USAGE_PALETTE.orange, formatUsd(totals.cost).padStart(10));
	return `  ${name}${sess}${turns}${inp}${out}${cache}${total}${cost}`;
}

function formatModelRow(row: ModelUsageRow, modelColWidth: number): string {
	const full = `${row.provider}/${row.model}`;
	const clipped = full.length > modelColWidth ? `${full.slice(0, Math.max(1, modelColWidth - 1))}…` : full;
	const name = rgb(USAGE_PALETTE.text, clipped.padEnd(modelColWidth));
	const turns = rgb(USAGE_PALETTE.muted, formatCompactCount(row.turns).padStart(6));
	const inp = rgb(USAGE_PALETTE.good, formatCompactTokens(row.input).padStart(8));
	const out = rgb(USAGE_PALETTE.accent, formatCompactTokens(row.output).padStart(8));
	const cache = rgb(USAGE_PALETTE.warn, formatCompactTokens(row.cacheRead + row.cacheWrite).padStart(9));
	const cost = rgb(USAGE_PALETTE.orange, formatUsd(row.cost).padStart(10));
	return `  ${name}${turns}${inp}${out}${cache}${cost}`;
}

function renderUsageHistoryCardLines(history: UsageHistorySummary, width = DEFAULT_BOX_WIDTH): string[] {
	const body: string[] = [];
	const innerWidth = Math.max(40, width - 4);
	// Reserve 43 chars for indent (2) + Turns(6) + In(8) + Out(8) + Cache(9) + Cost(10).
	const modelColWidth = Math.max(20, Math.min(48, innerWidth - 43));

	if (history.allTime.turns === 0) {
		body.push(rgb(USAGE_PALETTE.muted, "  No recorded session token history yet."));
		return renderBoxLines(`Token History & Models (${formatWindowTitle(history.window)})`, body, width);
	}

	const periodHeader = [
		"  ",
		"Period".padEnd(12),
		"Sess".padStart(6),
		"Turns".padStart(7),
		"In".padStart(9),
		"Out".padStart(9),
		"Cache".padStart(9),
		"Total".padStart(10),
		"Cost".padStart(10),
	].join("");
	body.push(rgb(USAGE_PALETTE.muted, periodHeader));

	if (history.currentSession && history.currentSession.turns > 0) {
		body.push(formatPeriodRow("This session", history.currentSession, true));
	}
	body.push(formatPeriodRow("Today", history.today));
	body.push(formatPeriodRow("Last 7d", history.last7d));
	body.push(formatPeriodRow("Last 30d", history.last30d));
	body.push(formatPeriodRow("All time", history.allTime, true));

	body.push("");

	const shown = history.models.slice(0, MAX_HISTORY_MODELS);
	const modelCountNote =
		history.totalModels > shown.length
			? `top ${shown.length} of ${history.totalModels}`
			: `${history.totalModels} model${history.totalModels === 1 ? "" : "s"}`;
	body.push(
		`  ${boldRgb(USAGE_PALETTE.title, "Models")} ${rgb(USAGE_PALETTE.muted, `(${formatWindowTitle(history.window)} · ${modelCountNote})`)}`,
	);

	if (shown.length === 0) {
		body.push(`  ${rgb(USAGE_PALETTE.muted, `No model usage in ${formatWindowTitle(history.window)}.`)}`);
	} else {
		const modelHeader = [
			"  ",
			"Model".padEnd(modelColWidth),
			"Turns".padStart(6),
			"In".padStart(8),
			"Out".padStart(8),
			"Cache".padStart(9),
			"Cost".padStart(10),
		].join("");
		body.push(rgb(USAGE_PALETTE.muted, modelHeader));
		for (const row of shown) {
			body.push(formatModelRow(row, modelColWidth));
		}
		if (history.totalModels > shown.length) {
			body.push(`  ${rgb(USAGE_PALETTE.muted, `+${history.totalModels - shown.length} more models`)}`);
		}
	}

	body.push("");
	body.push(`  ${rgb(USAGE_PALETTE.muted, "Filter models: /usage [today|7d|30d|all]")}`);

	return renderBoxLines(`Token History & Models (${formatWindowTitle(history.window)})`, body, width);
}

export function renderUsageHistoryCard(history: UsageHistorySummary, width = DEFAULT_BOX_WIDTH): string {
	return renderUsageHistoryCardLines(history, width).join("\n");
}

function renderQuotaCardLines(
	vibe: VibeUsageResult,
	ds: DeepSeekUsageResult,
	agy: AgyUsageResult,
	width: number,
): string[] {
	const barWidth = Math.max(12, Math.min(26, width - 50));
	const body: string[] = [];

	// 1. Vibe
	if (!vibe.authenticated) {
		body.push(
			formatProviderHeader(USAGE_PALETTE.muted, "vibe (Mistral Vibe)", rgb(USAGE_PALETTE.muted, "not logged in")),
		);
		body.push(`  ${rgb(USAGE_PALETTE.muted, "Run /login vibe to connect")}`);
	} else {
		const vibeRem =
			vibe.budgetUsedPct !== undefined ? Math.max(0, Math.min(1, 1 - vibe.budgetUsedPct / 100)) : undefined;
		const apiRem =
			vibe.apiBudgetUsedPct !== undefined ? Math.max(0, Math.min(1, 1 - vibe.apiBudgetUsedPct / 100)) : undefined;
		const vibeDot = vibe.error ? USAGE_PALETTE.crit : healthColor(vibeRem ?? apiRem ?? 1);
		const planMeta = vibe.plan
			? rgb(USAGE_PALETTE.accent, `${vibe.plan}${vibe.paygEnabled ? " · PAYG" : ""}`)
			: undefined;
		body.push(formatProviderHeader(vibeDot, "vibe (Mistral Vibe)", planMeta));
		if (vibeRem !== undefined) {
			body.push(formatMetricRow("Vibe budget", vibeRem, vibe.budgetResetAt, "  ", barWidth));
		}
		if (apiRem !== undefined) {
			body.push(formatMetricRow("API budget", apiRem, vibe.apiBudgetResetAt, "  ", barWidth));
		}
		if (vibe.error) {
			body.push(`  ${rgb(USAGE_PALETTE.warn, `Note: ${vibe.error}`)}`);
		}
	}

	body.push("");

	// 2. DeepSeek
	if (!ds.authenticated) {
		body.push(formatProviderHeader(USAGE_PALETTE.muted, "deepseek", rgb(USAGE_PALETTE.muted, "not logged in")));
		body.push(`  ${rgb(USAGE_PALETTE.muted, "Run /login deepseek to connect")}`);
	} else if (ds.error) {
		body.push(formatProviderHeader(USAGE_PALETTE.crit, "deepseek", rgb(USAGE_PALETTE.crit, `error: ${ds.error}`)));
	} else {
		const dsDot = ds.available ? USAGE_PALETTE.good : USAGE_PALETTE.crit;
		const dsMeta = ds.available ? rgb(USAGE_PALETTE.good, "available") : rgb(USAGE_PALETTE.crit, "unavailable");
		body.push(formatProviderHeader(dsDot, "deepseek", dsMeta));
		for (const b of ds.balances ?? []) {
			const symbol = b.currency === "USD" ? "$" : b.currency === "CNY" ? "¥" : "";
			const totalStr = boldRgb(USAGE_PALETTE.orange, `${symbol}${b.total} ${b.currency}`);
			const detail = rgb(USAGE_PALETTE.muted, `(granted ${symbol}${b.granted} · topped up ${symbol}${b.toppedUp})`);
			body.push(`  ${rgb(USAGE_PALETTE.text, "Balance".padEnd(13))} ${totalStr}  ${detail}`);
		}
	}

	body.push("");

	// 3. Antigravity
	body.push(...renderAgySection(agy, barWidth));

	return renderBoxLines("Provider Usage & Quotas", body, width);
}

export interface UnifiedUsageReportData {
	vibe: VibeUsageResult;
	deepseek: DeepSeekUsageResult;
	agy: AgyUsageResult;
	history: UsageHistorySummary;
}

export interface UnifiedUsageReportOptions {
	args?: string;
	currentSessionFile?: string;
	sessionsDir?: string;
	cachePath?: string;
	nowMs?: number;
	width?: number;
}

export async function fetchUnifiedUsageData(
	runtime: ModelRuntime,
	options?: UnifiedUsageReportOptions,
): Promise<UnifiedUsageReportData> {
	const window = parseUsageHistoryWindow(options?.args);
	const [vibe, deepseek, agy, history] = await Promise.all([
		fetchVibeUsage(runtime),
		fetchDeepSeekUsage(runtime),
		fetchAgyUsage(runtime),
		collectUsageHistory({
			sessionsDir: options?.sessionsDir,
			cachePath: options?.cachePath,
			currentSessionFile: options?.currentSessionFile,
			window,
			nowMs: options?.nowMs,
		}),
	]);
	return { vibe, deepseek, agy, history };
}

export function renderUnifiedUsageLines(data: UnifiedUsageReportData, width: number): string[] {
	const avail = Math.max(44, width - 2);
	if (avail >= SIDE_BY_SIDE_MIN_WIDTH) {
		const gap = 2;
		const leftW = Math.max(64, Math.min(92, Math.floor((avail - gap) * 0.45)));
		const rightW = avail - gap - leftW;
		const left = renderQuotaCardLines(data.vibe, data.deepseek, data.agy, leftW);
		const right = renderUsageHistoryCardLines(data.history, rightW);
		return zipCardsSideBySide(left, right, leftW, rightW, gap).map((line) => ` ${line}`);
	}

	const left = renderQuotaCardLines(data.vibe, data.deepseek, data.agy, avail);
	const right = renderUsageHistoryCardLines(data.history, avail);
	return [...left.map((line) => ` ${line}`), "", ...right.map((line) => ` ${line}`)];
}

export function createUnifiedUsageComponent(data: UnifiedUsageReportData): Component {
	let cachedWidth = -1;
	let cachedLines: string[] = [];
	return {
		render(width: number): string[] {
			if (width !== cachedWidth) {
				cachedWidth = width;
				cachedLines = renderUnifiedUsageLines(data, width);
			}
			return cachedLines;
		},
		invalidate(): void {
			cachedWidth = -1;
			cachedLines = [];
		},
	};
}

const USAGE_TABS = ["Overview", "Providers", "Models"] as const;
const USAGE_FILTERS = ["", "today", "7d", "30d"] as const;

export interface UsageOverlayActions {
	/** Re-fetch the report for a new `/usage` argument string. */
	refetch(args: string): Promise<UnifiedUsageReportData>;
	close(): void;
	requestRender(): void;
	keybindings: KeybindingsManager;
}

function activeFilterFor(args: string): (typeof USAGE_FILTERS)[number] {
	const window = parseUsageHistoryWindow(args);
	return window === "all" ? "" : window;
}

function renderUsageTabBar(activeTab: number, args: string, busy: boolean, note?: string): string {
	const tabs = USAGE_TABS.map((label, index) => {
		const tag = ` ${index + 1} ${label} `;
		return index === activeTab ? `\x1b[1;4;38;2;131;165;152m${tag}\x1b[0m` : rgb(USAGE_PALETTE.muted, tag);
	}).join(rgb(USAGE_PALETTE.border, "│"));
	const filterText = args ? args : "all";
	const state = busy
		? rgb(USAGE_PALETTE.warn, "updating...")
		: note
			? rgb(USAGE_PALETTE.crit, note)
			: rgb(USAGE_PALETTE.muted, "live");
	return `${tabs}   ${rgb(USAGE_PALETTE.muted, `filter: ${filterText}`)}   ${state}`;
}

function renderUsageHints(position: string): string {
	const hints = "↑/↓ scroll · PgUp/PgDn page · ←/→ tab · f filter · r refresh · q close";
	return `${rgb(USAGE_PALETTE.muted, hints)}${position ? `  ${rgb(USAGE_PALETTE.border, position)}` : ""}`;
}

/**
 * Interactive `/usage` panel: tab switching, scrolling, live filter cycling and
 * refresh. Rendered as a focused overlay so keys actually reach it.
 */
export function createInteractiveUsageComponent(
	data: UnifiedUsageReportData,
	args: string,
	actions: UsageOverlayActions,
): Component {
	let current = data;
	let currentArgs = args;
	let tab = 0;
	let scroll = 0;
	let busy = false;
	let note: string | undefined;
	let version = 0;
	let cacheKey = "";
	let cacheLines: string[] = [];

	// The overlay clips to maxHeight; stdout rows is the only height signal a
	// component gets, so reserve rows for the tab bar, hints and overlay margin.
	const viewportRows = (): number => Math.max(8, (process.stdout.rows ?? 40) - 8);

	const refresh = (nextArgs: string): void => {
		if (busy) return;
		busy = true;
		note = undefined;
		actions.requestRender();
		void actions
			.refetch(nextArgs)
			.then((next) => {
				current = next;
				currentArgs = nextArgs;
				scroll = 0;
				version += 1;
			})
			.catch((error: unknown) => {
				note = error instanceof Error ? error.message : String(error);
			})
			.finally(() => {
				busy = false;
				actions.requestRender();
			});
	};

	const bodyFor = (width: number): string[] => {
		if (tab === 1) return renderQuotaCardLines(current.vibe, current.deepseek, current.agy, width);
		if (tab === 2) return renderUsageHistoryCardLines(current.history, width);
		return renderUnifiedUsageLines(current, width);
	};

	const setTab = (next: number): void => {
		tab = next;
		scroll = 0;
		actions.requestRender();
	};

	return {
		invalidate(): void {
			cacheKey = "";
			cacheLines = [];
		},
		render(width: number): string[] {
			const key = `${width}|${tab}|${scroll}|${currentArgs}|${version}|${busy}|${note ?? ""}`;
			if (key === cacheKey) return cacheLines;

			const rows = viewportRows();
			const body = bodyFor(Math.max(48, width));
			const maxScroll = Math.max(0, body.length - rows);
			scroll = Math.max(0, Math.min(scroll, maxScroll));
			const visible = body.slice(scroll, scroll + rows);
			const position =
				body.length > rows ? `${scroll + 1}-${Math.min(body.length, scroll + rows)}/${body.length}` : "";
			cacheLines = [renderUsageTabBar(tab, currentArgs, busy, note), ...visible, renderUsageHints(position)];
			cacheKey = key;
			return cacheLines;
		},
		handleInput(input: string): void {
			const kb = actions.keybindings;
			if (kb.matches(input, "app.usage.close") || kb.matches(input, "app.interrupt")) {
				actions.close();
				return;
			}
			if (kb.matches(input, "app.usage.nextTab")) {
				setTab((tab + 1) % USAGE_TABS.length);
				return;
			}
			if (kb.matches(input, "app.usage.prevTab")) {
				setTab((tab + USAGE_TABS.length - 1) % USAGE_TABS.length);
				return;
			}
			if (kb.matches(input, "app.usage.tabOverview")) {
				setTab(0);
				return;
			}
			if (kb.matches(input, "app.usage.tabProviders")) {
				setTab(1);
				return;
			}
			if (kb.matches(input, "app.usage.tabModels")) {
				setTab(2);
				return;
			}
			if (kb.matches(input, "app.usage.filter")) {
				const index = USAGE_FILTERS.indexOf(activeFilterFor(currentArgs));
				refresh(USAGE_FILTERS[(index + 1) % USAGE_FILTERS.length]);
				return;
			}
			if (kb.matches(input, "app.usage.refresh")) {
				refresh(currentArgs);
				return;
			}

			const page = Math.max(4, viewportRows() - 2);
			if (kb.matches(input, "app.usage.up")) scroll -= 1;
			else if (kb.matches(input, "app.usage.down")) scroll += 1;
			else if (kb.matches(input, "app.usage.pageUp")) scroll -= page;
			else if (kb.matches(input, "app.usage.pageDown")) scroll += page;
			else if (kb.matches(input, "app.usage.top")) scroll = 0;
			else if (kb.matches(input, "app.usage.bottom")) scroll = Number.MAX_SAFE_INTEGER;
			else return;
			actions.requestRender();
		},
	};
}

export async function formatUnifiedUsageReport(
	runtime: ModelRuntime,
	options?: UnifiedUsageReportOptions,
): Promise<string> {
	const data = await fetchUnifiedUsageData(runtime, options);
	const width = options?.width ?? DEFAULT_BOX_WIDTH + 2;
	return renderUnifiedUsageLines(data, width).join("\n");
}

export function maskTokenMiddle(token: string): string {
	const trimmed = token.trim();
	if (!trimmed) return "";
	if (trimmed.length <= 8) return "*****";
	return `${trimmed.slice(0, 4)}*****${trimmed.slice(-4)}`;
}

export function maskEmail(email: string): string {
	const trimmed = email.trim();
	const at = trimmed.indexOf("@");
	if (at <= 0) return maskTokenMiddle(trimmed);
	const local = trimmed.slice(0, at);
	const domain = trimmed.slice(at);
	if (local.length <= 4) return `${local.slice(0, 1)}***${domain}`;
	return `${local.slice(0, 3)}***${local.slice(-2)}${domain}`;
}

/**
 * Resolve a safe display label for the active provider account:
 * redacted email when available (e.g. Antigravity OAuth), otherwise a middle-masked token.
 */
export async function resolveProviderAccountLabel(
	runtime: ModelRuntime,
	providerId: string,
): Promise<string | undefined> {
	try {
		const resolved = await runtime.getAuth(providerId);
		const rawKey = resolved?.auth.apiKey;
		if (!rawKey) return undefined;

		if (providerId === "agy") {
			try {
				const parsed = parseApiKey(rawKey);
				const active = parsed.accounts?.[parsed.activeIndex ?? 0];
				if (active?.email?.trim()) return maskEmail(active.email.trim());
				if (parsed.token?.trim()) return maskTokenMiddle(parsed.token);
			} catch {
				// Fall through to generic token masking
			}
		}

		return maskTokenMiddle(rawKey);
	} catch {
		return undefined;
	}
}
