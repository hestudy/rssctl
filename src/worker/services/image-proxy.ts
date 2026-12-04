import type { Context } from "hono";
import {
	buildSignedImageProxyPath,
	isSafeHttpUrl,
	signCidImagePath,
	verifyCidSignature,
	verifyImageProxySignature,
} from "./crypto";

export const CHROME_IMAGE_USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB hard proxy ceiling
export const MAX_R2_CACHE_BYTES = 10 * 1024 * 1024; // 10 MB safe R2/buffer ceiling
export const MAX_REDIRECT_HOPS = 5;
export const UPSTREAM_HEADER_TIMEOUT_MS = 14_000;
export const DEFAULT_SELF_HOSTS = ["reader.hestudy.org"];

export const IMAGE_CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=604800";
export const IMAGE_NEGATIVE_CACHE_CONTROL = "public, max-age=300";
export const IMAGE_SECURITY_HEADERS: Record<string, string> = {
	"Content-Security-Policy": "default-src 'none'; sandbox",
	"X-Content-Type-Options": "nosniff",
	"Cross-Origin-Resource-Policy": "same-origin",
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const DOMAIN_REFERER_RULES: ReadonlyArray<{
	match: (host: string) => boolean;
	referers: ReadonlyArray<string | null>;
}> = [
	{ match: (h) => h === "doubanio.com" || h.endsWith(".doubanio.com"), referers: ["https://www.douban.com/", null] },
	{ match: (h) => h === "sinaimg.cn" || h.endsWith(".sinaimg.cn"), referers: ["https://weibo.com/", null] },
	{ match: (h) => h === "hdslb.com" || h.endsWith(".hdslb.com"), referers: ["https://www.bilibili.com/", null] },
	{ match: (h) => h === "pximg.net" || h.endsWith(".pximg.net"), referers: ["https://www.pixiv.net/", null] },
	{ match: (h) => h === "zhimg.com" || h.endsWith(".zhimg.com"), referers: [null, "https://www.zhihu.com/"] },
	{
		match: (h) =>
			h === "mmbiz.qpic.cn" ||
			h === "mmbiz.qlogo.cn" ||
			h.endsWith(".qpic.cn") ||
			h.endsWith(".qlogo.cn"),
		referers: [null, "https://mp.weixin.qq.com/"],
	},
	{ match: (h) => h === "jianshu.io" || h.endsWith(".jianshu.io"), referers: [null, "https://www.jianshu.com/"] },
	{ match: (h) => h === "sspai.com" || h.endsWith(".sspai.com"), referers: [null, "https://sspai.com/"] },
	{ match: (h) => h === "csdnimg.cn" || h.endsWith(".csdnimg.cn"), referers: [null, "https://blog.csdn.net/"] },
	{
		match: (h) => (h === "byteimg.com" || h.endsWith(".byteimg.com")) && (h.includes("toutiao") || h.includes("-tt.")),
		referers: [null, "https://www.toutiao.com/"],
	},
	{ match: (h) => h === "byteimg.com" || h.endsWith(".byteimg.com"), referers: [null, "https://juejin.cn/"] },
	{ match: (h) => h === "pstatp.com" || h.endsWith(".pstatp.com"), referers: [null, "https://www.toutiao.com/"] },
	{ match: (h) => h === "nlark.com" || h.endsWith(".nlark.com"), referers: [null, "https://www.yuque.com/"] },
	{ match: (h) => h === "xhscdn.com" || h.endsWith(".xhscdn.com"), referers: ["https://www.xiaohongshu.com/", null] },
	{ match: (h) => h === "126.net" || h.endsWith(".126.net"), referers: ["https://www.163.com/", null] },
	{ match: (h) => h === "36krcdn.com" || h.endsWith(".36krcdn.com"), referers: [null, "https://36kr.com/"] },
];

const EXPIRING_HOST_PATTERNS: ReadonlyArray<RegExp> = [
	/(?:^|\.)qpic\.cn$/i,
	/(?:^|\.)qlogo\.cn$/i,
	/(?:^|\.)substackcdn\.com$/i,
	/substack-post-media/i,
	/(?:^|\.)notion\.so$/i,
	/(?:^|\.)amazonaws\.com$/i,
	/(?:^|\.)aliyuncs\.com$/i,
	/(?:^|\.)myqcloud\.com$/i,
	/(?:^|\.)qcloud\.com$/i,
	/(?:^|\.)fbcdn\.net$/i,
	/(?:^|\.)cdninstagram\.com$/i,
	/(?:^|\.)discordapp\.(?:net|com)$/i,
	/(?:^|\.)slack-edge\.com$/i,
];

const EXPIRING_QUERY_KEYS = new Set([
	"x-amz-signature",
	"x-amz-expires",
	"signature",
	"expires",
	"ossaccesskeyid",
	"q-signature",
	"token",
	"auth_key",
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export function getPreviousProxySecret(env: Env): string | undefined {
	const raw = (env as Env & { IMAGE_PROXY_SECRET_PREVIOUS?: string }).IMAGE_PROXY_SECRET_PREVIOUS;
	return typeof raw === "string" && raw.trim().length > 0 ? raw : undefined;
}

/**
 * Decodes stray `&amp;` / `&#38;` / `&#x26;` entities up to 2 passes so double-escaped
 * RSS/HTML image query strings are repaired cleanly before signing or fetching.
 */
export function decodeStrayHtmlEntities(input: string): string {
	let out = input;
	for (let pass = 0; pass < 2; pass++) {
		const next = out.replace(/&(?:amp|#38|#x0*26);/gi, "&");
		if (next === out) break;
		out = next;
	}
	return out;
}

/**
 * Normalizes target image URLs:
 * - Decodes stray `&amp;` entities (up to 2 passes)
 * - Rewrites WeChat `mmbiz.qpic.cn` proprietary `tp=wxpic` to standard `tp=webp`
 */
export function normalizeImageTargetUrl(rawUrl: string): string {
	const cleaned = decodeStrayHtmlEntities(rawUrl.trim());
	try {
		const parsed = new URL(cleaned);
		const host = parsed.hostname.toLowerCase();
		if (host === "mmbiz.qpic.cn" || host === "mmbiz.qlogo.cn" || host.endsWith(".qpic.cn") || host.endsWith(".qlogo.cn")) {
			const tp = parsed.searchParams.get("tp");
			if (tp && tp.toLowerCase() === "wxpic") {
				parsed.searchParams.set("tp", "webp");
			}
		}
		return parsed.toString();
	} catch {
		return cleaned;
	}
}

export function extractRefOrigin(rawUrl: string | null | undefined): string | undefined {
	if (!rawUrl) return undefined;
	const cleaned = decodeStrayHtmlEntities(rawUrl.trim());
	if (!cleaned) return undefined;
	try {
		const parsed = new URL(cleaned);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return parsed.origin;
	} catch {
		return undefined;
	}
}

export async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
	const bytes = new Uint8Array(digest);
	let hex = "";
	for (let i = 0; i < bytes.length; i++) {
		hex += bytes[i].toString(16).padStart(2, "0");
	}
	return hex;
}

export function buildR2ImageCacheKey(urlHash: string, pin = false): string {
	return pin ? `images/pinned/${urlHash}` : `images/cache/${urlHash}`;
}

export function buildEdgeCacheRequest(urlHash: string): Request {
	return new Request(`https://image-cache.internal/v1/${urlHash}`, { method: "GET" });
}

function startsWithAscii(bytes: Uint8Array, offset: number, expected: string): boolean {
	if (bytes.length < offset + expected.length) return false;
	for (let i = 0; i < expected.length; i++) {
		if (bytes[offset + i] !== expected.charCodeAt(i)) return false;
	}
	return true;
}

function looksLikeHtmlSnippet(bytes: Uint8Array): boolean {
	if (bytes.length === 0) return false;
	const snippet = textDecoder
		.decode(bytes.subarray(0, Math.min(bytes.length, 512)))
		.replace(/^\uFEFF/, "")
		.replace(/^(?:\s*<!--[\s\S]*?-->\s*)+/, "")
		.trimStart()
		.toLowerCase();
	return (
		snippet.startsWith("<!doctype html") ||
		snippet.startsWith("<html") ||
		snippet.startsWith("<head") ||
		snippet.startsWith("<body") ||
		snippet.startsWith("<script")
	);
}

/**
 * Inspects initial payload bytes and declared Content-Type to recover true `image/*` MIME types
 * when origins serve `application/octet-stream` / missing / uppercase types, while rejecting
 * HTML challenge/error pages and undecodable proprietary `image/wxpic`.
 */
export function sniffImageMimeType(bytes: Uint8Array, declaredContentType?: string | null): string | null {
	const declared = (declaredContentType || "").split(";")[0].trim().toLowerCase();
	if (declared === "image/wxpic") {
		return null;
	}

	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return "image/png";
	}
	if (
		bytes.length >= 6 &&
		(startsWithAscii(bytes, 0, "GIF87a") || startsWithAscii(bytes, 0, "GIF89a"))
	) {
		return "image/gif";
	}
	if (bytes.length >= 12 && startsWithAscii(bytes, 0, "RIFF") && startsWithAscii(bytes, 8, "WEBP")) {
		return "image/webp";
	}
	if (bytes.length >= 12 && startsWithAscii(bytes, 4, "ftyp")) {
		const brand = textDecoder.decode(bytes.subarray(8, Math.min(bytes.length, 24))).toLowerCase();
		if (brand.includes("avif") || brand.includes("avis")) {
			return "image/avif";
		}
	}
	if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
		return "image/bmp";
	}
	if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
		return "image/x-icon";
	}

	if (bytes.length > 0) {
		const textStart = textDecoder
			.decode(bytes.subarray(0, Math.min(bytes.length, 512)))
			.replace(/^\uFEFF/, "")
			.trimStart()
			.toLowerCase();
		if (looksLikeHtmlSnippet(bytes)) {
			return null;
		}
		if (
			textStart.startsWith("<svg") ||
			((textStart.startsWith("<?xml") || textStart.startsWith("<!--") || textStart.startsWith("<!doctype svg")) &&
				textStart.includes("<svg"))
		) {
			return "image/svg+xml";
		}
	}

	if (declared.startsWith("image/")) {
		return declared;
	}

	return null;
}

export function getRefererCandidates(targetUrl: string, refOrigin?: string): Array<string | null> {
	let host = "";
	let targetOrigin: string | null = null;
	try {
		const parsed = new URL(targetUrl);
		host = parsed.hostname.toLowerCase();
		targetOrigin = `${parsed.origin}/`;
	} catch {
		return [null];
	}

	const normalizedRef = refOrigin ? `${refOrigin.replace(/\/+$/, "")}/` : null;
	const candidates: Array<string | null> = [];

	const matchedRule = DOMAIN_REFERER_RULES.find((rule) => rule.match(host));
	if (matchedRule) {
		for (const ref of matchedRule.referers) {
			if (!candidates.includes(ref)) candidates.push(ref);
		}
		if (normalizedRef && !candidates.includes(normalizedRef)) {
			candidates.push(normalizedRef);
		}
	} else {
		candidates.push(null);
		if (normalizedRef && !candidates.includes(normalizedRef)) {
			candidates.push(normalizedRef);
		}
		if (targetOrigin && !candidates.includes(targetOrigin)) {
			candidates.push(targetOrigin);
		}
	}

	// Cap to 3 attempts so domain rule candidates + article refOrigin are all preserved
	return candidates.slice(0, 3);
}

export interface UpstreamImageSuccess {
	ok: true;
	contentType: string;
	contentLength: number | null;
	body: ReadableStream<Uint8Array>;
	finalUrl: string;
	attempts: number;
}

export interface UpstreamImageFailure {
	ok: false;
	status: 400 | 404 | 413 | 415 | 502;
	errorCode: string;
	message: string;
	upstreamStatus?: number;
	contentType?: string;
	attempts: number;
}

export type UpstreamImageFetchResult = UpstreamImageSuccess | UpstreamImageFailure;

function buildUpstreamHeaders(referer: string | null): Record<string, string> {
	const headers: Record<string, string> = {
		"User-Agent": CHROME_IMAGE_USER_AGENT,
		Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
		"Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
		"Sec-Fetch-Dest": "image",
		"Sec-Fetch-Mode": "no-cors",
	};
	if (referer) {
		headers.Referer = referer;
	}
	return headers;
}

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
	if (chunks.length === 0) return new Uint8Array(0);
	if (chunks.length === 1) return chunks[0];
	const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return merged;
}

async function fetchWithManualRedirects(
	startUrl: string,
	referer: string | null,
	blockedHosts: string[],
	fetchImpl: typeof fetch,
	headerTimeoutMs: number,
): Promise<
	| { ok: true; response: Response; finalUrl: string }
	| { ok: false; status: 400 | 502; errorCode: string; message: string }
> {
	let currentUrl = startUrl;

	for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
		if (!isSafeHttpUrl(currentUrl, blockedHosts)) {
			return {
				ok: false,
				status: 400,
				errorCode: hop === 0 ? "invalid-url" : "unsafe-redirect",
				message: "Invalid or blocked image URL",
			};
		}

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), headerTimeoutMs);
		let res: Response;
		try {
			res = await fetchImpl(currentUrl, {
				headers: buildUpstreamHeaders(referer),
				redirect: "manual",
				signal: controller.signal,
			});
		} catch (err) {
			clearTimeout(timer);
			const isAbort = err instanceof Error && err.name === "AbortError";
			return {
				ok: false,
				status: 502,
				errorCode: isAbort ? "upstream-timeout" : "upstream-network-error",
				message: isAbort ? "Upstream image timed out" : "Failed to fetch image",
			};
		}
		// Clear header timeout as soon as response headers arrive so large/slow image bodies are never aborted mid-transfer.
		clearTimeout(timer);

		if (REDIRECT_STATUSES.has(res.status)) {
			const location = res.headers.get("location");
			res.body?.cancel().catch(() => {});
			if (!location) {
				return {
					ok: false,
					status: 502,
					errorCode: "invalid-redirect",
					message: "Upstream redirect missing Location",
				};
			}
			if (hop === MAX_REDIRECT_HOPS) {
				return {
					ok: false,
					status: 502,
					errorCode: "too-many-redirects",
					message: "Too many upstream redirects",
				};
			}
			try {
				currentUrl = normalizeImageTargetUrl(new URL(location, currentUrl).toString());
			} catch {
				return {
					ok: false,
					status: 400,
					errorCode: "invalid-redirect-url",
					message: "Invalid upstream redirect target",
				};
			}
			continue;
		}

		return { ok: true, response: res, finalUrl: currentUrl };
	}

	return {
		ok: false,
		status: 502,
		errorCode: "too-many-redirects",
		message: "Too many upstream redirects",
	};
}

export async function fetchUpstreamImage(
	rawUrl: string,
	options: {
		refOrigin?: string;
		blockedHosts?: string[];
		fetchImpl?: typeof fetch;
		headerTimeoutMs?: number;
	} = {},
): Promise<UpstreamImageFetchResult> {
	const blockedHosts = options.blockedHosts ?? DEFAULT_SELF_HOSTS;
	const fetchImpl = options.fetchImpl ?? fetch;
	const headerTimeoutMs = options.headerTimeoutMs ?? UPSTREAM_HEADER_TIMEOUT_MS;
	const normalizedUrl = normalizeImageTargetUrl(rawUrl);

	if (!isSafeHttpUrl(normalizedUrl, blockedHosts)) {
		return {
			ok: false,
			status: 400,
			errorCode: "invalid-url",
			message: "Invalid image URL",
			attempts: 0,
		};
	}

	const refererCandidates = getRefererCandidates(normalizedUrl, options.refOrigin);
	let lastResponse: Response | null = null;
	let finalUrl = normalizedUrl;
	let attempts = 0;

	for (let i = 0; i < refererCandidates.length; i++) {
		attempts++;
		const step = await fetchWithManualRedirects(
			normalizedUrl,
			refererCandidates[i],
			blockedHosts,
			fetchImpl,
			headerTimeoutMs,
		);
		if (!step.ok) {
			return {
				ok: false,
				status: step.status,
				errorCode: step.errorCode,
				message: step.message,
				attempts,
			};
		}

		lastResponse = step.response;
		finalUrl = step.finalUrl;

		// Retry with alternate Referer on anti-hotlinking 401/403/404/418 or 200 text/html error pages
		const hasMoreCandidates = i + 1 < refererCandidates.length;
		const declaredCt = (lastResponse.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
		const isRetryableStatus =
			lastResponse.status === 401 ||
			lastResponse.status === 403 ||
			lastResponse.status === 404 ||
			lastResponse.status === 418;
		const isHtmlAntiHotlink =
			lastResponse.ok && (declaredCt === "text/html" || declaredCt === "application/xhtml+xml");

		if (hasMoreCandidates && (isRetryableStatus || isHtmlAntiHotlink)) {
			lastResponse.body?.cancel().catch(() => {});
			continue;
		}
		break;
	}

	if (!lastResponse) {
		return {
			ok: false,
			status: 502,
			errorCode: "upstream-no-response",
			message: "Upstream image unavailable",
			attempts,
		};
	}

	if (!lastResponse.ok) {
		const upstreamStatus = lastResponse.status;
		lastResponse.body?.cancel().catch(() => {});
		return {
			ok: false,
			status: upstreamStatus === 404 ? 404 : 502,
			errorCode: `upstream-${upstreamStatus}`,
			message: upstreamStatus === 404 ? "Upstream image not found" : "Upstream image unavailable",
			upstreamStatus,
			attempts,
		};
	}

	const rawLength = lastResponse.headers.get("content-length");
	const parsedLength = rawLength ? Number.parseInt(rawLength, 10) : Number.NaN;
	const contentLength = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : null;
	if (contentLength !== null && contentLength > MAX_IMAGE_BYTES) {
		lastResponse.body?.cancel().catch(() => {});
		return {
			ok: false,
			status: 413,
			errorCode: "image-too-large",
			message: "Image exceeds 15 MB size limit",
			attempts,
		};
	}

	const declaredContentType = lastResponse.headers.get("content-type") || "";
	if (!lastResponse.body) {
		const mime = sniffImageMimeType(new Uint8Array(0), declaredContentType);
		if (!mime) {
			return {
				ok: false,
				status: 415,
				errorCode: "not-an-image",
				message: "Not an image",
				contentType: declaredContentType,
				attempts,
			};
		}
		return {
			ok: true,
			contentType: mime,
			contentLength: 0,
			body: new ReadableStream<Uint8Array>({
				start(controller) {
					controller.close();
				},
			}),
			finalUrl,
			attempts,
		};
	}

	const reader = lastResponse.body.getReader();
	const peekChunks: Uint8Array[] = [];
	let peekedBytes = 0;
	let streamDone = false;

	try {
		while (peekedBytes < 512) {
			const { value, done } = await reader.read();
			if (done) {
				streamDone = true;
				break;
			}
			if (value && value.byteLength > 0) {
				peekChunks.push(value);
				peekedBytes += value.byteLength;
				if (peekedBytes > MAX_IMAGE_BYTES) {
					await reader.cancel().catch(() => {});
					return {
						ok: false,
						status: 413,
						errorCode: "image-too-large",
						message: "Image exceeds 15 MB size limit",
						attempts,
					};
				}
			}
		}
	} catch {
		await reader.cancel().catch(() => {});
		return {
			ok: false,
			status: 502,
			errorCode: "upstream-read-error",
			message: "Failed to read upstream image",
			attempts,
		};
	}

	const probeBytes = concatUint8Arrays(peekChunks);
	const resolvedMime = sniffImageMimeType(probeBytes, declaredContentType);
	if (!resolvedMime) {
		await reader.cancel().catch(() => {});
		return {
			ok: false,
			status: 415,
			errorCode: "not-an-image",
			message: "Not an image",
			contentType: declaredContentType || "application/octet-stream",
			attempts,
		};
	}

	let totalStreamed = 0;
	let pendingPrefix: Uint8Array | null = probeBytes;

	const safeBody = new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (pendingPrefix && pendingPrefix.byteLength > 0) {
				const chunk = pendingPrefix;
				pendingPrefix = null;
				totalStreamed += chunk.byteLength;
				controller.enqueue(chunk);
				if (streamDone) {
					controller.close();
				}
				return;
			}
			if (streamDone) {
				controller.close();
				return;
			}
			const { value, done } = await reader.read();
			if (done) {
				streamDone = true;
				controller.close();
				return;
			}
			if (value && value.byteLength > 0) {
				totalStreamed += value.byteLength;
				if (totalStreamed > MAX_IMAGE_BYTES) {
					await reader.cancel().catch(() => {});
					controller.error(new Error("Image exceeded maximum allowed size"));
					return;
				}
				controller.enqueue(value);
			}
		},
		cancel() {
			return reader.cancel().catch(() => {});
		},
	});

	return {
		ok: true,
		contentType: resolvedMime,
		contentLength,
		body: safeBody,
		finalUrl,
		attempts,
	};
}

/**
 * Buffers a stream if it fits within `maxBufferBytes`; otherwise seamlessly switches
 * to a passthrough ReadableStream yielding already-read chunks plus the remainder.
 */
async function bufferUpToLimitOrStream(
	stream: ReadableStream<Uint8Array>,
	maxBufferBytes: number,
): Promise<{ buffered: true; data: Uint8Array } | { buffered: false; stream: ReadableStream<Uint8Array> }> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	while (true) {
		const { value, done } = await reader.read();
		if (done) {
			return { buffered: true, data: concatUint8Arrays(chunks) };
		}
		if (!value || value.byteLength === 0) continue;

		chunks.push(value);
		total += value.byteLength;

		if (total > maxBufferBytes) {
			let idx = 0;
			const passthrough = new ReadableStream<Uint8Array>({
				async pull(controller) {
					if (idx < chunks.length) {
						controller.enqueue(chunks[idx++]);
						return;
					}
					const next = await reader.read();
					if (next.done) {
						controller.close();
						return;
					}
					if (next.value && next.value.byteLength > 0) {
						controller.enqueue(next.value);
					}
				},
				cancel() {
					return reader.cancel().catch(() => {});
				},
			});
			return { buffered: false, stream: passthrough };
		}
	}
}

function buildImageResponseHeaders(contentType: string, contentLength?: number | null): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": contentType,
		"Cache-Control": IMAGE_CACHE_CONTROL,
		...IMAGE_SECURITY_HEADERS,
	};
	if (typeof contentLength === "number" && contentLength >= 0) {
		headers["Content-Length"] = String(contentLength);
	}
	return headers;
}

export async function handleImageProxyRequest(
	c: Context<{ Bindings: Env }>,
	fetchImpl: typeof fetch = fetch,
): Promise<Response> {
	const secret = c.env.IMAGE_PROXY_SECRET?.trim();
	if (!secret) {
		return c.text("Image proxy not configured", 503, {
			"X-Image-Proxy-Error": "proxy-not-configured",
			"Cache-Control": "no-store",
		});
	}

	const rawTargetUrl = c.req.query("url");
	const sig = c.req.query("sig");
	const refParam = c.req.query("ref") || undefined;

	let requestHost = "";
	try {
		requestHost = new URL(c.req.url).hostname.toLowerCase();
	} catch {
		requestHost = "";
	}
	const blockedHosts = requestHost ? [requestHost, ...DEFAULT_SELF_HOSTS] : [...DEFAULT_SELF_HOSTS];

	if (!rawTargetUrl || !isSafeHttpUrl(rawTargetUrl, blockedHosts)) {
		return c.text("Invalid image URL", 400, {
			"X-Image-Proxy-Error": "invalid-url",
			"Cache-Control": "no-store",
		});
	}

	const previousSecret = getPreviousProxySecret(c.env);
	if (!sig || !(await verifyImageProxySignature(rawTargetUrl, sig, secret, refParam, previousSecret))) {
		return c.text("Invalid signature", 403, {
			"X-Image-Proxy-Error": "invalid-signature",
			"Cache-Control": "no-store",
		});
	}

	const normalizedUrl = normalizeImageTargetUrl(rawTargetUrl);
	if (!isSafeHttpUrl(normalizedUrl, blockedHosts)) {
		return c.text("Invalid image URL", 400, {
			"X-Image-Proxy-Error": "invalid-url",
			"Cache-Control": "no-store",
		});
	}

	const urlHash = await sha256Hex(normalizedUrl);
	const cache = caches.default;
	const edgeCacheKey = buildEdgeCacheRequest(urlHash);

	// 1. Edge PoP Cache API (keyed by normalized URL hash without sig)
	const edgeHit = await cache.match(edgeCacheKey);
	if (edgeHit) {
		return edgeHit;
	}

	// 2. R2 Tiered Cache: pinned images first, then expiring cache
	const pinnedKey = buildR2ImageCacheKey(urlHash, true);
	const cacheKey = buildR2ImageCacheKey(urlHash, false);
	let r2Obj = await c.env.BUCKET.get(pinnedKey).catch(() => null);
	if (!r2Obj) {
		r2Obj = await c.env.BUCKET.get(cacheKey).catch(() => null);
	}
	if (r2Obj && r2Obj.body) {
		const contentType = r2Obj.httpMetadata?.contentType || "application/octet-stream";
		const safeType = contentType.toLowerCase().startsWith("image/") ? contentType : "image/jpeg";
		const r2Response = new Response(r2Obj.body, {
			status: 200,
			headers: buildImageResponseHeaders(safeType, r2Obj.size),
		});
		if (r2Obj.size <= MAX_R2_CACHE_BYTES) {
			c.executionCtx.waitUntil(cache.put(edgeCacheKey, r2Response.clone()).catch(() => {}));
		}
		return r2Response;
	}

	// 3. Hardened Upstream Fetch
	const startedAt = Date.now();
	const upstream = await fetchUpstreamImage(normalizedUrl, {
		refOrigin: extractRefOrigin(refParam),
		blockedHosts,
		fetchImpl,
	});

	if (!upstream.ok) {
		let host = "";
		try {
			host = new URL(normalizedUrl).hostname;
		} catch {
			host = "unknown";
		}
		console.warn(
			JSON.stringify({
				message: "image proxy upstream failed",
				host,
				status: upstream.status,
				upstreamStatus: upstream.upstreamStatus ?? null,
				errorCode: upstream.errorCode,
				contentType: upstream.contentType ?? null,
				attempts: upstream.attempts,
				durationMs: Date.now() - startedAt,
			}),
		);
		const errorCacheControl =
			upstream.status === 404 || upstream.status === 415 ? IMAGE_NEGATIVE_CACHE_CONTROL : "no-store";
		return c.text(upstream.message, upstream.status, {
			"X-Image-Proxy-Error": upstream.errorCode,
			"Cache-Control": errorCacheControl,
		});
	}

	// Stream large (10-15 MB) images directly without buffering into R2/isolate memory
	if (upstream.contentLength !== null && upstream.contentLength > MAX_R2_CACHE_BYTES) {
		return new Response(upstream.body, {
			status: 200,
			headers: buildImageResponseHeaders(upstream.contentType, upstream.contentLength),
		});
	}

	try {
		const collected = await bufferUpToLimitOrStream(upstream.body, MAX_R2_CACHE_BYTES);
		if (collected.buffered) {
			const headers = buildImageResponseHeaders(upstream.contentType, collected.data.byteLength);
			const response = new Response(collected.data, { status: 200, headers });

			const r2Payload = collected.data;
			c.executionCtx.waitUntil(
				Promise.allSettled([
					cache.put(edgeCacheKey, new Response(r2Payload, { status: 200, headers })),
					c.env.BUCKET.put(cacheKey, r2Payload, {
						httpMetadata: { contentType: upstream.contentType },
						customMetadata: { sourceUrl: normalizedUrl.slice(0, 500) },
					}),
				]),
			);
			return response;
		}

		// Exceeded 10 MB while reading chunked response -> stream directly without R2
		return new Response(collected.stream, {
			status: 200,
			headers: buildImageResponseHeaders(upstream.contentType),
		});
	} catch (err) {
		console.warn(
			JSON.stringify({
				message: "image proxy body read failed",
				url: normalizedUrl.slice(0, 200),
				error: err instanceof Error ? err.message : String(err),
				durationMs: Date.now() - startedAt,
			}),
		);
		return c.text("Failed to read upstream image", 502, {
			"X-Image-Proxy-Error": "upstream-body-error",
			"Cache-Control": "no-store",
		});
	}
}

export async function handleCidImageRequest(c: Context<{ Bindings: Env }>): Promise<Response> {
	const secret = c.env.IMAGE_PROXY_SECRET?.trim();
	if (!secret) {
		return c.text("Image proxy not configured", 503, {
			"X-Image-Proxy-Error": "proxy-not-configured",
			"Cache-Control": "no-store",
		});
	}

	const key = c.req.query("key")?.trim();
	const sig = c.req.query("sig")?.trim();

	if (
		!key ||
		key.length > 512 ||
		!key.startsWith("articles/") ||
		key.includes("..") ||
		key.includes("\\") ||
		key.includes("\0")
	) {
		return c.text("Invalid image key", 400, {
			"X-Image-Proxy-Error": "invalid-cid-key",
			"Cache-Control": "no-store",
		});
	}

	const previousSecret = getPreviousProxySecret(c.env);
	if (!sig || !(await verifyCidSignature(key, sig, secret, previousSecret))) {
		return c.text("Invalid signature", 403, {
			"X-Image-Proxy-Error": "invalid-signature",
			"Cache-Control": "no-store",
		});
	}

	const cache = caches.default;
	const cacheHash = await sha256Hex(`cid:${key}`);
	const edgeCacheKey = buildEdgeCacheRequest(`cid-${cacheHash}`);
	const cached = await cache.match(edgeCacheKey);
	if (cached) return cached;

	const obj = await c.env.BUCKET.get(key);
	if (!obj || !obj.body) {
		return c.text("Image not found", 404, {
			"X-Image-Proxy-Error": "cid-not-found",
			"Cache-Control": IMAGE_NEGATIVE_CACHE_CONTROL,
		});
	}

	const declaredType = (obj.httpMetadata?.contentType || "").split(";")[0].trim().toLowerCase();
	const contentType = declaredType.startsWith("image/") ? declaredType : "image/png";

	const response = new Response(obj.body, {
		status: 200,
		headers: buildImageResponseHeaders(contentType, obj.size),
	});
	if (obj.size <= MAX_R2_CACHE_BYTES) {
		c.executionCtx.waitUntil(cache.put(edgeCacheKey, response.clone()).catch(() => {}));
	}
	return response;
}

function extractLegacyProxyTarget(rawPath: string): string | null {
	try {
		const parsed = new URL(decodeStrayHtmlEntities(rawPath), "https://proxy.local");
		if (parsed.pathname !== "/api/image-proxy") return null;
		const inner = parsed.searchParams.get("url");
		return inner ? decodeStrayHtmlEntities(inner.trim()) : null;
	} catch {
		return null;
	}
}

function extractCidKeyFromPath(rawPath: string): string | null {
	try {
		const parsed = new URL(decodeStrayHtmlEntities(rawPath), "https://proxy.local");
		if (parsed.pathname !== "/api/cid-image") return null;
		const key = parsed.searchParams.get("key")?.trim();
		if (!key || !key.startsWith("articles/") || key.includes("..") || key.includes("\\")) {
			return null;
		}
		return key;
	} catch {
		return null;
	}
}

function resolveCanonicalExternalUrl(
	rawSrc: string | null,
	rawOriginalSrc: string | null,
	articleUrl?: string | null,
	blockedHosts: string[] = DEFAULT_SELF_HOSTS,
): string | null {
	const cleanedSrc = rawSrc ? decodeStrayHtmlEntities(rawSrc.trim()) : "";
	const cleanedOrig = rawOriginalSrc ? decodeStrayHtmlEntities(rawOriginalSrc.trim()) : "";

	let candidate: string | null = null;
	if (cleanedSrc.startsWith("/api/image-proxy")) {
		candidate = extractLegacyProxyTarget(cleanedSrc) || (cleanedOrig || null);
	} else if (cleanedSrc) {
		candidate = cleanedSrc;
	} else if (cleanedOrig) {
		candidate = cleanedOrig;
	}

	if (!candidate) return null;
	if (/^data:image\//i.test(candidate)) return candidate;

	if (candidate.startsWith("//")) {
		candidate = `https:${candidate}`;
	}

	try {
		if (/^https?:\/\//i.test(candidate)) {
			const resolved = new URL(candidate).toString();
			return isSafeHttpUrl(resolved, blockedHosts) ? resolved : null;
		}
		if (articleUrl) {
			const safeBase = new URL(decodeStrayHtmlEntities(articleUrl.trim()));
			if (safeBase.protocol === "http:" || safeBase.protocol === "https:") {
				const resolved = new URL(candidate, safeBase).toString();
				return isSafeHttpUrl(resolved, blockedHosts) ? resolved : null;
			}
		}
	} catch {
		return null;
	}

	return null;
}

/**
 * Dynamically rewrites `<img src>`, `<video poster>`, and `/api/cid-image` references at read time.
 * Supports both new canonical external URLs in R2 AND legacy R2 HTML with baked-in `/api/image-proxy` URLs.
 */
export async function rewriteHtmlImageProxyUrls(
	html: string,
	options: {
		secret?: string;
		previousSecret?: string;
		articleUrl?: string | null;
		blockedHosts?: string[];
	} = {},
): Promise<string> {
	if (!html || !html.trim()) return html;

	const secret = options.secret?.trim() || undefined;
	const refOrigin = extractRefOrigin(options.articleUrl);
	const blockedHosts = options.blockedHosts ?? DEFAULT_SELF_HOSTS;

	const rewriter = new HTMLRewriter()
		.on("img", {
			async element(el) {
				const rawSrc = el.getAttribute("src");
				const rawOrig = el.getAttribute("data-original-src");

				if (rawSrc) {
					const cidKey = extractCidKeyFromPath(rawSrc);
					if (cidKey) {
						if (secret) {
							el.setAttribute("src", await signCidImagePath(cidKey, secret));
						}
						el.removeAttribute("srcset");
						el.setAttribute("referrerpolicy", "no-referrer");
						return;
					}
				}

				const canonical = resolveCanonicalExternalUrl(rawSrc, rawOrig, options.articleUrl, blockedHosts);
				if (!canonical) {
					el.removeAttribute("srcset");
					el.setAttribute("referrerpolicy", "no-referrer");
					return;
				}

				if (/^data:image\//i.test(canonical)) {
					el.setAttribute("src", canonical);
					el.removeAttribute("srcset");
					el.setAttribute("referrerpolicy", "no-referrer");
					return;
				}

				const normalized = normalizeImageTargetUrl(canonical);
				if (secret) {
					const proxied = await buildSignedImageProxyPath(normalized, secret, refOrigin);
					el.setAttribute("src", proxied);
					el.setAttribute("data-original-src", normalized);
				} else {
					el.setAttribute("src", normalized);
					el.removeAttribute("data-original-src");
				}

				el.removeAttribute("srcset");
				el.setAttribute("referrerpolicy", "no-referrer");
			},
		})
		.on("video", {
			async element(el) {
				const rawPoster = el.getAttribute("poster");
				if (!rawPoster) return;
				const cidKey = extractCidKeyFromPath(rawPoster);
				if (cidKey) {
					if (secret) {
						el.setAttribute("poster", await signCidImagePath(cidKey, secret));
					}
					return;
				}
				const canonical = resolveCanonicalExternalUrl(rawPoster, null, options.articleUrl, blockedHosts);
				if (!canonical || /^data:image\//i.test(canonical)) return;
				const normalized = normalizeImageTargetUrl(canonical);
				if (secret) {
					el.setAttribute("poster", await buildSignedImageProxyPath(normalized, secret, refOrigin));
				} else {
					el.setAttribute("poster", normalized);
				}
			},
		});

	const transformed = rewriter.transform(
		new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
	);
	return transformed.text();
}

export function isExpiringImageUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(decodeStrayHtmlEntities(rawUrl.trim()));
		const host = parsed.hostname.toLowerCase();
		if (EXPIRING_HOST_PATTERNS.some((re) => re.test(host))) {
			return true;
		}
		for (const key of parsed.searchParams.keys()) {
			if (EXPIRING_QUERY_KEYS.has(key.toLowerCase())) {
				return true;
			}
		}
		return false;
	} catch {
		return false;
	}
}

export function extractExternalImageUrlsFromHtml(
	html: string,
	articleUrl?: string | null,
	blockedHosts: string[] = DEFAULT_SELF_HOSTS,
): string[] {
	if (!html) return [];
	const seen = new Set<string>();
	const urls: string[] = [];

	const addCandidate = (raw: string | null) => {
		if (!raw) return;
		const canonical = resolveCanonicalExternalUrl(raw, null, articleUrl, blockedHosts);
		if (!canonical || /^data:image\//i.test(canonical)) return;
		const normalized = normalizeImageTargetUrl(canonical);
		if (!seen.has(normalized)) {
			seen.add(normalized);
			urls.push(normalized);
		}
	};

	const imgRe = /<img\b[^>]*>/gi;
	for (const match of html.matchAll(imgRe)) {
		const tag = match[0];
		const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
		const origMatch = /\bdata-original-src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
		const rawSrc = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? null;
		const rawOrig = origMatch?.[1] ?? origMatch?.[2] ?? origMatch?.[3] ?? null;
		if (rawSrc && rawSrc.trim().startsWith("/api/image-proxy")) {
			addCandidate(extractLegacyProxyTarget(rawSrc) || rawOrig);
		} else {
			addCandidate(rawSrc || rawOrig);
		}
	}

	const posterRe = /<video\b[^>]*\bposter\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
	for (const match of html.matchAll(posterRe)) {
		const rawPoster = match[1] ?? match[2] ?? match[3] ?? null;
		addCandidate(rawPoster);
	}

	return urls;
}

export function hasExpiringImageUrls(html: string, articleUrl?: string | null): boolean {
	return extractExternalImageUrlsFromHtml(html, articleUrl).some((url) => isExpiringImageUrl(url));
}

export interface MirrorArticleImagesResult {
	scanned: number;
	mirrored: number;
	skipped: number;
	failed: number;
}

/**
 * Mirrors up to `maxImages` (default 30, max 40) external images from article HTML into R2 (`images/cache/`
 * or `images/pinned/` when `pin: true`) with concurrency 3. Never throws.
 */
export async function mirrorArticleImagesToR2(
	env: Env,
	options: {
		html: string;
		articleUrl?: string | null;
		pin?: boolean;
		forceAll?: boolean;
		maxImages?: number;
		blockedHosts?: string[];
		fetchImpl?: typeof fetch;
	},
): Promise<MirrorArticleImagesResult> {
	const maxImages = Math.max(1, Math.min(40, options.maxImages ?? 30));
	const pin = Boolean(options.pin);
	const forceAll = Boolean(options.forceAll || pin);
	const blockedHosts = options.blockedHosts ?? DEFAULT_SELF_HOSTS;
	const refOrigin = extractRefOrigin(options.articleUrl);

	const allUrls = extractExternalImageUrlsFromHtml(options.html, options.articleUrl, blockedHosts);
	const selected = (forceAll ? allUrls : allUrls.filter((u) => isExpiringImageUrl(u))).slice(0, maxImages);

	if (selected.length === 0) {
		return { scanned: allUrls.length, mirrored: 0, skipped: 0, failed: 0 };
	}

	let mirrored = 0;
	let skipped = 0;
	let failed = 0;
	let cursor = 0;
	const concurrency = 3;

	const worker = async () => {
		while (cursor < selected.length) {
			const idx = cursor++;
			const targetUrl = selected[idx];
			try {
				const urlHash = await sha256Hex(targetUrl);
				const targetKey = buildR2ImageCacheKey(urlHash, pin);

				const existing = await env.BUCKET.head(targetKey).catch(() => null);
				if (existing) {
					skipped++;
					continue;
				}

				// If pinning and already cached in images/cache/, promote without hitting upstream
				if (pin) {
					const cachedObj = await env.BUCKET.get(buildR2ImageCacheKey(urlHash, false)).catch(() => null);
					if (cachedObj && cachedObj.body && cachedObj.size <= MAX_R2_CACHE_BYTES) {
						const buf = await cachedObj.arrayBuffer();
						await env.BUCKET.put(targetKey, buf, {
							httpMetadata: cachedObj.httpMetadata ?? { contentType: "image/jpeg" },
							customMetadata: { sourceUrl: targetUrl.slice(0, 500) },
						});
						mirrored++;
						continue;
					}
				}

				const upstream = await fetchUpstreamImage(targetUrl, {
					refOrigin,
					blockedHosts,
					fetchImpl: options.fetchImpl,
				});
				if (!upstream.ok) {
					failed++;
					continue;
				}
				if (upstream.contentLength !== null && upstream.contentLength > MAX_R2_CACHE_BYTES) {
					upstream.body.cancel().catch(() => {});
					skipped++;
					continue;
				}

				const collected = await bufferUpToLimitOrStream(upstream.body, MAX_R2_CACHE_BYTES);
				if (!collected.buffered) {
					collected.stream.cancel().catch(() => {});
					skipped++;
					continue;
				}

				await env.BUCKET.put(targetKey, collected.data, {
					httpMetadata: { contentType: upstream.contentType },
					customMetadata: { sourceUrl: targetUrl.slice(0, 500) },
				});
				mirrored++;
			} catch {
				failed++;
			}
		}
	};

	await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));
	return { scanned: allUrls.length, mirrored, skipped, failed };
}

/**
 * Normalizes a feed favicon URL (replacing Google's blocked favicon endpoint with `<domain>/favicon.ico`),
 * validates via `isSafeHttpUrl`, and returns a signed `/api/image-proxy` path when `secret` is available.
 */
export async function resolveDisplayIconUrl(
	iconUrl: string | null | undefined,
	siteUrl?: string | null,
	secret?: string | null,
): Promise<string | null> {
	let candidate = iconUrl ? decodeStrayHtmlEntities(iconUrl.trim()) : "";

	if (candidate) {
		try {
			const parsed = new URL(candidate);
			if (parsed.hostname.toLowerCase().endsWith("google.com") && parsed.pathname.startsWith("/s2/favicons")) {
				const domainParam = parsed.searchParams.get("domain")?.trim();
				if (domainParam) {
					const hostOnly = domainParam.replace(/^https?:\/\//i, "").split("/")[0];
					candidate = hostOnly ? `https://${hostOnly}/favicon.ico` : "";
				} else {
					candidate = "";
				}
			}
		} catch {
			// If relative, try resolving against siteUrl below
			if (siteUrl) {
				try {
					candidate = new URL(candidate, siteUrl).toString();
				} catch {
					candidate = "";
				}
			} else {
				candidate = "";
			}
		}
	}

	if (!candidate && siteUrl) {
		const origin = extractRefOrigin(siteUrl);
		if (origin) {
			candidate = `${origin}/favicon.ico`;
		}
	}

	if (!candidate || !isSafeHttpUrl(candidate, DEFAULT_SELF_HOSTS)) {
		return null;
	}

	const trimmedSecret = secret?.trim();
	if (trimmedSecret) {
		return buildSignedImageProxyPath(candidate, trimmedSecret, extractRefOrigin(siteUrl));
	}
	return candidate;
}
