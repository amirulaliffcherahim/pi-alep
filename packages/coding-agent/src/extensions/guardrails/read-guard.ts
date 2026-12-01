/**
 * Read-before-edit gate: blocks blind `edit` or `write` calls targeting an
 * existing file that has not been read or created in the current session.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

export type GuardDecision = { kind: "allow" } | { kind: "block"; reason: string };

export function normalizeGuardPath(cwd: string, value: unknown): string | undefined {
	if (typeof value !== "string" || value.trim() === "") return undefined;
	const full = resolve(cwd, value);
	return process.platform === "win32" ? full.toLowerCase() : full;
}

export class ReadGuard {
	private readonly seen = new Set<string>();
	private readonly existsFn: (path: string) => boolean;

	constructor(existsFn: (path: string) => boolean = existsSync) {
		this.existsFn = existsFn;
	}

	reset(): void {
		this.seen.clear();
	}

	recordRead(cwd: string, rawPath: unknown): void {
		const normalized = normalizeGuardPath(cwd, rawPath);
		if (normalized) this.seen.add(normalized);
	}

	recordWrite(cwd: string, rawPath: unknown): void {
		const normalized = normalizeGuardPath(cwd, rawPath);
		if (normalized) this.seen.add(normalized);
	}

	checkEditOrWrite(cwd: string, rawPath: unknown): GuardDecision {
		const normalized = normalizeGuardPath(cwd, rawPath);
		if (!normalized) return { kind: "allow" };
		if (this.seen.has(normalized)) return { kind: "allow" };
		if (!this.existsFn(normalized)) return { kind: "allow" };
		return {
			kind: "block",
			reason: `guardrails: read ${String(rawPath)} first before editing or overwriting an existing file.`,
		};
	}
}
