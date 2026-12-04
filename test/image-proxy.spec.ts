import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import app from "../src/worker/app";
import {
	buildSignedImageProxyPath,
	isSafeHttpUrl,
	signCidImagePath,
	verifyCidSignature,
	verifyImageProxySignature,
} from "../src/worker/services/crypto";
import {
	buildR2ImageCacheKey,
	CHROME_IMAGE_USER_AGENT,
	decodeStrayHtmlEntities,
	fetchUpstreamImage,
	getRefererCandidates,
	hasExpiringImageUrls,
	mirrorArticleImagesToR2,
	normalizeImageTargetUrl,
	resolveDisplayIconUrl,
	rewriteHtmlImageProxyUrls,
	sha256Hex,
	sniffImageMimeType,
} from "../src/worker/services/image-proxy";

const TINY_PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const TINY_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const TINY_GIF = new TextEncoder().encode("GIF89a\x01\x00\x01\x00");
const TINY_WEBP = new TextEncoder().encode("RIFF\x1a\x00\x00\x00WEBPVP8 ");
const TINY_AVIF = new Uint8Array([
	0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00,
]);
const TINY_BMP = new Uint8Array([0x42, 0x4d, 0x1e, 0x00, 0x00, 0x00]);
const TINY_ICO = new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);
const TINY_SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>');
const HTML_BLOCK_PAGE = new TextEncoder().encode("<!DOCTYPE html><html><body>403 Forbidden</body></html>");

describe("SSRF guard: isSafeHttpUrl", () => {
	it("blocks IPv6 loopback [::1], private IPv6, IPv4-mapped IPv6, private IPv4, and self-hosts", () => {
		// IPv6 bracketed loopback & unspecified (previously missed by host === "::1")
		expect(isSafeHttpUrl("http://[::1]/secret")).toBe(false);
		expect(isSafeHttpUrl("http://[::1]:8787/api/health")).toBe(false);
		expect(isSafeHttpUrl("http://[0:0:0:0:0:0:0:1]/")).toBe(false);
		expect(isSafeHttpUrl("http://[::]/")).toBe(false);

		// Private IPv6 & IPv4-mapped IPv6
		expect(isSafeHttpUrl("http://[fc00::1]/")).toBe(false);
		expect(isSafeHttpUrl("http://[fd12:3456::1]/")).toBe(false);
		expect(isSafeHttpUrl("http://[fe80::1]/")).toBe(false);
		expect(isSafeHttpUrl("http://[::ffff:127.0.0.1]/")).toBe(false);
		expect(isSafeHttpUrl("http://[::ffff:10.0.0.1]/")).toBe(false);

		// Private IPv4 & CGNAT & loopback /8
		expect(isSafeHttpUrl("http://127.0.0.1/")).toBe(false);
		expect(isSafeHttpUrl("http://127.0.0.2/admin")).toBe(false);
		expect(isSafeHttpUrl("http://100.64.0.1/")).toBe(false);
		expect(isSafeHttpUrl("http://100.127.255.254/")).toBe(false);
		expect(isSafeHttpUrl("http://10.1.2.3/")).toBe(false);
		expect(isSafeHttpUrl("http://172.16.0.1/")).toBe(false);
		expect(isSafeHttpUrl("http://192.168.1.1/")).toBe(false);
		expect(isSafeHttpUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
		expect(isSafeHttpUrl("http://0.0.0.0/")).toBe(false);

		// Local hostnames
		expect(isSafeHttpUrl("http://localhost/")).toBe(false);
		expect(isSafeHttpUrl("http://sub.localhost/")).toBe(false);
		expect(isSafeHttpUrl("http://service.internal/")).toBe(false);
		expect(isSafeHttpUrl("http://printer.local/")).toBe(false);

		// Blocked self-host (prevents global_fetch_strictly_public self-proxy loops)
		expect(isSafeHttpUrl("https://reader.hestudy.org/api/image-proxy?url=a", ["reader.hestudy.org"])).toBe(false);

		// Legitimate public URLs pass
		expect(isSafeHttpUrl("https://mmbiz.qpic.cn/mmbiz_jpg/abc/640?wx_fmt=jpeg", ["reader.hestudy.org"])).toBe(true);
		expect(isSafeHttpUrl("https://[2606:4700:4700::1111]/img.png", ["reader.hestudy.org"])).toBe(true);
	});
});

describe("URL & CID HMAC signing with ref and rotation support", () => {
	it("preserves backward-compatible 2-arg signing and supports 3-arg refOrigin signing", async () => {
		const url = "https://cdn.example.com/photo.jpg?w=800&q=80";
		const secret = "primary-secret";
		const prevSecret = "old-secret";

		const legacyPath = await buildSignedImageProxyPath(url, prevSecret);
		const legacyParsed = new URL(legacyPath, "https://reader.hestudy.org");
		expect(legacyParsed.searchParams.get("ref")).toBeNull();
		expect(
			await verifyImageProxySignature(
				legacyParsed.searchParams.get("url")!,
				legacyParsed.searchParams.get("sig")!,
				secret,
				undefined,
				prevSecret,
			),
		).toBe(true);

		const refPath = await buildSignedImageProxyPath(url, secret, "https://blog.example.com");
		const refParsed = new URL(refPath, "https://reader.hestudy.org");
		expect(refParsed.searchParams.get("ref")).toBe("https://blog.example.com");
		expect(
			await verifyImageProxySignature(
				refParsed.searchParams.get("url")!,
				refParsed.searchParams.get("sig")!,
				secret,
				refParsed.searchParams.get("ref")!,
			),
		).toBe(true);
		// Tampering ref invalidates signature
		expect(
			await verifyImageProxySignature(
				refParsed.searchParams.get("url")!,
				refParsed.searchParams.get("sig")!,
				secret,
				"https://evil.example.com",
			),
		).toBe(false);
	});

	it("signs and verifies CID image paths with domain separation and rotation", async () => {
		const r2Key = "articles/feed-1/art-1/cid/abc123.png";
		const path = await signCidImagePath(r2Key, "old-secret");
		const parsed = new URL(path, "https://reader.hestudy.org");
		expect(parsed.pathname).toBe("/api/cid-image");
		const sig = parsed.searchParams.get("sig")!;

		expect(await verifyCidSignature(r2Key, sig, "new-secret", "old-secret")).toBe(true);
		expect(await verifyCidSignature("articles/feed-1/art-2/cid/abc123.png", sig, "old-secret")).toBe(false);
		// Cannot reuse CID sig as image-proxy sig
		expect(await verifyImageProxySignature(r2Key, sig, "old-secret")).toBe(false);
	});
});

describe("Magic-byte MIME sniffing & URL normalization", () => {
	it("sniffs JPEG/PNG/GIF/WebP/AVIF/BMP/ICO/SVG even with octet-stream or missing Content-Type", () => {
		expect(sniffImageMimeType(TINY_PNG, "application/octet-stream")).toBe("image/png");
		expect(sniffImageMimeType(TINY_JPEG, "binary/octet-stream")).toBe("image/jpeg");
		expect(sniffImageMimeType(TINY_GIF, "")).toBe("image/gif");
		expect(sniffImageMimeType(TINY_WEBP, null)).toBe("image/webp");
		expect(sniffImageMimeType(TINY_AVIF, "application/octet-stream")).toBe("image/avif");
		expect(sniffImageMimeType(TINY_BMP, "application/octet-stream")).toBe("image/bmp");
		expect(sniffImageMimeType(TINY_ICO, "application/octet-stream")).toBe("image/x-icon");
		expect(sniffImageMimeType(TINY_SVG, "text/plain")).toBe("image/svg+xml");
		expect(sniffImageMimeType(new Uint8Array(0), "Image/JPEG; charset=binary")).toBe("image/jpeg");
	});

	it("rejects HTML challenge pages and proprietary image/wxpic", () => {
		expect(sniffImageMimeType(HTML_BLOCK_PAGE, "text/html")).toBeNull();
		expect(sniffImageMimeType(HTML_BLOCK_PAGE, "image/jpeg")).toBeNull();
		expect(sniffImageMimeType(TINY_PNG, "image/wxpic")).toBeNull();
	});

	it("decodes double-escaped &amp; and normalizes WeChat tp=wxpic -> tp=webp", () => {
		expect(decodeStrayHtmlEntities("https://a.com/?x=1&amp;amp;y=2")).toBe("https://a.com/?x=1&y=2");
		const wx = "https://mmbiz.qpic.cn/mmbiz_jpg/abc/640?wx_fmt=jpeg&amp;tp=wxpic&amp;from=appmsg";
		const normalized = normalizeImageTargetUrl(wx);
		const parsed = new URL(normalized);
		expect(parsed.searchParams.get("wx_fmt")).toBe("jpeg");
		expect(parsed.searchParams.get("tp")).toBe("webp");
		expect(parsed.searchParams.get("from")).toBe("appmsg");
	});

	it("selects domain-specific Referer candidates and detects expiring URLs", () => {
		expect(getRefererCandidates("https://img3.doubanio.com/view/photo/l/public/p1.jpg")[0]).toBe(
			"https://www.douban.com/",
		);
		expect(getRefererCandidates("https://mmbiz.qpic.cn/mmbiz_jpg/x/640")).toEqual([
			null,
			"https://mp.weixin.qq.com/",
		]);
		expect(hasExpiringImageUrls('<img src="https://mmbiz.qpic.cn/mmbiz_png/abc/640">')).toBe(true);
		expect(
			hasExpiringImageUrls('<img src="https://cdn.example.com/a.jpg?X-Amz-Signature=deadbeef&X-Amz-Expires=300">'),
		).toBe(true);
		expect(hasExpiringImageUrls('<img src="https://blog.example.com/static/diagram.png">')).toBe(false);
	});
});

describe("Hardened upstream fetcher", () => {
	it("retries once with alternate Referer on 403 and sniffs octet-stream PNG", async () => {
		const calls: Array<{ url: string; ua: string | null; referer: string | null }> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const headers = new Headers(init?.headers);
			calls.push({ url, ua: headers.get("user-agent"), referer: headers.get("referer") });
			if (calls.length === 1) {
				return new Response("Forbidden", { status: 403 });
			}
			return new Response(TINY_PNG, {
				status: 200,
				headers: { "content-type": "application/octet-stream" },
			});
		};

		const res = await fetchUpstreamImage("https://cdn.blog.example/pic.png", {
			refOrigin: "https://blog.example",
			fetchImpl: mockFetch,
		});

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.contentType).toBe("image/png");
			expect(res.attempts).toBe(2);
			await res.body.cancel();
		}
		expect(calls).toHaveLength(2);
		expect(calls[0].ua).toBe(CHROME_IMAGE_USER_AGENT);
		expect(calls[0].referer).toBeNull();
		expect(calls[1].referer).toBe("https://blog.example/");
	});

	it("blocks SSRF redirects to private/loopback hosts and rejects >15MB images", async () => {
		const ssrfRedirectFetch: typeof fetch = async () =>
			new Response(null, { status: 302, headers: { location: "http://[::1]/internal" } });

		const blocked = await fetchUpstreamImage("https://public.example.com/img.png", {
			fetchImpl: ssrfRedirectFetch,
		});
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) {
			expect(blocked.status).toBe(400);
			expect(blocked.errorCode).toBe("unsafe-redirect");
		}

		const hugeFetch: typeof fetch = async () =>
			new Response(TINY_PNG, {
				status: 200,
				headers: { "content-type": "image/png", "content-length": String(20 * 1024 * 1024) },
			});
		const tooBig = await fetchUpstreamImage("https://public.example.com/huge.png", {
			fetchImpl: hugeFetch,
		});
		expect(tooBig.ok).toBe(false);
		if (!tooBig.ok) {
			expect(tooBig.status).toBe(413);
		}
	});
});

describe("Read-time HTML rewriter: rewriteHtmlImageProxyUrls", () => {
	it("rewrites canonical URLs, legacy baked-in &amp; proxy URLs, video posters, and /api/cid-image", async () => {
		const oldProxy = "/api/image-proxy?url=https%3A%2F%2Fmmbiz.qpic.cn%2Fmmbiz_jpg%2Fabc%2F640%3Fwx_fmt%3Djpeg%26amp%3Bfrom%3Dappmsg&amp;sig=stale-sig";
		const html = `
			<p><img src="https://blog.example.com/hero.png" srcset="https://blog.example.com/hero.png 2x" /></p>
			<p><img src="${oldProxy}" data-original-src="https://mmbiz.qpic.cn/mmbiz_jpg/abc/640?wx_fmt=jpeg&amp;amp;from=appmsg" /></p>
			<p><img src="/api/cid-image?key=articles%2Ffeed-1%2Fart-1%2Fcid%2Fpic.png" /></p>
			<video poster="https://blog.example.com/poster.jpg"></video>
		`;

		const rewritten = await rewriteHtmlImageProxyUrls(html, {
			secret: "fresh-secret",
			articleUrl: "https://blog.example.com/post/1",
		});

		expect(rewritten).not.toContain("stale-sig");
		expect(rewritten).not.toContain("srcset=");
		expect(rewritten).toContain('referrerpolicy="no-referrer"');
		expect(rewritten).toContain("ref=https%3A%2F%2Fblog.example.com");
		expect(rewritten).toContain("/api/cid-image?key=articles%2Ffeed-1%2Fart-1%2Fcid%2Fpic.png");
		expect(rewritten).toContain("poster=\"/api/image-proxy?url=https%3A%2F%2Fblog.example.com%2Fposter.jpg");

		// Legacy double-encoded &amp; inside proxy URL is cleanly decoded and re-signed
		const srcMatches = Array.from(rewritten.matchAll(/data-original-src="([^"]+)"/g)).map((m) => m[1]);
		expect(srcMatches).toContain("https://blog.example.com/hero.png");
		expect(
			srcMatches.some(
				(s) =>
					decodeStrayHtmlEntities(s) === "https://mmbiz.qpic.cn/mmbiz_jpg/abc/640?wx_fmt=jpeg&from=appmsg",
			),
		).toBe(true);
	});

	it("normalizes WeChat tp=wxpic -> tp=webp in both signed proxy src, data-original-src, and video poster", async () => {
		const wxUrl = "https://mmbiz.qpic.cn/mmbiz_jpg/xyz/640?wx_fmt=jpeg&tp=wxpic&from=appmsg";
		const html = `<img src="${wxUrl}" /><video poster="${wxUrl}"></video>`;
		const rewritten = await rewriteHtmlImageProxyUrls(html, {
			secret: "wx-secret",
			articleUrl: "https://mp.weixin.qq.com/s/test",
		});

		expect(rewritten).not.toContain("wxpic");
		expect(rewritten).toContain("tp%3Dwebp");
		const origMatch = /data-original-src="([^"]+)"/.exec(rewritten);
		expect(origMatch).not.toBeNull();
		expect(decodeStrayHtmlEntities(origMatch![1])).toBe(
			"https://mmbiz.qpic.cn/mmbiz_jpg/xyz/640?wx_fmt=jpeg&tp=webp&from=appmsg",
		);
	});

	it("never emits unsigned /api/image-proxy URLs when secret is missing", async () => {
		const html = `<img src="/api/image-proxy?url=https%3A%2F%2Fcdn.example.com%2Fa.jpg&sig=old" />`;
		const rewritten = await rewriteHtmlImageProxyUrls(html, { secret: "" });
		expect(rewritten).toContain('src="https://cdn.example.com/a.jpg"');
		expect(rewritten).not.toContain("/api/image-proxy");
		expect(rewritten).toContain('referrerpolicy="no-referrer"');
	});
});

describe("Routes: /api/image-proxy, /api/cid-image, R2 cache/pinning & resolveDisplayIconUrl", () => {
	it("fails closed with 503 when IMAGE_PROXY_SECRET is missing", async () => {
		const testEnv = { ...env, IMAGE_PROXY_SECRET: "" };
		const ctx = createExecutionContext();
		const res = await app.fetch(
			new Request("https://reader.hestudy.org/api/image-proxy?url=https%3A%2F%2Fexample.com%2Fa.png&sig=abc"),
			testEnv,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(503);
		expect(res.headers.get("X-Image-Proxy-Error")).toBe("proxy-not-configured");
	});

	it("serves R2-cached images with CSP/nosniff/CORP headers and blocks self-host & bad sigs", async () => {
		const secret = "route-test-secret";
		const testEnv = { ...env, IMAGE_PROXY_SECRET: secret };
		const targetUrl = "https://cdn.example.com/cached-image.png";
		const urlHash = await sha256Hex(normalizeImageTargetUrl(targetUrl));
		await env.BUCKET.put(buildR2ImageCacheKey(urlHash, false), TINY_PNG, {
			httpMetadata: { contentType: "image/png" },
		});

		const signedPath = await buildSignedImageProxyPath(targetUrl, secret, "https://example.com");
		const ctx = createExecutionContext();
		const okRes = await app.fetch(new Request(`https://reader.hestudy.org${signedPath}`), testEnv, ctx);
		await waitOnExecutionContext(ctx);

		expect(okRes.status).toBe(200);
		expect(okRes.headers.get("Content-Type")).toBe("image/png");
		expect(okRes.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
		expect(okRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(okRes.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
		expect(okRes.headers.get("Cache-Control")).not.toContain("immutable");

		// Invalid signature -> 403
		const ctx2 = createExecutionContext();
		const badSigRes = await app.fetch(
			new Request(`https://reader.hestudy.org/api/image-proxy?url=${encodeURIComponent(targetUrl)}&sig=bad`),
			testEnv,
			ctx2,
		);
		await waitOnExecutionContext(ctx2);
		expect(badSigRes.status).toBe(403);

		// Self-host blocked -> 400
		const selfPath = await buildSignedImageProxyPath("https://reader.hestudy.org/logo.png", secret);
		const ctx3 = createExecutionContext();
		const selfRes = await app.fetch(new Request(`https://reader.hestudy.org${selfPath}`), testEnv, ctx3);
		await waitOnExecutionContext(ctx3);
		expect(selfRes.status).toBe(400);
	});

	it("serves signed /api/cid-image from R2 and rejects path traversal / missing secret / invalid sig", async () => {
		const secret = "cid-test-secret";
		const testEnv = { ...env, IMAGE_PROXY_SECRET: secret };
		const key = "articles/feed-1/art-1/cid/inline-photo.png";
		await env.BUCKET.put(key, TINY_PNG, { httpMetadata: { contentType: "image/png" } });

		const signedCid = await signCidImagePath(key, secret);
		const ctx = createExecutionContext();
		const res = await app.fetch(new Request(`https://reader.hestudy.org${signedCid}`), testEnv, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("image/png");
		expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");

		// Path traversal blocked
		const badKey = "articles/../../etc/passwd";
		const badKeySigned = await signCidImagePath(badKey, secret);
		const ctx2 = createExecutionContext();
		const traversalRes = await app.fetch(new Request(`https://reader.hestudy.org${badKeySigned}`), testEnv, ctx2);
		await waitOnExecutionContext(ctx2);
		expect(traversalRes.status).toBe(400);

		// Missing secret fails closed
		const ctx3 = createExecutionContext();
		const noSecretRes = await app.fetch(
			new Request(`https://reader.hestudy.org${signedCid}`),
			{ ...env, IMAGE_PROXY_SECRET: "" },
			ctx3,
		);
		await waitOnExecutionContext(ctx3);
		expect(noSecretRes.status).toBe(503);
	});

	it("mirrors expiring images into R2 and promotes cached images on pin", async () => {
		const url = "https://mmbiz.qpic.cn/mmbiz_png/test123/640?wx_fmt=png&tp=wxpic";
		const mockFetch: typeof fetch = async () =>
			new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });

		const res1 = await mirrorArticleImagesToR2(env, {
			html: `<img src="${url}" />`,
			articleUrl: "https://mp.weixin.qq.com/s/test",
			pin: false,
			fetchImpl: mockFetch,
		});
		expect(res1.mirrored).toBe(1);

		const hash = await sha256Hex(normalizeImageTargetUrl(url));
		expect(await env.BUCKET.head(buildR2ImageCacheKey(hash, false))).not.toBeNull();

		// Pinning promotes from images/cache -> images/pinned without calling upstream fetch
		const res2 = await mirrorArticleImagesToR2(env, {
			html: `<img src="${url}" />`,
			articleUrl: "https://mp.weixin.qq.com/s/test",
			pin: true,
			fetchImpl: async () => {
				throw new Error("should not call upstream when cached");
			},
		});
		expect(res2.mirrored).toBe(1);
		expect(await env.BUCKET.head(buildR2ImageCacheKey(hash, true))).not.toBeNull();
	});

	it("rewrites legacy google.com/s2/favicons URLs to signed /api/image-proxy favicon paths", async () => {
		const out = await resolveDisplayIconUrl(
			"https://www.google.com/s2/favicons?domain=sspai.com&sz=64",
			"https://sspai.com",
			"icon-secret",
		);
		expect(out).not.toBeNull();
		const parsed = new URL(out!, "https://reader.hestudy.org");
		expect(parsed.pathname).toBe("/api/image-proxy");
		expect(parsed.searchParams.get("url")).toBe("https://sspai.com/favicon.ico");
		expect(parsed.searchParams.get("sig")).toBeTruthy();
	});
});
