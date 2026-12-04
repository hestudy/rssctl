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

export async function buildSignedImageProxyPath(
	imageUrl: string,
	secret: string,
	refOrigin?: string,
): Promise<string> {
	const normalizedRef = refOrigin?.trim() || undefined;
	if (normalizedRef) {
		const sig = await signUrl(`${imageUrl}\n${normalizedRef}`, secret);
		return `/api/image-proxy?url=${encodeURIComponent(imageUrl)}&ref=${encodeURIComponent(normalizedRef)}&sig=${encodeURIComponent(sig)}`;
	}
	const sig = await signUrl(imageUrl, secret);
	return `/api/image-proxy?url=${encodeURIComponent(imageUrl)}&sig=${encodeURIComponent(sig)}`;
}

export async function verifyImageProxySignature(
	url: string,
	sig: string,
	secret: string,
	refOrigin?: string,
	previousSecret?: string,
): Promise<boolean> {
	const normalizedRef = refOrigin?.trim() || undefined;
	const payload = normalizedRef ? `${url}\n${normalizedRef}` : url;
	if (await verifyUrlSignature(payload, sig, secret)) {
		return true;
	}
	if (previousSecret && previousSecret !== secret) {
		return verifyUrlSignature(payload, sig, previousSecret);
	}
	return false;
}

export async function signCidImagePath(r2Key: string, secret: string): Promise<string> {
	const sig = await signUrl(`cid:${r2Key}`, secret);
	return `/api/cid-image?key=${encodeURIComponent(r2Key)}&sig=${encodeURIComponent(sig)}`;
}

export async function verifyCidSignature(
	r2Key: string,
	sig: string,
	secret: string,
	previousSecret?: string,
): Promise<boolean> {
	const payload = `cid:${r2Key}`;
	if (await verifyUrlSignature(payload, sig, secret)) {
		return true;
	}
	if (previousSecret && previousSecret !== secret) {
		return verifyUrlSignature(payload, sig, previousSecret);
	}
	return false;
}

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
	if (
		!Number.isInteger(a) ||
		!Number.isInteger(b) ||
		!Number.isInteger(c) ||
		!Number.isInteger(d) ||
		a < 0 ||
		a > 255 ||
		b < 0 ||
		b > 255 ||
		c < 0 ||
		c > 255 ||
		d < 0 ||
		d > 255
	) {
		return true;
	}
	if (a === 0) return true; // 0.0.0.0/8
	if (a === 10) return true; // 10.0.0.0/8
	if (a === 127) return true; // 127.0.0.0/8 loopback
	if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
	if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
	if (a === 192 && b === 168) return true; // 192.168.0.0/16
	if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
	if (a >= 224) return true; // multicast & reserved
	return false;
}

function isPrivateIpv4String(host: string): boolean {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (!match) return false;
	return isPrivateIpv4Octets(
		Number.parseInt(match[1], 10),
		Number.parseInt(match[2], 10),
		Number.parseInt(match[3], 10),
		Number.parseInt(match[4], 10),
	);
}

function isPrivateIpv6String(host: string): boolean {
	// Strip zone index if present (e.g. fe80::1%eth0)
	const addr = host.split("%")[0].toLowerCase();
	if (addr === "::1" || addr === "::") return true;
	if (/^0{0,4}(:0{0,4})*:0{0,3}[01]$/.test(addr)) return true;

	// IPv4-mapped IPv6 in dotted form (e.g. ::ffff:127.0.0.1) or canonical hex form (e.g. ::ffff:7f00:1)
	const mappedDotted = /^(?:::(?:ffff:)?|0{0,4}:0{0,4}:0{0,4}:0{0,4}:0{0,4}:ffff:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
	if (mappedDotted) {
		return isPrivateIpv4String(mappedDotted[1]);
	}
	const mappedHex = /^(?:::ffff:|0{0,4}:0{0,4}:0{0,4}:0{0,4}:0{0,4}:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(addr);
	if (mappedHex) {
		const hi = Number.parseInt(mappedHex[1], 16);
		const lo = Number.parseInt(mappedHex[2], 16);
		return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
	}
	// Block any other ::ffff:* IPv4-mapped shorthand defensively
	if (addr.includes("::ffff:")) return true;

	// Unique local (fc00::/7), link-local (fe80::/10), site-local (fec0::/10), multicast (ff00::/8)
	if (/^f[cd][0-9a-f]{2}:/.test(addr)) return true;
	if (/^fe[89abcdef][0-9a-f]:/.test(addr)) return true;
	if (/^ff[0-9a-f]{2}:/.test(addr)) return true;

	return false;
}

export function isSafeHttpUrl(rawUrl: string, blockedHosts?: string[]): boolean {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return false;
		}
		const rawHost = parsed.hostname.toLowerCase();
		const unbracketed =
			rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
		const host = unbracketed.endsWith(".") ? unbracketed.slice(0, -1) : unbracketed;

		if (!host) return false;

		if (blockedHosts && blockedHosts.length > 0) {
			for (const blocked of blockedHosts) {
				const normalizedBlocked = blocked
					.trim()
					.toLowerCase()
					.replace(/^\[|\]$/g, "")
					.replace(/\.$/, "");
				if (normalizedBlocked && host === normalizedBlocked) {
					return false;
				}
			}
		}

		if (
			host === "localhost" ||
			host.endsWith(".localhost") ||
			host.endsWith(".local") ||
			host.endsWith(".internal")
		) {
			return false;
		}

		if (host.includes(":")) {
			return !isPrivateIpv6String(host);
		}

		if (isPrivateIpv4String(host)) {
			return false;
		}

		return true;
	} catch {
		return false;
	}
}
