import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import {
	buildRetryImageUrl,
	decodeStrayHtmlEntitiesInUrl,
	extractCleanOriginalImageUrl,
	extractImageHost,
	isLikelyTrackerOrTinyImage,
	isProxyImageUrl,
	isSvgImageUrl,
	syncInPlaceTranslations,
} from "../src/react-app/lib/reader-dom";

describe("Frontend image URL recovery & classification helpers", () => {
	it("decodes single and double-escaped &amp; entities in URLs", () => {
		expect(
			decodeStrayHtmlEntitiesInUrl("https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&amp;from=appmsg"),
		).toBe("https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&from=appmsg");
		expect(
			decodeStrayHtmlEntitiesInUrl("https://s3.example.com/img.png?X-Amz-Algorithm=AWS4&amp;amp;X-Amz-Signature=123"),
		).toBe("https://s3.example.com/img.png?X-Amz-Algorithm=AWS4&X-Amz-Signature=123");
	});

	it("detects relative and absolute /api/image-proxy URLs", () => {
		expect(isProxyImageUrl("/api/image-proxy?url=https%3A%2F%2Fexample.com%2Fa.png&sig=abc")).toBe(true);
		expect(isProxyImageUrl("https://reader.hestudy.org/api/image-proxy?url=https%3A%2F%2Fexample.com%2Fa.png&sig=abc")).toBe(
			true,
		);
		expect(isProxyImageUrl("https://cdn.example.com/photo.jpg")).toBe(false);
		expect(isProxyImageUrl("/api/cid-image?key=articles%2F1%2Fcid.png&sig=abc")).toBe(false);
	});

	it("extracts clean external URLs from data-original-src and /api/image-proxy?url=...", () => {
		// Prefers data-original-src and decodes double-escaped &amp;
		expect(
			extractCleanOriginalImageUrl(
				"/api/image-proxy?url=https%3A%2F%2Fmmbiz.qpic.cn%2F640%3Fwx_fmt%3Dpng&sig=deadbeef",
				"https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&amp;amp;from=appmsg",
			),
		).toBe("https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&from=appmsg");

		// Extracts ?url= from /api/image-proxy when data-original-src is missing, decoding stray &amp;
		expect(
			extractCleanOriginalImageUrl(
				"/api/image-proxy?url=https%3A%2F%2Fpbs.twimg.com%2Fmedia%2Fabc%3Fformat%3Djpg%26amp%3Bname%3Dlarge&sig=xyz",
				null,
			),
		).toBe("https://pbs.twimg.com/media/abc?format=jpg&name=large");

		// Supports protocol-relative original URLs
		expect(extractCleanOriginalImageUrl("/api/image-proxy?url=bad", "//cdn.example.com/pic.webp")).toBe(
			"https://cdn.example.com/pic.webp",
		);

		// Never returns /api/image-proxy or unsafe schemes
		expect(extractCleanOriginalImageUrl("/api/image-proxy?sig=only", null)).toBeNull();
		expect(
			extractCleanOriginalImageUrl(
				"/api/image-proxy?url=https%3A%2F%2Freader.hestudy.org%2Fapi%2Fimage-proxy%3Furl%3Dx&sig=y",
				null,
			),
		).toBeNull();
		expect(extractCleanOriginalImageUrl("javascript:alert(1)", null)).toBeNull();
		expect(extractCleanOriginalImageUrl("/relative/local.png", null)).toBeNull();
	});

	it("identifies SVG image URLs (direct, data URI, and proxied)", () => {
		expect(isSvgImageUrl("https://example.com/diagram.svg")).toBe(true);
		expect(isSvgImageUrl("https://example.com/diagram.svg?v=2")).toBe(true);
		expect(isSvgImageUrl("data:image/svg+xml;utf8,<svg/>")).toBe(true);
		expect(
			isSvgImageUrl("/api/image-proxy?url=https%3A%2F%2Fexample.com%2Flogo.svg&sig=123"),
		).toBe(true);
		expect(isSvgImageUrl("https://mmbiz.qpic.cn/mmbiz_svg/abc/640?wx_fmt=svg")).toBe(true);
		expect(isSvgImageUrl("https://example.com/photo.jpg")).toBe(false);
	});

	it("distinguishes inline/tiny/tracker images from real content images", () => {
		expect(isLikelyTrackerOrTinyImage({ isInline: true, src: "https://example.com/a.png" })).toBe(true);
		expect(isLikelyTrackerOrTinyImage({ widthAttr: "24", heightAttr: "24", src: "https://example.com/icon.png" })).toBe(
			true,
		);
		expect(
			isLikelyTrackerOrTinyImage({
				src: "/api/image-proxy?url=x",
				originalSrc: "https://open.substack.com/o/token123",
			}),
		).toBe(true);
		expect(
			isLikelyTrackerOrTinyImage({
				src: "https://cdn.example.com/1x1.gif",
			}),
		).toBe(true);
		// Real content images (including Beehiiv OpenAI charts) must NOT be treated as trackers
		expect(
			isLikelyTrackerOrTinyImage({
				src: "https://media.beehiiv.com/cdn-cgi/image/openai-chart.png",
				widthAttr: "800",
				heightAttr: "450",
			}),
		).toBe(false);
	});

	it("extracts display hostname and appends cache-busting retry params only to direct URLs", () => {
		expect(
			extractImageHost("/api/image-proxy?url=https%3A%2F%2Fwww.substackcdn.com%2Fimage.webp&sig=abc"),
		).toBe("substackcdn.com");

		const proxyUrl = "/api/image-proxy?url=https%3A%2F%2Fexample.com%2Fa.jpg&sig=validSig";
		expect(buildRetryImageUrl(proxyUrl, 1, "fixed")).toBe(proxyUrl);

		expect(buildRetryImageUrl("https://cdn.example.com/a.jpg?w=800", 2, "t2")).toBe(
			"https://cdn.example.com/a.jpg?w=800&_cf_retry=t2",
		);
	});
});

describe("syncInPlaceTranslations media preservation", () => {
	it("keeps <img> outside .cf-rss-orig in mixed text+image paragraphs so translated mode never hides images", () => {
		const { document } = parseHTML(
			`<!DOCTYPE html><html><body>
				<div id="root">
					<p data-t-id="b0">Here is the architecture diagram: <img src="https://cdn.example.com/arch.png" alt="arch" /></p>
				</div>
			</body></html>`,
		);
		const root = document.getElementById("root") as unknown as HTMLElement;

		syncInPlaceTranslations(root, { b0: "这是架构图：" });

		const p = root.querySelector("p")!;
		expect(p.getAttribute("data-has-translation")).toBe("true");

		const orig = p.querySelector(".cf-rss-orig");
		const tr = p.querySelector(".cf-rss-tr");
		const img = p.querySelector("img");

		expect(orig).not.toBeNull();
		expect(tr).not.toBeNull();
		expect(img).not.toBeNull();

		// Critical invariant: <img> must NOT be inside .cf-rss-orig (which has display:none in translated mode)
		expect(orig!.querySelector("img")).toBeNull();
		expect(img!.parentNode).toBe(p);
		expect(orig!.textContent?.trim()).toBe("Here is the architecture diagram:");
		expect(tr!.textContent?.trim()).toBe("这是架构图：");
	});

	it("preserves leading <img>, anchor-wrapped <a><img></a>, and nested media outside .cf-rss-orig", () => {
		const { document } = parseHTML(
			`<!DOCTYPE html><html><body>
				<div id="root">
					<p data-t-id="b0"><img src="https://cdn.example.com/lead.png" />Leading image caption</p>
					<p data-t-id="b1"><a href="https://example.com"><img src="https://cdn.example.com/linked.png" /></a>Linked caption</p>
					<p data-t-id="b2"><span>Wrapped text <img src="https://cdn.example.com/nested-1.png" /><img src="https://cdn.example.com/nested-2.png" /></span></p>
					<div data-t-id="b3">Video caption<video src="https://cdn.example.com/demo.mp4"></video></div>
				</div>
			</body></html>`,
		);
		const root = document.getElementById("root") as unknown as HTMLElement;

		syncInPlaceTranslations(root, {
			b0: "头图说明",
			b1: "带链接图注",
			b2: "内嵌图片段落",
			b3: "视频说明",
		});

		const blocks = Array.from(root.querySelectorAll("[data-t-id]"));
		for (const block of blocks) {
			const orig = block.querySelector(".cf-rss-orig")!;
			expect(orig.querySelector("img, picture, figure, svg, video")).toBeNull();
			expect(block.querySelector("img, video")).not.toBeNull();
		}

		// Verify multiple hoisted images preserve their original DOM order
		const p2Imgs = Array.from(root.querySelectorAll('[data-t-id="b2"] > img'));
		expect(p2Imgs.map((el) => el.getAttribute("src"))).toEqual([
			"https://cdn.example.com/nested-1.png",
			"https://cdn.example.com/nested-2.png",
		]);

		// Calling again with updated text stays idempotent and keeps media intact
		syncInPlaceTranslations(root, {
			b0: "更新后的头图说明",
			b1: "带链接图注",
			b2: "内嵌图片段落",
			b3: "视频说明",
		});
		const p0 = root.querySelector('[data-t-id="b0"]')!;
		expect(p0.querySelectorAll(".cf-rss-orig").length).toBe(1);
		expect(p0.querySelectorAll(".cf-rss-tr").length).toBe(1);
		expect(p0.querySelector(".cf-rss-tr")!.textContent?.trim()).toBe("更新后的头图说明");
		expect(p0.querySelector("img")!.parentNode).toBe(p0);
	});
});
