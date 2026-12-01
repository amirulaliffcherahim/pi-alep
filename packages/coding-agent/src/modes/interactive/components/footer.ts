import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import { areExperimentalFeaturesEnabled } from "../../../core/experimental.ts";
import type { ContextUsage } from "../../../core/extensions/types.ts";
import type { ReadonlyFooterDataProvider } from "../../../core/footer-data-provider.ts";
import { addUsageToTotals, createUsageTotals, type UsageTotals } from "../../../core/usage-totals.ts";
import { theme } from "../theme/theme.ts";

const MIN_TPS_WINDOW_MS = 250;

// Gruvbox / Warm Earth palette matching user's pi-footer config.
const PALETTE = {
	branch: [184, 187, 38],
	gitStatus: [255, 204, 51],
	gitDel: [251, 73, 52],
	gitAdd: [184, 187, 38],
	gitSha: [211, 134, 155],
	gitOp: [254, 128, 25],
	gitBracket: [168, 153, 132],
	input: [142, 192, 124],
	output: [211, 134, 155],
	cache: [184, 187, 38],
	tps: [131, 165, 152],
	cost: [254, 128, 25],
	context: [235, 219, 178],
	yolo: [254, 128, 25],
	normal: [131, 165, 152],
	activity: [131, 165, 152],
} as const;

const THINKING_ANSI_256: Record<string, number> = {
	minimal: 46,
	low: 82,
	medium: 118,
	high: 220,
	xhigh: 208,
	max: 196,
};

function fgRgb(rgb: readonly [number, number, number], text: string): string {
	return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\x1b[39m`;
}

function fg256(code: number, text: string): string {
	return `\x1b[38;5;${code}m${text}\x1b[39m`;
}

/**
 * Format and color git badges as ` · <sha> · [-45k +874]` with per-part colors:
 * sha pink, `-N` red, `+N` green, operation orange, brackets muted taupe.
 */
function formatGitStatus(badges: string, sepDot: string): string {
	const inner = badges.replace(/^\[|\]$/g, "");
	const parts = inner.split(" ").filter(Boolean);
	if (parts.length === 0) return ` ${fgRgb(PALETTE.gitStatus, badges)}`;

	let sha: string | undefined;
	const bracketParts: string[] = [];
	for (const part of parts) {
		if (/^-\d+$/.test(part)) {
			const count = Number.parseInt(part.slice(1), 10);
			bracketParts.push(fgRgb(PALETTE.gitDel, `-${formatTokens(count)}`));
		} else if (/^\+\d+$/.test(part)) {
			const count = Number.parseInt(part.slice(1), 10);
			bracketParts.push(fgRgb(PALETTE.gitAdd, `+${formatTokens(count)}`));
		} else if (sha === undefined && /^[0-9a-f]{4,}$/i.test(part)) {
			sha = part;
		} else {
			bracketParts.push(fgRgb(PALETTE.gitOp, part));
		}
	}

	let out = "";
	if (sha) {
		out += `${sepDot}${fgRgb(PALETTE.gitSha, sha)}`;
	}
	if (bracketParts.length > 0) {
		out += `${sepDot}${fgRgb(PALETTE.gitBracket, "[")}${bracketParts.join(" ")}${fgRgb(PALETTE.gitBracket, "]")}`;
	}
	return out;
}

function colorThinking(level: string): string {
	const code = THINKING_ANSI_256[level];
	return code === undefined ? theme.fg("dim", level) : fg256(code, level);
}

/**
 * Build a short deterministic status string for a tool invocation (purely from tool name + args).
 */
export function describeToolActivity(toolName: string, args: unknown): string {
	const record = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : undefined;
	const str = (key: string): string | undefined => {
		const value = record?.[key];
		return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
	};
	const fileLabel = (key = "path"): string | undefined => {
		const p = str(key);
		return p ? basename(p) || p : undefined;
	};
	const clip = (text: string, max = 40): string => {
		const single = sanitizeStatusText(text);
		return single.length > max ? `${single.slice(0, max - 1)}…` : single;
	};

	switch (toolName) {
		case "read": {
			const file = fileLabel();
			return file ? `reading ${file}` : "reading file";
		}
		case "edit": {
			const file = fileLabel();
			return file ? `editing ${file}` : "editing file";
		}
		case "write": {
			const file = fileLabel();
			return file ? `writing ${file}` : "writing file";
		}
		case "bash":
		case "powershell": {
			const cmd = str("command");
			return cmd ? `running ${clip(cmd)}` : `running ${toolName}`;
		}
		case "grep": {
			const pattern = str("pattern");
			return pattern ? `searching ${clip(pattern, 30)}` : "searching files";
		}
		case "find":
		case "ls": {
			const target = fileLabel() ?? str("pattern");
			return target ? `listing ${clip(target, 30)}` : "listing files";
		}
		case "web_search":
			return "searching web";
		case "fetch_content":
			return "fetching content";
		case "ask_user_question":
			return "waiting for your answer";
		case "todo":
			return "updating todo";
		default:
			return `running ${toolName}`;
	}
}

/**
 * Sanitize text for display in a single-line status.
 * Removes newlines, tabs, carriage returns, and other control characters.
 */
function sanitizeStatusText(text: string): string {
	return text
		.replace(/[\r\n\t]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

/**
 * Format token counts for compact footer display.
 */
export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

/**
 * Format elapsed milliseconds as compact duration (e.g. `42s`, `3m 12s`, `1h 4m 5s`).
 */
export function formatDurationMs(milliseconds: number): string {
	const total = Math.floor(Math.max(0, milliseconds) / 1000);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
	if (minutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

export function formatCwdForFooter(cwd: string, home: string | undefined): string {
	if (!home) return cwd;

	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const relativeToHome = relative(resolvedHome, resolvedCwd);
	const isInsideHome =
		relativeToHome === "" ||
		(relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));

	if (!isInsideHome) return cwd;
	return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

export type FooterDataSource = ReadonlyFooterDataProvider & {
	getGitStatus?: () => string;
	getRepoName?: () => string;
};

interface SessionStats {
	session: AgentSession;
	sessionId: string;
	leafId: string | null;
	entryCount: number;
	limitsModel: unknown;
	usageTotals: UsageTotals;
	latestCacheHitRate: number | undefined;
	contextUsage: ContextUsage | undefined;
}

export type FooterMode = "yolo" | "normal";

/**
 * 3-line footer component combining pi-footer telemetry with mode & account status:
 * - Line 1: repo · branch [git badges] [• session name]        [account · ]yolo|normal
 * - Line 2: ↑ in · ↓ out · [R/W · ]↺ cache · ⚡ t/s · $ cost · ◔ ctx%   (provider) model • thinking
 * - Line 3: extension statuses                                           ◷ active runtime
 */
export class FooterComponent implements Component {
	private autoCompactEnabled = true;
	private session: AgentSession;
	private footerData: FooterDataSource;
	private onRequestRender: (() => void) | undefined;
	private sessionStats?: SessionStats;
	private modeLabel: FooterMode = "yolo";
	private accountLabel: string | undefined;
	private activityLabel: string | undefined;

	private activeMs = 0;
	private activeStartedAt: number | undefined;
	private runtimeTimer: ReturnType<typeof setInterval> | undefined;

	private assistantStartedAt: number | undefined;
	private assistantLastUpdateAt: number | undefined;
	private lastTps: number | undefined;

	constructor(session: AgentSession, footerData: FooterDataSource, onRequestRender?: () => void) {
		this.session = session;
		this.footerData = footerData;
		this.onRequestRender = onRequestRender;
	}

	setSession(session: AgentSession): void {
		this.session = session;
		this.resetRuntime();
	}

	setAutoCompactEnabled(enabled: boolean): void {
		this.autoCompactEnabled = enabled;
	}

	setModeLabel(mode: FooterMode): void {
		if (this.modeLabel === mode) return;
		this.modeLabel = mode;
		this.onRequestRender?.();
	}

	getModeLabel(): FooterMode {
		return this.modeLabel;
	}

	setAccountLabel(label: string | undefined): void {
		if (this.accountLabel === label) return;
		this.accountLabel = label;
		this.onRequestRender?.();
	}

	setActivity(label: string | undefined): void {
		const normalized = label ? sanitizeStatusText(label) : undefined;
		if (this.activityLabel === normalized) return;
		this.activityLabel = normalized;
		this.onRequestRender?.();
	}

	startActive(): void {
		if (this.activeStartedAt !== undefined) return;
		this.activeStartedAt = performance.now();
		if (this.onRequestRender && this.runtimeTimer === undefined) {
			this.runtimeTimer = setInterval(() => {
				this.onRequestRender?.();
			}, 1000);
			this.runtimeTimer.unref?.();
		}
		this.onRequestRender?.();
	}

	stopActive(): void {
		this.activityLabel = undefined;
		if (this.activeStartedAt !== undefined) {
			this.activeMs += performance.now() - this.activeStartedAt;
			this.activeStartedAt = undefined;
		}
		if (this.runtimeTimer !== undefined) {
			clearInterval(this.runtimeTimer);
			this.runtimeTimer = undefined;
		}
		this.onRequestRender?.();
	}

	resetRuntime(): void {
		this.stopActive();
		this.activeMs = 0;
		this.assistantStartedAt = undefined;
		this.assistantLastUpdateAt = undefined;
		this.lastTps = undefined;
	}

	recordMessageStart(): void {
		this.assistantStartedAt = performance.now();
		this.assistantLastUpdateAt = undefined;
	}

	recordMessageUpdate(): void {
		const now = performance.now();
		this.assistantLastUpdateAt = now;
		this.assistantStartedAt ??= now;
	}

	recordMessageEnd(outputTokens: number): void {
		const now = performance.now();
		const elapsedMs =
			this.assistantStartedAt !== undefined
				? Math.max(0, (this.assistantLastUpdateAt ?? now) - this.assistantStartedAt)
				: 0;
		const effectiveElapsedMs =
			elapsedMs >= MIN_TPS_WINDOW_MS
				? elapsedMs
				: this.assistantStartedAt !== undefined
					? Math.max(0, now - this.assistantStartedAt)
					: 0;
		this.assistantStartedAt = undefined;
		this.assistantLastUpdateAt = undefined;
		if (effectiveElapsedMs >= MIN_TPS_WINDOW_MS && outputTokens > 0) {
			this.lastTps = outputTokens / (effectiveElapsedMs / 1000);
		}
	}

	private totalActiveMs(): number {
		return this.activeMs + (this.activeStartedAt === undefined ? 0 : performance.now() - this.activeStartedAt);
	}

	invalidate(): void {
		// Git branch and status caching handled by FooterDataProvider
	}

	dispose(): void {
		this.stopActive();
	}

	private getSessionStats(): SessionStats {
		const sessionManager = this.session.sessionManager;
		const entryCount = sessionManager.getEntryCount();
		const sessionId = sessionManager.getSessionId();
		const leafId = sessionManager.getLeafId();
		const limitsModel = this.session.routedModel?.model ?? this.session.model;
		const cached = this.sessionStats;
		if (
			cached &&
			cached.session === this.session &&
			cached.sessionId === sessionId &&
			cached.leafId === leafId &&
			cached.entryCount === entryCount &&
			cached.limitsModel === limitsModel
		) {
			return cached;
		}

		const usageTotals = createUsageTotals();
		let latestCacheHitRate: number | undefined;

		for (const entry of sessionManager.getEntries()) {
			if (entry.type === "usage") {
				addUsageToTotals(usageTotals, entry.usage);
			} else if (entry.type === "message" && entry.message.role === "assistant") {
				addUsageToTotals(usageTotals, entry.message.usage);

				const latestPromptTokens =
					entry.message.usage.input + entry.message.usage.cacheRead + entry.message.usage.cacheWrite;
				latestCacheHitRate =
					latestPromptTokens > 0 ? (entry.message.usage.cacheRead / latestPromptTokens) * 100 : undefined;
			} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
				addUsageToTotals(usageTotals, entry.message.usage);
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
		}

		const contextUsage = this.session.getContextUsage();
		this.sessionStats = {
			session: this.session,
			sessionId,
			leafId,
			entryCount,
			limitsModel,
			usageTotals,
			latestCacheHitRate,
			contextUsage,
		};
		return this.sessionStats;
	}

	render(width: number): string[] {
		const state = this.session.state;
		const { usageTotals, latestCacheHitRate, contextUsage } = this.getSessionStats();
		const contextWindow = contextUsage?.contextWindow ?? state.model?.contextWindow ?? 0;
		const contextPercentValue = contextUsage?.percent ?? 0;
		const contextPercentKnown = contextUsage?.percent !== null && contextUsage?.percent !== undefined;
		const sepDot = theme.fg("dim", " · ");
		const ellipsis = theme.fg("dim", "…");

		// Line 1: repo · branch · sha · [git badges] [• session name]  (left)  [account · ]yolo|normal (right)
		const cwd = this.session.sessionManager.getCwd();
		const repoLabel = this.footerData.getRepoName?.() || basename(cwd) || cwd;
		const branch = this.footerData.getGitBranch()?.replace(/^worktree\//, "") ?? null;
		const gitBadges = this.footerData.getGitStatus?.() ?? "";
		const sessionName = this.session.sessionManager.getSessionName();

		let line1Left = " ";
		if (branch) {
			line1Left += theme.fg("muted", repoLabel) + sepDot + fgRgb(PALETTE.branch, branch);
		} else {
			line1Left += fgRgb(PALETTE.branch, repoLabel);
		}
		if (gitBadges) {
			line1Left += formatGitStatus(gitBadges, sepDot);
		}
		if (sessionName) {
			line1Left += theme.fg("dim", ` • ${sessionName}`);
		}

		const modeBadge = fgRgb(this.modeLabel === "yolo" ? PALETTE.yolo : PALETTE.normal, this.modeLabel);
		const line1Right = this.accountLabel
			? `${theme.fg("muted", this.accountLabel)}${sepDot}${modeBadge} `
			: `${modeBadge} `;
		const line1RightWidth = visibleWidth(line1Right);
		const availLine1Left = Math.max(0, width - line1RightWidth - 2);
		const clippedLine1Left = truncateToWidth(line1Left, availLine1Left, ellipsis);
		const clippedLine1LeftWidth = visibleWidth(clippedLine1Left);
		const pad1 = Math.max(0, width - clippedLine1LeftWidth - line1RightWidth);
		const line1 =
			availLine1Left > 0
				? truncateToWidth(clippedLine1Left + " ".repeat(pad1) + line1Right, width, ellipsis)
				: truncateToWidth(line1Left, width, ellipsis);

		// Line 2: usage stats (left) + model • thinking (right)
		const stats: Array<{ rendered: string; width: number }> = [];
		const pushStat = (rendered: string) => {
			stats.push({ rendered, width: visibleWidth(rendered) });
		};

		pushStat(fgRgb(PALETTE.input, `↑ ${formatTokens(usageTotals.input)}`));
		pushStat(fgRgb(PALETTE.output, `↓ ${formatTokens(usageTotals.output)}`));
		if (usageTotals.cacheRead > 0) {
			pushStat(fgRgb(PALETTE.cache, `R ${formatTokens(usageTotals.cacheRead)}`));
		}
		if (usageTotals.cacheWrite > 0) {
			pushStat(fgRgb(PALETTE.cache, `W ${formatTokens(usageTotals.cacheWrite)}`));
		}
		pushStat(
			fgRgb(PALETTE.cache, `↺ ${latestCacheHitRate === undefined ? "—" : `${latestCacheHitRate.toFixed(1)}%`}`),
		);
		pushStat(fgRgb(PALETTE.tps, `⚡ ${this.lastTps === undefined ? "—" : `${this.lastTps.toFixed(1)} t/s`}`));

		pushStat(fgRgb(PALETTE.cost, `$ ${usageTotals.cost.toFixed(3)}`));

		const autoIndicator = this.autoCompactEnabled ? " (auto)" : "";
		const ctxText =
			contextWindow === 0
				? "◔ —"
				: !contextPercentKnown
					? `◔ —/${formatTokens(contextWindow)}${autoIndicator}`
					: `◔ ${contextPercentValue.toFixed(1)}%/${formatTokens(contextWindow)}${autoIndicator}`;
		const ctxRendered =
			contextPercentValue > 90
				? theme.fg("error", ctxText)
				: contextPercentValue > 70
					? theme.fg("warning", ctxText)
					: fgRgb(PALETTE.context, ctxText);
		pushStat(ctxRendered);

		if (areExperimentalFeaturesEnabled()) {
			pushStat(theme.bold(theme.fg("warning", "xp")));
		}

		const modelId = state.model?.id || "no-model";
		const buildRightSide = (includeProvider: boolean): string => {
			const modelLabel = includeProvider && state.model ? `(${state.model.provider}) ${modelId}` : modelId;
			let right = theme.fg("text", modelLabel);
			if (state.model?.reasoning) {
				const thinkingLevel = state.thinkingLevel || "off";
				right += theme.fg("dim", " • ") + colorThinking(thinkingLevel);
			}
			const routed = this.session.routedModel;
			if (routed) {
				right += theme.fg("dim", " → ") + theme.fg("text", routed.model.id);
				if (routed.thinkingLevel) {
					right += theme.fg("dim", " • ") + colorThinking(routed.thinkingLevel);
				}
			}
			return `${right} `;
		};

		const showProvider = this.footerData.getAvailableProviderCount() > 1 && Boolean(state.model);
		let rightSide = buildRightSide(showProvider);
		let rightWidth = visibleWidth(rightSide);
		if (showProvider && rightWidth + 12 > width) {
			rightSide = buildRightSide(false);
			rightWidth = visibleWidth(rightSide);
		}

		const maxLeft = Math.max(0, width - rightWidth - 2);
		let leftStr = " ";
		let leftWidth = 1;
		let added = 0;
		for (const item of stats) {
			const sepWidth = added > 0 ? 3 : 0;
			if (leftWidth + sepWidth + item.width > maxLeft) {
				continue;
			}
			if (added > 0) {
				leftStr += sepDot;
				leftWidth += 3;
			}
			leftStr += item.rendered;
			leftWidth += item.width;
			added++;
		}

		let line2: string;
		if (leftWidth + 1 + rightWidth <= width) {
			line2 = leftStr + " ".repeat(width - leftWidth - rightWidth) + rightSide;
		} else {
			const availRight = width - leftWidth - 2;
			if (availRight > 0) {
				const clippedRight = truncateToWidth(rightSide, availRight, "");
				const pad = Math.max(0, width - leftWidth - visibleWidth(clippedRight));
				line2 = leftStr + " ".repeat(pad) + clippedRight;
			} else {
				line2 = truncateToWidth(leftStr, width, ellipsis);
			}
		}
		line2 = truncateToWidth(line2, width, ellipsis);

		// Line 3: agent activity + extension statuses (left) + active runtime timer (right)
		const extensionStatuses = this.footerData.getExtensionStatuses();
		const statusParts: string[] = [];
		const activityText = this.activityLabel
			? `${theme.fg("dim", "- ")}${fgRgb(PALETTE.activity, this.activityLabel)}`
			: theme.fg("dim", "- idle");
		statusParts.push(activityText);
		if (extensionStatuses.size > 0) {
			const sorted = Array.from(extensionStatuses.entries()).sort(([a], [b]) => a.localeCompare(b));
			for (const [, text] of sorted) {
				const cleaned = sanitizeStatusText(text);
				if (cleaned) statusParts.push(cleaned);
			}
		}
		const left3Raw = ` ${statusParts.join(sepDot)}`;
		const runtimeStr = theme.fg("muted", `◷ ${formatDurationMs(this.totalActiveMs())} `);
		const runtimeWidth = visibleWidth(runtimeStr);
		const availLeft3 = Math.max(0, width - runtimeWidth - 2);
		const clippedLeft3 = truncateToWidth(left3Raw, availLeft3, ellipsis);
		const clippedLeft3Width = visibleWidth(clippedLeft3);
		const pad3 = Math.max(0, width - clippedLeft3Width - runtimeWidth);
		const line3 = truncateToWidth(clippedLeft3 + " ".repeat(pad3) + runtimeStr, width, ellipsis);

		return [line1, line2, line3];
	}
}
