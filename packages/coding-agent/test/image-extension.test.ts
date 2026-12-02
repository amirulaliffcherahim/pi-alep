import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantImages, ImageApi, ImageModel, ImagesContext, ModelsImagesOptions } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "../src/core/extensions/types.ts";
import { createImageExtension, type GeneratedImageDetails, parseImageArgs } from "../src/extensions/image/index.ts";

const ONE_BY_ONE_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const AGY_IMAGE_MODEL: ImageModel<ImageApi> = {
	type: "image",
	id: "gemini-3.1-flash-image",
	name: "Gemini 3.1 Flash Image (Antigravity)",
	api: "antigravity-images",
	provider: "agy",
	baseUrl: "https://daily-cloudcode-pa.googleapis.com",
	input: ["text", "image"],
	output: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

describe("image extension", () => {
	const tempDirs: string[] = [];

	function makeTempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-image-ext-"));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("parses prompt and optional flags", () => {
		expect(parseImageArgs("a neon cat")).toEqual({ prompt: "a neon cat" });
		expect(parseImageArgs("--ratio 16:9 sunset over KL --path out/kl.png --model gemini-3-pro-image")).toEqual({
			prompt: "sunset over KL",
			aspectRatio: "16:9",
			path: "out/kl.png",
			model: "gemini-3-pro-image",
		});
		expect(parseImageArgs("--aspect-ratio 9:16 portrait")).toEqual({
			prompt: "portrait",
			aspectRatio: "9:16",
		});
	});

	it("generates and saves an image via /image", async () => {
		const cwd = makeTempDir();
		const commands = new Map<string, Omit<RegisteredCommand, "name">>();
		const sentMessages: Array<{ customType: string; details?: unknown }> = [];
		const notifications: Array<{ msg: string; level?: string }> = [];
		const statuses: Array<string | undefined> = [];
		let capturedArgs:
			| { model: ImageModel<ImageApi>; context: ImagesContext; options?: ModelsImagesOptions }
			| undefined;

		const pi = {
			registerCommand(name: string, options: Omit<RegisteredCommand, "name">) {
				commands.set(name, options);
			},
			registerMessageRenderer() {},
			sendMessage(message: { customType: string; details?: unknown }) {
				sentMessages.push(message);
			},
		} as unknown as ExtensionAPI;

		createImageExtension()(pi);
		const command = commands.get("image");
		expect(command).toBeDefined();

		const ctx = {
			cwd,
			ui: {
				notify(msg: string, level?: string) {
					notifications.push({ msg, level });
				},
				setStatus(_key: string, text: string | undefined) {
					statuses.push(text);
				},
			},
			modelRegistry: {
				async getAvailableOfType(type: string) {
					return type === "image" ? [AGY_IMAGE_MODEL] : [];
				},
				async generateImages(
					model: ImageModel<ImageApi>,
					context: ImagesContext,
					options?: ModelsImagesOptions,
				): Promise<AssistantImages> {
					capturedArgs = { model, context, options };
					return {
						api: model.api,
						provider: model.provider,
						model: model.id,
						stopReason: "stop",
						timestamp: Date.now(),
						output: [{ type: "image", mimeType: "image/png", data: ONE_BY_ONE_PNG_BASE64 }],
					};
				},
			},
		} as unknown as ExtensionCommandContext;

		await command!.handler("--ratio 16:9 --path renders/apple minimal red apple", ctx);

		expect(capturedArgs?.model.id).toBe("gemini-3.1-flash-image");
		expect(capturedArgs?.context.input).toEqual([{ type: "text", text: "minimal red apple" }]);
		expect(capturedArgs?.options).toEqual({ aspectRatio: "16:9" });
		expect(statuses[0]).toContain("agy/gemini-3.1-flash-image");
		expect(statuses[statuses.length - 1]).toBeUndefined();

		const expectedPath = join(cwd, "renders", "apple.png");
		expect(existsSync(expectedPath)).toBe(true);
		expect(readFileSync(expectedPath).toString("base64")).toBe(ONE_BY_ONE_PNG_BASE64);

		expect(sentMessages).toHaveLength(1);
		expect(sentMessages[0]?.customType).toBe("image-generated");
		const details = sentMessages[0]?.details as GeneratedImageDetails;
		expect(details.savedPaths).toEqual([expectedPath]);
		expect(details.aspectRatio).toBe("16:9");
		expect(notifications.some((n) => n.level === "info" && n.msg.includes(expectedPath))).toBe(true);
	});

	it("shows usage warning on empty prompt and error when no image models available", async () => {
		const commands = new Map<string, Omit<RegisteredCommand, "name">>();
		const notifications: Array<{ msg: string; level?: string }> = [];

		const pi = {
			registerCommand(name: string, options: Omit<RegisteredCommand, "name">) {
				commands.set(name, options);
			},
			registerMessageRenderer() {},
			sendMessage() {},
		} as unknown as ExtensionAPI;

		createImageExtension()(pi);
		const command = commands.get("image")!;

		const ctx = {
			cwd: process.cwd(),
			ui: {
				notify(msg: string, level?: string) {
					notifications.push({ msg, level });
				},
				setStatus() {},
			},
			modelRegistry: {
				async getAvailableOfType() {
					return [];
				},
			},
		} as unknown as ExtensionCommandContext;

		await command.handler("   ", ctx);
		expect(notifications[0]?.level).toBe("warning");
		expect(notifications[0]?.msg).toContain("Usage: /image");

		await command.handler("a dragon", ctx);
		expect(notifications[1]?.level).toBe("error");
		expect(notifications[1]?.msg).toContain("/login agy");
	});
});
