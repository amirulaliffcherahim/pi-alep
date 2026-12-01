import { CustomEditor } from "../../modes/interactive/components/index.ts";
import {
	markerSpans,
	mergeMarkerSegments,
	type PlaceholderRegistry,
	padMarker,
	type TextSegment,
} from "./placeholders.ts";

/**
 * Editor that shows pasted file paths as short markers like `[image #1: shot.png]`.
 * Alt+V reaches `insertTextAtCursor`; terminal drops arrive through `handlePaste`.
 * The registry is shared with the `input` hook, which expands markers on submit.
 */
export class PlaceholderEditor extends CustomEditor {
	private readonly registry: PlaceholderRegistry;

	constructor(
		tui: ConstructorParameters<typeof CustomEditor>[0],
		theme: ConstructorParameters<typeof CustomEditor>[1],
		keybindings: ConstructorParameters<typeof CustomEditor>[2],
		registry: PlaceholderRegistry,
	) {
		super(tui, theme, keybindings);
		this.registry = registry;

		// `handlePaste` and `segment` are private on `Editor` in pi-tui's typings,
		// so bind them on the instance to intercept bracketed pastes and atomic marker deletion.
		const target = this as unknown as {
			handlePaste: (pastedText: string) => void;
			segment: (text: string, mode: "grapheme" | "word") => Iterable<TextSegment>;
		};
		target.handlePaste = (pastedText: string) => {
			const marker = this.registry.register(pastedText);
			if (marker) {
				super.insertTextAtCursor(this.padded(marker));
				return;
			}
			superHandlePaste.call(this, pastedText);
		};
		target.segment = (text: string, mode: "grapheme" | "word") => {
			const base = superSegment.call(this, text, mode);
			return mergeMarkerSegments(base, text, markerSpans(text, this.registry.ids()));
		};
	}

	override insertTextAtCursor(text: string): void {
		const marker = this.registry.register(text);
		super.insertTextAtCursor(marker ? this.padded(marker) : text);
	}

	/**
	 * Prunes stale markers after each edit so a deleted marker cannot expand. Enter is excluded:
	 * submitting empties the editor before the input hook runs, and the hook still needs the
	 * registry to expand markers. The hook resets the registry itself once it has done so.
	 */
	override handleInput(data: string): void {
		const isEnter = data === "\r" || data === "\n";
		super.handleInput(data);
		if (!isEnter) this.registry.prune(this.getText());
	}

	private padded(marker: string): string {
		const { line, col } = this.cursorContext();
		return padMarker(marker, line[col - 1], line[col]);
	}

	private cursorContext(): { line: string; col: number } {
		const { line, col } = this.getCursor();
		return { line: this.getLines()[line] ?? "", col };
	}

	override getExpandedText(): string {
		return this.registry.expand(super.getExpandedText());
	}
}

const superSegment = (
	CustomEditor.prototype as unknown as {
		segment: (text: string, mode: "grapheme" | "word") => Iterable<TextSegment>;
	}
).segment;

const superHandlePaste = (CustomEditor.prototype as unknown as { handlePaste: (text: string) => void }).handlePaste;
