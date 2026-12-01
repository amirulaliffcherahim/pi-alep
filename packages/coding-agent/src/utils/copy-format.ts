/**
 * Chat-friendly text normalization for copying agent messages to WhatsApp and Microsoft Teams.
 *
 * Raw copy (`/copy`) delivers Markdown as-is; chat copy (`/copy chat`) strips terminal
 * noise and inline Markdown, reflows hard line wraps, turns headings into plain labels,
 * standardizes list bullets to `-`, and flattens wide tables into bulleted key-value cards
 * (keeping compact tables strictly under 34 characters wide inside a monospace block).
 */

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/gu;
const ANSI_SINGLE_RE = /\x1b[@-Z\\-_]/gu;
const BOX_BORDER_LINE_RE = /^[\s┌┐└┘├┤┬┴┼─│═║╔╗╚╝╠╣╦╩╬╭╮╯╰]+$/u;
const GUTTER_PREFIX_RE = /^\s*[│║┃]\s?/u;
const GUTTER_SUFFIX_RE = /\s?[│║┃]\s*$/u;

const MAX_MOBILE_TABLE_WIDTH = 34;

/** Strip ANSI escape sequences and TUI box-drawing gutters/borders. */
export function stripTerminalNoise(text: string): string {
	const noAnsi = text
		.replace(ANSI_OSC_RE, "")
		.replace(ANSI_CSI_RE, "")
		.replace(ANSI_SINGLE_RE, "")
		.replace(/\r\n?/gu, "\n");

	const cleaned: string[] = [];
	for (const line of noAnsi.split("\n")) {
		if (line.trim().length > 0 && BOX_BORDER_LINE_RE.test(line)) {
			continue;
		}
		cleaned.push(line.replace(GUTTER_PREFIX_RE, "").replace(GUTTER_SUFFIX_RE, ""));
	}
	return cleaned.join("\n");
}

/** Strip inline Markdown markers (`**`, `*`, `_`, `~~`, backticks, links, images). */
export function stripInlineMarkdown(text: string): string {
	let out = text;
	// Images ![alt](url) -> alt
	out = out.replace(/!\[([^\]]*)\]\([^)]+\)/gu, "$1");
	// Links [label](url) -> label (url) unless label already contains url
	out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/gu, (_match, label: string, url: string) =>
		label.trim() === url.trim() ? label.trim() : `${label.trim()} (${url.trim()})`,
	);
	// Inline code `code` -> code
	out = out.replace(/`([^`]+)`/gu, "$1");
	// Bold/italic/strikethrough
	out = out.replace(/\*\*\*([^*]+)\*\*\*/gu, "$1");
	out = out.replace(/___([^_]+)___/gu, "$1");
	out = out.replace(/\*\*([^*]+)\*\*/gu, "$1");
	out = out.replace(/__([^_]+)__/gu, "$1");
	out = out.replace(/~~([^~]+)~~/gu, "$1");
	out = out.replace(/(^|[\s([{"'])\*([^*\n]+)\*(?=[\s)\]}"'.,!?;:]|$)/gu, "$1$2");
	out = out.replace(/(^|[\s([{"'])_([^_\n]+)_(?=[\s)\]}"'.,!?;:]|$)/gu, "$1$2");
	return out;
}

function isTableSeparatorLine(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed.includes("-")) return false;
	return /^\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/u.test(trimmed);
}

function splitTableRow(line: string): string[] {
	const trimmed = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
	return trimmed.split("|").map((cell) => stripInlineMarkdown(cell.trim()));
}

function formatTableForChat(lines: string[]): string[] {
	if (lines.length < 2) return lines.map((line) => stripInlineMarkdown(line));

	const headers = splitTableRow(lines[0]!);
	const rows = lines.slice(2).map(splitTableRow);
	const colCount = Math.max(headers.length, ...rows.map((row) => row.length));

	const widths: number[] = Array.from({ length: colCount }, () => 0);
	for (let col = 0; col < colCount; col++) {
		widths[col] = Math.max((headers[col] ?? "").length, ...rows.map((row) => (row[col] ?? "").length));
	}

	// Render width with `col1 | col2` spacing: sum(widths) + 3 * (colCount - 1)
	const compactWidth = widths.reduce((sum, w) => sum + w, 0) + Math.max(0, colCount - 1) * 3;

	if (compactWidth < MAX_MOBILE_TABLE_WIDTH && colCount > 0) {
		const padRow = (cells: string[]): string =>
			Array.from({ length: colCount }, (_, col) => (cells[col] ?? "").padEnd(widths[col]!, " "))
				.join(" | ")
				.trimEnd();
		const divider = widths.map((w) => "-".repeat(Math.max(1, w))).join("-+-");
		return ["```", padRow(headers), divider, ...rows.map(padRow), "```"];
	}

	// Flatten wide tables into bulleted key-value cards.
	const cards: string[] = [];
	for (const row of rows) {
		if (colCount <= 1) {
			const val = row[0] ?? "";
			if (val) cards.push(`- ${val}`);
			continue;
		}
		if (colCount === 2) {
			const left = row[0] ?? "";
			const right = row[1] ?? "";
			cards.push(right ? `- ${left}: ${right}` : `- ${left}`);
			continue;
		}
		const title = row[0] ?? "";
		cards.push(title ? `- ${title}` : `- ${headers[0] || "Item"}`);
		for (let col = 1; col < colCount; col++) {
			const key = headers[col] || `Field ${col + 1}`;
			const val = row[col] ?? "";
			if (val) cards.push(`  - ${key}: ${val}`);
		}
	}
	return cards;
}

function isBulletListLine(line: string): boolean {
	return /^\s*(?:[*+\-•▪◦])\s+/u.test(line);
}

function isOrderedListLine(line: string): boolean {
	return /^\s*\d+[.)]\s+/u.test(line);
}

function isHeadingLine(line: string): boolean {
	return /^\s*#{1,6}\s+/u.test(line);
}

function isHorizontalRule(line: string): boolean {
	return /^\s*(?:[-*_]\s*){3,}$/u.test(line);
}

/**
 * Normalize raw Markdown / terminal text into clean plain text for WhatsApp and Teams.
 */
export function formatForChat(raw: string): string {
	const cleaned = stripTerminalNoise(raw);
	const lines = cleaned.split("\n");
	const out: string[] = [];

	let i = 0;
	let inCodeFence = false;
	let paragraph: string[] = [];

	const flushParagraph = (): void => {
		if (paragraph.length === 0) return;
		const joined = paragraph.map((part) => part.trim()).join(" ");
		out.push(stripInlineMarkdown(joined));
		paragraph = [];
	};

	while (i < lines.length) {
		const line = lines[i]!;
		const trimmed = line.trim();

		// Code fences: preserve verbatim (minus language tag for clean monospace in WhatsApp/Teams).
		if (trimmed.startsWith("```")) {
			flushParagraph();
			if (!inCodeFence) {
				inCodeFence = true;
				out.push("```");
			} else {
				inCodeFence = false;
				out.push("```");
			}
			i += 1;
			continue;
		}
		if (inCodeFence) {
			out.push(line);
			i += 1;
			continue;
		}

		// Blank line ends current paragraph.
		if (trimmed === "") {
			flushParagraph();
			if (out.length > 0 && out[out.length - 1] !== "") {
				out.push("");
			}
			i += 1;
			continue;
		}

		// Horizontal rule -> drop.
		if (isHorizontalRule(line)) {
			flushParagraph();
			i += 1;
			continue;
		}

		// Markdown table: header + separator + 0..N rows.
		if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
			flushParagraph();
			const tableLines: string[] = [line, lines[i + 1]!];
			i += 2;
			while (i < lines.length && lines[i]!.trim().includes("|") && lines[i]!.trim() !== "") {
				tableLines.push(lines[i]!);
				i += 1;
			}
			out.push(...formatTableForChat(tableLines));
			continue;
		}

		// Headings -> plain text labels.
		if (isHeadingLine(line)) {
			flushParagraph();
			const label = stripInlineMarkdown(
				trimmed
					.replace(/^#{1,6}\s+/u, "")
					.replace(/\s+#+$/u, "")
					.trim(),
			);
			if (label) {
				out.push(label.endsWith(":") ? label : `${label}:`);
			}
			i += 1;
			continue;
		}

		// Blockquotes -> strip leading `>` and reflow as prose.
		if (/^\s*>\s?/u.test(line)) {
			flushParagraph();
			const quoteParts: string[] = [];
			while (i < lines.length && /^\s*>\s?/u.test(lines[i]!)) {
				const content = lines[i]!.replace(/^\s*>\s?/u, "").trim();
				if (content) quoteParts.push(content);
				i += 1;
			}
			if (quoteParts.length > 0) {
				out.push(stripInlineMarkdown(quoteParts.join(" ")));
			}
			continue;
		}

		// Bullet lists -> standardize all markers to `-` and unwrap wrapped continuation lines.
		if (isBulletListLine(line)) {
			flushParagraph();
			const match = /^(\s*)(?:[*+\-•▪◦])\s+(.*)$/u.exec(line)!;
			const indent = match[1]!.length >= 2 ? "  " : "";
			const itemParts = [match[2]!.trim()];
			i += 1;
			while (
				i < lines.length &&
				lines[i]!.trim() !== "" &&
				!isBulletListLine(lines[i]!) &&
				!isOrderedListLine(lines[i]!) &&
				!isHeadingLine(lines[i]!) &&
				!lines[i]!.trim().startsWith("```") &&
				!(lines[i]!.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!))
			) {
				itemParts.push(lines[i]!.trim());
				i += 1;
			}
			out.push(`${indent}- ${stripInlineMarkdown(itemParts.join(" "))}`);
			continue;
		}

		// Ordered lists -> keep numbering, unwrap wrapped continuation lines.
		if (isOrderedListLine(line)) {
			flushParagraph();
			const match = /^(\s*)(\d+)[.)]\s+(.*)$/u.exec(line)!;
			const indent = match[1]!.length >= 2 ? "  " : "";
			const itemParts = [match[3]!.trim()];
			i += 1;
			while (
				i < lines.length &&
				lines[i]!.trim() !== "" &&
				!isBulletListLine(lines[i]!) &&
				!isOrderedListLine(lines[i]!) &&
				!isHeadingLine(lines[i]!) &&
				!lines[i]!.trim().startsWith("```")
			) {
				itemParts.push(lines[i]!.trim());
				i += 1;
			}
			out.push(`${indent}${match[2]}. ${stripInlineMarkdown(itemParts.join(" "))}`);
			continue;
		}

		// Regular prose line -> accumulate for reflow.
		paragraph.push(line);
		i += 1;
	}

	flushParagraph();

	// Trim leading/trailing blank lines.
	while (out.length > 0 && out[0] === "") out.shift();
	while (out.length > 0 && out[out.length - 1] === "") out.pop();
	return out.join("\n");
}
