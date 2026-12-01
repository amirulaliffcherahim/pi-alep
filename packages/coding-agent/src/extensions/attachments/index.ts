/**
 * Built-in zero-dependency `attachments` extension for pi-alep.
 *
 * Turns pasted or dropped absolute file paths into prompt content on submit:
 * - Images attach natively as ImageContent (when the active model supports images).
 * - Text and code files are inlined as labeled fenced blocks within a byte cap.
 * - Secret-looking files (`.env`, `.pem`, `.key`, SSH keys) are never inlined.
 * - Binary/document paths (PDF, DOCX, XLSX, etc.) stay cleanly as path text.
 */

import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { loadImageFile } from "./image-file.ts";
import { findPastedPaths } from "./paths.ts";
import { PlaceholderEditor } from "./placeholder-editor.ts";
import { PlaceholderRegistry } from "./placeholders.ts";
import { formatTextBlock, loadTextFile, MAX_TOTAL_TEXT_BYTES } from "./text-file.ts";

type RoutedFile =
	| { kind: "image"; image: ImageContent }
	| { kind: "text"; block: string; bytes: number }
	| { kind: "skip" | "reject"; reason: string };

async function routeFile(path: string, remainingTextBytes: number): Promise<RoutedFile> {
	const image = await loadImageFile(path);
	if (image.ok) {
		return { kind: "image", image: { type: "image", data: image.image.data, mimeType: image.image.mimeType } };
	}
	if (image.kind === "too-large" || image.kind === "error") {
		return { kind: "reject", reason: image.reason };
	}
	if (image.kind === "missing") {
		return { kind: "skip", reason: "not found" };
	}
	if (remainingTextBytes <= 0) {
		return { kind: "skip", reason: "text budget used up in this prompt" };
	}

	const text = await loadTextFile(path, remainingTextBytes);
	if (text.kind === "text") {
		return {
			kind: "text",
			block: formatTextBlock(path, text.file),
			bytes: Buffer.byteLength(text.file.body, "utf8"),
		};
	}
	return text;
}

function modelAcceptsImages(ctx: ExtensionContext): boolean {
	const inputs = ctx.model?.input;
	return Array.isArray(inputs) && inputs.includes("image");
}

export function createAttachmentsExtension() {
	return function attachmentsExtension(pi: ExtensionAPI): void {
		const registry = new PlaceholderRegistry();

		pi.on("session_start", (_event, ctx) => {
			if (ctx.mode !== "tui" || ctx.ui.getEditorComponent()) return;
			ctx.ui.setEditorComponent(
				(tui, theme, keybindings) => new PlaceholderEditor(tui, theme, keybindings, registry),
			);
		});

		pi.on("input", async (event, ctx) => {
			if (event.source !== "interactive") return { action: "continue" };
			const text = registry.expand(event.text);
			registry.reset();

			const candidates = findPastedPaths(text);
			if (candidates.length === 0) {
				return text === event.text ? { action: "continue" } : { action: "transform", text, images: event.images };
			}

			const attachments: ImageContent[] = [];
			const textBlocks: string[] = [];
			const notices: string[] = [];
			let textBytes = 0;

			for (const candidate of candidates) {
				const outcome = await routeFile(candidate.path, MAX_TOTAL_TEXT_BYTES - textBytes);
				if (outcome.kind === "image") {
					attachments.push(outcome.image);
				} else if (outcome.kind === "text") {
					textBlocks.push(outcome.block);
					textBytes += outcome.bytes;
				} else if (outcome.kind === "reject") {
					notices.push(`${candidate.path}: ${outcome.reason}`);
				}
			}

			if (notices.length > 0 && ctx.hasUI) {
				ctx.ui.notify(`attachments: ${notices.join("; ")}`, "warning");
			}
			if (attachments.length === 0 && textBlocks.length === 0) {
				return text === event.text ? { action: "continue" } : { action: "transform", text, images: event.images };
			}

			const imagesAllowed = modelAcceptsImages(ctx);
			if (attachments.length > 0 && !imagesAllowed && ctx.hasUI) {
				ctx.ui.notify(
					`Model ${ctx.model?.id ?? "(none)"} does not accept images. Sent as path text only.`,
					"warning",
				);
			}
			const images = imagesAllowed ? attachments : [];
			if (images.length === 0 && textBlocks.length === 0) {
				return text === event.text ? { action: "continue" } : { action: "transform", text, images: event.images };
			}

			return {
				action: "transform",
				text: [text, ...textBlocks].join("\n\n"),
				images: [...(event.images ?? []), ...images],
			};
		});
	};
}

export default createAttachmentsExtension();
