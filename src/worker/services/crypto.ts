const encoder = new TextEncoder();

async function importHmacKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);
}

function toBase64Url(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	for (let i = 0; i < bytes.byteLength; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input: string): Uint8Array | null {
	try {
		const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
		const binary = atob(padded);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}
		return bytes;
	} catch {
		return null;
	}
}

export async function signUrl(url: string, secret: string): Promise<string> {
	const key = await importHmacKey(secret);
	const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(url));
	return toBase64Url(sig);
}

export async function verifyUrlSignature(url: string, sig: string, secret: string): Promise<boolean> {
	const sigBytes = fromBase64Url(sig);
	if (!sigBytes) return false;
	const key = await importHmacKey(secret);
	// Constant-time verification via Web Crypto API
	return crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(url));
}

export async function buildSignedImageProxyPath(imageUrl: string, secret: string): Promise<string> {
	const sig = await signUrl(imageUrl, secret);
	return `/api/image-proxy?url=${encodeURIComponent(imageUrl)}&sig=${encodeURIComponent(sig)}`;
}

export function isSafeHttpUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return false;
		}
		const host = parsed.hostname.toLowerCase();
		if (
			host === "localhost" ||
			host === "127.0.0.1" ||
			host === "::1" ||
			host === "0.0.0.0" ||
			host.endsWith(".local") ||
			host.endsWith(".internal") ||
			/^10\./.test(host) ||
			/^192\.168\./.test(host) ||
			/^169\.254\./.test(host) ||
			/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
		) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}
