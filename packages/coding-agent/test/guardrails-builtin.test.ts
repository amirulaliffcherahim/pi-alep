import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import { classifyDestructiveCommand, classifyUnsafeWritePath } from "../src/extensions/guardrails/destructive-gate.ts";
import { createGuardrailsExtension } from "../src/extensions/guardrails/index.ts";
import { ReadGuard } from "../src/extensions/guardrails/read-guard.ts";
import { TurnReceiptTracker } from "../src/extensions/guardrails/receipt.ts";
import { RetryBreaker } from "../src/extensions/guardrails/retry-breaker.ts";
import { builtInExtensions } from "../src/extensions/index.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-guardrails-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

type HookMap = Record<string, (event: Record<string, unknown>, ctx: ExtensionContext) => unknown>;

function mountGuardrails(): HookMap {
	const hooks: HookMap = {};
	const pi = {
		on: vi.fn((eventName: string, handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown) => {
			hooks[eventName] = handler;
		}),
	} as unknown as ExtensionAPI;
	createGuardrailsExtension()(pi);
	return hooks;
}

function makeCtx(cwd: string, opts?: { hasUI?: boolean; confirmResult?: boolean }) {
	const notify = vi.fn();
	const confirm = vi.fn(async () => opts?.confirmResult ?? false);
	const ctx = {
		cwd,
		hasUI: opts?.hasUI ?? true,
		ui: { notify, confirm },
	} as unknown as ExtensionContext;
	return { ctx, notify, confirm };
}

describe("built-in guardrails extension", () => {
	it("is registered in builtInExtensions as a replaceable built-in", () => {
		const entry = builtInExtensions.find((ext) => typeof ext !== "function" && ext.name === "guardrails");
		expect(entry).toBeDefined();
		if (entry && typeof entry !== "function") {
			expect(entry.builtin).toBe(true);
			expect(entry.replaceable).toBe(true);
		}
	});

	it("read-guard: blocks unread existing file, allows after read, allows brand-new write", () => {
		const dir = makeTempDir();
		const existing = join(dir, "existing.ts");
		writeFileSync(existing, "export const x = 1;\n", "utf8");
		const brandNew = join(dir, "brand-new.ts");

		const guard = new ReadGuard();
		expect(guard.checkEditOrWrite(dir, existing).kind).toBe("block");
		expect(guard.checkEditOrWrite(dir, brandNew).kind).toBe("allow");

		guard.recordRead(dir, existing);
		expect(guard.checkEditOrWrite(dir, existing).kind).toBe("allow");
		// Mixed separators and case on Windows must match the same tracked file.
		expect(guard.checkEditOrWrite(dir, existing.replace(/\\/g, "/")).kind).toBe("allow");
		if (process.platform === "win32") {
			expect(guard.checkEditOrWrite(dir, existing.toUpperCase()).kind).toBe("allow");
		}

		guard.reset();
		expect(guard.checkEditOrWrite(dir, existing).kind).toBe("block");
	});

	it("retry-breaker: allows 2 identical failures across bash and powershell, blocks 3rd, resets on change or success", () => {
		const breaker = new RetryBreaker();
		const cwd = "/repo";

		// Bash 2 failures -> 3rd blocked
		expect(breaker.checkBefore("bash", cwd, { command: "git status --bad" }).kind).toBe("allow");
		breaker.recordOutcome("bash", cwd, { command: "git status --bad" }, true, "unknown option --bad");
		expect(breaker.checkBefore("bash", cwd, { command: "git status --bad" }).kind).toBe("allow");
		breaker.recordOutcome("bash", cwd, { command: "git status --bad" }, true, "unknown option --bad");
		const thirdBash = breaker.checkBefore("bash", cwd, { command: "git status --bad" });
		expect(thirdBash.kind).toBe("block");
		if (thirdBash.kind === "block") {
			expect(thirdBash.reason).toContain("unknown option --bad");
		}

		// Changed command resets/allows
		expect(breaker.checkBefore("bash", cwd, { command: "git status" }).kind).toBe("allow");
		breaker.recordOutcome("bash", cwd, { command: "git status" }, false);

		// PowerShell 2 failures -> 3rd blocked
		breaker.recordOutcome("powershell", cwd, { command: "Get-Item nope" }, true, "Cannot find path");
		breaker.recordOutcome("powershell", cwd, { command: "Get-Item nope" }, true, "Cannot find path");
		expect(breaker.checkBefore("powershell", cwd, { command: "Get-Item nope" }).kind).toBe("block");

		// Success resets streak
		breaker.recordOutcome("powershell", cwd, { command: "Get-Item nope" }, false);
		expect(breaker.checkBefore("powershell", cwd, { command: "Get-Item nope" }).kind).toBe("allow");
	});

	it("destructive-gate: classifies DB, git, filesystem, and host-safety patterns while allowing safe dev/temp commands", () => {
		const cwd = "C:\\Users\\amiru\\local\\ai\\pi-alep";

		// Databases
		expect(classifyDestructiveCommand("psql -c 'DROP TABLE users;'", cwd)?.category).toBe("database");
		expect(classifyDestructiveCommand("DELETE FROM sessions;", cwd)?.category).toBe("database");
		expect(classifyDestructiveCommand("DELETE FROM sessions WHERE id = 1;", cwd)).toBeNull();
		expect(classifyDestructiveCommand("npx prisma migrate reset", cwd)?.category).toBe("database");
		expect(classifyDestructiveCommand("docker compose down -v", cwd)?.category).toBe("database");

		// Git
		expect(classifyDestructiveCommand("git reset --hard HEAD~1", cwd)?.category).toBe("git");
		expect(classifyDestructiveCommand("git clean -fd", cwd)?.category).toBe("git");
		expect(classifyDestructiveCommand("git push --force origin master", cwd)?.category).toBe("git");
		expect(classifyDestructiveCommand("git push origin master", cwd)).toBeNull();
		expect(classifyDestructiveCommand("git branch -D old-branch", cwd)?.category).toBe("git");

		// Filesystem (allow temp, gate outside temp / traversal / .git)
		expect(classifyDestructiveCommand("rm -rf /tmp/scratch-dir", cwd)).toBeNull();
		expect(classifyDestructiveCommand("Remove-Item -Recurse -Force $env:TEMP\\scratch", cwd)).toBeNull();
		expect(classifyDestructiveCommand("rm -rf /tmp/../etc", cwd)?.category).toBe("filesystem");
		expect(classifyDestructiveCommand("rm -rf ./packages", cwd)?.category).toBe("filesystem");
		expect(classifyDestructiveCommand("Remove-Item -Recurse -Force .git", cwd)?.category).toBe("filesystem");

		// Host safety
		expect(
			classifyDestructiveCommand("[System.Security.Cryptography.ProtectedData]::Unprotect($b)", cwd)?.category,
		).toBe("host-safety");
		expect(classifyDestructiveCommand("nuclei -u http://127.0.0.1", cwd)?.category).toBe("host-safety");
		expect(classifyUnsafeWritePath("C:\\tmp\\poc-test.py")?.category).toBe("host-safety");
		expect(classifyUnsafeWritePath("C:\\tmp\\notes.md")).toBeNull();
	});

	it("destructive-gate: prompts in interactive UI mode and hard-blocks in headless mode", async () => {
		const dir = makeTempDir();
		const hooks = mountGuardrails();

		// Headless: hard-block without calling confirm
		const headless = makeCtx(dir, { hasUI: false });
		const headlessRes = (await hooks.tool_call(
			{ toolName: "bash", input: { command: "git reset --hard" } },
			headless.ctx,
		)) as { block?: boolean; reason?: string } | undefined;
		expect(headlessRes?.block).toBe(true);
		expect(headless.confirm).not.toHaveBeenCalled();

		// Interactive denied
		const uiDenied = makeCtx(dir, { hasUI: true, confirmResult: false });
		const deniedRes = (await hooks.tool_call(
			{ toolName: "bash", input: { command: "git reset --hard" } },
			uiDenied.ctx,
		)) as { block?: boolean; reason?: string } | undefined;
		expect(uiDenied.confirm).toHaveBeenCalledTimes(1);
		expect(deniedRes?.block).toBe(true);

		// Interactive allowed once
		const uiAllowed = makeCtx(dir, { hasUI: true, confirmResult: true });
		const allowedRes = await hooks.tool_call(
			{ toolName: "bash", input: { command: "git reset --hard" } },
			uiAllowed.ctx,
		);
		expect(uiAllowed.confirm).toHaveBeenCalledTimes(1);
		expect(allowedRes).toBeUndefined();
	});

	it("receipt: silent on read-only turns, formats edits/checks/tests/gated accurately", () => {
		const cwd = "/repo";
		const tracker = new TurnReceiptTracker();

		// Read-only turn -> null
		expect(tracker.format()).toBeNull();

		// Edits + check pass + no tests
		tracker.recordEdit(cwd, "/repo/src/a.ts");
		tracker.recordEdit(cwd, "/repo/src/b.ts");
		tracker.recordCommand("npm run check", true);
		const r1 = tracker.format();
		expect(r1).toEqual({
			text: "Receipt: edited 2 files (src/a.ts, src/b.ts) | checks: npm run check ✓ | tests: none (unverified)",
			hasFailure: false,
		});

		// Failing test + gated denial
		tracker.reset();
		tracker.recordEdit(cwd, "/repo/src/a.ts");
		tracker.recordCommand("npm run check", false);
		tracker.recordCommand("npx vitest --run test/a.test.ts", false);
		tracker.recordGatedAction("git", "denied");
		const r2 = tracker.format();
		expect(r2).toEqual({
			text: "Receipt: edited 1 file (src/a.ts) | checks: npm run check ✗ | tests: vitest ✗ | gated: git:denied",
			hasFailure: true,
		});
	});
});
