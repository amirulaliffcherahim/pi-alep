/**
 * Minimal zero-dependency Telegram Bot API client using Node's built-in fetch.
 */

export interface TelegramUser {
	id: number;
	is_bot?: boolean;
	first_name: string;
	username?: string;
}

export interface TelegramChat {
	id: number;
	type: string;
}

export interface TelegramPhotoSize {
	file_id: string;
	width: number;
	height: number;
	file_size?: number;
}

export interface TelegramDocument {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

export interface TelegramMessage {
	message_id: number;
	chat: TelegramChat;
	from?: TelegramUser;
	text?: string;
	caption?: string;
	photo?: TelegramPhotoSize[];
	document?: TelegramDocument;
	poll?: {
		id: string;
		question: string;
	};
}

export interface TelegramCallbackQuery {
	id: string;
	from: TelegramUser;
	message?: TelegramMessage;
	data?: string;
}

export interface TelegramPollAnswer {
	poll_id: string;
	user?: TelegramUser;
	option_ids: number[];
}

export interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
	callback_query?: TelegramCallbackQuery;
	poll_answer?: TelegramPollAnswer;
}

export interface TelegramInlineKeyboardButton {
	text: string;
	callback_data?: string;
	url?: string;
	copy_text?: { text: string };
}

export interface TelegramKeyboardButton {
	text: string;
	request_location?: boolean;
	request_contact?: boolean;
}

export type TelegramReplyMarkup =
	| { inline_keyboard: TelegramInlineKeyboardButton[][] }
	| { force_reply: true; input_field_placeholder?: string; selective?: boolean }
	| {
			keyboard: TelegramKeyboardButton[][];
			one_time_keyboard?: boolean;
			resize_keyboard?: boolean;
			input_field_placeholder?: string;
	  }
	| { remove_keyboard: true };

export type TelegramChatAction = "typing" | "upload_photo" | "upload_document" | "find_location" | "record_voice";

interface TelegramApiResponse<T> {
	ok: boolean;
	result?: T;
	description?: string;
	error_code?: number;
}

interface TelegramFileInfo {
	file_path?: string;
}

export class TelegramBotClient {
	private readonly botToken: string;

	constructor(botToken: string) {
		this.botToken = botToken;
	}

	private async call<T>(
		method: string,
		body?: Record<string, unknown>,
		options?: { signal?: AbortSignal },
	): Promise<T> {
		const response = await fetch(`https://api.telegram.org/bot${this.botToken}/${method}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: body ? JSON.stringify(body) : "{}",
			signal: options?.signal,
		});
		const json = (await response.json()) as TelegramApiResponse<T>;
		if (!response.ok || !json.ok || json.result === undefined) {
			throw new Error(
				`Telegram ${method} failed (${json.error_code ?? response.status}): ${json.description ?? "unknown"}`,
			);
		}
		return json.result;
	}

	async getMe(signal?: AbortSignal): Promise<TelegramUser> {
		return this.call<TelegramUser>("getMe", undefined, { signal });
	}

	async getUpdates(offset: number, timeoutSec = 25, signal?: AbortSignal): Promise<TelegramUpdate[]> {
		return this.call<TelegramUpdate[]>(
			"getUpdates",
			{
				offset,
				timeout: timeoutSec,
				allowed_updates: ["message", "callback_query", "poll_answer"],
			},
			{ signal },
		);
	}

	async sendMessage(
		chatId: number,
		text: string,
		options?: {
			parseMode?: "HTML";
			replyToMessageId?: number;
			replyMarkup?: TelegramReplyMarkup;
			disableNotification?: boolean;
			messageEffectId?: string;
		},
	): Promise<TelegramMessage> {
		return this.call<TelegramMessage>("sendMessage", {
			chat_id: chatId,
			text,
			...(options?.parseMode ? { parse_mode: options.parseMode } : {}),
			...(options?.replyToMessageId ? { reply_to_message_id: options.replyToMessageId } : {}),
			...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
			...(options?.disableNotification ? { disable_notification: true } : {}),
			...(options?.messageEffectId ? { message_effect_id: options.messageEffectId } : {}),
			disable_web_page_preview: true,
		});
	}

	async editMessageText(
		chatId: number,
		messageId: number,
		text: string,
		options?: {
			parseMode?: "HTML";
			replyMarkup?: { inline_keyboard: TelegramInlineKeyboardButton[][] };
		},
	): Promise<void> {
		try {
			await this.call("editMessageText", {
				chat_id: chatId,
				message_id: messageId,
				text,
				...(options?.parseMode ? { parse_mode: options.parseMode } : {}),
				...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
				disable_web_page_preview: true,
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (msg.includes("message is not modified")) return;
			throw error;
		}
	}

	async deleteMessage(chatId: number, messageId: number): Promise<void> {
		try {
			await this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
		} catch {
			// Best-effort cleanup
		}
	}

	async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
		try {
			await this.call("answerCallbackQuery", {
				callback_query_id: callbackQueryId,
				...(text ? { text } : {}),
			});
		} catch {
			// Best-effort ack
		}
	}

	async sendPoll(
		chatId: number,
		options: {
			question: string;
			options: string[];
			allowsMultipleAnswers?: boolean;
			isAnonymous?: boolean;
			type?: "regular" | "quiz";
			correctOptionId?: number;
			replyToMessageId?: number;
			disableNotification?: boolean;
		},
	): Promise<TelegramMessage> {
		return this.call<TelegramMessage>("sendPoll", {
			chat_id: chatId,
			question: options.question.slice(0, 300),
			options: options.options.slice(0, 10).map((text) => ({ text: text.slice(0, 100) })),
			allows_multiple_answers: options.allowsMultipleAnswers ?? false,
			is_anonymous: options.isAnonymous ?? false,
			...(options.type ? { type: options.type } : {}),
			...(options.type === "quiz" && options.correctOptionId !== undefined
				? { correct_option_id: options.correctOptionId }
				: {}),
			...(options.replyToMessageId ? { reply_to_message_id: options.replyToMessageId } : {}),
			...(options.disableNotification ? { disable_notification: true } : {}),
		});
	}

	async setMessageReaction(chatId: number, messageId: number, emoji: string): Promise<void> {
		try {
			await this.call("setMessageReaction", {
				chat_id: chatId,
				message_id: messageId,
				reaction: [{ type: "emoji", emoji }],
			});
		} catch {
			// Reactions are best-effort (some emojis/chats disallow specific reactions)
		}
	}

	async sendChecklist(
		chatId: number,
		options: {
			title: string;
			tasks: string[];
			replyToMessageId?: number;
			disableNotification?: boolean;
		},
	): Promise<TelegramMessage> {
		return this.call<TelegramMessage>("sendChecklist", {
			chat_id: chatId,
			checklist: {
				title: options.title.slice(0, 255),
				tasks: options.tasks.slice(0, 30).map((text, idx) => ({
					id: idx + 1,
					text: text.slice(0, 100),
				})),
				others_can_add_tasks: true,
				others_can_mark_tasks_as_done: true,
			},
			...(options.replyToMessageId ? { reply_to_message_id: options.replyToMessageId } : {}),
			...(options.disableNotification ? { disable_notification: true } : {}),
		});
	}

	async sendChatAction(chatId: number, action: TelegramChatAction = "typing"): Promise<void> {
		try {
			await this.call("sendChatAction", { chat_id: chatId, action });
		} catch {
			// Typing indicator is best-effort
		}
	}

	async setMyCommands(commands: Array<{ command: string; description: string }>): Promise<void> {
		await this.call("setMyCommands", { commands });
	}

	async downloadFile(fileId: string): Promise<{ data: Buffer; filePath: string }> {
		const info = await this.call<TelegramFileInfo>("getFile", { file_id: fileId });
		if (!info.file_path) {
			throw new Error("Telegram getFile returned no file_path");
		}
		const response = await fetch(`https://api.telegram.org/file/bot${this.botToken}/${info.file_path}`);
		if (!response.ok) {
			throw new Error(`Telegram file download failed (${response.status})`);
		}
		const buffer = Buffer.from(await response.arrayBuffer());
		return { data: buffer, filePath: info.file_path };
	}
}
