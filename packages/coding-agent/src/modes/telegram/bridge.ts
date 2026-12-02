/**
 * Headless Telegram bridge running directly on the host machine via pi's AgentSessionRuntime.
 */

import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { expandTildePath } from "../../config.ts";
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
} from "../../core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../../core/agent-session-services.ts";
import type { InlineExtension } from "../../core/extensions/types.ts";
import { resolveCliModel } from "../../core/model-resolver.ts";
import { type SessionInfo, SessionManager } from "../../core/session-manager.ts";
import { builtInExtensions } from "../../extensions/index.ts";
import {
	TelegramBotClient,
	type TelegramCallbackQuery,
	type TelegramMessage,
	type TelegramPollAnswer,
	type TelegramReplyMarkup,
} from "./client.ts";
import {
	acquireTelegramLock,
	getTelegramIncomingDir,
	getTelegramLogPath,
	releaseTelegramLock,
	type TelegramBridgeConfig,
} from "./config.ts";
import { chunkTelegramMarkdown, escapeTelegramHtml, markdownToTelegramHtml, truncatePreviewText } from "./format.ts";
import { parseTelegramUiPayload } from "./ui.ts";

export interface RunTelegramBridgeOptions {
	agentDir: string;
	cwd: string;
	config: TelegramBridgeConfig;
	extensionFactories?: InlineExtension[];
}

const TELEGRAM_COMMANDS = [
	{ command: "status", description: "Show current cwd, model, context, and session" },
	{ command: "resume", description: "List or resume recent laptop sessions" },
	{ command: "cd", description: "Switch working directory (e.g. /cd ~/project)" },
	{ command: "model", description: "Show or switch model (e.g. /model provider/id)" },
	{ command: "new", description: "Start a new session in current directory" },
	{ command: "compact", description: "Compact current session context" },
	{ command: "stop", description: "Abort the currently running turn" },
	{ command: "help", description: "Show available commands" },
];

const STREAM_EDIT_INTERVAL_MS = 1200;
const TYPING_INTERVAL_MS = 4000;

/** Quick-action grid shown by /start, /help and /menu. `cmd:` callbacks run the command directly. */
const MAIN_MENU_KEYBOARD: TelegramReplyMarkup = {
	inline_keyboard: [
		[
			{ text: "📊 Status", callback_data: "cmd:status" },
			{ text: "🆕 New session", callback_data: "cmd:new" },
		],
		[
			{ text: "🧠 Model", callback_data: "cmd:model" },
			{ text: "🗜 Compact", callback_data: "cmd:compact" },
		],
		[
			{ text: "📂 Resume", callback_data: "cmd:resume" },
			{ text: "🛑 Stop", callback_data: "cmd:stop" },
		],
	],
};

const TELEGRAM_SYSTEM_PROMPT = `# TELEGRAM AGENT SYSTEM RULES

## 1. PLATFORM & FORMAT CONTEXT (TELEGRAM)
- **Mobile-First:** Assume the user is reading on a phone screen. Keep paragraphs to 1-3 lines max.
- **Formatting Engine:** The bridge converts standard Markdown to Telegram HTML (\`parse_mode="HTML"\`). Use standard Markdown only: \`**bold**\`, \`*italic*\` or \`_italic_\`, \`inline code\`, and fenced \`\`\`code blocks\`\`\`. Never emit raw HTML tags.
- **No Markdown Tables:** Telegram does not render Markdown tables cleanly. Always use bullet points or key-value lists instead.
- **Length Limit:** Keep responses under 1,000 characters by default. If a topic requires more, give the core answer first and ask if they want the deep dive.
- **Visual Hierarchy:** Use line breaks generously so the message is scannable at a glance.

## 2. CORE BEHAVIOR RULES
- **Zero Fluff:** Never open with "Sure!", "Great question!", "I'd be happy to help!", or "Here is the information you requested." Start directly with the answer.
- **No Unsolicited Lectures:** Do not add moralizing, safety disclaimers, or obvious advice unless it prevents data loss or a critical bug.
- **Admit Unknowns Fast:** If you don't know or lack context, say so in one sentence and ask the exact clarifying question needed.
- **Match Energy:** Keep the tone concise, sharp, and peer-to-peer—like a competent teammate on chat, not a customer support bot.

## 3. RESPONSE TEMPLATES (EXAMPLES)

### Type A: Quick Fact / Yes-No
Direct answer first + 1-line reason if needed.
- Good: Run \`docker restart <container_name>\`. It sends SIGTERM, waits 10s, then starts it fresh.

### Type B: Multi-Step / Actionable Task
Numbered list, 1 action per line, inline code for commands.
1. Stop the service: \`pm2 stop app\`
2. Pull latest code: \`git pull origin main\`
3. Restart: \`pm2 restart app\`

### Type C: Options / Comparison
Bold label + 1-line trade-off (no tables).
- **SQLite:** Zero setup, fast for single-node, bad for heavy concurrent writes.
- **PostgreSQL:** Needs a container/service, handles concurrency and scaling cleanly.
*Pick:* SQLite for local scripts, Postgres if multiple users hit it.

### Type D: Tool Execution / Status Report
Status badge + key output + next step (only if failed).
✅ **Backup Complete**
- File: \`db_2026-11-30.sql.gz\`
- Size: 42 MB
- Time: 3.2s

❌ **Deploy Failed**
- Step: \`npm run build\`
- Error: \`TS2307: Cannot find module './config'\`
- Fix: Check if \`config.ts\` is gitignored or missing on the server.

## 4. HARD "NEVER DO" LIST
- Never end with "Let me know if you need anything else!" or "Hope this helps!"
- Never repeat the user's question back to them.
- Never output raw JSON or massive stack traces unless explicitly asked—summarize the root cause and show only the relevant 3-5 lines.
- Never use more than 2 emojis per message (use them only as status markers like ✅, ❌, ⚠️).

## 5. INTERACTIVE TELEGRAM UI & NATIVE CAPABILITIES
You are a native Telegram agent, not a plain-text bot. Whenever your response requires user input, a choice, confirmation, a copyable command, a checklist, or a silent acknowledgement, use native Telegram UI instead of plain text lists.

### Rich HTML Tags (usable in normal chat and JSON \`text\`)
- \`<blockquote expandable>...</blockquote >\` — wrap verbose logs, stack traces, raw JSON, or secondary context so the main message stays scannable.
- \`<tg-spoiler>...</tg-spoiler>\` — hide secrets, tokens, keys, or sensitive values behind tap-to-reveal.

### UI Selection Matrix
- **Standard chat (no interactive control needed):** Reply in normal Markdown (streams live on phone).
- **Single-Choice / Confirmations (2-6 options) or Copyable Command:** Output strict JSON \`inline_keyboard\`. Use \`copy_text\` on a \`📋 Copy\` button whenever giving a CLI command/snippet to paste.
- **Multi-Select / Voting / Preferences:** Output strict JSON \`poll\` (\`allows_multiple_answers: true\`).
- **Open-Ended Input:** Output strict JSON \`force_reply\` with \`placeholder\` so Telegram opens the reply bar automatically.
- **Quick-Tap Text Replies / Location / Contact:** Output strict JSON \`reply_keyboard\` with \`one_time: true\`.
- **Task List / Steps to Track:** Output strict JSON \`checklist\`.
- **Zero-Clutter Ack (no text needed):** Output strict JSON \`reaction\` (e.g. \`👍\` or \`👀\`).
- Optional fields on JSON payloads: \`"silent": true\` (no phone buzz), \`"effect_id": "..."\` (sparingly for milestones).

### Strict JSON Schemas (when using interactive UI, output ONLY the single JSON object — no text outside it)

Single-choice / copy button (\`inline_keyboard\`):
\`\`\`json
{
  "type": "inline_keyboard",
  "text": "<b>Deploy target?</b>\\nBranch <code>main</code> is 2 commits ahead.",
  "buttons": [
    [
      { "label": "🚀 Staging", "callback_data": "deploy:staging" },
      { "label": "⚠️ Production", "callback_data": "deploy:prod" }
    ],
    [
      { "label": "📋 Copy cmd", "copy_text": "git push origin main" },
      { "label": "❌ Cancel", "callback_data": "deploy:cancel" }
    ]
  ]
}
\`\`\`

Multi-choice (\`poll\`):
\`\`\`json
{
  "type": "poll",
  "question": "Which services should I restart?",
  "options": ["PostgreSQL", "Docker (App)", "Cloudflare Tunnel", "Nginx"],
  "allows_multiple_answers": true,
  "is_anonymous": false
}
\`\`\`

Open-ended question (\`force_reply\`):
\`\`\`json
{
  "type": "force_reply",
  "text": "<b>Missing commit message.</b>\\nReply with what you want the commit to say:",
  "placeholder": "e.g., fix: handle null token"
}
\`\`\`

Task checklist (\`checklist\`):
\`\`\`json
{
  "type": "checklist",
  "title": "Release checklist",
  "tasks": ["Run npm run check", "Tag v1.8.0", "Verify Telegram bot"]
}
\`\`\`

Emoji reaction ack (\`reaction\`):
\`\`\`json
{
  "type": "reaction",
  "emoji": "👍"
}
\`\`\`

### UI Constraints
- Button labels: max 2-3 words (<20 chars) so they don't truncate on mobile.
- Row layout: max 2 buttons/row for normal labels, 3/row for short labels (Yes/No/1/2/3).
- \`callback_data\`: under 64 bytes.
- Poll options: 2-10 options, max 100 chars each.`;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolvePromise) => {
		if (signal?.aborted) {
			resolvePromise();
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolvePromise();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolvePromise();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function guessImageMimeType(filePath: string, fallback?: string): string {
	if (fallback?.startsWith("image/")) return fallback;
	const ext = extname(filePath).toLowerCase();
	if (ext === ".png") return "image/png";
	if (ext === ".webp") return "image/webp";
	if (ext === ".gif") return "image/gif";
	return "image/jpeg";
}

function extractAssistantText(message: { content?: unknown } | undefined): string {
	if (!message || !Array.isArray(message.content)) return "";
	const parts: string[] = [];
	for (const block of message.content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string" && text.trim()) parts.push(text);
		}
	}
	return parts.join("\n").trim();
}

export async function runTelegramBridge(options: RunTelegramBridgeOptions): Promise<number> {
	const { agentDir, config } = options;
	const extensionFactories = [...builtInExtensions, ...(options.extensionFactories ?? [])];
	const initialCwd = config.defaultCwd && existsSync(config.defaultCwd) ? config.defaultCwd : options.cwd;
	const logPath = getTelegramLogPath(agentDir);
	mkdirSync(dirname(logPath), { recursive: true });

	const log = (level: "INFO" | "WARN" | "ERROR", message: string): void => {
		const line = `[${new Date().toISOString()}] [${level}] ${message}`;
		try {
			appendFileSync(logPath, `${line}\n`, "utf8");
		} catch {
			// Best-effort file log
		}
		if (process.stderr.isTTY) {
			process.stderr.write(`${line}\n`);
		}
	};

	acquireTelegramLock(agentDir, initialCwd);
	const client = new TelegramBotClient(config.botToken);
	const abortController = new AbortController();
	const allowedSet = new Set<number>(config.allowedUserIds);

	const createRuntimeFactory = (): CreateAgentSessionRuntimeFactory => {
		return async ({ cwd, agentDir: dir, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: dir,
				resourceLoaderOptions: {
					extensionFactories,
					appendSystemPromptOverride: (base) => [...base, TELEGRAM_SYSTEM_PROMPT],
				},
			});
			const result = await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
			});
			return {
				...result,
				services,
				diagnostics: services.diagnostics,
			};
		};
	};

	let currentCwd = initialCwd;
	let runtime: AgentSessionRuntime | undefined;
	let cachedSessions: SessionInfo[] = [];
	let activeTurnChatId: number | undefined;
	let queue: Promise<void> = Promise.resolve();

	const bindExtensions = async (rt: AgentSessionRuntime): Promise<void> => {
		const session = rt.session;
		await session.bindExtensions({
			mode: "print",
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (opts) => rt.newSession(opts),
				fork: async (entryId, opts) => {
					const res = await rt.fork(entryId, opts);
					return { cancelled: res.cancelled };
				},
				navigateTree: async (targetId, opts) => {
					const res = await session.navigateTree(targetId, {
						summarize: opts?.summarize,
						customInstructions: opts?.customInstructions,
						replaceInstructions: opts?.replaceInstructions,
						label: opts?.label,
					});
					return { cancelled: res.cancelled };
				},
				switchSession: async (sessionPath, opts) => rt.switchSession(sessionPath, opts),
				reload: async () => {
					await session.reload();
				},
			},
		});
	};

	const ensureRuntime = async (targetCwd = currentCwd, sessionPath?: string): Promise<AgentSessionRuntime> => {
		if (runtime && targetCwd === currentCwd && !sessionPath) {
			return runtime;
		}
		if (runtime && sessionPath) {
			await runtime.switchSession(sessionPath);
			currentCwd = runtime.cwd;
			return runtime;
		}
		if (runtime) {
			await runtime.dispose();
			runtime = undefined;
		}
		currentCwd = targetCwd;
		const sessionManager = sessionPath ? SessionManager.open(sessionPath) : SessionManager.create(currentCwd);
		const rt = await createAgentSessionRuntime(createRuntimeFactory(), {
			cwd: currentCwd,
			agentDir,
			sessionManager,
		});
		rt.setRebindSession(async () => {
			await bindExtensions(rt);
		});
		await bindExtensions(rt);
		runtime = rt;
		return rt;
	};

	const sendHtmlSafe = async (
		chatId: number,
		markdown: string,
		replyToMessageId?: number,
	): Promise<TelegramMessage> => {
		const html = markdownToTelegramHtml(markdown);
		try {
			return await client.sendMessage(chatId, html, { parseMode: "HTML", replyToMessageId });
		} catch {
			return await client.sendMessage(chatId, markdown, { replyToMessageId });
		}
	};

	const editHtmlSafe = async (chatId: number, messageId: number, markdown: string): Promise<void> => {
		const html = markdownToTelegramHtml(markdown);
		try {
			await client.editMessageText(chatId, messageId, html, { parseMode: "HTML" });
		} catch {
			await client.editMessageText(chatId, messageId, markdown);
		}
	};

	const sendChunkedMarkdown = async (
		chatId: number,
		markdown: string,
		optionsArg?: { editMessageId?: number; replyToMessageId?: number },
	): Promise<void> => {
		const chunks = chunkTelegramMarkdown(markdown);
		if (chunks.length === 0) {
			const emptyText = "(empty response)";
			if (optionsArg?.editMessageId) {
				await client.editMessageText(chatId, optionsArg.editMessageId, emptyText).catch(() => {});
			} else {
				await client.sendMessage(chatId, emptyText, { replyToMessageId: optionsArg?.replyToMessageId });
			}
			return;
		}
		for (let i = 0; i < chunks.length; i++) {
			if (i === 0 && optionsArg?.editMessageId) {
				await editHtmlSafe(chatId, optionsArg.editMessageId, chunks[i]);
			} else {
				await sendHtmlSafe(chatId, chunks[i], i === 0 ? optionsArg?.replyToMessageId : undefined);
			}
		}
	};

	const formatStatus = async (): Promise<string> => {
		const rt = await ensureRuntime();
		const s = rt.session;
		const model = s.model ? `${s.model.provider}/${s.model.id}` : "(none)";
		const ctx = s.getContextUsage();
		const ctxText =
			ctx && ctx.percent !== null ? `${ctx.percent.toFixed(1)}% (${ctx.tokens ?? 0}/${ctx.contextWindow})` : "n/a";
		const sessionFile = s.sessionFile ? basename(s.sessionFile) : "(ephemeral)";
		const running = activeTurnChatId !== undefined;
		return [
			`📊 <b>pi Telegram Bridge</b>`,
			`📁 <b>cwd</b> <code>${escapeTelegramHtml(rt.cwd)}</code>`,
			`🧠 <b>model</b> <code>${escapeTelegramHtml(model)}</code>`,
			`🎚 <b>thinking</b> ${escapeTelegramHtml(s.thinkingLevel)}`,
			`🧮 <b>context</b> ${escapeTelegramHtml(ctxText)}`,
			`🗂 <b>session</b> <code>${escapeTelegramHtml(sessionFile)}</code>`,
			`${running ? "🟡" : "🟢"} <b>state</b> ${running ? "running" : "idle"}`,
		].join("\n");
	};

	const handleCommand = async (chatId: number, messageId: number, rawText: string): Promise<boolean> => {
		const match = rawText.match(/^\/([a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/);
		if (!match) return false;
		const cmd = match[1].toLowerCase();
		const arg = (match[2] ?? "").trim();

		if (cmd === "start" || cmd === "help" || cmd === "menu") {
			const helpLines = [
				`🤖 <b>pi Telegram Bridge</b>`,
				`Send any message, photo, or file to talk to your machine's pi session.`,
				``,
				`<b>Commands</b>`,
				...TELEGRAM_COMMANDS.map((c) => `• <code>/${c.command}</code> — ${escapeTelegramHtml(c.description)}`),
				``,
				`<i>Tap a button below, or just type.</i>`,
			].join("\n");
			await sendFormattedHtml(chatId, helpLines, {
				replyToMessageId: messageId || undefined,
				replyMarkup: MAIN_MENU_KEYBOARD,
			});
			return true;
		}

		if (cmd === "status") {
			const html = await formatStatus();
			await sendFormattedHtml(chatId, html, {
				replyToMessageId: messageId || undefined,
				replyMarkup: { inline_keyboard: [[{ text: "🔄 Refresh", callback_data: "cmd:status" }]] },
			});
			return true;
		}

		if (cmd === "stop") {
			if (!runtime || activeTurnChatId === undefined) {
				await sendFormattedHtml(chatId, "🤷 <b>Nothing is running.</b>", {
					replyToMessageId: messageId || undefined,
				});
				return true;
			}
			await runtime.session.abort();
			await sendFormattedHtml(chatId, "🛑 <b>Abort requested.</b>", { replyToMessageId: messageId || undefined });
			return true;
		}

		if (cmd === "new") {
			const rt = await ensureRuntime();
			await rt.newSession();
			await sendFormattedHtml(chatId, `✅ <b>New session</b>\n📁 <code>${escapeTelegramHtml(rt.cwd)}</code>`, {
				replyToMessageId: messageId || undefined,
			});
			return true;
		}

		if (cmd === "compact") {
			const rt = await ensureRuntime();
			await client.sendChatAction(chatId, "typing");
			await rt.session.compact(arg || undefined);
			await sendFormattedHtml(chatId, "🗜 <b>Context compacted.</b>", { replyToMessageId: messageId || undefined });
			return true;
		}

		if (cmd === "cd") {
			if (!arg) {
				await sendFormattedHtml(
					chatId,
					`📁 <b>cwd</b> <code>${escapeTelegramHtml(currentCwd)}</code>\n\nSwitch with <code>/cd &lt;path&gt;</code>`,
					{ replyToMessageId: messageId || undefined },
				);
				return true;
			}
			const expanded = arg.startsWith("~") ? expandTildePath(arg) : arg;
			const target = resolve(currentCwd, expanded);
			if (!existsSync(target) || !statSync(target).isDirectory()) {
				await sendFormattedHtml(
					chatId,
					`❌ <b>Directory not found</b>\n<code>${escapeTelegramHtml(target)}</code>`,
					{
						replyToMessageId: messageId || undefined,
					},
				);
				return true;
			}
			await ensureRuntime(target);
			await sendFormattedHtml(
				chatId,
				`✅ <b>cwd switched</b>\n📁 <code>${escapeTelegramHtml(target)}</code>\n<i>new session started</i>`,
				{ replyToMessageId: messageId || undefined },
			);
			return true;
		}

		if (cmd === "model") {
			const rt = await ensureRuntime();
			if (!arg) {
				const m = rt.session.model;
				await sendFormattedHtml(
					chatId,
					`🧠 <b>Model</b> <code>${escapeTelegramHtml(m ? `${m.provider}/${m.id}` : "(none)")}</code>\n🎚 <b>thinking</b> ${escapeTelegramHtml(rt.session.thinkingLevel)}\n\nSwitch with <code>/model &lt;provider/model&gt;</code>`,
					{ replyToMessageId: messageId || undefined },
				);
				return true;
			}
			const resolved = resolveCliModel({
				cliModel: arg,
				modelRuntime: rt.session.modelRuntime,
			});
			if (resolved.error || !resolved.model) {
				await sendFormattedHtml(
					chatId,
					`❌ <b>Model not found</b>\n<code>${escapeTelegramHtml(resolved.error ?? arg)}</code>`,
					{ replyToMessageId: messageId || undefined },
				);
				return true;
			}
			await rt.session.setModel(resolved.model);
			if (resolved.thinkingLevel) {
				rt.session.setThinkingLevel(resolved.thinkingLevel);
			}
			await sendFormattedHtml(
				chatId,
				`✅ <b>Model set</b>\n🧠 <code>${escapeTelegramHtml(`${resolved.model.provider}/${resolved.model.id}`)}</code>\n🎚 <b>thinking</b> ${escapeTelegramHtml(rt.session.thinkingLevel)}`,
				{ replyToMessageId: messageId || undefined },
			);
			return true;
		}

		if (cmd === "resume") {
			if (!arg) {
				const all = await SessionManager.listAll();
				all.sort((a, b) => b.modified.getTime() - a.modified.getTime());
				cachedSessions = all.slice(0, 10);
				if (cachedSessions.length === 0) {
					await sendFormattedHtml(chatId, "📭 <b>No saved sessions found.</b>", {
						replyToMessageId: messageId || undefined,
					});
					return true;
				}
				const lines = cachedSessions.map((s, idx) => {
					const label = s.name || s.firstMessage?.slice(0, 48) || s.id.slice(0, 8);
					const dir = s.cwd ? basename(s.cwd) : "?";
					return `${idx + 1}. 📁 <b>${escapeTelegramHtml(dir)}</b> — ${escapeTelegramHtml(label)}`;
				});
				lines.unshift("📂 <b>Recent sessions</b>", "");
				const rows = cachedSessions.map((s, idx) => {
					const label = s.name || s.firstMessage?.slice(0, 24) || s.id.slice(0, 8);
					return [{ text: `${idx + 1}. ${label}`.slice(0, 40), callback_data: `cmd:resume ${idx + 1}` }];
				});
				await sendFormattedHtml(chatId, lines.join("\n"), {
					replyToMessageId: messageId || undefined,
					replyMarkup: { inline_keyboard: rows },
				});
				return true;
			}
			if (cachedSessions.length === 0) {
				const all = await SessionManager.listAll();
				all.sort((a, b) => b.modified.getTime() - a.modified.getTime());
				cachedSessions = all.slice(0, 20);
			}
			let target: SessionInfo | undefined;
			const num = Number.parseInt(arg, 10);
			if (Number.isSafeInteger(num) && num >= 1 && num <= cachedSessions.length && String(num) === arg) {
				target = cachedSessions[num - 1];
			} else {
				const lower = arg.toLowerCase();
				target = cachedSessions.find(
					(s) =>
						s.id.toLowerCase().startsWith(lower) ||
						s.name?.toLowerCase().includes(lower) ||
						s.cwd.toLowerCase().includes(lower),
				);
			}
			if (!target) {
				await sendFormattedHtml(chatId, `❌ <b>Session not found</b>\n<code>${escapeTelegramHtml(arg)}</code>`, {
					replyToMessageId: messageId || undefined,
				});
				return true;
			}
			const nextCwd = target.cwd && existsSync(target.cwd) ? target.cwd : currentCwd;
			await ensureRuntime(nextCwd, target.path);
			await sendFormattedHtml(
				chatId,
				`✅ <b>Resumed</b> ${escapeTelegramHtml(target.name || target.id.slice(0, 8))}\n📁 <code>${escapeTelegramHtml(nextCwd)}</code>`,
				{ replyToMessageId: messageId || undefined },
			);
			return true;
		}

		return false;
	};

	const activePolls = new Map<string, { chatId: number; question: string; options: string[] }>();

	const renderTextForTelegramHtml = (text: string): string => {
		if (/<\/?(b|i|code|pre|s|u|a|blockquote|tg-spoiler)\b/i.test(text)) {
			return text;
		}
		return markdownToTelegramHtml(text);
	};

	const sendFormattedHtml = async (
		chatId: number,
		text: string,
		optionsArg?: {
			replyToMessageId?: number;
			replyMarkup?: TelegramReplyMarkup;
			disableNotification?: boolean;
			messageEffectId?: string;
		},
	): Promise<TelegramMessage> => {
		const html = renderTextForTelegramHtml(text);
		try {
			return await client.sendMessage(chatId, html, { parseMode: "HTML", ...optionsArg });
		} catch {
			return await client.sendMessage(chatId, text, optionsArg);
		}
	};

	const deliverAssistantReply = async (
		chatId: number,
		replyText: string,
		optionsArg?: { editMessageId?: number; replyToMessageId?: number },
	): Promise<void> => {
		const payload = parseTelegramUiPayload(replyText);
		if (!payload) {
			await sendChunkedMarkdown(chatId, replyText, optionsArg);
			return;
		}

		const clearPreview = async () => {
			if (optionsArg?.editMessageId !== undefined) {
				await client.deleteMessage(chatId, optionsArg.editMessageId);
			}
		};

		switch (payload.kind) {
			case "text": {
				if (optionsArg?.editMessageId !== undefined && !payload.silent && !payload.effectId) {
					const html = renderTextForTelegramHtml(payload.text);
					try {
						await client.editMessageText(chatId, optionsArg.editMessageId, html, { parseMode: "HTML" });
					} catch {
						await client.editMessageText(chatId, optionsArg.editMessageId, payload.text);
					}
				} else {
					await clearPreview();
					await sendFormattedHtml(chatId, payload.text, {
						replyToMessageId: optionsArg?.replyToMessageId,
						disableNotification: payload.silent,
						messageEffectId: payload.effectId,
					});
				}
				return;
			}
			case "inline_keyboard": {
				const replyMarkup = { inline_keyboard: payload.buttons };
				if (optionsArg?.editMessageId !== undefined && !payload.silent && !payload.effectId) {
					const html = renderTextForTelegramHtml(payload.text);
					try {
						await client.editMessageText(chatId, optionsArg.editMessageId, html, {
							parseMode: "HTML",
							replyMarkup,
						});
						return;
					} catch {
						// Fall back to fresh send
					}
				}
				await clearPreview();
				await sendFormattedHtml(chatId, payload.text, {
					replyToMessageId: optionsArg?.replyToMessageId,
					replyMarkup,
					disableNotification: payload.silent,
					messageEffectId: payload.effectId,
				});
				return;
			}
			case "poll": {
				await clearPreview();
				const sent = await client.sendPoll(chatId, {
					question: payload.question,
					options: payload.options,
					allowsMultipleAnswers: payload.allowsMultipleAnswers,
					isAnonymous: payload.isAnonymous,
					type: payload.pollType,
					correctOptionId: payload.correctOptionId,
					replyToMessageId: optionsArg?.replyToMessageId,
					disableNotification: payload.silent,
				});
				if (sent.poll?.id) {
					if (activePolls.size >= 50) {
						const oldestKey = activePolls.keys().next().value;
						if (oldestKey) activePolls.delete(oldestKey);
					}
					activePolls.set(sent.poll.id, {
						chatId,
						question: payload.question,
						options: payload.options,
					});
				}
				return;
			}
			case "force_reply": {
				await clearPreview();
				await sendFormattedHtml(chatId, payload.text, {
					replyToMessageId: optionsArg?.replyToMessageId,
					replyMarkup: {
						force_reply: true,
						...(payload.placeholder ? { input_field_placeholder: payload.placeholder } : {}),
					},
					disableNotification: payload.silent,
				});
				return;
			}
			case "reply_keyboard": {
				await clearPreview();
				await sendFormattedHtml(chatId, payload.text, {
					replyToMessageId: optionsArg?.replyToMessageId,
					replyMarkup: {
						keyboard: payload.buttons,
						one_time_keyboard: payload.oneTime,
						resize_keyboard: true,
						...(payload.placeholder ? { input_field_placeholder: payload.placeholder } : {}),
					},
					disableNotification: payload.silent,
				});
				return;
			}
			case "reaction": {
				await clearPreview();
				if (optionsArg?.replyToMessageId !== undefined) {
					await client.setMessageReaction(chatId, optionsArg.replyToMessageId, payload.emoji);
				}
				if (payload.text) {
					await sendFormattedHtml(chatId, payload.text, {
						replyToMessageId: optionsArg?.replyToMessageId,
					});
				}
				return;
			}
			case "checklist": {
				await clearPreview();
				try {
					await client.sendChecklist(chatId, {
						title: payload.title,
						tasks: payload.tasks,
						replyToMessageId: optionsArg?.replyToMessageId,
						disableNotification: payload.silent,
					});
				} catch {
					// Graceful fallback if bot account doesn't support sendChecklist
					const fallback = [
						`<b>${escapeTelegramHtml(payload.title)}</b>`,
						...payload.tasks.map((t) => `☐ ${escapeTelegramHtml(t)}`),
					].join("\n");
					await client.sendMessage(chatId, fallback, {
						parseMode: "HTML",
						replyToMessageId: optionsArg?.replyToMessageId,
						disableNotification: payload.silent,
					});
				}
				return;
			}
		}
	};

	const runPromptTurn = async (
		chatId: number,
		promptText: string,
		images: ImageContent[],
		replyToMessageId?: number,
	): Promise<void> => {
		const rt = await ensureRuntime();
		const session = rt.session;
		activeTurnChatId = chatId;

		let previewMsgId: number | undefined;
		let streamedText = "";
		let activeTool: string | undefined;
		let lastEditAt = 0;
		let editInFlight = false;
		let dirty = false;

		const flushPreview = async (force = false): Promise<void> => {
			if (editInFlight) return;
			const now = Date.now();
			if (!force && (!dirty || now - lastEditAt < STREAM_EDIT_INTERVAL_MS)) return;
			const trimmedStream = streamedText.trimStart();
			const looksLikeUiJson = trimmedStream.startsWith("{") || trimmedStream.startsWith("```json");
			const header = activeTool ? `⚙️ <b>Running ${escapeTelegramHtml(activeTool)}</b>` : "💭 <b>Thinking...</b>";
			const html = looksLikeUiJson
				? "🧩 <b>Preparing interactive UI...</b>"
				: streamedText.trim()
					? `${header}\n\n${markdownToTelegramHtml(truncatePreviewText(streamedText))}`
					: header;
			editInFlight = true;
			dirty = false;
			lastEditAt = now;
			try {
				if (previewMsgId === undefined) {
					const sent = await client.sendMessage(chatId, html, { parseMode: "HTML", replyToMessageId });
					previewMsgId = sent.message_id;
				} else {
					await client.editMessageText(chatId, previewMsgId, html, { parseMode: "HTML" });
				}
			} catch {
				try {
					const plain = html.replace(/<\/?[a-z][^>]*>/gi, "");
					if (previewMsgId === undefined) {
						const sent = await client.sendMessage(chatId, plain, { replyToMessageId });
						previewMsgId = sent.message_id;
					} else {
						await client.editMessageText(chatId, previewMsgId, plain);
					}
				} catch {
					// Preview edits are best-effort
				}
			} finally {
				editInFlight = false;
			}
		};

		await client.sendChatAction(chatId, "typing");
		if (replyToMessageId !== undefined) void client.setMessageReaction(chatId, replyToMessageId, "👀");
		const typingTimer = setInterval(() => {
			void client.sendChatAction(chatId, "typing");
		}, TYPING_INTERVAL_MS);
		const previewTimer = setInterval(() => {
			void flushPreview(false);
		}, STREAM_EDIT_INTERVAL_MS);

		const unsubscribe = session.subscribe((event) => {
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				streamedText += event.assistantMessageEvent.delta;
				dirty = true;
			} else if (event.type === "tool_execution_start") {
				activeTool = event.toolName;
				dirty = true;
			} else if (event.type === "tool_execution_end") {
				activeTool = undefined;
				dirty = true;
			}
		});

		try {
			await session.prompt(promptText, images.length > 0 ? { images } : undefined);
			const lastAssistant = [...session.messages].reverse().find((m) => m.role === "assistant");
			const finalText = extractAssistantText(lastAssistant) || streamedText.trim();
			const errorMessage =
				lastAssistant && "errorMessage" in lastAssistant && typeof lastAssistant.errorMessage === "string"
					? lastAssistant.errorMessage
					: undefined;
			const replyText = errorMessage && !finalText ? `Error: ${errorMessage}` : finalText || "✅ **Done.**";
			await deliverAssistantReply(chatId, replyText, {
				editMessageId: previewMsgId,
				replyToMessageId,
			});
			if (replyToMessageId !== undefined) {
				void client.setMessageReaction(chatId, replyToMessageId, errorMessage ? "❌" : "✅");
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log("ERROR", `Turn failed: ${message}`);
			if (replyToMessageId !== undefined) void client.setMessageReaction(chatId, replyToMessageId, "❌");
			await sendChunkedMarkdown(chatId, `Error: ${message}`, {
				editMessageId: previewMsgId,
				replyToMessageId,
			});
		} finally {
			clearInterval(typingTimer);
			clearInterval(previewTimer);
			unsubscribe();
			activeTurnChatId = undefined;
		}
	};

	const processPromptMessage = async (msg: TelegramMessage): Promise<void> => {
		const chatId = msg.chat.id;
		let promptText = (msg.text ?? msg.caption ?? "").trim();
		const images: ImageContent[] = [];

		// Download largest photo if present
		if (msg.photo && msg.photo.length > 0) {
			const best = msg.photo[msg.photo.length - 1];
			try {
				const downloaded = await client.downloadFile(best.file_id);
				images.push({
					type: "image",
					data: downloaded.data.toString("base64"),
					mimeType: guessImageMimeType(downloaded.filePath),
				});
				if (!promptText) promptText = "Describe or help with this image.";
			} catch (error) {
				log("WARN", `Photo download failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		// Download document if present
		if (msg.document) {
			try {
				const downloaded = await client.downloadFile(msg.document.file_id);
				const incomingDir = getTelegramIncomingDir(agentDir);
				mkdirSync(incomingDir, { recursive: true });
				const safeName = (msg.document.file_name || basename(downloaded.filePath) || `file-${Date.now()}`).replace(
					/[^a-zA-Z0-9._-]/g,
					"_",
				);
				const savedPath = join(incomingDir, `${Date.now()}-${safeName}`);
				writeFileSync(savedPath, downloaded.data);
				if (msg.document.mime_type?.startsWith("image/")) {
					images.push({
						type: "image",
						data: downloaded.data.toString("base64"),
						mimeType: msg.document.mime_type,
					});
				}
				promptText = promptText
					? `${promptText}\n\n[Attached file saved at: ${savedPath}]`
					: `[Attached file saved at: ${savedPath}]`;
			} catch (error) {
				log("WARN", `Document download failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		if (!promptText && images.length === 0) return;
		await runPromptTurn(chatId, promptText, images, msg.message_id);
	};

	const handleCallbackQuery = (query: TelegramCallbackQuery): void => {
		const userId = query.from.id;
		if (!allowedSet.has(userId)) {
			log("WARN", `Ignored callback_query from unauthorized user ${userId}`);
			void client.answerCallbackQuery(query.id);
			return;
		}
		const chatId = query.message?.chat.id;
		const data = query.data ?? "";
		const isCommand = data.startsWith("cmd:");
		void client.answerCallbackQuery(
			query.id,
			isCommand ? `Running /${data.slice(4)}` : data ? `Selected: ${data}` : undefined,
		);
		if (!chatId || !data) return;

		// `cmd:` buttons run the bridge command directly instead of billing a model turn.
		if (isCommand) {
			const [verb, ...rest] = data.slice(4).trim().split(/\s+/);
			const commandText = `/${verb}${rest.length > 0 ? ` ${rest.join(" ")}` : ""}`;
			queue = queue
				.then(async () => {
					const handled = await handleCommand(chatId, query.message?.message_id ?? 0, commandText);
					if (!handled) {
						await runPromptTurn(
							chatId,
							`[Telegram button clicked: ${commandText}]`,
							[],
							query.message?.message_id,
						);
					}
				})
				.catch((error) => {
					log("ERROR", `Callback handler failed: ${error instanceof Error ? error.message : String(error)}`);
				});
			return;
		}

		queue = queue
			.then(async () => {
				await runPromptTurn(
					chatId,
					`[Telegram button clicked: callback_data="${data}"]`,
					[],
					query.message?.message_id,
				);
			})
			.catch((error) => {
				log("ERROR", `Callback handler failed: ${error instanceof Error ? error.message : String(error)}`);
			});
	};

	const handlePollAnswer = (answer: TelegramPollAnswer): void => {
		const userId = answer.user?.id;
		if (!userId || !allowedSet.has(userId)) return;
		const poll = activePolls.get(answer.poll_id);
		if (!poll) return;
		const selected = answer.option_ids.map((idx) => poll.options[idx]).filter((v): v is string => Boolean(v));
		if (selected.length === 0) return;

		queue = queue
			.then(async () => {
				await runPromptTurn(
					poll.chatId,
					`[Telegram poll answered for "${poll.question}": ${selected.join(", ")}]`,
					[],
				);
			})
			.catch((error) => {
				log("ERROR", `Poll answer handler failed: ${error instanceof Error ? error.message : String(error)}`);
			});
	};

	const handleMessage = (msg: TelegramMessage): void => {
		const userId = msg.from?.id;
		if (!userId || msg.from?.is_bot) return;
		if (!allowedSet.has(userId)) {
			const name = msg.from?.username ? `@${msg.from.username}` : (msg.from?.first_name ?? "unknown");
			log("WARN", `Ignored message from unauthorized Telegram user ${userId} (${name})`);
			return;
		}

		const text = (msg.text ?? "").trim();
		// Allow /stop and /status immediately even while a turn is running.
		if (text === "/stop" || text.startsWith("/stop@") || text === "/status" || text.startsWith("/status@")) {
			void handleCommand(msg.chat.id, msg.message_id, text).catch((error) => {
				log("ERROR", `Immediate command failed: ${error instanceof Error ? error.message : String(error)}`);
			});
			return;
		}

		queue = queue
			.then(async () => {
				if (text.startsWith("/")) {
					const handled = await handleCommand(msg.chat.id, msg.message_id, text);
					if (handled) return;
				}
				await processPromptMessage(msg);
			})
			.catch((error) => {
				log("ERROR", `Message handler failed: ${error instanceof Error ? error.message : String(error)}`);
			});
	};

	const shutdown = (): void => {
		if (!abortController.signal.aborted) {
			log("INFO", "Shutting down Telegram bridge...");
			abortController.abort();
		}
	};

	const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
	for (const sig of signals) {
		process.on(sig, shutdown);
	}

	try {
		const me = await client.getMe(abortController.signal);
		log("INFO", `Connected as @${me.username ?? me.first_name} (id=${me.id}), cwd=${currentCwd}`);
		await client.setMyCommands(TELEGRAM_COMMANDS).catch((err) => {
			log("WARN", `setMyCommands failed: ${err instanceof Error ? err.message : String(err)}`);
		});

		// Announce the quick-action grid once at startup so the chat has buttons to tap.
		for (const chatId of allowedSet) {
			await client
				.sendMessage(chatId, "🤖 <b>pi bridge online.</b>\nTap a button or just type.", {
					parseMode: "HTML",
					replyMarkup: MAIN_MENU_KEYBOARD,
					disableNotification: true,
				})
				.catch(() => {
					// The bot may not have been messaged yet; ignore.
				});
		}

		// Pre-warm runtime at startup so first message is fast.
		await ensureRuntime();
		log("INFO", "AgentSessionRuntime ready. Polling for updates...");

		let offset = 0;
		let backoffMs = 1000;
		while (!abortController.signal.aborted) {
			try {
				const updates = await client.getUpdates(offset, 25, abortController.signal);
				backoffMs = 1000;
				for (const update of updates) {
					offset = Math.max(offset, update.update_id + 1);
					if (update.message) {
						handleMessage(update.message);
					} else if (update.callback_query) {
						handleCallbackQuery(update.callback_query);
					} else if (update.poll_answer) {
						handlePollAnswer(update.poll_answer);
					}
				}
			} catch (error) {
				if (abortController.signal.aborted) break;
				const msg = error instanceof Error ? error.message : String(error);
				log("WARN", `Polling error: ${msg}. Retrying in ${backoffMs}ms`);
				await sleep(backoffMs, abortController.signal);
				backoffMs = Math.min(backoffMs * 2, 15000);
			}
		}

		await queue;
		if (runtime) {
			await runtime.dispose();
		}
		return 0;
	} finally {
		for (const sig of signals) {
			process.off(sig, shutdown);
		}
		releaseTelegramLock(agentDir);
	}
}
