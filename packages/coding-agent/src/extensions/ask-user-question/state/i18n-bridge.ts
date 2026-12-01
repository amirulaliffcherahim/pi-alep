/**
 * i18n bridge for built-in ask_user_question.
 * Uses canonical English fallback literals at render time.
 */

import { ROW_INTENT_META, type SentinelKind } from "./row-intent.ts";

export const I18N_NAMESPACE = "@juicesharp/rpiv-ask-user-question";

type ScopeFn = (key: string, fallback: string) => string;

export const t: ScopeFn = (_key, fallback) => fallback;

export function displayLabel(kind: SentinelKind): string {
	return t(`sentinel.${kind}`, ROW_INTENT_META[kind].label);
}
