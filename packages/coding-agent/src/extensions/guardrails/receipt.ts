/**
 * Deterministic per-turn "Honest What I Did" receipt tracker.
 *
 * Records ground-truth edits, verification commands (checks/builds/tests), and
 * gated destructive actions, formatting a compact 1-line summary at `agent_end`.
 * Silent on read-only / conversational turns.
 */

import { isAbsolute, relative, resolve } from "node:path";

export interface VerificationRecord {
	label: string;
	kind: "check" | "test";
	passed: boolean;
}

export interface GatedRecord {
	category: string;
	outcome: "allowed" | "denied";
}

export interface FormattedReceipt {
	text: string;
	hasFailure: boolean;
}

const CHECK_RUNNERS: ReadonlyArray<{ pattern: RegExp; label: string; kind: "check" | "test" }> = [
	{ pattern: /\bnpm\s+run\s+check\b/i, label: "npm run check", kind: "check" },
	{ pattern: /\bnpm\s+run\s+build\b/i, label: "npm run build", kind: "check" },
	{ pattern: /\bnpm\s+test\b/i, label: "npm test", kind: "test" },
	{ pattern: /\bvitest\b/i, label: "vitest", kind: "test" },
	{ pattern: /\bnode\s+--test\b/i, label: "node --test", kind: "test" },
	{ pattern: /(?:^|[\s;|&])(?:\.\/)?test\.sh\b/i, label: "./test.sh", kind: "test" },
	{ pattern: /\bpytest\b/i, label: "pytest", kind: "test" },
	{ pattern: /\bcargo\s+test\b/i, label: "cargo test", kind: "test" },
	{ pattern: /\bgo\s+test\b/i, label: "go test", kind: "test" },
	{ pattern: /\bdotnet\s+test\b/i, label: "dotnet test", kind: "test" },
	{ pattern: /\btsc\b/i, label: "tsc", kind: "check" },
	{ pattern: /\beslint\b/i, label: "eslint", kind: "check" },
	{ pattern: /\bbiome\b/i, label: "biome", kind: "check" },
];

function toWorkspaceRelative(cwd: string, rawPath: string): string {
	const abs = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
	const rel = relative(cwd, abs).replace(/\\/g, "/");
	return rel && !rel.startsWith("..") ? rel : rawPath.replace(/\\/g, "/");
}

function classifyVerification(command: string): { label: string; kind: "check" | "test" } | undefined {
	for (const runner of CHECK_RUNNERS) {
		if (runner.pattern.test(command)) {
			return { label: runner.label, kind: runner.kind };
		}
	}
	return undefined;
}

export class TurnReceiptTracker {
	private readonly editedFiles = new Set<string>();
	private readonly verifications: VerificationRecord[] = [];
	private readonly gatedActions: GatedRecord[] = [];

	reset(): void {
		this.editedFiles.clear();
		this.verifications.length = 0;
		this.gatedActions.length = 0;
	}

	recordEdit(cwd: string, rawPath: string): void {
		if (!rawPath.trim()) return;
		this.editedFiles.add(toWorkspaceRelative(cwd, rawPath));
	}

	recordCommand(command: string, passed: boolean): void {
		const matched = classifyVerification(command);
		if (!matched) return;
		// Keep latest outcome per runner label so re-runs after fixes reflect final truth.
		const existingIdx = this.verifications.findIndex((v) => v.label === matched.label);
		if (existingIdx >= 0) {
			this.verifications[existingIdx] = { ...matched, passed };
		} else {
			this.verifications.push({ ...matched, passed });
		}
	}

	recordGatedAction(category: string, outcome: "allowed" | "denied"): void {
		this.gatedActions.push({ category, outcome });
	}

	format(): FormattedReceipt | null {
		if (this.editedFiles.size === 0 && this.verifications.length === 0 && this.gatedActions.length === 0) {
			return null;
		}

		const segments: string[] = [];
		let hasFailure = false;

		if (this.editedFiles.size > 0) {
			const files = [...this.editedFiles];
			const shown = files.length <= 4 ? files.join(", ") : `${files.slice(0, 3).join(", ")}, +${files.length - 3}`;
			const noun = files.length === 1 ? "file" : "files";
			segments.push(`edited ${files.length} ${noun} (${shown})`);
		}

		const checks = this.verifications.filter((v) => v.kind === "check");
		const tests = this.verifications.filter((v) => v.kind === "test");

		if (checks.length > 0) {
			const formatted = checks.map((c) => {
				if (!c.passed) hasFailure = true;
				return `${c.label} ${c.passed ? "✓" : "✗"}`;
			});
			segments.push(`checks: ${formatted.join(", ")}`);
		} else if (this.editedFiles.size > 0) {
			segments.push("checks: none");
		}

		if (tests.length > 0) {
			const formatted = tests.map((t) => {
				if (!t.passed) hasFailure = true;
				return `${t.label} ${t.passed ? "✓" : "✗"}`;
			});
			segments.push(`tests: ${formatted.join(", ")}`);
		} else if (this.editedFiles.size > 0) {
			segments.push("tests: none (unverified)");
		}

		if (this.gatedActions.length > 0) {
			const formatted = this.gatedActions.map((g) => {
				if (g.outcome === "denied") hasFailure = true;
				return `${g.category}:${g.outcome}`;
			});
			segments.push(`gated: ${formatted.join(", ")}`);
		}

		return {
			text: `Receipt: ${segments.join(" | ")}`,
			hasFailure,
		};
	}
}
