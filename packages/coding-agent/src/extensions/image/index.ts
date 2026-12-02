/**
 * Built-in `/image` slash command extension for pi-alep.
 *
 * Generates images through Pi's image-model registry (preferring Antigravity's
 * `gemini-3.1-flash-image` when logged in, else any available image model),
 * saves output files to `.pi/generated-images/` (or `--path`), and renders
 * previews inline in terminals that support image graphics.
 */

import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { ImageApi, ImageContent, ImageModel, TextContent } from "@earendil-works/pi-ai";
import { Box, Image, Spacer, Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext } from "../../core/extensions/types.ts";

const MESSAGE_TYPE = "image-generated";
const PREFERRED_PROVIDER = "agy";
const PREFERRED_MODEL_ID = "gemini-3.1-flash-image";
const DEFAULT_IMAGE_DIR = join(".pi", "generated-images");

export interface ParsedImageArgs {
	prompt: string;
	aspectRatio?: string;
	model?: string;
	path?: string;
}

export interface GeneratedImageDetails {
	prompt: string;
	provider: string;
	model: string;
	aspectRatio?: string;
	savedPaths: string[];
	mimeTypes: string[];
	notes: string[];
}

export function parseImageArgs(raw: string): ParsedImageArgs {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	const out: ParsedImageArgs = { prompt: "" };
	const rest: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === undefined) continue;
		const next = tokens[i + 1];
		if ((token === "--ratio" || token === "--aspect-ratio") && next) {
			out.aspectRatio = next;
			i += 1;
			continue;
		}
		if (token === "--model" && next) {
			out.model = next;
			i += 1;
			continue;
		}
		if (token === "--path" && next) {
			out.path = next;
			i += 1;
			continue;
		}
		rest.push(token);
	}
	out.prompt = rest.join(" ");
	return out;
}

function extensionForMime(mimeType: string): string {
	const lower = mimeType.toLowerCase();
	if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
	if (lower.includes("webp")) return "webp";
	if (lower.includes("gif")) return "gif";
	return "png";
}

function resolveSavePath(
	cwd: string,
	requestedPath: string | undefined,
	mimeType: string,
	index: number,
	total: number,
): string {
	const ext = extensionForMime(mimeType);
	const suffix = total > 1 ? `-${index + 1}` : "";
	if (requestedPath) {
		const abs = resolve(cwd, requestedPath);
		const currentExt = extname(abs);
		if (!currentExt) return `${abs}${suffix}.${ext}`;
		if (!suffix) return abs;
		return `${abs.slice(0, -currentExt.length)}${suffix}${currentExt}`;
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	return resolve(cwd, DEFAULT_IMAGE_DIR, `image-${stamp}${suffix}.${ext}`);
}

function selectImageModel(
	available: readonly ImageModel<ImageApi>[],
	requested: string | undefined,
): ImageModel<ImageApi> | undefined {
	if (requested) {
		const slash = requested.indexOf("/");
		if (slash > 0) {
			const provider = requested.slice(0, slash);
			const id = requested.slice(slash + 1);
			const exact = available.find((m) => m.provider === provider && m.id === id);
			if (exact) return exact;
			const providerFallback = available.find((m) => m.provider === provider);
			if (providerFallback && provider === PREFERRED_PROVIDER) {
				return { ...providerFallback, id };
			}
			return undefined;
		}
		const byId = available.find((m) => m.id === requested);
		if (byId) return byId;
		const agyBase = available.find((m) => m.provider === PREFERRED_PROVIDER);
		if (agyBase && /^(gemini-[a-z0-9.+-]*image[a-z0-9.+-]*|imagen-[a-z0-9.+-]+)$/i.test(requested)) {
			return { ...agyBase, id: requested };
		}
		return undefined;
	}
	return (
		available.find((m) => m.provider === PREFERRED_PROVIDER && m.id === PREFERRED_MODEL_ID) ??
		available.find((m) => m.provider === PREFERRED_PROVIDER) ??
		available[0]
	);
}

async function runImageCommand(args: string, ctx: ExtensionCommandContext, pi: ExtensionAPI): Promise<void> {
	const parsed = parseImageArgs(args);
	if (!parsed.prompt) {
		ctx.ui.notify("Usage: /image <prompt> [--ratio 16:9] [--model <id>] [--path <file>]", "warning");
		return;
	}

	const available = await ctx.modelRegistry.getAvailableOfType("image");
	if (available.length === 0) {
		ctx.ui.notify("No image generation model available. Run /login agy or configure an image provider.", "error");
		return;
	}

	const model = selectImageModel(available, parsed.model);
	if (!model) {
		const ids = available.map((m) => `${m.provider}/${m.id}`).join(", ");
		ctx.ui.notify(`Image model "${parsed.model}" not found. Available: ${ids}`, "error");
		return;
	}

	ctx.ui.setStatus("image", `Generating image (${model.provider}/${model.id})...`);
	try {
		const result = await ctx.modelRegistry.generateImages(
			model,
			{ input: [{ type: "text", text: parsed.prompt }] },
			parsed.aspectRatio ? { aspectRatio: parsed.aspectRatio } : undefined,
		);

		if (result.stopReason === "error" || result.stopReason === "aborted") {
			ctx.ui.notify(`Image generation failed: ${result.errorMessage ?? result.stopReason}`, "error");
			return;
		}

		const images: ImageContent[] = [];
		const notes: string[] = [];
		for (const block of result.output) {
			if (block.type === "image") images.push(block);
			else if (block.type === "text" && block.text.trim()) notes.push(block.text.trim());
		}

		if (images.length === 0) {
			ctx.ui.notify(notes[0] ?? "Model returned no image data.", "warning");
			return;
		}

		const savedPaths: string[] = [];
		const mimeTypes: string[] = [];
		for (let i = 0; i < images.length; i++) {
			const img = images[i]!;
			const savePath = resolveSavePath(ctx.cwd, parsed.path, img.mimeType, i, images.length);
			await mkdir(dirname(savePath), { recursive: true });
			await writeFile(savePath, Buffer.from(img.data, "base64"));
			savedPaths.push(savePath);
			mimeTypes.push(img.mimeType);
		}

		const details: GeneratedImageDetails = {
			prompt: parsed.prompt,
			provider: model.provider,
			model: result.model || model.id,
			...(parsed.aspectRatio ? { aspectRatio: parsed.aspectRatio } : {}),
			savedPaths,
			mimeTypes,
			notes,
		};

		const lines = [
			`Generated ${savedPaths.length} image${savedPaths.length === 1 ? "" : "s"} (${details.provider}/${details.model}):`,
			...savedPaths.map((p) => `- ${p}`),
			...(notes.length > 0 ? ["", ...notes] : []),
		];

		pi.sendMessage(
			{
				customType: MESSAGE_TYPE,
				content: [{ type: "text", text: lines.join("\n") } satisfies TextContent],
				display: true,
				details,
			},
			{ triggerTurn: false },
		);
		ctx.ui.notify(`Saved image: ${savedPaths[0]}`, "info");
	} finally {
		ctx.ui.setStatus("image", undefined);
	}
}

export function createImageExtension() {
	return function imageExtension(pi: ExtensionAPI): void {
		pi.registerMessageRenderer<GeneratedImageDetails>(MESSAGE_TYPE, (message, _options, theme) => {
			const box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));
			const d = message.details;
			if (!d) {
				box.addChild(new Text(typeof message.content === "string" ? message.content : "", 0, 0));
				return box;
			}

			const header = `${d.provider}/${d.model}${d.aspectRatio ? ` · ${d.aspectRatio}` : ""}`;
			box.addChild(new Text(theme.bold(theme.fg("accent", `/image · ${header}`)), 0, 0));
			box.addChild(new Text(theme.fg("muted", d.prompt), 0, 0));

			for (let i = 0; i < d.savedPaths.length; i++) {
				const filePath = d.savedPaths[i]!;
				const mimeType = d.mimeTypes[i] ?? "image/png";
				box.addChild(new Text(theme.fg("mdLink", filePath), 0, 0));
				try {
					const base64 = readFileSync(filePath).toString("base64");
					box.addChild(new Spacer(1));
					box.addChild(
						new Image(
							base64,
							mimeType,
							{ fallbackColor: (t) => theme.fg("muted", t) },
							{ maxWidthCells: 60, filename: basename(filePath) },
						),
					);
				} catch {
					// File moved/deleted after generation; path line above is still shown.
				}
			}

			for (const note of d.notes) {
				box.addChild(new Spacer(1));
				box.addChild(new Text(note, 0, 0));
			}

			return box;
		});

		pi.registerCommand("image", {
			description: "Generate an image (--ratio 16:9 --model <id> --path <file>)",
			handler: (args, ctx) => runImageCommand(args, ctx, pi),
		});
	};
}

export default createImageExtension();
