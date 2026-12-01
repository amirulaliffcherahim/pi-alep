/**
 * Markdown-to-Telegram-HTML formatting and safe message chunking.
 */

const TELEGRAM_SAFE_MAX_LENGTH = 3800;

export function escapeTelegramHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttr(url: string): string {
	return escapeTelegramHtml(url).replace(/"/g, "&quot;");
}

/**
 * Convert standard Markdown to Telegram-safe HTML.
 * Supports fenced code blocks, inline code, headings, bold, italic,
 * strikethrough, blockquotes, and markdown links.
 */
export function markdownToTelegramHtml(markdown: string): string {
	const placeholders: string[] = [];
	const stash = (html: string): string => {
		const idx = placeholders.length;
		placeholders.push(html);
		return `\u0000TGPH${idx}\u0000`;
	};

	// 1. Protect fenced code blocks first.
	let text = markdown.replace(/```([a-zA-Z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)```/g, (_m, lang: string, code: string) => {
		const cleanCode = escapeTelegramHtml(code.replace(/\r?\n$/, ""));
		const classAttr = lang ? ` class="language-${escapeHtmlAttr(lang)}"` : "";
		return stash(`<pre><code${classAttr}>${cleanCode}</code></pre>`);
	});

	// 2. Protect inline code spans.
	text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => stash(`<code>${escapeTelegramHtml(code)}</code>`));

	// 2b. Preserve Telegram-native <blockquote expandable> and <tg-spoiler> tags.
	text = text.replace(/<blockquote\s+expandable>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) =>
		stash(`<blockquote expandable>${escapeTelegramHtml(inner.trim())}</blockquote>`),
	);
	text = text.replace(/<tg-spoiler>([\s\S]*?)<\/tg-spoiler>/gi, (_m, inner: string) =>
		stash(`<tg-spoiler>${escapeTelegramHtml(inner)}</tg-spoiler>`),
	);

	// 3. Escape remaining raw HTML characters.
	text = escapeTelegramHtml(text);

	// 4. Markdown links [label](https://...)
	text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) =>
		stash(`<a href="${escapeHtmlAttr(url)}">${label}</a>`),
	);

	// 5. Blockquotes (consecutive lines starting with "> ")
	const lines = text.split(/\r?\n/);
	const outLines: string[] = [];
	let quoteBuf: string[] = [];
	const flushQuote = () => {
		if (quoteBuf.length === 0) return;
		outLines.push(`<blockquote>${quoteBuf.join("\n")}</blockquote>`);
		quoteBuf = [];
	};
	for (const line of lines) {
		const quoteMatch = line.match(/^&gt;\s?(.*)$/);
		if (quoteMatch) {
			quoteBuf.push(quoteMatch[1]);
			continue;
		}
		flushQuote();
		// Headings (# .. ######) -> bold line
		const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
		if (headingMatch) {
			outLines.push(`<b>${headingMatch[1]}</b>`);
			continue;
		}
		outLines.push(line);
	}
	flushQuote();
	text = outLines.join("\n");

	// 6. Inline formatting: bold, strikethrough, italic.
	text = text.replace(/\*\*(.+?)\*\*/gs, "<b>$1</b>");
	text = text.replace(/__(.+?)__/gs, "<b>$1</b>");
	text = text.replace(/~~(.+?)~~/gs, "<s>$1</s>");
	text = text.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, "$1<i>$2</i>");
	text = text.replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, "$1<i>$2</i>");

	// 7. Restore stashed HTML blocks.
	return text.replace(/\u0000TGPH(\d+)\u0000/g, (_m, idx: string) => placeholders[Number(idx)] ?? "");
}

/**
 * Split long markdown into Telegram-sized chunks while keeping fenced code blocks balanced.
 */
export function chunkTelegramMarkdown(markdown: string, maxLen = TELEGRAM_SAFE_MAX_LENGTH): string[] {
	const trimmed = markdown.trim();
	if (!trimmed) return [];
	if (trimmed.length <= maxLen) return [trimmed];

	const lines = trimmed.split(/\r?\n/);
	const chunks: string[] = [];
	let currentLines: string[] = [];
	let currentLen = 0;
	let openFenceLang: string | undefined;

	const flush = () => {
		if (currentLines.length === 0) return;
		const body = [...currentLines];
		if (openFenceLang !== undefined) {
			body.push("```");
		}
		chunks.push(body.join("\n"));
		currentLines = openFenceLang !== undefined ? [`\`\`\`${openFenceLang}`] : [];
		currentLen = currentLines.reduce((sum, l) => sum + l.length + 1, 0);
	};

	for (const rawLine of lines) {
		const fenceMatch = rawLine.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
		// Hard-wrap single huge lines that exceed maxLen.
		if (rawLine.length > maxLen - 16) {
			if (currentLines.length > 0) flush();
			for (let offset = 0; offset < rawLine.length; offset += maxLen - 16) {
				chunks.push(rawLine.slice(offset, offset + maxLen - 16));
			}
			continue;
		}

		const addedLen = rawLine.length + 1;
		if (currentLen + addedLen > maxLen && currentLines.length > 0) {
			flush();
		}

		currentLines.push(rawLine);
		currentLen += addedLen;

		if (fenceMatch) {
			openFenceLang = openFenceLang === undefined ? fenceMatch[1] : undefined;
		}
	}

	if (currentLines.length > 0) {
		const body = currentLines.join("\n").trim();
		if (body && body !== "```") {
			chunks.push(openFenceLang !== undefined ? `${body}\n\`\`\`` : body);
		}
	}

	return chunks;
}

export function truncatePreviewText(text: string, maxLen = 3600): string {
	const clean = text.trim();
	if (clean.length <= maxLen) return clean;
	return `...\n${clean.slice(clean.length - maxLen)}`;
}
