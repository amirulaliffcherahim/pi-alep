import type { InlineExtension } from "../core/extensions/types.ts";
import adviceExtension from "./advice/index.ts";
import askUserQuestionExtension from "./ask-user-question/index.ts";
import codemodeExtension from "./codemode/index.ts";
import mcpExtension from "./mcp/index.ts";
import todoExtension from "./todo/index.ts";
import toolSearchExtension from "./tool-search/index.ts";

export const builtInExtensions: InlineExtension[] = [
	// Replaceable: an extension that registers `codemode`, `tool_search`, `todo`, `ask_user_question`, `advise`/`discuss`, or `/mcp`
	// (such as a third-party MCP extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
	{ name: "todo", factory: todoExtension, replaceable: true, builtin: true },
	{ name: "ask-user-question", factory: askUserQuestionExtension, replaceable: true, builtin: true },
	{ name: "advice", factory: adviceExtension, replaceable: true, builtin: true },
];
