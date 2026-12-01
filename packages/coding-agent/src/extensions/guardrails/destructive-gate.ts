/**
 * Narrow, high-blast-radius confirmation gate for irreversible shell commands
 * (`bash` / `powershell`) and host-safety filenames (`write`).
 */

import { tmpdir } from "node:os";
import { basename, isAbsolute, normalize, resolve } from "node:path";

export type DestructiveCategory = "database" | "git" | "filesystem" | "host-safety";

export interface DestructiveMatch {
	category: DestructiveCategory;
	rule: string;
	detail: string;
}

const DB_RULES: ReadonlyArray<{ pattern: RegExp; rule: string }> = [
	{ pattern: /\bDROP\s+DATABASE\b/i, rule: "DROP DATABASE" },
	{ pattern: /\bDROP\s+TABLE\b/i, rule: "DROP TABLE" },
	{ pattern: /\bDROP\s+SCHEMA\b/i, rule: "DROP SCHEMA" },
	{ pattern: /\bTRUNCATE\s+TABLE\b/i, rule: "TRUNCATE TABLE" },
	{ pattern: /\bprisma\s+migrate\s+reset\b/i, rule: "prisma migrate reset" },
	{ pattern: /\bFLUSHALL\b/i, rule: "Redis FLUSHALL" },
	{ pattern: /\bFLUSHDB\b/i, rule: "Redis FLUSHDB" },
	{
		pattern: /\bdocker(?:[\s-]+)compose\b[^\n;|&]*\bdown\b[^\n;|&]*(?:\s-v\b|\s--volumes\b)/i,
		rule: "docker compose down -v",
	},
	{ pattern: /\bdocker\s+volume\s+rm\b/i, rule: "docker volume rm" },
];

const DELETE_FROM_RE = /\bDELETE\s+FROM\s+[`"\w.[\]]+/i;
const WHERE_CLAUSE_RE = /\bWHERE\b/i;

const GIT_RULES: ReadonlyArray<{ pattern: RegExp; rule: string }> = [
	{ pattern: /\bgit\s+reset\s+--hard\b/i, rule: "git reset --hard" },
	{ pattern: /\bgit\s+checkout\s+(?:--\s+)?\.(?=\s|$|[;&|])/i, rule: "git checkout ." },
	{
		pattern: /\bgit\s+clean\b[^\n;|&]*\s-[a-z]*f[a-z]*d[a-z]*\b|\bgit\s+clean\b[^\n;|&]*\s-[a-z]*d[a-z]*f[a-z]*\b/i,
		rule: "git clean -fd",
	},
	{ pattern: /\bgit\s+push\b[^\n;|&]*(?:\s--force(?!=)|\s-f(?=\s|$))/i, rule: "git push --force" },
	{ pattern: /\bgit\s+branch\s+-D\b/, rule: "git branch -D" },
];

const HOST_SAFETY_COMMAND_RULES: ReadonlyArray<{ pattern: RegExp; rule: string }> = [
	{ pattern: /ProtectedData\]?\s*::\s*Unprotect/i, rule: "DPAPI ProtectedData::Unprotect" },
	{ pattern: /\bmimikatz\b/i, rule: "mimikatz credential tooling" },
	{ pattern: /\blsass(?:\.exe)?\b/i, rule: "lsass memory access" },
	{ pattern: /(?:^|[\s;|&])nuclei(?:\.exe)?(?=\s|$)/i, rule: "nuclei offensive scanner" },
	{ pattern: /(?:^|[\s;|&])sqlmap(?:\.py|\.exe)?(?=\s|$)/i, rule: "sqlmap offensive scanner" },
];

const HOST_SAFETY_FILENAME_RE = /^(?:cve|exploit|payload|poc)[a-z0-9._-]*$/i;

const RM_RF_RE = /\brm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-r\s+-f|-f\s+-r)\s+([^\n;|&]+)/i;
const REMOVE_ITEM_RF_RE =
	/\bRemove-Item\b([^\n;|&]*-Recurse[^\n;|&]*-Force[^\n;|&]*|[^\n;|&]*-Force[^\n;|&]*-Recurse[^\n;|&]*)/i;
const TARGETS_DOT_GIT_RE = /(?:^|[\s"'\\/])\.git(?:$|[\s"'\\/])/i;

function splitShellArgs(raw: string): string[] {
	const args: string[] = [];
	const re = /"([^"]+)"|'([^']+)'|(\S+)/g;
	for (const match of raw.matchAll(re)) {
		const token = (match[1] ?? match[2] ?? match[3] ?? "").trim();
		if (!token || token.startsWith("-")) continue;
		args.push(token);
	}
	return args;
}

function isInsideTempDir(rawTarget: string): boolean {
	if (!rawTarget || rawTarget.includes("..")) return false;

	// Recognize explicit OS temp env expressions in PowerShell / Bash.
	if (/^(?:\$env:TEMP|\$env:TMP|%TEMP%|%TMP%|\$TMPDIR|\$\{TMPDIR\})(?:[\\/].+)?$/i.test(rawTarget)) {
		return true;
	}
	if (/^\/tmp(?:\/.+)?$/i.test(rawTarget)) {
		return true;
	}

	const normTemp = normalize(tmpdir())
		.toLowerCase()
		.replace(/[\\/]+$/, "");
	const candidate = isAbsolute(rawTarget) ? normalize(rawTarget).toLowerCase() : "";
	if (!candidate) return false;
	return candidate === normTemp || candidate.startsWith(`${normTemp}\\`) || candidate.startsWith(`${normTemp}/`);
}

function isWorkspaceRootTarget(rawTarget: string, cwd: string): boolean {
	if (rawTarget === "." || rawTarget === "./" || rawTarget === ".\\" || rawTarget === "/" || rawTarget === "\\") {
		return true;
	}
	const resolvedCwd = normalize(resolve(cwd))
		.toLowerCase()
		.replace(/[\\/]+$/, "");
	const resolvedTarget = normalize(resolve(cwd, rawTarget))
		.toLowerCase()
		.replace(/[\\/]+$/, "");
	return resolvedTarget === resolvedCwd;
}

function checkDeletionTargets(targets: string[], rule: string, cwd: string): DestructiveMatch | null {
	if (targets.length === 0) {
		return { category: "filesystem", rule, detail: "recursive forced deletion with unresolved target" };
	}

	for (const target of targets) {
		if (TARGETS_DOT_GIT_RE.test(target)) {
			return { category: "filesystem", rule, detail: `targets .git (${target})` };
		}
		if (isWorkspaceRootTarget(target, cwd)) {
			return { category: "filesystem", rule, detail: `targets workspace root (${target})` };
		}
		if (!isInsideTempDir(target)) {
			return { category: "filesystem", rule, detail: `recursive forced delete outside temp dir (${target})` };
		}
	}

	return null;
}

export function classifyDestructiveCommand(command: string, cwd: string): DestructiveMatch | null {
	const trimmed = command.trim();
	if (!trimmed) return null;

	for (const { pattern, rule } of HOST_SAFETY_COMMAND_RULES) {
		if (pattern.test(trimmed)) {
			return { category: "host-safety", rule, detail: `matched host-safety rule: ${rule}` };
		}
	}

	for (const { pattern, rule } of DB_RULES) {
		if (pattern.test(trimmed)) {
			return { category: "database", rule, detail: `irreversible database/volume operation: ${rule}` };
		}
	}

	if (DELETE_FROM_RE.test(trimmed) && !WHERE_CLAUSE_RE.test(trimmed)) {
		return {
			category: "database",
			rule: "DELETE FROM without WHERE",
			detail: "SQL DELETE FROM without a WHERE clause",
		};
	}

	for (const { pattern, rule } of GIT_RULES) {
		if (pattern.test(trimmed)) {
			return { category: "git", rule, detail: `destructive git operation: ${rule}` };
		}
	}

	const rmMatch = RM_RF_RE.exec(trimmed);
	if (rmMatch) {
		const targets = splitShellArgs(rmMatch[1]);
		const hit = checkDeletionTargets(targets, "rm -rf", cwd);
		if (hit) return hit;
	}

	const removeItemMatch = REMOVE_ITEM_RF_RE.exec(trimmed);
	if (removeItemMatch) {
		const cleaned = removeItemMatch[1].replace(/-(?:Recurse|Force|Path|LiteralPath|ErrorAction\s+\S+)\b/gi, " ");
		const targets = splitShellArgs(cleaned);
		const hit = checkDeletionTargets(targets, "Remove-Item -Recurse -Force", cwd);
		if (hit) return hit;
	}

	// Any non-recursive delete targeting .git directly.
	if (/\b(?:rm|Remove-Item|del|rmdir)\b/i.test(trimmed) && TARGETS_DOT_GIT_RE.test(trimmed)) {
		return { category: "filesystem", rule: "delete .git", detail: "deletion command targets .git directory" };
	}

	return null;
}

export function classifyUnsafeWritePath(rawPath: string): DestructiveMatch | null {
	const name = basename(rawPath.trim());
	if (!name) return null;
	if (HOST_SAFETY_FILENAME_RE.test(name)) {
		return {
			category: "host-safety",
			rule: "host-safety filename",
			detail: `filename "${name}" matches restricted pattern (cve*/exploit*/payload*/poc*)`,
		};
	}
	return null;
}

export function formatGateConfirmation(match: DestructiveMatch, target: string): { title: string; message: string } {
	const clipped = target.length > 280 ? `${target.slice(0, 277)}...` : target;
	return {
		title: `Guardrails [${match.category}]: ${match.rule}`,
		message: `${match.detail}\n\nTarget:\n${clipped}\n\nAllow this action once?`,
	};
}
