/**
 * Built-in `subagents` extension for pi-alep.
 *
 * Loads Claude-style agent definitions from `<agentDir>/subagents` and `<cwd>/.pi/subagents`,
 * offers them to the model through one `subagent` tool, and controls them with `/subagent`.
 *
 * Every subagent runs on one shared model (default `vibe/deepseek-v4-1-flash-1017`) because Vibe
 * bills per request and rate-limits per account: runs are serialized by default, paced to
 * `maxPerMinute`, and retried with backoff that honors the provider's own phrasing. A rate-limit
 * refusal is reported to the caller instead of being retried into a wall.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Type } from "typebox";
import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "../../core/extensions/types.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";

/** The one model every subagent runs on, until `/subagent model` changes it. */
const DEFAULT_MODEL = "vibe/deepseek-v4-1-flash-1017";
/** Vibe rate-limits per account, so one child at a time by default. */
const DEFAULT_CONCURRENCY = 1;
/** Requests per minute across all subagents, well under a per-account burst limit. */
const DEFAULT_MAX_PER_MINUTE = 6;
/** Bounds on what a child may hand back into the parent's context. */
const MAX_OUTPUT_CHARS = 20_000;
const MAX_ATTEMPTS = 3;
/** Backoff between attempts, capped so a long limit does not stall the turn forever. */
const BASE_BACKOFF_MS = 4_000;
const MAX_BACKOFF_MS = 60_000;

const RATE_LIMIT_PATTERN = /rate.?limit|too many requests|quota|429|resource[_ ]exhausted/i;

interface SubagentSettings {
	model: string;
	concurrency: number;
	maxPerMinute: number;
}

interface SubagentDefinition {
	name: string;
	description: string;
	body: string;
	filePath: string;
	model?: string;
}

const settingsPath = () => join(getAgentDir(), "subagents.json");

function readSettings(): SubagentSettings {
	const fallback: SubagentSettings = {
		model: DEFAULT_MODEL,
		concurrency: DEFAULT_CONCURRENCY,
		maxPerMinute: DEFAULT_MAX_PER_MINUTE,
	};
	if (!existsSync(settingsPath())) return fallback;
	try {
		const parsed = JSON.parse(readFileSync(settingsPath(), "utf-8")) as Partial<SubagentSettings>;
		return {
			model: typeof parsed.model === "string" && parsed.model.includes("/") ? parsed.model : fallback.model,
			concurrency:
				typeof parsed.concurrency === "number" && parsed.concurrency >= 1
					? Math.min(parsed.concurrency, 4)
					: fallback.concurrency,
			maxPerMinute:
				typeof parsed.maxPerMinute === "number" && parsed.maxPerMinute >= 1
					? parsed.maxPerMinute
					: fallback.maxPerMinute,
		};
	} catch {
		return fallback;
	}
}

function writeSettings(settings: SubagentSettings): void {
	mkdirSync(getAgentDir(), { recursive: true });
	writeFileSync(settingsPath(), `${JSON.stringify(settings, null, 2)}\n`, "utf-8");
}

function agentDirs(cwd: string): string[] {
	return [join(getAgentDir(), "subagents"), join(cwd, ".pi", "subagents")];
}

export function loadDefinitionsFrom(dirs: readonly string[]): SubagentDefinition[] {
	const definitions: SubagentDefinition[] = [];
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
			const filePath = join(dir, entry.name);
			let raw: string;
			try {
				raw = readFileSync(filePath, "utf-8");
			} catch {
				continue;
			}
			const { frontmatter, body } = parseFrontmatter<{ name?: unknown; description?: unknown; model?: unknown }>(
				raw,
			);
			const name =
				typeof frontmatter.name === "string" && frontmatter.name.trim()
					? frontmatter.name.trim()
					: basename(entry.name, ".md");
			const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
			definitions.push({
				name,
				description,
				body: body.trim(),
				filePath,
				...(typeof frontmatter.model === "string" ? { model: frontmatter.model } : {}),
			});
		}
	}
	return definitions.sort((a, b) => a.name.localeCompare(b.name));
}

export function loadDefinitions(cwd: string): SubagentDefinition[] {
	return loadDefinitionsFrom(agentDirs(cwd));
}

/** Whether a child's failure text is the provider refusing on rate limits rather than a real error. */
export function isRateLimitText(text: string): boolean {
	return RATE_LIMIT_PATTERN.test(text);
}

/** Serial queue with pacing and a cool-down after the provider refuses. */
class SubagentQueue {
	private active = 0;
	private queue: Array<() => void> = [];
	private recent: number[] = [];
	private cooldownUntil = 0;
	lastLimitAt?: number;

	private readonly settings: () => SubagentSettings;

	constructor(settings: () => SubagentSettings) {
		this.settings = settings;
	}

	get depth(): number {
		return this.queue.length;
	}

	get running(): number {
		return this.active;
	}

	get cooldownRemainingMs(): number {
		return Math.max(0, this.cooldownUntil - Date.now());
	}

	markLimited(): void {
		this.lastLimitAt = Date.now();
		this.cooldownUntil = Date.now() + Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2);
	}

	private pace(): void {
		const { maxPerMinute } = this.settings();
		const cutoff = Date.now() - 60_000;
		this.recent = this.recent.filter((stamp) => stamp >= cutoff);
		if (this.recent.length < maxPerMinute) return;
		this.cooldownUntil = Math.max(this.cooldownUntil, this.recent[0]! + 60_000);
	}

	async run<T>(work: () => Promise<T>): Promise<T> {
		await this.acquire();
		try {
			return await work();
		} finally {
			this.release();
		}
	}

	private acquire(): Promise<void> {
		const { concurrency } = this.settings();
		return new Promise((resolve) => {
			const attempt = () => {
				const wait = Math.max(this.cooldownUntil - Date.now(), this.paceWait());
				if (wait > 0) {
					setTimeout(attempt, Math.min(wait, 5_000));
					return;
				}
				if (this.active >= concurrency) {
					this.queue.push(attempt);
					return;
				}
				this.active += 1;
				this.recent.push(Date.now());
				resolve();
			};
			attempt();
		});
	}

	private paceWait(): number {
		const { maxPerMinute } = this.settings();
		const cutoff = Date.now() - 60_000;
		const recent = this.recent.filter((stamp) => stamp >= cutoff);
		if (recent.length < maxPerMinute) return 0;
		return recent[0]! + 60_000 - Date.now();
	}

	private release(): void {
		this.active -= 1;
		const next = this.queue.shift();
		if (next) next();
	}
}

function stripAnsi(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

function childCommand(): { command: string; args: string[] } {
	const entry = process.argv[1];
	const looksLikeCli = typeof entry === "string" && /(^|[\\/])(cli|index|rpc-entry)(\.js)?$/u.test(entry) === false;
	// Prefer the running bundle: it is the same build, with the same auth and agent dir.
	if (typeof entry === "string" && /\.(js|mjs|cjs)$/u.test(entry)) {
		return { command: process.execPath, args: [entry] };
	}
	return { command: looksLikeCli ? "pi" : "pi", args: [] };
}

interface RunResult {
	text: string;
	exitCode: number | null;
	stderr: string;
	timedOut: boolean;
}

function runChild(
	definition: SubagentDefinition,
	task: string,
	model: string,
	cwd: string,
	signal: AbortSignal | undefined,
): Promise<RunResult> {
	const { command, args } = childCommand();
	const provider = model.slice(0, model.indexOf("/"));
	const modelId = model.slice(model.indexOf("/") + 1);
	const argv = [
		...args,
		"--provider",
		provider,
		"--model",
		modelId,
		"--append-system-prompt",
		definition.body,
		"--print",
		task,
	];
	return new Promise((resolve) => {
		const child = spawn(command, argv, {
			cwd,
			env: { ...process.env, PI_SUBAGENT: definition.name },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill();
		}, 10 * 60_000);
		const onAbort = () => child.kill();
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve({ text: "", exitCode: null, stderr: `${stderr}${error.message}`, timedOut });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve({ text: stripAnsi(stdout).trim(), exitCode: code, stderr: stripAnsi(stderr).trim(), timedOut });
		});
	});
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeLimit(): string {
	return (
		"Vibe rate-limited the subagent run. Runs are serialized and paced to keep this rare; " +
		"lower the pace with `/subagent pace <n>` or switch the shared model with `/subagent model <provider/model>`. " +
		"Check the account budget with `/usage`."
	);
}

const SubagentToolParams = Type.Object({
	agent: Type.String({ description: "Subagent name, for example typescript-pro or code-reviewer" }),
	task: Type.String({ description: "Self-contained task for that subagent; it cannot see this conversation" }),
});

export function createSubagentsExtension(): (pi: ExtensionAPI) => void {
	return (pi) => {
		let settings = readSettings();
		const queue = new SubagentQueue(() => settings);

		const execute = async (
			agent: string,
			task: string,
			cwd: string,
			signal: AbortSignal | undefined,
		): Promise<{ text: string; details: Record<string, unknown> }> => {
			const definitions = loadDefinitions(cwd);
			const definition = definitions.find((entry) => entry.name === agent);
			if (!definition) {
				const names = definitions
					.slice(0, 40)
					.map((entry) => entry.name)
					.join(", ");
				return {
					text: `No subagent named "${agent}". Available: ${names || "(none installed — put agent .md files in ~/.pi/agent/subagents)"}`,
					details: { error: "unknown-agent" },
				};
			}
			let lastError = "";
			for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
				const result = await queue.run(() => runChild(definition, task, settings.model, cwd, signal));
				if (result.exitCode === 0 && result.text.length > 0) {
					const clipped =
						result.text.length > MAX_OUTPUT_CHARS
							? `${result.text.slice(0, MAX_OUTPUT_CHARS)}\n…(truncated)`
							: result.text;
					return {
						text: `[${definition.name} · ${settings.model}]\n${clipped}`,
						details: { agent: definition.name, model: settings.model, attempts: attempt, exitCode: 0 },
					};
				}
				lastError = result.stderr || result.text || `exit ${result.exitCode}`;
				if (isRateLimitText(lastError)) {
					queue.markLimited();
					if (attempt < MAX_ATTEMPTS) {
						await sleep(Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt));
						continue;
					}
					return {
						text: `${describeLimit()}\n\nLast error: ${lastError.slice(0, 400)}`,
						details: { error: "rate-limited" },
					};
				}
				if (result.timedOut) {
					return {
						text: `Subagent ${definition.name} timed out after 10 minutes.`,
						details: { error: "timeout" },
					};
				}
				break;
			}
			return {
				text: `Subagent ${definition.name} failed: ${lastError.slice(0, 1_200)}`,
				details: { error: "child-failed", exitCode: null },
			};
		};

		pi.registerTool({
			name: "subagent",
			label: "Subagent",
			description:
				"Delegate a self-contained task to a named specialist subagent and get its answer back. They run on one shared model, one at a time, so prefer a single well-scoped task over a fan-out. The subagent cannot see this conversation: put everything it needs into `task`.",
			promptSnippet: "Delegate a task to a named specialist subagent",
			parameters: SubagentToolParams,
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const result = await execute(params.agent, params.task, ctx.cwd, signal);
				return {
					content: [{ type: "text", text: result.text }],
					details: result.details,
				};
			},
		});

		const notify = (ctx: ExtensionContext, text: string) => {
			ctx.ui.notify(text, "info");
		};

		pi.registerCommand("subagent", {
			description:
				"Run a specialist subagent, or control which model and pace they use (list, run, model, pace, status)",
			getArgumentCompletions: (prefix) => {
				const cwd = process.cwd();
				const names = loadDefinitions(cwd).map((entry) => entry.name);
				const heads = ["list", "run", "model", "pace", "status"];
				return [...heads, ...names]
					.filter((item) => item.startsWith(prefix))
					.map((item) => ({ value: item, label: item }));
			},
			handler: async (args: string, ctx: ExtensionCommandContext) => {
				const parts = args.trim().split(/\s+/).filter(Boolean);
				const sub = (parts[0] ?? "list").toLowerCase();
				const rest = parts.slice(1);
				settings = readSettings();

				if (sub === "model") {
					const candidate = rest[0];
					if (!candidate || !candidate.includes("/")) {
						notify(ctx, `Subagent model: ${settings.model}. Set it with /subagent model <provider>/<model>.`);
						return;
					}
					settings = { ...settings, model: candidate };
					writeSettings(settings);
					notify(ctx, `All subagents now run on ${candidate}.`);
					return;
				}

				if (sub === "pace") {
					const value = Number(rest[0]);
					if (!Number.isFinite(value) || value < 1) {
						notify(
							ctx,
							`Subagent pace: ${settings.maxPerMinute} runs/minute, ${settings.concurrency} at a time.`,
						);
						return;
					}
					settings = { ...settings, maxPerMinute: Math.floor(value) };
					writeSettings(settings);
					notify(ctx, `Subagent pace set to ${settings.maxPerMinute} runs/minute.`);
					return;
				}

				if (sub === "status") {
					const limit = queue.lastLimitAt ? new Date(queue.lastLimitAt).toLocaleTimeString() : "never";
					const cooldown = queue.cooldownRemainingMs;
					notify(
						ctx,
						`Subagents: ${settings.model} · ${queue.running} running, ${queue.depth} queued · pace ${settings.maxPerMinute}/min · last rate limit ${limit}${cooldown > 0 ? ` · cooling down ${Math.ceil(cooldown / 1000)}s` : ""}`,
					);
					return;
				}

				if (sub === "run") {
					const [agent, ...taskParts] = rest;
					const task = taskParts.join(" ");
					if (!agent || !task) {
						notify(ctx, "Usage: /subagent run <agent> <task>");
						return;
					}
					notify(ctx, `Running ${agent} on ${settings.model}…`);
					const result = await execute(agent, task, ctx.cwd, ctx.signal);
					ctx.ui.notify(result.text.slice(0, 4_000), "info");
					return;
				}

				const definitions = loadDefinitions(ctx.cwd);
				if (definitions.length === 0) {
					notify(
						ctx,
						`No subagents found. Put agent .md files in ${join(getAgentDir(), "subagents")} or <cwd>/.pi/subagents.`,
					);
					return;
				}
				const listing = definitions
					.map((entry) => `${entry.name}${entry.description ? ` — ${entry.description.slice(0, 90)}` : ""}`)
					.join("\n");
				notify(ctx, `${definitions.length} subagent(s) on ${settings.model}:\n${listing}`);
			},
		});
	};
}

export default createSubagentsExtension();
