/**
 * Privacy filtering and KV-cache prefix hygiene utilities.
 *
 * - `stripPrivateTags`: O(n) single-pass balanced tag stripper (zero ReDoS)
 *   removing `<private>...</private>` and `<memory-private>...</memory-private>`.
 * - `detectVolatilePrefixTokens`: detector-only scanner for KV-cache-busting
 *   tokens (UUIDs, ISO 8601 timestamps, JWTs, hex hashes); never mutates input.
 */

const MAX_TAG_DEPTH = 100;
const PRIVATE_TAGS = ["private", "memory-private"] as const;

export interface VolatileFinding {
	kind: "uuid" | "iso_timestamp" | "jwt" | "hex_hash";
	sample: string;
	index: number;
}

/**
 * Strip balanced `<private>...</private>` and `<memory-private>...</memory-private>`
 * spans in O(n) time using an explicit depth counter. Unclosed opening tags strip
 * through end-of-string (fail-closed privacy).
 */
export function stripPrivateTags(input: string): string {
	if (!input || !input.includes("<")) return input;

	let out = "";
	let i = 0;
	const n = input.length;
	let depth = 0;
	let activeTag = "";

	while (i < n) {
		if (input[i] === "<") {
			const lowerRest = input.slice(i, i + 20).toLowerCase();
			let matched = false;

			if (depth === 0) {
				for (const tag of PRIVATE_TAGS) {
					const openPrefix = `<${tag}`;
					if (lowerRest.startsWith(openPrefix)) {
						const after = input[i + openPrefix.length];
						if (after === ">" || after === " " || after === "\t" || after === "\n") {
							const closeBracket = input.indexOf(">", i + openPrefix.length);
							if (closeBracket !== -1) {
								activeTag = tag;
								depth = 1;
								i = closeBracket + 1;
								matched = true;
								break;
							}
						}
					}
				}
			} else {
				const openPrefix = `<${activeTag}`;
				const closeTag = `</${activeTag}>`;
				if (lowerRest.startsWith(closeTag)) {
					depth -= 1;
					i += closeTag.length;
					if (depth === 0) activeTag = "";
					matched = true;
				} else if (lowerRest.startsWith(openPrefix)) {
					const after = input[i + openPrefix.length];
					if (after === ">" || after === " " || after === "\t" || after === "\n") {
						const closeBracket = input.indexOf(">", i + openPrefix.length);
						if (closeBracket !== -1) {
							if (depth < MAX_TAG_DEPTH) depth += 1;
							i = closeBracket + 1;
							matched = true;
						}
					}
				}
			}

			if (matched) continue;
		}

		if (depth === 0) {
			out += input[i];
		}
		i += 1;
	}

	return out.replace(/\n{3,}/g, "\n\n").trim();
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const HEX_HASH_RE = /\b(?:[0-9a-f]{64}|[0-9a-f]{40}|[0-9a-f]{32})\b/gi;

/**
 * Detector-only scan for volatile tokens in a system prompt or memory header
 * that would bust provider KV-cache prefixes. Never mutates the input text.
 */
export function detectVolatilePrefixTokens(text: string): VolatileFinding[] {
	const findings: VolatileFinding[] = [];
	const scan = (re: RegExp, kind: VolatileFinding["kind"]) => {
		re.lastIndex = 0;
		for (const m of text.matchAll(re)) {
			findings.push({
				kind,
				sample: m[0].length > 28 ? `${m[0].slice(0, 24)}...` : m[0],
				index: m.index ?? 0,
			});
		}
	};
	scan(UUID_RE, "uuid");
	scan(ISO_TS_RE, "iso_timestamp");
	scan(JWT_RE, "jwt");
	scan(HEX_HASH_RE, "hex_hash");
	findings.sort((a, b) => a.index - b.index);
	return findings;
}

const TAG_RE = /(?:^|[\s,(])#([a-zA-Z][a-zA-Z0-9_-]{1,39})\b/g;
const LINK_RE = /\[\[([^[\]\n]{1,80})\]\]/g;

export function extractTags(text: string): string[] {
	const set = new Set<string>();
	TAG_RE.lastIndex = 0;
	for (const m of text.matchAll(TAG_RE)) {
		set.add(m[1].toLowerCase());
	}
	return [...set];
}

export function extractLinks(text: string): string[] {
	const set = new Set<string>();
	LINK_RE.lastIndex = 0;
	for (const m of text.matchAll(LINK_RE)) {
		set.add(m[1].trim());
	}
	return [...set];
}

export function estimateTokens(text: string): number {
	return Math.max(1, Math.ceil(text.length / 4));
}

export function tokenizeForSimilarity(text: string): Set<string> {
	const words = text
		.toLowerCase()
		.replace(/[^a-z0-9_./-]+/g, " ")
		.trim()
		.split(/\s+/)
		.filter((w) => w.length >= 2);
	return new Set(words);
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 && b.size === 0) return 1;
	if (a.size === 0 || b.size === 0) return 0;
	let intersection = 0;
	for (const token of a) {
		if (b.has(token)) intersection += 1;
	}
	const union = a.size + b.size - intersection;
	return union === 0 ? 0 : intersection / union;
}
