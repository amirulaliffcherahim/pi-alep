/**
 * Anti-loop guard for `bash`, `powershell`, and `edit`.
 *
 * Tracks consecutive identical failing attempts. Allows 2 failed tries; blocks
 * the 3rd consecutive identical attempt with the previous failure summary.
 * Resets immediately on success or whenever the command/target changes.
 */

import { type GuardDecision, normalizeGuardPath } from "./read-guard.ts";

const MAX_CONSECUTIVE_FAILURES = 2;
const SUMMARY_MAX_CHARS = 240;

interface FailureStreak {
	tool: "bash" | "powershell" | "edit";
	target: string;
	count: number;
	lastError: string;
}

function normalizeCommand(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim().replace(/\s+/g, " ");
	return trimmed.length > 0 ? trimmed : undefined;
}

function extractTarget(
	toolName: string,
	cwd: string,
	input: Record<string, unknown>,
): { tool: FailureStreak["tool"]; target: string } | undefined {
	if (toolName === "bash" || toolName === "powershell") {
		const cmd = normalizeCommand(input.command);
		return cmd ? { tool: toolName, target: cmd } : undefined;
	}
	if (toolName === "edit") {
		const path = normalizeGuardPath(cwd, input.path);
		return path ? { tool: "edit", target: path } : undefined;
	}
	return undefined;
}

function trimSummary(summary: string | undefined): string {
	if (!summary) return "";
	const single = summary.replace(/\s+/g, " ").trim();
	return single.length > SUMMARY_MAX_CHARS ? `${single.slice(0, SUMMARY_MAX_CHARS - 3)}...` : single;
}

export class RetryBreaker {
	private streak: FailureStreak | undefined;

	reset(): void {
		this.streak = undefined;
	}

	checkBefore(toolName: string, cwd: string, input: Record<string, unknown>): GuardDecision {
		const key = extractTarget(toolName, cwd, input);
		if (!key || !this.streak) return { kind: "allow" };

		if (this.streak.tool !== key.tool || this.streak.target !== key.target) {
			return { kind: "allow" };
		}

		if (this.streak.count >= MAX_CONSECUTIVE_FAILURES) {
			const detail = this.streak.lastError ? ` Last error: ${this.streak.lastError}` : "";
			return {
				kind: "block",
				reason: `guardrails: ${key.tool} already failed ${this.streak.count} consecutive times on the same target. Stop looping and report the exact error to the user.${detail}`,
			};
		}

		return { kind: "allow" };
	}

	recordOutcome(
		toolName: string,
		cwd: string,
		input: Record<string, unknown>,
		isError: boolean,
		errorSummary?: string,
	): void {
		const key = extractTarget(toolName, cwd, input);
		if (!key) return;

		if (!isError) {
			this.streak = undefined;
			return;
		}

		const summary = trimSummary(errorSummary);
		if (this.streak && this.streak.tool === key.tool && this.streak.target === key.target) {
			this.streak = {
				tool: key.tool,
				target: key.target,
				count: this.streak.count + 1,
				lastError: summary || this.streak.lastError,
			};
			return;
		}

		this.streak = {
			tool: key.tool,
			target: key.target,
			count: 1,
			lastError: summary,
		};
	}
}
