/**
 * Built-in `ask_user_question` extension (vendored from `@juicesharp/rpiv-ask-user-question`).
 * Registers a structured option selector with an automatically appended `Type something.`
 * custom-answer row, multi-select, optional markdown previews, and RPC fallback.
 */

import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { registerAskUserQuestionTool } from "./ask-user-question.ts";
import { registerAskUserQuestionReconciler } from "./reconcile.ts";

export {
	ASK_USER_ANSWER_EVENT,
	ASK_USER_ANSWER_RESULT_EVENT,
	ASK_USER_BLOCKED_EVENT,
	ASK_USER_PROMPT_EVENT,
	type AskUserAnswerEntry,
	type AskUserAnswerEventPayload,
	type AskUserAnswerRejectCode,
	type AskUserAnswerResultEventPayload,
	type AskUserBlockedEventPayload,
	type AskUserPromptEventPayload,
	type AskUserPromptOption,
	type AskUserPromptQuestion,
} from "./events.ts";

export default function askUserQuestionExtension(pi: ExtensionAPI): void {
	registerAskUserQuestionTool(pi);
	registerAskUserQuestionReconciler(pi);
}
