import { describe, expect, it } from "vitest";
import { formatForChat, stripInlineMarkdown, stripTerminalNoise } from "../src/utils/copy-format.ts";

describe("copy-format (chat-friendly normalization)", () => {
	it("strips ANSI escape codes and TUI box-drawing borders/gutters", () => {
		const raw = ["┌────────────────────┐", "│ \x1b[32mHello\x1b[0m world │", "└────────────────────┘"].join("\n");
		expect(stripTerminalNoise(raw)).toBe("Hello world");
	});

	it("reflows hard-wrapped prose paragraphs while keeping paragraph breaks", () => {
		const raw = [
			"First line of a paragraph",
			"that wrapped mid-sentence",
			"in the terminal.",
			"",
			"Second paragraph",
			"also wrapped.",
		].join("\n");
		expect(formatForChat(raw)).toBe(
			"First line of a paragraph that wrapped mid-sentence in the terminal.\n\nSecond paragraph also wrapped.",
		);
	});

	it("converts Markdown headings into plain text labels", () => {
		const raw = "# Summary\n\n## Next Steps\n\n### Already labeled:";
		expect(formatForChat(raw)).toBe("Summary:\n\nNext Steps:\n\nAlready labeled:");
	});

	it("strips bold, italic, strikethrough, inline code backticks, and flattens links", () => {
		expect(
			stripInlineMarkdown("Use **bold**, *italic*, _under_, ~~old~~, `npm run check`, and [Pi](https://pi.dev)."),
		).toBe("Use bold, italic, under, old, npm run check, and Pi (https://pi.dev).");
	});

	it("standardizes all bullet markers to hyphens and unwraps wrapped list items", () => {
		const raw = [
			"* First item",
			"  wrapped onto next line",
			"+ Second **item**",
			"• Third `item`",
			"  - Nested item",
		].join("\n");
		expect(formatForChat(raw)).toBe(
			["- First item wrapped onto next line", "- Second item", "- Third item", "  - Nested item"].join("\n"),
		);
	});

	it("keeps compact tables strictly under 34 characters wide inside a monospace block", () => {
		const raw = ["| Key | Val |", "| --- | --- |", "| A   | 1   |", "| B   | 2   |"].join("\n");
		expect(formatForChat(raw)).toBe(["```", "Key | Val", "----+----", "A   | 1", "B   | 2", "```"].join("\n"));
	});

	it("flattens wide tables (>= 34 chars) into bulleted key-value cards", () => {
		const raw = [
			"| Service | Endpoint URL | Status |",
			"| --- | --- | --- |",
			"| **Auth** | `https://console.mistral.ai/api` | Ready |",
			"| Billing | `https://billing.example.com/v1` | Pending |",
		].join("\n");
		expect(formatForChat(raw)).toBe(
			[
				"- Auth",
				"  - Endpoint URL: https://console.mistral.ai/api",
				"  - Status: Ready",
				"- Billing",
				"  - Endpoint URL: https://billing.example.com/v1",
				"  - Status: Pending",
			].join("\n"),
		);
	});

	it("flattens wide 2-column tables into concise key: value bullets", () => {
		const raw = [
			"| Setting | Value |",
			"| --- | --- |",
			"| Workspace Directory | `C:\\Users\\amiru\\local\\ai\\pi-alep` |",
		].join("\n");
		expect(formatForChat(raw)).toBe("- Workspace Directory: C:\\Users\\amiru\\local\\ai\\pi-alep");
	});

	it("preserves fenced code blocks without reflowing or stripping code", () => {
		const raw = ["Here is the command:", "", "```bash", "npm run check", "npm run build", "```"].join("\n");
		expect(formatForChat(raw)).toBe(
			["Here is the command:", "", "```", "npm run check", "npm run build", "```"].join("\n"),
		);
	});
});
