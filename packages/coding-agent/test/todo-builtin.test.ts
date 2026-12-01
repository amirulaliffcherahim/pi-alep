import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { applyTodoAction, createEmptyTodoState, type TodoState } from "../src/extensions/todo/state.ts";
import { TodoWidgetComponent } from "../src/extensions/todo/widget.ts";
import type { Theme } from "../src/modes/interactive/theme/theme.ts";

const stubTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	strikethrough: (text: string) => text,
} as unknown as Theme;

function makeClickEvent(): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x: 2,
		y: 0,
		screenX: 2,
		screenY: 10,
		width: 100,
		height: 2,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

describe("built-in todo state", () => {
	it("creates batch tasks, updates status, rejects cycles, and deletes tombstones", () => {
		let state = createEmptyTodoState();
		const created = applyTodoAction(state, {
			action: "create",
			tasks: [{ subject: "Task A" }, { subject: "Task B" }, { subject: "Task C" }],
		});
		expect(created.ok).toBe(true);
		state = created.state;
		expect(state.tasks).toHaveLength(3);

		const dep = applyTodoAction(state, { action: "update", id: 2, addBlockedBy: [1] });
		expect(dep.ok).toBe(true);
		state = dep.state;

		const cycle = applyTodoAction(state, { action: "update", id: 1, addBlockedBy: [2] });
		expect(cycle.ok).toBe(false);
		expect(cycle.error).toContain("cycle");

		const del = applyTodoAction(state, { action: "delete", id: 3 });
		expect(del.ok).toBe(true);
		state = del.state;

		const listed = applyTodoAction(state, { action: "list" });
		expect(listed.text).not.toContain("#3");
		expect(listed.text).toContain("#1");
		expect(listed.text).toContain("#2");
	});
});

describe("TodoWidgetComponent", () => {
	it("collapses to 2 rows by default and expands/collapses on UI click", () => {
		let state: TodoState = createEmptyTodoState();
		const batch = applyTodoAction(state, {
			action: "create",
			tasks: Array.from({ length: 8 }, (_, i) => ({ subject: `Task ${i + 1}` })),
		});
		state = batch.state;
		state = applyTodoAction(state, {
			action: "update",
			id: 2,
			status: "in_progress",
			activeForm: "working on task 2",
		}).state;
		state = applyTodoAction(state, { action: "update", id: 1, status: "completed" }).state;

		const requestRender = vi.fn();
		const widget = new TodoWidgetComponent(() => state, stubTheme, requestRender);

		// Default: collapsed to strictly 2 rows
		const collapsed = widget.render(100);
		expect(collapsed).toHaveLength(2);
		expect(collapsed[0]).toContain("Todos (1/8)");
		expect(collapsed[0]).toContain("click to expand");
		expect(collapsed[1]).toContain("working on task 2");
		expect(collapsed[1]).toContain("(+7 more)");

		// Click expands to header + all 8 tasks (9 rows)
		const click1 = widget.handleMouse(makeClickEvent());
		expect(click1?.handled).toBe(true);
		expect(requestRender).toHaveBeenCalledTimes(1);
		const expanded = widget.render(100);
		expect(expanded).toHaveLength(9);
		expect(expanded[0]).toContain("click to collapse");

		// Click again collapses back to 2 rows
		const click2 = widget.handleMouse(makeClickEvent());
		expect(click2?.handled).toBe(true);
		expect(widget.render(100)).toHaveLength(2);
	});

	it("renders 0 rows when empty", () => {
		const widget = new TodoWidgetComponent(() => createEmptyTodoState(), stubTheme, vi.fn());
		expect(widget.render(100)).toEqual([]);
	});
});
