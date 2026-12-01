/**
 * Configuration, lockfile, and log paths for the headless Telegram bridge.
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface TelegramBridgeConfig {
	botToken: string;
	allowedUserIds: number[];
	defaultCwd?: string;
}

export interface TelegramLockInfo {
	pid: number;
	startedAt: string;
	cwd: string;
}

export function getTelegramConfigPath(agentDir: string): string {
	return join(agentDir, "telegram.json");
}

export function getTelegramLockPath(agentDir: string): string {
	return join(agentDir, "telegram.lock");
}

export function getTelegramLogPath(agentDir: string): string {
	return join(agentDir, "telegram.log");
}

export function getTelegramIncomingDir(agentDir: string): string {
	return join(agentDir, "telegram-incoming");
}

export function loadTelegramConfig(agentDir: string): TelegramBridgeConfig | undefined {
	const filePath = getTelegramConfigPath(agentDir);
	if (!existsSync(filePath)) return undefined;
	const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
	if (!raw || typeof raw !== "object") {
		throw new Error(`Invalid Telegram config in ${filePath}`);
	}
	const record = raw as Record<string, unknown>;
	const botToken = typeof record.botToken === "string" ? record.botToken.trim() : "";
	if (!botToken) {
		throw new Error(`Missing botToken in ${filePath}`);
	}
	const rawIds = Array.isArray(record.allowedUserIds) ? record.allowedUserIds : [];
	const allowedUserIds = rawIds
		.map((v) => (typeof v === "number" ? v : typeof v === "string" ? Number.parseInt(v, 10) : Number.NaN))
		.filter((n) => Number.isSafeInteger(n) && n > 0);
	const defaultCwd =
		typeof record.defaultCwd === "string" && record.defaultCwd.trim() ? record.defaultCwd.trim() : undefined;
	return { botToken, allowedUserIds, defaultCwd };
}

export function saveTelegramConfig(agentDir: string, config: TelegramBridgeConfig): string {
	const filePath = getTelegramConfigPath(agentDir);
	mkdirSync(dirname(filePath), { recursive: true });
	const normalized: TelegramBridgeConfig = {
		botToken: config.botToken.trim(),
		allowedUserIds: Array.from(new Set(config.allowedUserIds.filter((n) => Number.isSafeInteger(n) && n > 0))),
		...(config.defaultCwd?.trim() ? { defaultCwd: config.defaultCwd.trim() } : {}),
	};
	writeFileSync(filePath, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	return filePath;
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}

export function readTelegramLock(agentDir: string): TelegramLockInfo | undefined {
	const lockPath = getTelegramLockPath(agentDir);
	if (!existsSync(lockPath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<TelegramLockInfo>;
		if (typeof parsed.pid !== "number") return undefined;
		return {
			pid: parsed.pid,
			startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
			cwd: typeof parsed.cwd === "string" ? parsed.cwd : homedir(),
		};
	} catch {
		return undefined;
	}
}

export function acquireTelegramLock(agentDir: string, cwd: string): TelegramLockInfo {
	const existing = readTelegramLock(agentDir);
	if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
		throw new Error(`Telegram bridge is already running (pid ${existing.pid}, started ${existing.startedAt})`);
	}
	const lockPath = getTelegramLockPath(agentDir);
	mkdirSync(dirname(lockPath), { recursive: true });
	const info: TelegramLockInfo = {
		pid: process.pid,
		startedAt: new Date().toISOString(),
		cwd,
	};
	writeFileSync(lockPath, `${JSON.stringify(info, null, 2)}\n`, "utf8");
	return info;
}

export function releaseTelegramLock(agentDir: string): void {
	const existing = readTelegramLock(agentDir);
	if (existing && existing.pid !== process.pid) return;
	const lockPath = getTelegramLockPath(agentDir);
	try {
		unlinkSync(lockPath);
	} catch {
		// Ignore already removed lock
	}
}
