import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import {
	applyTodoAction,
	createEmptyTodoState,
	getVisibleTasks,
	restoreTodoState,
	type TodoParams,
	type TodoState,
} from "./state.ts";
import { TodoWidgetComponent } from "./widget.ts";

const STATE_ENTRY_TYPE = "todo-state";
const LEGACY_ENTRY_TYPES = new Set(["todo-state", "rpiv-todo-state", "todo"]);
const WIDGET_KEY = "todo";

const BatchTaskItemSchema = Type.Object({
	subject: Type.String({ description: "Task subject line" }),
	description: Type.Optional(Type.String({ description: "Long-form task description" })),
	activeForm: Type.Optional(
		Type.String({ description: "Present-continuous spinner label shown while status is in_progress" }),
	),
	owner: Type.Optional(Type.String({ description: "Agent/owner assigned to this task" })),
	blockedBy: Type.Optional(Type.Array(Type.Number(), { description: "Existing task ids this item waits on" })),
	metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Arbitrary metadata" })),
});

const TodoParamsSchema = Type.Object({
	action: StringEnum(["create", "update", "list", "get", "delete", "clear"] as const, {
		description: "Task list action",
	}),
	id: Type.Optional(Type.Number({ description: "Task id (required for update, get, delete)" })),
	subject: Type.Optional(
		Type.String({ description: "Task subject line (required for create unless tasks[] is set)" }),
	),
	description: Type.Optional(Type.String({ description: "Long-form task description" })),
	activeForm: Type.Optional(
		Type.String({ description: "Present-continuous label shown while status is in_progress" }),
	),
	status: Type.Optional(
		StringEnum(["pending", "in_progress", "completed", "deleted"] as const, {
			description: "Task status (update) or status filter (list)",
		}),
	),
	owner: Type.Optional(Type.String({ description: "Agent/owner assigned to this task" })),
	blockedBy: Type.Optional(Type.Array(Type.Number(), { description: "Initial blockedBy ids (create only)" })),
	addBlockedBy: Type.Optional(
		Type.Array(Type.Number(), { description: "Task ids to add to blockedBy (update only)" }),
	),
	removeBlockedBy: Type.Optional(
		Type.Array(Type.Number(), { description: "Task ids to remove from blockedBy (update only)" }),
	),
	includeDeleted: Type.Optional(Type.Boolean({ description: "Include deleted tasks in list output" })),
	metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Arbitrary metadata" })),
	tasks: Type.Optional(Type.Array(BatchTaskItemSchema, { description: "Batch create independent tasks in one call" })),
});

const PROMPT_GUIDELINES = [
	"Use `todo` for complex work with 3+ steps, when the user gives you a list of tasks, or immediately after receiving new instructions to capture requirements. Skip it for single trivial tasks and purely conversational requests.",
	"When starting a task from the todo list, mark it in_progress BEFORE beginning work. Mark it completed IMMEDIATELY when done — never batch completions. Exactly one task in_progress at a time.",
	"Never mark a task completed if tests are failing, the implementation is partial, or you hit unresolved errors — keep it in_progress and create a new task for the blocker instead.",
	"Task status is a 4-state machine: pending → in_progress → completed, plus deleted as a tombstone. Pass activeForm (present-continuous label, e.g. 'researching existing tool') when marking in_progress.",
	'To change a task\'s status, call update with id and status, e.g. {"action":"update","id":3,"status":"completed"}.',
	"Use blockedBy on create and addBlockedBy / removeBlockedBy on update. Cycles are rejected.",
	"To create several independent tasks at once, pass create with tasks: [{subject}, ...].",
];

function sessionKey(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionId() || "default";
}

function replayBranchState(ctx: ExtensionContext): TodoState {
	let restored: TodoState | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && LEGACY_ENTRY_TYPES.has(entry.customType)) {
			const candidate = restoreTodoState(entry.data);
			if (candidate) restored = candidate;
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "todo") {
			const candidate = restoreTodoState(entry.message.details);
			if (candidate) restored = candidate;
		}
	}
	return restored ?? createEmptyTodoState();
}

export default function todoExtension(pi: ExtensionAPI): void {
	const states = new Map<string, TodoState>();
	let activeWidget: TodoWidgetComponent | undefined;
	let activeSessionId = "default";

	const getState = (key: string): TodoState => {
		let state = states.get(key);
		if (!state) {
			state = createEmptyTodoState();
			states.set(key, state);
		}
		return state;
	};

	const syncWidget = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) return;
		const key = sessionKey(ctx);
		activeSessionId = key;
		const visible = getVisibleTasks(getState(key));
		if (visible.length === 0) {
			activeWidget = undefined;
			ctx.ui.setWidget(WIDGET_KEY, undefined, { placement: "aboveEditor" });
			return;
		}
		if (!activeWidget) {
			ctx.ui.setWidget(
				WIDGET_KEY,
				(tui, theme) => {
					const widget = new TodoWidgetComponent(
						() => getState(activeSessionId),
						theme,
						() => tui.requestRender(),
					);
					activeWidget = widget;
					return widget;
				},
				{ placement: "aboveEditor" },
			);
		} else {
			activeWidget.refresh();
		}
	};

	const hydrateSession = (ctx: ExtensionContext): void => {
		const key = sessionKey(ctx);
		activeSessionId = key;
		states.set(key, replayBranchState(ctx));
		activeWidget = undefined;
		syncWidget(ctx);
	};

	pi.on("session_start", (_event, ctx) => hydrateSession(ctx));
	pi.on("session_tree", (_event, ctx) => hydrateSession(ctx));

	pi.registerTool({
		name: "todo",
		label: "Todo",
		description:
			"Manage a task list for tracking multi-step progress. Actions: create (single or batch via tasks[]), update, list, get, delete (tombstone), clear.",
		promptSnippet: "Manage a task list to track multi-step progress",
		promptGuidelines: PROMPT_GUIDELINES,
		parameters: TodoParamsSchema,

		async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
			const key = sessionKey(ctx);
			const params = rawParams as TodoParams;
			const result = applyTodoAction(getState(key), params);
			if (!result.ok) {
				return {
					content: [{ type: "text", text: result.error ?? "Todo action failed." }],
					details: { tasks: result.state.tasks, nextId: result.state.nextId },
					isError: true,
				};
			}
			if (result.changed) {
				states.set(key, result.state);
				pi.appendEntry(STATE_ENTRY_TYPE, { tasks: result.state.tasks, nextId: result.state.nextId });
				syncWidget(ctx);
			}
			return {
				content: [{ type: "text", text: result.text }],
				details: { tasks: result.state.tasks, nextId: result.state.nextId },
			};
		},

		renderCall(args, theme) {
			const params = args as Partial<TodoParams>;
			const action = params.action ?? "todo";
			let detail = "";
			if (action === "create") {
				detail = params.tasks?.length ? `${params.tasks.length} tasks` : (params.subject ?? "");
			} else if (action === "update" || action === "get" || action === "delete") {
				detail = params.id !== undefined ? `#${params.id}${params.status ? ` → ${params.status}` : ""}` : "";
			}
			return new Text(
				`${theme.fg("toolTitle", theme.bold("todo"))} ${theme.fg("muted", action)}${detail ? ` ${detail}` : ""}`,
				0,
				0,
			);
		},

		renderResult(result, _opts, theme) {
			const first = result.content[0];
			const text = first && first.type === "text" ? first.text : "";
			const summary = text.split("\n")[0] ?? "";
			return new Text(theme.fg("dim", summary), 0, 0);
		},
	});

	pi.registerCommand("todos", {
		description: "Toggle expanded todo list widget (or show status)",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			const visible = getVisibleTasks(getState(sessionKey(ctx)));
			if (visible.length === 0) {
				ctx.ui.notify("No todos in this session.", "info");
				return;
			}
			if (activeWidget) {
				const expanded = activeWidget.toggleExpanded();
				ctx.ui.notify(expanded ? "Todos expanded" : "Todos collapsed", "info");
			} else {
				syncWidget(ctx);
			}
		},
	});
}
