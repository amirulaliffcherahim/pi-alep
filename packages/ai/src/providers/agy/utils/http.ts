import { antigravityEnv } from "./util.ts";

const PREWARM_TIMEOUT_MS = 5_000;
let prewarmStarted = false;

/** fetch() wrapper for Antigravity requests (Node 22+ pools connections natively). */
export async function antigravityFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
	return fetch(input, init);
}

/**
 * Best-effort connection prewarm on first Antigravity request.
 * Subsequent calls are no-ops.
 */
export function prewarmConnection(url: string): void {
	if (antigravityEnv("NO_PREWARM") === "1") return;
	if (prewarmStarted) return;
	prewarmStarted = true;
	void (async () => {
		try {
			const res = await antigravityFetch(url, {
				method: "HEAD",
				signal: AbortSignal.timeout(PREWARM_TIMEOUT_MS),
			});
			await res.arrayBuffer();
		} catch {
			// Warm-up only; the real request will establish the connection instead.
		}
	})();
}
