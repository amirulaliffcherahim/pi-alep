import type { InlineExtension } from "../core/extensions/types.ts";
import adviceExtension from "./advice/index.ts";
import askUserQuestionExtension from "./ask-user-question/index.ts";
import attachmentsExtension from "./attachments/index.ts";
import codemodeExtension from "./codemode/index.ts";
import contextFoldExtension from "./context-fold/index.ts";
import guardrailsExtension from "./guardrails/index.ts";
import imageExtension from "./image/index.ts";
import mcpExtension from "./mcp/index.ts";
import memoryExtension from "./memory/index.ts";
import subagentsExtension from "./subagents/index.ts";
import todoExtension from "./todo/index.ts";
import toolSearchExtension from "./tool-search/index.ts";

export const builtInExtensions: InlineExtension[] = [
	// Replaceable: an extension that registers `codemode`, `tool_search`, `todo`, `ask_user_question`, `advise`/`discuss`, `memory_*`, or `/mcp`
	// (such as a third-party MCP or memory extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
	{ name: "todo", factory: todoExtension, replaceable: true, builtin: true },
	{ name: "ask-user-question", factory: askUserQuestionExtension, replaceable: true, builtin: true },
	{ name: "advice", factory: adviceExtension, replaceable: true, builtin: true },
	{ name: "memory", factory: memoryExtension, replaceable: true, builtin: true },
	{ name: "guardrails", factory: guardrailsExtension, replaceable: true, builtin: true },
	{ name: "attachments", factory: attachmentsExtension, replaceable: true, builtin: true },
	{ name: "context-fold", factory: contextFoldExtension, replaceable: true, builtin: true },
	{ name: "image", factory: imageExtension, replaceable: true, builtin: true },
	{ name: "subagents", factory: subagentsExtension, replaceable: true, builtin: true },
];
