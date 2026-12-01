import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findPastedPaths, normalizePastedPath } from "../src/extensions/attachments/paths.ts";
import { PlaceholderRegistry } from "../src/extensions/attachments/placeholders.ts";
import { formatTextBlock, loadTextFile } from "../src/extensions/attachments/text-file.ts";
import { builtInExtensions } from "../src/extensions/index.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-attachments-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("built-in attachments extension", () => {
	it("is registered in builtInExtensions as a replaceable built-in", () => {
		const entry = builtInExtensions.find((ext) => typeof ext !== "function" && ext.name === "attachments");
		expect(entry).toBeDefined();
		if (entry && typeof entry !== "function") {
			expect(entry.builtin).toBe(true);
			expect(entry.replaceable).toBe(true);
		}
	});

	it("normalizes quoted/WSL/Windows pasted paths and ignores relative paths", () => {
		expect(normalizePastedPath("/mnt/c/Users/amiru/notes.md")).toBe("C:/Users/amiru/notes.md");
		expect(normalizePastedPath("src/relative.ts")).toBeUndefined();
		const hits = findPastedPaths('check "C:\\Users\\amiru\\a.ts" and src/ignore.ts');
		expect(hits.map((h) => h.path)).toEqual(["C:\\Users\\amiru\\a.ts"]);
	});

	it("registers, expands, and prunes file/image placeholders", () => {
		const reg = new PlaceholderRegistry();
		const m1 = reg.register("C:\\tmp\\shot.png");
		const m2 = reg.register("C:\\tmp\\notes.md");
		expect(m1).toBe("[image #1: shot.png]");
		expect(m2).toBe("[file #2: notes.md]");
		expect(reg.expand(`look at ${m1} and ${m2}`)).toBe('look at "C:\\tmp\\shot.png" and "C:\\tmp\\notes.md"');

		reg.prune(`only ${m2}`);
		expect([...reg.ids()]).toEqual([2]);
	});

	it("inlines text files, blocks secret-looking files, and skips binary/document paths cleanly", async () => {
		const dir = makeTempDir();
		const txt = join(dir, "sample.ts");
		const envFile = join(dir, ".env");
		const pdfFile = join(dir, "report.pdf");
		writeFileSync(txt, "export const ok = true;\n", "utf8");
		writeFileSync(envFile, "API_KEY=secret\n", "utf8");
		writeFileSync(pdfFile, "%PDF-1.7\n", "utf8");

		const resTxt = await loadTextFile(txt);
		expect(resTxt.kind).toBe("text");
		if (resTxt.kind === "text") {
			expect(formatTextBlock(txt, resTxt.file)).toContain("export const ok = true;");
		}

		const resEnv = await loadTextFile(envFile);
		expect(resEnv.kind).toBe("reject");

		const resPdf = await loadTextFile(pdfFile);
		expect(resPdf.kind).toBe("skip");
	});
});
