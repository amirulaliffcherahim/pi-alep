/**
 * Built-in `guardrails` extension for pi-alep.
 *
 * Enforces deterministic runtime invariants in TypeScript (zero system-prompt injection):
 * - Read-before-edit gate (`read-guard.ts`)
 * - Anti-loop retry breaker for bash/powershell/edit (`retry-breaker.ts`)
 * - Destructive command & host-safety confirmation gate (`destructive-gate.ts`)
 * - Deterministic per-turn "Honest What I Did" receipt (`receipt.ts`)
 */

import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { classifyDestructiveCommand, classifyUnsafeWritePath, formatGateConfirmation } from "./destructive-gate.ts";
import { ReadGuard } from "./read-guard.ts";
import { TurnReceiptTracker } from "./receipt.ts";
import { RetryBreaker } from "./retry-breaker.ts";

function extractContentSummary(content: unknown): string {
	if (!Array.isArray(content)) return "";
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string" && text.trim()) return text.trim();
		}
	}
	return "";
}

export function createGuardrailsExtension() {
	return function guardrailsExtension(pi: ExtensionAPI): void {
		const readGuard = new ReadGuard();
		const retryBreaker = new RetryBreaker();
		const receipt = new TurnReceiptTracker();

		const resetSession = () => {
			readGuard.reset();
			retryBreaker.reset();
			receipt.reset();
		};

		pi.on("session_start", resetSession);
		pi.on("before_agent_start", () => {
			receipt.reset();
		});

		pi.on("tool_call", async (event, ctx: ExtensionContext) => {
			const cwd = ctx.cwd || process.cwd();
			const input = event.input as Record<string, unknown>;

			// 1. Track reads immediately when issued.
			if (event.toolName === "read") {
				readGuard.recordRead(cwd, input.path);
				return undefined;
			}

			// 2. Host-safety filename check on write.
			if (event.toolName === "write" && typeof input.path === "string") {
				const unsafeWrite = classifyUnsafeWritePath(input.path);
				if (unsafeWrite) {
					if (!ctx.hasUI) {
						receipt.recordGatedAction(unsafeWrite.category, "denied");
						return {
							block: true,
							reason: `guardrails [${unsafeWrite.category}]: blocked in non-interactive mode (${unsafeWrite.detail}).`,
						};
					}
					const { title, message } = formatGateConfirmation(unsafeWrite, input.path);
					const allowed = await ctx.ui.confirm(title, message);
					receipt.recordGatedAction(unsafeWrite.category, allowed ? "allowed" : "denied");
					if (!allowed) {
						return {
							block: true,
							reason: `guardrails [${unsafeWrite.category}]: user denied ${unsafeWrite.rule} for "${input.path}".`,
						};
					}
				}
			}

			// 3. Read-before-edit gate on edit/write.
			if (event.toolName === "edit" || event.toolName === "write") {
				const readDecision = readGuard.checkEditOrWrite(cwd, input.path);
				if (readDecision.kind === "block") {
					return { block: true, reason: readDecision.reason };
				}
			}

			// 4. Anti-loop retry breaker on bash/powershell/edit.
			if (event.toolName === "bash" || event.toolName === "powershell" || event.toolName === "edit") {
				const retryDecision = retryBreaker.checkBefore(event.toolName, cwd, input);
				if (retryDecision.kind === "block") {
					return { block: true, reason: retryDecision.reason };
				}
			}

			// 5. Destructive command confirmation gate on bash/powershell.
			if ((event.toolName === "bash" || event.toolName === "powershell") && typeof input.command === "string") {
				const match = classifyDestructiveCommand(input.command, cwd);
				if (match) {
					if (!ctx.hasUI) {
						receipt.recordGatedAction(match.category, "denied");
						return {
							block: true,
							reason: `guardrails [${match.category}]: blocked in non-interactive mode (${match.detail}).`,
						};
					}
					const { title, message } = formatGateConfirmation(match, input.command);
					const allowed = await ctx.ui.confirm(title, message);
					receipt.recordGatedAction(match.category, allowed ? "allowed" : "denied");
					if (!allowed) {
						return {
							block: true,
							reason: `guardrails [${match.category}]: user denied ${match.rule}.`,
						};
					}
				}
			}

			return undefined;
		});

		pi.on("tool_result", (event, ctx: ExtensionContext) => {
			const cwd = ctx.cwd || process.cwd();
			const input = event.input as Record<string, unknown>;

			if (event.toolName === "bash" || event.toolName === "powershell" || event.toolName === "edit") {
				const summary = event.isError ? extractContentSummary(event.content) : undefined;
				retryBreaker.recordOutcome(event.toolName, cwd, input, event.isError, summary);
			}

			if (!event.isError && (event.toolName === "edit" || event.toolName === "write")) {
				if (typeof input.path === "string") {
					readGuard.recordWrite(cwd, input.path);
					receipt.recordEdit(cwd, input.path);
				}
			}

			if ((event.toolName === "bash" || event.toolName === "powershell") && typeof input.command === "string") {
				receipt.recordCommand(input.command, !event.isError);
			}

			return undefined;
		});

		pi.on("agent_end", (_event, ctx: ExtensionContext) => {
			const formatted = receipt.format();
			if (!formatted) return;
			if (ctx.hasUI) {
				ctx.ui.notify(formatted.text, formatted.hasFailure ? "warning" : "info");
			}
		});
	};
}

export default createGuardrailsExtension();
