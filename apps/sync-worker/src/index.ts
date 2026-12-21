import { createSyncApp } from "./app.js";
import type { SyncWorkerEnv } from "./auth.js";

const app = createSyncApp();

const MAX_INLINE_D1_BYTES = 1_000_000; // Stay safely under D1's 2 MB row limit

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.byteLength; i += chunkSize) {
		const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

export default {
	fetch: app.fetch,

	async email(message: ForwardableEmailMessage, env: SyncWorkerEnv): Promise<void> {
		const id = crypto.randomUUID();
		const receivedAt = Math.floor(Date.now() / 1000);
		const subject = message.headers.get("subject");
		const rawBytes = new Uint8Array(await new Response(message.raw).arrayBuffer());

		let r2Key: string | null = null;
		let rawEmailB64: string | null = null;

		if (env.BUCKET) {
			r2Key = `inbox/${receivedAt}-${id}.eml`;
			await env.BUCKET.put(r2Key, rawBytes, {
				httpMetadata: { contentType: "message/rfc822" },
			});
		} else if (rawBytes.byteLength <= MAX_INLINE_D1_BYTES) {
			rawEmailB64 = bytesToBase64(rawBytes);
		} else {
			message.setReject("Email too large and R2 BUCKET binding is not configured");
			return;
		}

		await env.DB.prepare(
			`INSERT INTO sync_email_inbox (id, envelope_from, envelope_to, subject, received_at, r2_key, raw_email_b64)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
			.bind(id, message.from, message.to, subject, receivedAt, r2Key, rawEmailB64)
			.run();
	},
};
