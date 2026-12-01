import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { getAgentDir, getSessionsDir } from "../config.ts";

export type UsageHistoryWindow = "today" | "7d" | "30d" | "all";

export interface DayModelBucket {
	day: string;
	provider: string;
	model: string;
	turns: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	cost: number;
}

export interface TokenTotals {
	sessions: number;
	turns: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	cost: number;
}

export interface ModelUsageRow {
	provider: string;
	model: string;
	turns: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	cost: number;
}

export interface UsageHistorySummary {
	window: UsageHistoryWindow;
	currentSession?: TokenTotals;
	today: TokenTotals;
	last7d: TokenTotals;
	last30d: TokenTotals;
	allTime: TokenTotals;
	models: ModelUsageRow[];
	totalModels: number;
}

interface CachedFileSummary {
	mtimeMs: number;
	size: number;
	buckets: DayModelBucket[];
}

interface UsageHistoryCacheFile {
	version: 1;
	files: Record<string, CachedFileSummary>;
}

const CACHE_VERSION = 1;
const SCAN_CONCURRENCY = 16;

function emptyTotals(): TokenTotals {
	return { sessions: 0, turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
}

function addBucketToTotals(target: TokenTotals, b: DayModelBucket): void {
	target.turns += b.turns;
	target.input += b.input;
	target.output += b.output;
	target.cacheRead += b.cacheRead;
	target.cacheWrite += b.cacheWrite;
	target.total += b.total;
	target.cost += b.cost;
}

function toLocalDay(ms: number): string {
	const d = new Date(ms);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

function dayCutoff(nowMs: number, daysAgo: number): string {
	const d = new Date(nowMs);
	d.setHours(0, 0, 0, 0);
	d.setDate(d.getDate() - daysAgo);
	return toLocalDay(d.getTime());
}

function finiteNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseTimestampMs(entryTs: unknown, msgTs: unknown, fallbackMs: number): number {
	if (typeof entryTs === "string") {
		const parsed = Date.parse(entryTs);
		if (Number.isFinite(parsed)) return parsed;
	}
	if (typeof msgTs === "number" && Number.isFinite(msgTs)) {
		return msgTs;
	}
	return fallbackMs;
}

async function scanSessionFile(filePath: string, fallbackMs: number): Promise<DayModelBucket[]> {
	const byKey = new Map<string, DayModelBucket>();

	const stream = createReadStream(filePath, { encoding: "utf-8" });
	const rl = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });

	try {
		for await (const line of rl) {
			// Fast pre-filter before JSON.parse to skip huge tool results and user messages.
			if (!line.includes('"role":"assistant"') && !line.includes('"role": "assistant"')) continue;

			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			if (!parsed || typeof parsed !== "object") continue;
			const entry = parsed as { type?: unknown; timestamp?: unknown; message?: unknown };
			if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;

			const msg = entry.message as {
				role?: unknown;
				provider?: unknown;
				model?: unknown;
				timestamp?: unknown;
				usage?: unknown;
			};
			if (msg.role !== "assistant" || !msg.usage || typeof msg.usage !== "object") continue;

			const usage = msg.usage as {
				input?: unknown;
				output?: unknown;
				cacheRead?: unknown;
				cacheWrite?: unknown;
				totalTokens?: unknown;
				cost?: unknown;
			};

			const input = finiteNumber(usage.input);
			const output = finiteNumber(usage.output);
			const cacheRead = finiteNumber(usage.cacheRead);
			const cacheWrite = finiteNumber(usage.cacheWrite);
			const totalRaw = finiteNumber(usage.totalTokens);
			const total = totalRaw > 0 ? totalRaw : input + output + cacheRead + cacheWrite;
			const costObj = usage.cost && typeof usage.cost === "object" ? (usage.cost as { total?: unknown }) : undefined;
			const cost = finiteNumber(costObj?.total);

			if (total === 0 && input === 0 && output === 0 && cost === 0) continue;

			const provider = typeof msg.provider === "string" && msg.provider ? msg.provider : "unknown";
			const model = typeof msg.model === "string" && msg.model ? msg.model : "unknown";
			const day = toLocalDay(parseTimestampMs(entry.timestamp, msg.timestamp, fallbackMs));
			const key = `${day}\0${provider}\0${model}`;

			let bucket = byKey.get(key);
			if (!bucket) {
				bucket = {
					day,
					provider,
					model,
					turns: 0,
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: 0,
					cost: 0,
				};
				byKey.set(key, bucket);
			}
			bucket.turns += 1;
			bucket.input += input;
			bucket.output += output;
			bucket.cacheRead += cacheRead;
			bucket.cacheWrite += cacheWrite;
			bucket.total += total;
			bucket.cost += cost;
		}
	} finally {
		rl.close();
		stream.destroy();
	}

	return [...byKey.values()];
}

async function listJsonlFiles(rootDir: string): Promise<string[]> {
	const out: string[] = [];
	const stack = [rootDir];
	while (stack.length > 0) {
		const dir = stack.pop()!;
		let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
			} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				out.push(full);
			}
		}
	}
	return out;
}

async function loadCache(cachePath: string): Promise<Record<string, CachedFileSummary>> {
	try {
		const raw = JSON.parse(await readFile(cachePath, "utf-8")) as Partial<UsageHistoryCacheFile>;
		if (raw.version === CACHE_VERSION && raw.files && typeof raw.files === "object") {
			return raw.files;
		}
	} catch {
		// Cache missing or corrupt; rebuild cleanly.
	}
	return {};
}

async function saveCache(cachePath: string, files: Record<string, CachedFileSummary>): Promise<void> {
	try {
		await mkdir(dirname(cachePath), { recursive: true });
		const payload: UsageHistoryCacheFile = { version: CACHE_VERSION, files };
		await writeFile(cachePath, JSON.stringify(payload), "utf-8");
	} catch {
		// Best-effort cache persistence.
	}
}

export function parseUsageHistoryWindow(raw?: string): UsageHistoryWindow {
	const normalized = (raw ?? "").trim().toLowerCase();
	if (normalized === "today" || normalized === "1d") return "today";
	if (normalized === "7d" || normalized === "week") return "7d";
	if (normalized === "30d" || normalized === "month") return "30d";
	return "all";
}

export async function collectUsageHistory(options?: {
	sessionsDir?: string;
	cachePath?: string;
	currentSessionFile?: string;
	window?: UsageHistoryWindow;
	nowMs?: number;
}): Promise<UsageHistorySummary> {
	const sessionsDir = options?.sessionsDir ?? getSessionsDir();
	const cachePath = options?.cachePath ?? join(getAgentDir(), ".cache", "usage-history-v1.json");
	const window = options?.window ?? "all";
	const nowMs = options?.nowMs ?? Date.now();
	const normalizedCurrent = options?.currentSessionFile ? resolve(options.currentSessionFile) : undefined;

	const [files, cached] = await Promise.all([listJsonlFiles(sessionsDir), loadCache(cachePath)]);
	const nextCache: Record<string, CachedFileSummary> = {};
	let cacheDirty = false;

	const toScan: Array<{ filePath: string; mtimeMs: number; size: number }> = [];

	await Promise.all(
		files.map(async (filePath) => {
			try {
				const st = await stat(filePath);
				const prev = cached[filePath];
				if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
					nextCache[filePath] = prev;
				} else {
					toScan.push({ filePath, mtimeMs: st.mtimeMs, size: st.size });
				}
			} catch {
				// File vanished during scan.
			}
		}),
	);

	// Bounded concurrency scan for new/modified session files.
	let cursor = 0;
	const workers = Array.from({ length: Math.min(SCAN_CONCURRENCY, toScan.length) }, async () => {
		while (cursor < toScan.length) {
			const item = toScan[cursor++]!;
			try {
				const buckets = await scanSessionFile(item.filePath, item.mtimeMs);
				nextCache[item.filePath] = { mtimeMs: item.mtimeMs, size: item.size, buckets };
				cacheDirty = true;
			} catch {
				// Skip unreadable file.
			}
		}
	});
	await Promise.all(workers);

	if (cacheDirty || Object.keys(cached).length !== Object.keys(nextCache).length) {
		await saveCache(cachePath, nextCache);
	}

	const todayStr = dayCutoff(nowMs, 0);
	const cutoff7d = dayCutoff(nowMs, 6);
	const cutoff30d = dayCutoff(nowMs, 29);

	const today = emptyTotals();
	const last7d = emptyTotals();
	const last30d = emptyTotals();
	const allTime = emptyTotals();
	let currentSession: TokenTotals | undefined;

	const modelMap = new Map<string, ModelUsageRow>();

	for (const [filePath, entry] of Object.entries(nextCache)) {
		if (entry.buckets.length === 0) continue;

		const isCurrent = normalizedCurrent !== undefined && resolve(filePath) === normalizedCurrent;
		if (isCurrent && !currentSession) {
			currentSession = emptyTotals();
			currentSession.sessions = 1;
		}

		let seenToday = false;
		let seen7d = false;
		let seen30d = false;
		allTime.sessions += 1;

		for (const bucket of entry.buckets) {
			addBucketToTotals(allTime, bucket);
			if (isCurrent && currentSession) {
				addBucketToTotals(currentSession, bucket);
			}
			if (bucket.day >= todayStr) {
				addBucketToTotals(today, bucket);
				seenToday = true;
			}
			if (bucket.day >= cutoff7d) {
				addBucketToTotals(last7d, bucket);
				seen7d = true;
			}
			if (bucket.day >= cutoff30d) {
				addBucketToTotals(last30d, bucket);
				seen30d = true;
			}

			const inWindow =
				window === "all" ||
				(window === "today" && bucket.day >= todayStr) ||
				(window === "7d" && bucket.day >= cutoff7d) ||
				(window === "30d" && bucket.day >= cutoff30d);

			if (inWindow) {
				const modelKey = `${bucket.provider}/${bucket.model}`;
				let row = modelMap.get(modelKey);
				if (!row) {
					row = {
						provider: bucket.provider,
						model: bucket.model,
						turns: 0,
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						total: 0,
						cost: 0,
					};
					modelMap.set(modelKey, row);
				}
				row.turns += bucket.turns;
				row.input += bucket.input;
				row.output += bucket.output;
				row.cacheRead += bucket.cacheRead;
				row.cacheWrite += bucket.cacheWrite;
				row.total += bucket.total;
				row.cost += bucket.cost;
			}
		}

		if (seenToday) today.sessions += 1;
		if (seen7d) last7d.sessions += 1;
		if (seen30d) last30d.sessions += 1;
	}

	const models = [...modelMap.values()].sort((a, b) => b.cost - a.cost || b.total - a.total);

	return {
		window,
		currentSession,
		today,
		last7d,
		last30d,
		allTime,
		models,
		totalModels: models.length,
	};
}
