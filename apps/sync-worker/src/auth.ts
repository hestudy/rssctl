import type { MiddlewareHandler } from "hono";

export interface SyncWorkerEnv {
	DB: D1Database;
	BUCKET?: R2Bucket;
	SYNC_API_TOKEN: string;
}

function timingSafeEqual(a: string, b: string): boolean {
	const enc = new TextEncoder();
	const aBytes = enc.encode(a);
	const bBytes = enc.encode(b);
	if (aBytes.length !== bBytes.length) return false;
	let diff = 0;
	for (let i = 0; i < aBytes.length; i++) {
		diff |= aBytes[i] ^ bBytes[i];
	}
	return diff === 0;
}

export const requireSyncToken: MiddlewareHandler<{ Bindings: SyncWorkerEnv }> = async (c, next) => {
	const expected = (c.env.SYNC_API_TOKEN || "").trim();
	if (!expected) {
		return c.json({ error: "SYNC_API_TOKEN is not configured on this worker" }, 503);
	}
	const authHeader = c.req.header("Authorization") || "";
	const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
	const provided = match?.[1]?.trim() || "";
	if (!provided || !timingSafeEqual(provided, expected)) {
		return c.json({ error: "Unauthorized" }, 401);
	}
	await next();
};
