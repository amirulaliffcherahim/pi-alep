/**
 * CLI subcommand handler for `pi telegram <setup|run|start|stop|status|install|uninstall>`.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import chalk from "chalk";
import { APP_NAME, expandTildePath } from "../../config.ts";
import type { InlineExtension } from "../../core/extensions/types.ts";
import { runTelegramBridge } from "./bridge.ts";
import { TelegramBotClient } from "./client.ts";
import {
	getTelegramConfigPath,
	getTelegramLogPath,
	isProcessAlive,
	loadTelegramConfig,
	readTelegramLock,
	releaseTelegramLock,
	saveTelegramConfig,
} from "./config.ts";

const WINDOWS_STARTUP_FILENAME = "PiTelegramBridge.vbs";

function getWindowsStartupVbsPath(): string {
	const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
	return join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", WINDOWS_STARTUP_FILENAME);
}

export interface TelegramCliContext {
	cwd: string;
	agentDir: string;
	extensionFactories?: InlineExtension[];
}

function printTelegramHelp(): void {
	console.log(`${APP_NAME} telegram — headless Telegram bridge running on this machine

Usage:
  ${APP_NAME} telegram setup [--token <token>] [--user <id>] [--cwd <dir>]
  ${APP_NAME} telegram start       Start background bridge (no window)
  ${APP_NAME} telegram stop        Stop background bridge
  ${APP_NAME} telegram status      Show bridge status and recent log
  ${APP_NAME} telegram run         Run bridge in foreground
  ${APP_NAME} telegram install     Auto-start silently on Windows logon
  ${APP_NAME} telegram uninstall   Remove Windows logon auto-start`);
}

function parseFlagValue(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	if (idx === -1 || idx + 1 >= args.length) return undefined;
	return args[idx + 1];
}

async function promptLine(question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	return new Promise((resolvePromise) => {
		rl.question(question, (answer) => {
			rl.close();
			resolvePromise(answer.trim());
		});
	});
}

async function waitForPairingUserId(client: TelegramBotClient, code: string, timeoutMs = 90000): Promise<number> {
	// Drain any stale updates first so we only inspect new messages.
	let offset = 0;
	try {
		const initial = await client.getUpdates(0, 0);
		for (const u of initial) offset = Math.max(offset, u.update_id + 1);
	} catch {
		// Ignore drain errors
	}

	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const remainingSec = Math.max(1, Math.min(20, Math.ceil((deadline - Date.now()) / 1000)));
		const updates = await client.getUpdates(offset, remainingSec);
		for (const u of updates) {
			offset = Math.max(offset, u.update_id + 1);
			const msg = u.message;
			const text = (msg?.text ?? "").trim();
			const userId = msg?.from?.id;
			if (!userId || msg?.from?.is_bot) continue;
			if (text === code || text === `/start ${code}`) {
				await client.sendMessage(msg.chat.id, `Paired! Authorized user ID ${userId}.`).catch(() => {});
				return userId;
			}
		}
	}
	throw new Error("Timed out waiting for pairing message in Telegram.");
}

async function handleSetup(args: string[], ctx: TelegramCliContext): Promise<number> {
	const existing = loadTelegramConfig(ctx.agentDir);
	let botToken = parseFlagValue(args, "--token") ?? existing?.botToken ?? "";
	if (!botToken) {
		botToken = await promptLine("Telegram Bot Token (from @BotFather): ");
	}
	if (!botToken) {
		console.error(chalk.red("Error: bot token is required."));
		return 1;
	}

	const client = new TelegramBotClient(botToken);
	const me = await client.getMe();
	console.log(chalk.green(`Verified bot: @${me.username ?? me.first_name} (id=${me.id})`));

	const userFlag = parseFlagValue(args, "--user");
	let allowedUserIds: number[] = existing?.allowedUserIds ?? [];
	if (userFlag) {
		const parsed = userFlag
			.split(",")
			.map((s) => Number.parseInt(s.trim(), 10))
			.filter((n) => Number.isSafeInteger(n) && n > 0);
		if (parsed.length === 0) {
			console.error(chalk.red(`Error: invalid --user value "${userFlag}"`));
			return 1;
		}
		allowedUserIds = parsed;
	} else if (allowedUserIds.length === 0) {
		const code = randomBytes(3).toString("hex").toUpperCase();
		console.log(`Send this code to @${me.username ?? me.first_name} in Telegram within 90s to pair:`);
		console.log(chalk.bold.cyan(`  ${code}`));
		const userId = await waitForPairingUserId(client, code);
		allowedUserIds = [userId];
		console.log(chalk.green(`Paired Telegram user ID: ${userId}`));
	}

	const cwdFlag = parseFlagValue(args, "--cwd");
	const defaultCwd = cwdFlag ? resolve(ctx.cwd, expandTildePath(cwdFlag)) : (existing?.defaultCwd ?? ctx.cwd);

	const savedPath = saveTelegramConfig(ctx.agentDir, {
		botToken,
		allowedUserIds,
		defaultCwd,
	});
	console.log(`Saved config to ${savedPath}`);
	return 0;
}

function getCliScriptPath(): string {
	return process.argv[1];
}

function handleStart(ctx: TelegramCliContext): number {
	const config = loadTelegramConfig(ctx.agentDir);
	if (!config) {
		console.error(chalk.red(`No Telegram config found. Run "${APP_NAME} telegram setup" first.`));
		return 1;
	}
	if (config.allowedUserIds.length === 0) {
		console.error(chalk.red(`No allowedUserIds configured. Run "${APP_NAME} telegram setup" to pair.`));
		return 1;
	}
	const lock = readTelegramLock(ctx.agentDir);
	if (lock && isProcessAlive(lock.pid)) {
		console.log(`Telegram bridge already running (pid ${lock.pid}).`);
		return 0;
	}

	const scriptPath = getCliScriptPath();
	const child = spawn(process.execPath, [scriptPath, "telegram", "run"], {
		cwd: config.defaultCwd && existsSync(config.defaultCwd) ? config.defaultCwd : ctx.cwd,
		detached: true,
		stdio: "ignore",
		windowsHide: true,
		env: { ...process.env },
	});
	child.unref();
	console.log(chalk.green(`Started Telegram bridge in background (pid ${child.pid ?? "?"}).`));
	console.log(`Log: ${getTelegramLogPath(ctx.agentDir)}`);
	return 0;
}

function handleStop(ctx: TelegramCliContext): number {
	const lock = readTelegramLock(ctx.agentDir);
	if (!lock || !isProcessAlive(lock.pid)) {
		releaseTelegramLock(ctx.agentDir);
		console.log("Telegram bridge is not running.");
		return 0;
	}
	try {
		process.kill(lock.pid, "SIGTERM");
		console.log(chalk.green(`Stopped Telegram bridge (pid ${lock.pid}).`));
		return 0;
	} catch (error) {
		console.error(
			chalk.red(`Failed to stop pid ${lock.pid}: ${error instanceof Error ? error.message : String(error)}`),
		);
		return 1;
	}
}

function handleStatus(ctx: TelegramCliContext): number {
	const configPath = getTelegramConfigPath(ctx.agentDir);
	const config = loadTelegramConfig(ctx.agentDir);
	const lock = readTelegramLock(ctx.agentDir);
	const running = Boolean(lock && isProcessAlive(lock.pid));

	console.log(`Config: ${config ? configPath : "(not configured)"}`);
	if (config) {
		console.log(
			`Allowed user IDs: ${config.allowedUserIds.length > 0 ? config.allowedUserIds.join(", ") : "(none)"}`,
		);
		console.log(`Default cwd: ${config.defaultCwd ?? ctx.cwd}`);
	}
	console.log(
		`Status: ${running ? chalk.green(`running (pid ${lock?.pid}, started ${lock?.startedAt})`) : chalk.yellow("stopped")}`,
	);

	if (process.platform === "win32") {
		const startupPath = getWindowsStartupVbsPath();
		console.log(
			`Windows startup auto-start: ${existsSync(startupPath) ? `installed (${startupPath})` : "not installed"}`,
		);
	}

	const logPath = getTelegramLogPath(ctx.agentDir);
	if (existsSync(logPath)) {
		const lines = readFileSync(logPath, "utf8").trim().split(/\r?\n/);
		const tail = lines.slice(-10);
		if (tail.length > 0) {
			console.log("\nRecent log:");
			for (const line of tail) console.log(`  ${line}`);
		}
	}
	return 0;
}

function handleInstall(ctx: TelegramCliContext): number {
	if (process.platform !== "win32") {
		console.error(chalk.red("Auto-start install is currently implemented for Windows only."));
		return 1;
	}
	const config = loadTelegramConfig(ctx.agentDir);
	if (!config || config.allowedUserIds.length === 0) {
		console.error(chalk.red(`Configure and pair first with "${APP_NAME} telegram setup".`));
		return 1;
	}
	const vbsPath = getWindowsStartupVbsPath();
	mkdirSync(dirname(vbsPath), { recursive: true });
	const nodeExe = process.execPath.replace(/"/g, '""');
	const scriptPath = getCliScriptPath().replace(/"/g, '""');
	// Hidden VBScript launcher in the user's Windows Startup folder (no admin needed, no console window).
	const vbs = [
		'Set WshShell = CreateObject("WScript.Shell")',
		`WshShell.Run """${nodeExe}"" ""${scriptPath}"" telegram run", 0, False`,
		"",
	].join("\r\n");
	writeFileSync(vbsPath, vbs, "utf8");
	console.log(chalk.green(`Installed Windows logon auto-start: ${vbsPath}`));
	return 0;
}

function handleUninstall(): number {
	if (process.platform !== "win32") {
		console.error(chalk.red("Auto-start uninstall is currently implemented for Windows only."));
		return 1;
	}
	const vbsPath = getWindowsStartupVbsPath();
	if (!existsSync(vbsPath)) {
		console.log("Windows logon auto-start was not installed.");
		return 0;
	}
	unlinkSync(vbsPath);
	console.log(chalk.green(`Removed Windows logon auto-start: ${vbsPath}`));
	return 0;
}

export async function runTelegramCommand(args: string[], ctx: TelegramCliContext): Promise<number> {
	const sub = args[0]?.toLowerCase();
	if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
		printTelegramHelp();
		return 0;
	}

	if (sub === "setup") return handleSetup(args.slice(1), ctx);
	if (sub === "start") return handleStart(ctx);
	if (sub === "stop") return handleStop(ctx);
	if (sub === "status") return handleStatus(ctx);
	if (sub === "install") return handleInstall(ctx);
	if (sub === "uninstall") return handleUninstall();

	if (sub === "run") {
		const config = loadTelegramConfig(ctx.agentDir);
		if (!config) {
			console.error(chalk.red(`No Telegram config found. Run "${APP_NAME} telegram setup" first.`));
			return 1;
		}
		if (config.allowedUserIds.length === 0) {
			console.error(chalk.red(`No allowedUserIds configured. Run "${APP_NAME} telegram setup" to pair.`));
			return 1;
		}
		return runTelegramBridge({
			agentDir: ctx.agentDir,
			cwd: ctx.cwd,
			config,
			extensionFactories: ctx.extensionFactories,
		});
	}

	console.error(chalk.red(`Unknown telegram subcommand: ${sub}`));
	printTelegramHelp();
	return 1;
}
