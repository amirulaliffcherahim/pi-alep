/**
 * Strict JSON parser & validator for native Telegram UI payloads emitted by the LLM.
 */

import type { TelegramInlineKeyboardButton, TelegramKeyboardButton } from "./client.ts";

export interface TelegramUiText {
	kind: "text";
	text: string;
	silent?: boolean;
	effectId?: string;
}

export interface TelegramUiInlineKeyboard {
	kind: "inline_keyboard";
	text: string;
	buttons: TelegramInlineKeyboardButton[][];
	silent?: boolean;
	effectId?: string;
}

export interface TelegramUiPoll {
	kind: "poll";
	question: string;
	options: string[];
	allowsMultipleAnswers: boolean;
	isAnonymous: boolean;
	pollType?: "regular" | "quiz";
	correctOptionId?: number;
	silent?: boolean;
}

export interface TelegramUiForceReply {
	kind: "force_reply";
	text: string;
	placeholder?: string;
	silent?: boolean;
}

export interface TelegramUiReplyKeyboard {
	kind: "reply_keyboard";
	text: string;
	buttons: TelegramKeyboardButton[][];
	oneTime: boolean;
	placeholder?: string;
	silent?: boolean;
}

export interface TelegramUiReaction {
	kind: "reaction";
	emoji: string;
	text?: string;
}

export interface TelegramUiChecklist {
	kind: "checklist";
	title: string;
	tasks: string[];
	silent?: boolean;
}

export type TelegramUiPayload =
	| TelegramUiText
	| TelegramUiInlineKeyboard
	| TelegramUiPoll
	| TelegramUiForceReply
	| TelegramUiReplyKeyboard
	| TelegramUiReaction
	| TelegramUiChecklist;

function truncateUtf8Bytes(input: string, maxBytes: number): string {
	if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
	let out = input;
	while (out.length > 0 && Buffer.byteLength(out, "utf8") > maxBytes) {
		out = out.slice(0, -1);
	}
	return out;
}

function unwrapJsonCandidate(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
	const fenced = trimmed.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);
	if (fenced) {
		const inner = fenced[1].trim();
		if (inner.startsWith("{") && inner.endsWith("}")) return inner;
	}
	return undefined;
}

function parseInlineButton(raw: unknown): TelegramInlineKeyboardButton | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const rec = raw as Record<string, unknown>;
	const text = typeof rec.label === "string" ? rec.label.trim() : typeof rec.text === "string" ? rec.text.trim() : "";
	if (!text) return undefined;
	if (typeof rec.copy_text === "string" && rec.copy_text.trim()) {
		return { text, copy_text: { text: rec.copy_text } };
	}
	if (
		rec.copy_text &&
		typeof rec.copy_text === "object" &&
		typeof (rec.copy_text as Record<string, unknown>).text === "string"
	) {
		return { text, copy_text: { text: (rec.copy_text as Record<string, unknown>).text as string } };
	}
	if (typeof rec.url === "string" && /^https?:\/\//i.test(rec.url.trim())) {
		return { text, url: rec.url.trim() };
	}
	const cb = typeof rec.callback_data === "string" && rec.callback_data.trim() ? rec.callback_data.trim() : text;
	return { text, callback_data: truncateUtf8Bytes(cb, 64) };
}

function parseReplyButton(raw: unknown): TelegramKeyboardButton | undefined {
	if (typeof raw === "string" && raw.trim()) return { text: raw.trim() };
	if (!raw || typeof raw !== "object") return undefined;
	const rec = raw as Record<string, unknown>;
	const text = typeof rec.label === "string" ? rec.label.trim() : typeof rec.text === "string" ? rec.text.trim() : "";
	if (!text) return undefined;
	return {
		text,
		...(rec.request_location === true ? { request_location: true } : {}),
		...(rec.request_contact === true ? { request_contact: true } : {}),
	};
}

/**
 * Parse a strict JSON Telegram UI payload from model output.
 * Returns undefined when the output is regular chat prose.
 */
export function parseTelegramUiPayload(raw: string): TelegramUiPayload | undefined {
	const jsonText = unwrapJsonCandidate(raw);
	if (!jsonText) return undefined;

	let parsed: unknown;
	try {
		parsed = JSON.parse(jsonText);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const rec = parsed as Record<string, unknown>;
	const type = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
	const silent = rec.silent === true ? true : undefined;
	const effectId = typeof rec.effect_id === "string" && rec.effect_id.trim() ? rec.effect_id.trim() : undefined;

	if (type === "text") {
		if (typeof rec.text !== "string" || !rec.text.trim()) return undefined;
		return { kind: "text", text: rec.text, silent, effectId };
	}

	if (type === "inline_keyboard") {
		if (typeof rec.text !== "string" || !rec.text.trim()) return undefined;
		if (!Array.isArray(rec.buttons)) return undefined;
		const rows: TelegramInlineKeyboardButton[][] = [];
		for (const row of rec.buttons) {
			if (!Array.isArray(row)) continue;
			const parsedRow = row
				.map((btn) => parseInlineButton(btn))
				.filter((b): b is TelegramInlineKeyboardButton => b !== undefined);
			if (parsedRow.length > 0) rows.push(parsedRow);
		}
		if (rows.length === 0) return undefined;
		return { kind: "inline_keyboard", text: rec.text, buttons: rows, silent, effectId };
	}

	if (type === "poll") {
		if (typeof rec.question !== "string" || !rec.question.trim()) return undefined;
		if (!Array.isArray(rec.options)) return undefined;
		const options = rec.options
			.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
			.map((o) => o.trim())
			.slice(0, 10);
		if (options.length < 2) return undefined;
		const pollType = rec.poll_type === "quiz" || rec.is_quiz === true ? "quiz" : "regular";
		const correctOptionId =
			typeof rec.correct_option_id === "number" && Number.isInteger(rec.correct_option_id)
				? rec.correct_option_id
				: undefined;
		return {
			kind: "poll",
			question: rec.question.trim(),
			options,
			allowsMultipleAnswers: rec.allows_multiple_answers === true,
			isAnonymous: rec.is_anonymous === true,
			pollType,
			correctOptionId,
			silent,
		};
	}

	if (type === "force_reply") {
		if (typeof rec.text !== "string" || !rec.text.trim()) return undefined;
		const placeholder =
			typeof rec.placeholder === "string" && rec.placeholder.trim()
				? rec.placeholder.trim().slice(0, 64)
				: undefined;
		return { kind: "force_reply", text: rec.text, placeholder, silent };
	}

	if (type === "reply_keyboard") {
		if (typeof rec.text !== "string" || !rec.text.trim()) return undefined;
		if (!Array.isArray(rec.buttons)) return undefined;
		const rows: TelegramKeyboardButton[][] = [];
		for (const row of rec.buttons) {
			if (!Array.isArray(row)) continue;
			const parsedRow = row
				.map((btn) => parseReplyButton(btn))
				.filter((b): b is TelegramKeyboardButton => b !== undefined);
			if (parsedRow.length > 0) rows.push(parsedRow);
		}
		if (rows.length === 0) return undefined;
		const placeholder =
			typeof rec.placeholder === "string" && rec.placeholder.trim()
				? rec.placeholder.trim().slice(0, 64)
				: undefined;
		return {
			kind: "reply_keyboard",
			text: rec.text,
			buttons: rows,
			oneTime: rec.one_time !== false,
			placeholder,
			silent,
		};
	}

	if (type === "reaction") {
		const emoji = typeof rec.emoji === "string" ? rec.emoji.trim() : "";
		if (!emoji) return undefined;
		const text = typeof rec.text === "string" && rec.text.trim() ? rec.text.trim() : undefined;
		return { kind: "reaction", emoji, text };
	}

	if (type === "checklist") {
		if (typeof rec.title !== "string" || !rec.title.trim()) return undefined;
		if (!Array.isArray(rec.tasks)) return undefined;
		const tasks = rec.tasks
			.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
			.map((t) => t.trim())
			.slice(0, 30);
		if (tasks.length === 0) return undefined;
		return { kind: "checklist", title: rec.title.trim(), tasks, silent };
	}

	return undefined;
}
