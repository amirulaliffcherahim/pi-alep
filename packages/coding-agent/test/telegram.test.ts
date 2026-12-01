import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	acquireTelegramLock,
	loadTelegramConfig,
	readTelegramLock,
	releaseTelegramLock,
	saveTelegramConfig,
} from "../src/modes/telegram/config.ts";
import { chunkTelegramMarkdown, markdownToTelegramHtml } from "../src/modes/telegram/format.ts";
import { parseTelegramUiPayload } from "../src/modes/telegram/ui.ts";

describe("markdownToTelegramHtml", () => {
	it("converts headings, bold, italic, code blocks, inline code, links, and quotes", () => {
		const md = [
			"# Title",
			"",
			"Hello **world** and *italic* with `x < y` and [docs](https://example.com).",
			"",
			"> quoted line",
			"",
			"```ts",
			"const a = 1 < 2 && 3 > 1;",
			"```",
		].join("\n");

		const html = markdownToTelegramHtml(md);
		expect(html).toContain("<b>Title</b>");
		expect(html).toContain("<b>world</b>");
		expect(html).toContain("<i>italic</i>");
		expect(html).toContain("<code>x &lt; y</code>");
		expect(html).toContain('<a href="https://example.com">docs</a>');
		expect(html).toContain("<blockquote>quoted line</blockquote>");
		expect(html).toContain('<pre><code class="language-ts">const a = 1 &lt; 2 &amp;&amp; 3 &gt; 1;</code></pre>');
	});

	it("preserves expandable blockquotes, spoilers, and underscore italics", () => {
		const md = "Secret <tg-spoiler>tok_123</tg-spoiler> and _note_\n<blockquote expandable>a < b</blockquote>";
		const html = markdownToTelegramHtml(md);
		expect(html).toContain("<tg-spoiler>tok_123</tg-spoiler>");
		expect(html).toContain("<i>note</i>");
		expect(html).toContain("<blockquote expandable>a &lt; b</blockquote>");
	});
});

describe("parseTelegramUiPayload", () => {
	it("parses inline_keyboard with callback_data and copy_text", () => {
		const raw = JSON.stringify({
			type: "inline_keyboard",
			text: "<b>Deploy?</b>",
			buttons: [
				[
					{ label: "Staging", callback_data: "deploy:staging" },
					{ label: "Copy", copy_text: "git push" },
				],
			],
		});
		const res = parseTelegramUiPayload(raw);
		expect(res).toEqual({
			kind: "inline_keyboard",
			text: "<b>Deploy?</b>",
			buttons: [
				[
					{ text: "Staging", callback_data: "deploy:staging" },
					{ text: "Copy", copy_text: { text: "git push" } },
				],
			],
			silent: undefined,
			effectId: undefined,
		});
	});

	it("parses fenced JSON poll, force_reply, checklist, and reaction", () => {
		const poll = parseTelegramUiPayload(
			'```json\n{"type":"poll","question":"Pick","options":["A","B"],"allows_multiple_answers":true}\n```',
		);
		expect(poll?.kind).toBe("poll");

		const fr = parseTelegramUiPayload('{"type":"force_reply","text":"Commit msg?","placeholder":"fix: bug"}');
		expect(fr).toEqual({
			kind: "force_reply",
			text: "Commit msg?",
			placeholder: "fix: bug",
			silent: undefined,
		});

		const cl = parseTelegramUiPayload('{"type":"checklist","title":"Steps","tasks":["One","Two"]}');
		expect(cl).toEqual({ kind: "checklist", title: "Steps", tasks: ["One", "Two"], silent: undefined });

		const rx = parseTelegramUiPayload('{"type":"reaction","emoji":"👍"}');
		expect(rx).toEqual({ kind: "reaction", emoji: "👍", text: undefined });
	});

	it("returns undefined for regular chat text", () => {
		expect(parseTelegramUiPayload("Just a normal answer.")).toBeUndefined();
	});
});

describe("chunkTelegramMarkdown", () => {
	it("keeps fenced code blocks balanced across chunks", () => {
		const lines = ["```ts"];
		for (let i = 0; i < 30; i++) {
			lines.push(`const line${i} = "value_${i}";`);
		}
		lines.push("```");
		const chunks = chunkTelegramMarkdown(lines.join("\n"), 220);
		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks) {
			const fenceCount = (chunk.match(/^```/gm) ?? []).length;
			expect(fenceCount % 2).toBe(0);
		}
	});
});

describe("telegram config and lock", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("saves, loads, and deduplicates allowedUserIds", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-tg-"));
		dirs.push(dir);
		saveTelegramConfig(dir, {
			botToken: " 123:abc ",
			allowedUserIds: [42, 42, 99],
			defaultCwd: "C:\\work",
		});
		const loaded = loadTelegramConfig(dir);
		expect(loaded).toEqual({
			botToken: "123:abc",
			allowedUserIds: [42, 99],
			defaultCwd: "C:\\work",
		});
	});

	it("acquires and releases lockfile", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-tg-lock-"));
		dirs.push(dir);
		const info = acquireTelegramLock(dir, dir);
		expect(info.pid).toBe(process.pid);
		expect(readTelegramLock(dir)?.pid).toBe(process.pid);
		releaseTelegramLock(dir);
		expect(readTelegramLock(dir)).toBeUndefined();
	});
});
