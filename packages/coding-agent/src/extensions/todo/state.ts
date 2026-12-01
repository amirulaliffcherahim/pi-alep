export type TaskStatus = "pending" | "in_progress" | "completed" | "deleted";

export type TaskAction = "create" | "update" | "list" | "get" | "delete" | "clear";

export interface TodoTask {
	id: number;
	subject: string;
	description?: string;
	activeForm?: string;
	status: TaskStatus;
	owner?: string;
	blockedBy: number[];
	metadata?: Record<string, unknown>;
}

export interface TodoState {
	tasks: TodoTask[];
	nextId: number;
}

export interface BatchTaskInput {
	subject: string;
	description?: string;
	activeForm?: string;
	owner?: string;
	blockedBy?: number[];
	metadata?: Record<string, unknown>;
}

export interface TodoParams {
	action: TaskAction;
	id?: number;
	subject?: string;
	description?: string;
	activeForm?: string;
	status?: TaskStatus;
	owner?: string;
	blockedBy?: number[];
	addBlockedBy?: number[];
	removeBlockedBy?: number[];
	includeDeleted?: boolean;
	metadata?: Record<string, unknown>;
	tasks?: BatchTaskInput[];
}

export interface MutationResult {
	ok: boolean;
	state: TodoState;
	changed: boolean;
	text: string;
	error?: string;
}

export function createEmptyTodoState(): TodoState {
	return { tasks: [], nextId: 1 };
}

export function getVisibleTasks(state: TodoState): TodoTask[] {
	return state.tasks.filter((t) => t.status !== "deleted");
}

function hasCycle(tasks: readonly TodoTask[], fromId: number, targetIds: readonly number[]): boolean {
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const visited = new Set<number>();
	const stack = [...targetIds];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		if (cur === fromId) return true;
		if (visited.has(cur)) continue;
		visited.add(cur);
		const node = byId.get(cur);
		if (node) {
			for (const dep of node.blockedBy) stack.push(dep);
		}
	}
	return false;
}

function uniqueSortedIds(ids: readonly number[]): number[] {
	return [...new Set(ids)].sort((a, b) => a - b);
}

function formatTaskLine(task: TodoTask): string {
	const blocked = task.blockedBy.length > 0 ? ` [blocked by ${task.blockedBy.map((id) => `#${id}`).join(", ")}]` : "";
	return `#${task.id} [${task.status}] ${task.subject}${blocked}`;
}

export function applyTodoAction(state: TodoState, params: TodoParams): MutationResult {
	switch (params.action) {
		case "create": {
			if (params.tasks && params.tasks.length > 0) {
				if (params.subject) {
					return {
						ok: false,
						state,
						changed: false,
						text: "",
						error: "Pass either subject or tasks[], not both.",
					};
				}
				const existingIds = new Set(state.tasks.map((t) => t.id));
				let nextId = state.nextId;
				const created: TodoTask[] = [];
				for (const item of params.tasks) {
					const subject = item.subject.trim();
					if (!subject) {
						return { ok: false, state, changed: false, text: "", error: "Task subject must be non-empty." };
					}
					const blockedBy = uniqueSortedIds(item.blockedBy ?? []);
					for (const dep of blockedBy) {
						if (!existingIds.has(dep)) {
							return {
								ok: false,
								state,
								changed: false,
								text: "",
								error: `blockedBy id #${dep} does not exist yet.`,
							};
						}
					}
					created.push({
						id: nextId++,
						subject,
						description: item.description,
						activeForm: item.activeForm,
						status: "pending",
						owner: item.owner,
						blockedBy,
						metadata: item.metadata ? { ...item.metadata } : undefined,
					});
				}
				const nextState: TodoState = { tasks: [...state.tasks, ...created], nextId };
				return {
					ok: true,
					state: nextState,
					changed: true,
					text: created.map((t) => `Created #${t.id}: ${t.subject} (${t.status})`).join("\n"),
				};
			}

			const subject = params.subject?.trim();
			if (!subject) {
				return { ok: false, state, changed: false, text: "", error: "create requires subject or tasks[]." };
			}
			const existingIds = new Set(state.tasks.map((t) => t.id));
			const blockedBy = uniqueSortedIds(params.blockedBy ?? []);
			for (const dep of blockedBy) {
				if (!existingIds.has(dep)) {
					return { ok: false, state, changed: false, text: "", error: `blockedBy id #${dep} does not exist.` };
				}
			}
			const task: TodoTask = {
				id: state.nextId,
				subject,
				description: params.description,
				activeForm: params.activeForm,
				status: "pending",
				owner: params.owner,
				blockedBy,
				metadata: params.metadata ? { ...params.metadata } : undefined,
			};
			const nextState: TodoState = { tasks: [...state.tasks, task], nextId: state.nextId + 1 };
			return {
				ok: true,
				state: nextState,
				changed: true,
				text: `Created #${task.id}: ${task.subject} (${task.status})`,
			};
		}

		case "update": {
			if (params.id === undefined) {
				return { ok: false, state, changed: false, text: "", error: "update requires id." };
			}
			const idx = state.tasks.findIndex((t) => t.id === params.id);
			if (idx < 0) {
				return { ok: false, state, changed: false, text: "", error: `Task #${params.id} not found.` };
			}
			const hasMutation =
				params.status !== undefined ||
				params.subject !== undefined ||
				params.description !== undefined ||
				params.activeForm !== undefined ||
				params.owner !== undefined ||
				params.addBlockedBy !== undefined ||
				params.removeBlockedBy !== undefined ||
				params.metadata !== undefined;
			if (!hasMutation) {
				return {
					ok: false,
					state,
					changed: false,
					text: "",
					error: "update requires at least one mutable field (status, subject, description, activeForm, owner, addBlockedBy, removeBlockedBy, metadata).",
				};
			}

			const prev = state.tasks[idx]!;
			let nextBlocked = [...prev.blockedBy];
			if (params.addBlockedBy && params.addBlockedBy.length > 0) {
				const existingIds = new Set(state.tasks.map((t) => t.id));
				for (const dep of params.addBlockedBy) {
					if (!existingIds.has(dep)) {
						return { ok: false, state, changed: false, text: "", error: `blockedBy id #${dep} does not exist.` };
					}
				}
				if (hasCycle(state.tasks, prev.id, params.addBlockedBy)) {
					return {
						ok: false,
						state,
						changed: false,
						text: "",
						error: `Dependency cycle detected for #${prev.id}.`,
					};
				}
				nextBlocked = uniqueSortedIds([...nextBlocked, ...params.addBlockedBy]);
			}
			if (params.removeBlockedBy && params.removeBlockedBy.length > 0) {
				const removeSet = new Set(params.removeBlockedBy);
				nextBlocked = nextBlocked.filter((id) => !removeSet.has(id));
			}

			let nextMetadata = prev.metadata ? { ...prev.metadata } : undefined;
			if (params.metadata) {
				nextMetadata = nextMetadata ?? {};
				for (const [k, v] of Object.entries(params.metadata)) {
					if (v === null) delete nextMetadata[k];
					else nextMetadata[k] = v;
				}
			}

			const updated: TodoTask = {
				...prev,
				subject: params.subject !== undefined ? params.subject.trim() || prev.subject : prev.subject,
				description: params.description !== undefined ? params.description : prev.description,
				activeForm: params.activeForm !== undefined ? params.activeForm : prev.activeForm,
				status: params.status ?? prev.status,
				owner: params.owner !== undefined ? params.owner : prev.owner,
				blockedBy: nextBlocked,
				metadata: nextMetadata,
			};

			const nextTasks = state.tasks.map((t, i) => (i === idx ? updated : t));
			const statusNote = prev.status !== updated.status ? ` (${prev.status} → ${updated.status})` : "";
			return {
				ok: true,
				state: { ...state, tasks: nextTasks },
				changed: true,
				text: `Updated #${updated.id}${statusNote}`,
			};
		}

		case "delete": {
			if (params.id === undefined) {
				return { ok: false, state, changed: false, text: "", error: "delete requires id." };
			}
			const idx = state.tasks.findIndex((t) => t.id === params.id);
			if (idx < 0) {
				return { ok: false, state, changed: false, text: "", error: `Task #${params.id} not found.` };
			}
			const nextTasks = state.tasks.map((t, i) => (i === idx ? { ...t, status: "deleted" as const } : t));
			return {
				ok: true,
				state: { ...state, tasks: nextTasks },
				changed: true,
				text: `Deleted #${params.id}`,
			};
		}

		case "clear": {
			return {
				ok: true,
				state: createEmptyTodoState(),
				changed: true,
				text: "Cleared all tasks.",
			};
		}

		case "get": {
			if (params.id === undefined) {
				return { ok: false, state, changed: false, text: "", error: "get requires id." };
			}
			const task = state.tasks.find((t) => t.id === params.id);
			if (!task) {
				return { ok: false, state, changed: false, text: "", error: `Task #${params.id} not found.` };
			}
			const lines = [formatTaskLine(task)];
			if (task.description) lines.push(`description: ${task.description}`);
			if (task.activeForm) lines.push(`activeForm: ${task.activeForm}`);
			if (task.owner) lines.push(`owner: ${task.owner}`);
			return { ok: true, state, changed: false, text: lines.join("\n") };
		}

		case "list": {
			let rows = params.includeDeleted ? state.tasks : getVisibleTasks(state);
			if (params.status) {
				rows = rows.filter((t) => t.status === params.status);
			}
			if (rows.length === 0) {
				return { ok: true, state, changed: false, text: "No tasks." };
			}
			return {
				ok: true,
				state,
				changed: false,
				text: rows.map(formatTaskLine).join("\n"),
			};
		}
	}
}

export function restoreTodoState(raw: unknown): TodoState | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as { tasks?: unknown; todos?: unknown; nextId?: unknown };
	const list = Array.isArray(obj.tasks) ? obj.tasks : Array.isArray(obj.todos) ? obj.todos : undefined;
	if (!list) return undefined;

	const tasks: TodoTask[] = [];
	let maxId = 0;
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const t = item as Partial<TodoTask>;
		if (typeof t.id !== "number" || typeof t.subject !== "string") continue;
		const status: TaskStatus =
			t.status === "pending" || t.status === "in_progress" || t.status === "completed" || t.status === "deleted"
				? t.status
				: "pending";
		tasks.push({
			id: t.id,
			subject: t.subject,
			description: typeof t.description === "string" ? t.description : undefined,
			activeForm: typeof t.activeForm === "string" ? t.activeForm : undefined,
			status,
			owner: typeof t.owner === "string" ? t.owner : undefined,
			blockedBy: Array.isArray(t.blockedBy) ? t.blockedBy.filter((n): n is number => typeof n === "number") : [],
			metadata: t.metadata && typeof t.metadata === "object" ? (t.metadata as Record<string, unknown>) : undefined,
		});
		if (t.id > maxId) maxId = t.id;
	}
	const nextId = typeof obj.nextId === "number" && obj.nextId > maxId ? obj.nextId : maxId + 1;
	return { tasks, nextId };
}
