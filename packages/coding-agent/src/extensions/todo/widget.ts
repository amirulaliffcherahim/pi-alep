import { type Component, type TuiMouseEvent, type TuiMouseEventResult, truncateToWidth } from "@earendil-works/pi-tui";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { getVisibleTasks, type TodoState, type TodoTask } from "./state.ts";

export class TodoWidgetComponent implements Component {
	private getState: () => TodoState;
	private theme: Theme;
	private requestRender: () => void;
	private expanded = false;

	constructor(getState: () => TodoState, theme: Theme, requestRender: () => void) {
		this.getState = getState;
		this.theme = theme;
		this.requestRender = requestRender;
	}

	isExpanded(): boolean {
		return this.expanded;
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.requestRender();
	}

	toggleExpanded(): boolean {
		this.expanded = !this.expanded;
		this.requestRender();
		return this.expanded;
	}

	refresh(): void {
		this.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click") return undefined;
		if (getVisibleTasks(this.getState()).length === 0) return undefined;
		this.toggleExpanded();
		return { handled: true };
	}

	invalidate(): void {
		// Rendered directly from live state.
	}

	private formatTaskText(task: TodoTask): string {
		const t = this.theme;
		const blocked =
			task.blockedBy.length > 0
				? t.fg("dim", ` [blocked by ${task.blockedBy.map((id) => `#${id}`).join(", ")}]`)
				: "";
		if (task.status === "completed") {
			return `${t.fg("success", "✓")} ${t.fg("dim", t.strikethrough(task.subject))}`;
		}
		if (task.status === "in_progress") {
			const label = task.activeForm || task.subject;
			return `${t.fg("warning", "▸")} ${t.bold(label)}${blocked}`;
		}
		return `${t.fg("muted", "○")} ${task.subject}${blocked}`;
	}

	render(width: number): string[] {
		const visible = getVisibleTasks(this.getState());
		if (visible.length === 0) return [];

		const t = this.theme;
		const completed = visible.filter((task) => task.status === "completed").length;
		const allDone = completed === visible.length;
		const headerIcon = allDone ? t.fg("success", "✓") : t.fg("muted", "○");
		const toggleHint = this.expanded ? t.fg("dim", " · ▾ click to collapse") : t.fg("dim", " · ▸ click to expand");
		const header = truncateToWidth(
			` ${headerIcon} ${t.fg("muted", `Todos (${completed}/${visible.length})`)}${toggleHint}`,
			width,
			"…",
		);

		if (!this.expanded) {
			const active = visible.find((task) => task.status === "in_progress");
			const nextPending = visible.find((task) => task.status === "pending");
			const focus = active ?? nextPending;
			const remainingCount = visible.length - 1;
			let preview: string;
			if (focus) {
				const more = remainingCount > 0 ? t.fg("dim", `  (+${remainingCount} more)`) : "";
				preview = ` ${t.fg("dim", "└─")} ${this.formatTaskText(focus)}${more}`;
			} else {
				preview = ` ${t.fg("dim", "└─")} ${t.fg("success", "✓")} ${t.fg("dim", `All ${visible.length} tasks completed`)}`;
			}
			return [header, truncateToWidth(preview, width, "…")];
		}

		const lines: string[] = [header];
		for (let i = 0; i < visible.length; i++) {
			const task = visible[i]!;
			const connector = i === visible.length - 1 ? "└─" : "├─";
			const row = ` ${t.fg("dim", connector)} ${this.formatTaskText(task)}`;
			lines.push(truncateToWidth(row, width, "…"));
		}
		return lines;
	}
}
