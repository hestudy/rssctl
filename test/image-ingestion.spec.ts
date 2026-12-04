import { env } from "cloudflare:test";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import type { Attachment } from "postal-mime";
import { describe, expect, it } from "vitest";
import {
	type DomDocumentLike,
	normalizeArticleDocument,
	pickBestSrcFromSrcset,
} from "../src/shared/article-dom";
import { resolveInlineCidImages } from "../src/worker/services/email-ingest";
import {
	preNormalizeLazyImagesForReadability,
	shouldOverwriteWithFulltext,
} from "../src/worker/services/fulltext";
import { parseFeedText } from "../src/worker/services/rss-fetcher";
import { sanitizeHtml } from "../src/worker/services/sanitizer";

describe("Image ingestion: srcset, picture, and lazy-load DOM normalization", () => {
	it("parses comma-containing CDN srcset URLs without shredding them", () => {
		const substackSrcset =
			"https://substackcdn.com/image/fetch/w_424,c_limit,f_webp,q_auto:good,fl_progressive:steep/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fabc.png 424w, " +
			"https://substackcdn.com/image/fetch/w_1456,c_limit,f_webp,q_auto:good,fl_progressive:steep/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fabc.png 1456w";
		expect(pickBestSrcFromSrcset(substackSrcset)).toBe(
			"https://substackcdn.com/image/fetch/w_1456,c_limit,f_webp,q_auto:good,fl_progressive:steep/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fabc.png",
		);

		const cloudinarySrcset =
			"https://res.cloudinary.com/demo/image/upload/w_400,f_auto,q_auto/sample.jpg 400w, " +
			"https://res.cloudinary.com/demo/image/upload/w_1200,f_auto,q_auto/sample.jpg 1200w";
		expect(pickBestSrcFromSrcset(cloudinarySrcset)).toBe(
			"https://res.cloudinary.com/demo/image/upload/w_1200,f_auto,q_auto/sample.jpg",
		);

		const cfImageSrcset =
			"https://blog.example.com/cdn-cgi/image/width=400,quality=80,format=auto/hero.jpg 400w, " +
			"https://blog.example.com/cdn-cgi/image/width=1200,quality=80,format=auto/hero.jpg 1200w";
		expect(pickBestSrcFromSrcset(cfImageSrcset)).toBe(
			"https://blog.example.com/cdn-cgi/image/width=1200,quality=80,format=auto/hero.jpg",
		);

		const ossSrcset =
			"https://img.example.cn/photo.png?x-oss-process=image/resize,w_800/format,webp 800w, " +
			"https://img.example.cn/photo.png?x-oss-process=image/resize,w_1600/format,webp 1600w";
		expect(pickBestSrcFromSrcset(ossSrcset)).toBe(
			"https://img.example.cn/photo.png?x-oss-process=image/resize,w_1600/format,webp",
		);

		expect(pickBestSrcFromSrcset("https://cdn.example.com/a.jpg, https://cdn.example.com/a-2x.jpg 2x")).toBe(
			"https://cdn.example.com/a-2x.jpg",
		);
	});

	it("promotes <img> lazy attributes BEFORE <picture><source> fallback and prefers non-AVIF <source>", () => {
		const html = `
			<picture>
				<source type="image/avif" srcset="https://cdn.example.com/pic.avif 1200w" />
				<source type="image/webp" srcset="https://cdn.example.com/pic.webp 1200w" />
				<img data-src="https://cdn.example.com/from-data-src.jpg" />
			</picture>
			<picture>
				<source type="image/avif" srcset="https://cdn.example.com/only-avif.avif 1200w" />
				<source type="image/jpeg" srcset="https://cdn.example.com/standard.jpg 1200w" />
				<img src="data:image/svg+xml,<svg/>" />
			</picture>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike, null, "https://example.com/");
		const imgs = Array.from(document.querySelectorAll("img"));
		expect(imgs).toHaveLength(2);
		expect(imgs[0].getAttribute("src")).toBe("https://cdn.example.com/from-data-src.jpg");
		expect(imgs[1].getAttribute("src")).toBe("https://cdn.example.com/standard.jpg");
		expect(document.querySelectorAll("picture")).toHaveLength(0);
	});

	it("rescues Jianshu data-original-src, UEditor _src, 1x1 PNG placeholders, and width=0 lazy images", () => {
		const tinyPng =
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const html = `
			<img data-original-src="//upload-images.jianshu.io/upload_images/12345.png" />
			<img _src="https://cdn.example.cn/ueditor-pic.jpg" src="/assets/img_loading.gif" />
			<img src="${tinyPng}" data-src="/real-nextjs.webp" />
			<img width="0" height="0" data-actualsrc="https://pic1.zhimg.com/v2-abc_r.jpg" />
			<img style="display:none;width:1px;height:1px" src="https://tracker.example.com/pixel.gif" />
			<img src="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>" />
			<img src="/api/image-proxy?url=https%3A%2F%2Fmmbiz.qpic.cn%2Fabc&sig=123" data-original-src="https://mmbiz.qpic.cn/abc" />
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		// Test 3-arg positional signature
		normalizeArticleDocument(document as unknown as DomDocumentLike, "Test Title", "https://blog.example.com/p/1");
		const imgs = Array.from(document.querySelectorAll("img"));

		expect(imgs.map((i) => i.getAttribute("src"))).toEqual([
			"https://upload-images.jianshu.io/upload_images/12345.png",
			"https://cdn.example.cn/ueditor-pic.jpg",
			"https://blog.example.com/real-nextjs.webp",
			"https://pic1.zhimg.com/v2-abc_r.jpg",
			// Already-proxied image MUST keep its proxy src rather than reverting to data-original-src
			"/api/image-proxy?url=https%3A%2F%2Fmmbiz.qpic.cn%2Fabc&sig=123",
		]);
		for (const img of imgs) {
			expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
			expect(img.getAttribute("srcset")).toBeNull();
			expect(img.getAttribute("_src")).toBeNull();
		}
	});

	it("deduplicates <noscript> rescue against adjacent identical or placeholder <img>", () => {
		const html = `
			<div>
				<img src="data:image/svg+xml,<svg/>" data-src="https://cdn.example.com/same.jpg" />
				<noscript><img src="https://cdn.example.com/same.jpg" /></noscript>
			</div>
			<div>
				<img src="data:image/svg+xml,<svg/>" />
				<noscript><img src="https://cdn.example.com/only-noscript.jpg" /></noscript>
			</div>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike);
		const imgs = Array.from(document.querySelectorAll("img"));
		expect(imgs.map((i) => i.getAttribute("src"))).toEqual([
			"https://cdn.example.com/same.jpg",
			"https://cdn.example.com/only-noscript.jpg",
		]);
	});

	it("prefers 1000w-1600w srcset sweet spot, caps 4096w when mid-high res exists, and upgrades low-res src", () => {
		const srcsetWith4K =
			"https://cdn.example.com/hero-400.jpg 400w, " +
			"https://cdn.example.com/hero-1200.jpg 1200w, " +
			"https://cdn.example.com/hero-1600.jpg 1600w, " +
			"https://cdn.example.com/hero-4096.jpg 4096w";
		expect(pickBestSrcFromSrcset(srcsetWith4K)).toBe("https://cdn.example.com/hero-1600.jpg");

		const srcset800vs4K =
			"https://cdn.example.com/photo-400.jpg 400w, " +
			"https://cdn.example.com/photo-800.jpg 800w, " +
			"https://cdn.example.com/photo-4096.jpg 4096w";
		expect(pickBestSrcFromSrcset(srcset800vs4K)).toBe("https://cdn.example.com/photo-800.jpg");

		const html = `
			<img src="https://blog.example.com/hero-300x200.jpg"
				srcset="https://blog.example.com/hero-300x200.jpg 300w, https://blog.example.com/hero-1200x800.jpg 1200w, https://blog.example.com/hero-4096x2730.jpg 4096w" />
			<picture>
				<source type="image/webp" srcset="https://cdn.example.com/banner-1400.webp 1400w, https://cdn.example.com/banner-4096.webp 4096w" />
				<img src="https://cdn.example.com/banner-thumb.jpg" />
			</picture>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike);
		const imgs = Array.from(document.querySelectorAll("img"));
		expect(imgs.map((i) => i.getAttribute("src"))).toEqual([
			"https://blog.example.com/hero-1200x800.jpg",
			"https://cdn.example.com/banner-1400.webp",
		]);
	});

	it("extracts WeChat data-w/data-ratio, Zhihu data-rawwidth/data-rawheight, and data-width/data-height before stripping data-*", () => {
		const html = `
			<img data-src="https://mmbiz.qpic.cn/mmbiz_png/wx1/640" data-w="1080" data-ratio="0.5625" />
			<img width="0" height="0" data-actualsrc="https://pic1.zhimg.com/v2-zhihu.jpg" data-rawwidth="1200" data-rawheight="800" />
			<img src="https://cdn.example.com/generic.png" data-width="960" data-height="540" />
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike);
		const imgs = Array.from(document.querySelectorAll("img"));
		expect(imgs).toHaveLength(3);

		expect(imgs[0].getAttribute("width")).toBe("1080");
		expect(imgs[0].getAttribute("height")).toBe("608");
		expect(imgs[0].getAttribute("data-w")).toBeNull();
		expect(imgs[0].getAttribute("data-ratio")).toBeNull();

		expect(imgs[1].getAttribute("width")).toBe("1200");
		expect(imgs[1].getAttribute("height")).toBe("800");
		expect(imgs[1].getAttribute("data-rawwidth")).toBeNull();

		expect(imgs[2].getAttribute("width")).toBe("960");
		expect(imgs[2].getAttribute("height")).toBe("540");
		expect(imgs[2].getAttribute("data-width")).toBeNull();
	});

	it("supports protocol-relative iframes, preserves iframe[title], normalizes YouTube with thumbnail & Bilibili bvid", () => {
		const html = `
			<iframe src="//player.bilibili.com/player.html?aid=12345&bvid=BV1xx411c7mD&page=1" title="B站架构分享"></iframe>
			<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ?start=10" title="Cloudflare Workers Demo"></iframe>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike);

		const cards = Array.from(document.querySelectorAll(".article-embed-card"));
		expect(cards).toHaveLength(2);

		// Bilibili protocol-relative -> https://www.bilibili.com/video/BV...
		expect(cards[0].getAttribute("data-embed-url")).toBe("https://www.bilibili.com/video/BV1xx411c7mD");
		const biliLink = cards[0].querySelector("a");
		expect(biliLink?.getAttribute("href")).toBe("https://www.bilibili.com/video/BV1xx411c7mD");
		expect(biliLink?.textContent).toContain("B站架构分享");

		// YouTube /embed/<id> -> watch URL + data-thumb + preview <img class="article-embed-thumb">
		expect(cards[1].getAttribute("data-embed-url")).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
		expect(cards[1].getAttribute("data-thumb")).toBe("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg");
		const ytThumb = cards[1].querySelector("img.article-embed-thumb");
		expect(ytThumb).not.toBeNull();
		expect(ytThumb?.getAttribute("src")).toBe("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg");
		expect(ytThumb?.getAttribute("data-inline")).toBeNull();
		const ytLink = cards[1].querySelector("a");
		expect(ytLink?.getAttribute("href")).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
		expect(ytLink?.textContent).toContain("Cloudflare Workers Demo");
	});
});

describe("Image sanitization: entity decoding, resilient baseUrl, tracker accuracy, video poster", () => {
	it("decodes double-escaped &amp;amp; in image URLs before resolving and signing", async () => {
		const html = `<p><img src="https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&amp;amp;from=appmsg" /></p>`;
		const cleanNoSecret = await sanitizeHtml(html, { baseUrl: "https://mp.weixin.qq.com/s/1" });
		expect(cleanNoSecret).toContain("https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&from=appmsg");
		expect(cleanNoSecret).not.toContain("&amp;from=appmsg");

		const cleanSigned = await sanitizeHtml(html, {
			baseUrl: "https://mp.weixin.qq.com/s/1",
			imageProxySecret: "unit-secret",
		});
		expect(cleanSigned).not.toContain("%26amp%3B");
		expect(cleanSigned).toContain(
			encodeURIComponent("https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png&from=appmsg"),
		);
	});

	it("preserves absolute HTTPS and protocol-relative images even when baseUrl is relative or invalid", async () => {
		const html = `
			<p>
				<img src="https://cdn.example.com/hero.jpg" />
				<img src="//cdn.example.com/proto.png" />
			</p>
		`;
		const clean = await sanitizeHtml(html, { baseUrl: "/posts/relative-bad-base" });
		expect(clean).toContain('src="https://cdn.example.com/hero.jpg"');
		expect(clean).toContain('src="https://cdn.example.com/proto.png"');
	});

	it("does not delete legitimate Beehiiv or Mailgun images while still stripping real open trackers", async () => {
		const html = `
			<img src="https://media.beehiiv.com/cdn-cgi/image/fit=scale-down,format=auto/uploads/asset/file/123/openai-chart.png" />
			<img src="https://cdn.mailgun.com/images/product-banner.png" />
			<img src="https://link.mail.beehiiv.com/ss/o/xyz123/open" />
			<img src="https://open.substack.com/o/abc.gif" />
		`;
		const clean = await sanitizeHtml(html, { baseUrl: "https://newsletter.example.com/" });
		expect(clean).toContain("openai-chart.png");
		expect(clean).toContain("product-banner.png");
		expect(clean).not.toContain("link.mail.beehiiv.com");
		expect(clean).not.toContain("open.substack.com");
	});

	it("resolves <video poster> and <audio>/<source> URLs and preserves internal /api/cid-image paths", async () => {
		const html = `
			<video poster="/thumbs/demo.jpg" src="/media/clip.mp4"><source src="/media/clip.webm" /></video>
			<audio src="/media/pod.mp3"></audio>
			<img src="/api/cid-image?key=articles%2Ff1%2Fa1%2Fcid%2Fabc.png" alt="inline" />
		`;
		const clean = await sanitizeHtml(html, {
			baseUrl: "https://blog.example.com/posts/1",
			imageProxySecret: "unit-secret",
		});
		expect(clean).toContain('poster="https://blog.example.com/thumbs/demo.jpg"');
		expect(clean).toContain('src="https://blog.example.com/media/clip.mp4"');
		expect(clean).toContain('src="https://blog.example.com/media/clip.webm"');
		expect(clean).toContain('src="https://blog.example.com/media/pod.mp3"');
		expect(clean).toContain('src="/api/cid-image?key=articles%2Ff1%2Fa1%2Fcid%2Fabc.png"');
	});
});

describe("Feed parsing: enclosures, media tags, Atom xhtml, JSON Feed images, and favicons", () => {
	it("extracts RSS <enclosure> and <media:content> lead images and resolves relative links/favicons", () => {
		const xml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
				<channel>
					<title>Photo News</title>
					<link>https://news.example.com/</link>
					<item>
						<guid>item-1</guid>
						<title>Story With Enclosure</title>
						<link>/stories/1</link>
						<description><![CDATA[<p>Short text without inline img.</p>]]></description>
						<enclosure url="/images/lead.jpg" type="image/jpeg" length="12345" />
					</item>
					<item>
						<guid>item-2</guid>
						<title>Story With Media Content</title>
						<link>https://news.example.com/stories/2</link>
						<description><![CDATA[<p>Summary only.</p>]]></description>
						<media:group>
							<media:content url="https://cdn.example.com/media-hero.webp" medium="image" />
							<media:thumbnail url="https://cdn.example.com/media-thumb.jpg" />
						</media:group>
					</item>
					<item>
						<guid>item-3</guid>
						<title>Already Contains Image</title>
						<link>https://news.example.com/stories/3</link>
						<description><![CDATA[<p><img src="https://cdn.example.com/dup.jpg" />Body text.</p>]]></description>
						<enclosure url="https://cdn.example.com/dup.jpg" type="image/jpeg" />
					</item>
				</channel>
			</rss>`;

		const parsed = parseFeedText(xml, "https://news.example.com/rss.xml");
		expect(parsed.iconUrl).toBe("https://news.example.com/favicon.ico");
		expect(parsed.iconUrl).not.toContain("google.com");

		expect(parsed.items[0].url).toBe("https://news.example.com/stories/1");
		expect(parsed.items[0].contentHtml).toContain('<img src="https://news.example.com/images/lead.jpg"');

		expect(parsed.items[1].contentHtml).toContain('<img src="https://cdn.example.com/media-hero.webp"');
		expect(parsed.items[1].contentHtml).not.toContain("media-thumb.jpg");

		// Should not duplicate image already present in description
		expect((parsed.items[2].contentHtml.match(/dup\.jpg/g) || []).length).toBe(1);
	});

	it("preserves Atom <content type=\"xhtml\"> body/images and Atom enclosure links", () => {
		const xml = `<?xml version="1.0" encoding="utf-8"?>
			<feed xmlns="http://www.w3.org/2005/Atom">
				<title>XHTML Atom</title>
				<link href="https://atom.example.com/" rel="alternate" />
				<entry>
					<id>urn:uuid:xhtml-1</id>
					<title>XHTML Post</title>
					<link href="/entries/1" rel="alternate" />
					<link href="/covers/1.png" rel="enclosure" type="image/png" />
					<updated>2026-12-01T10:00:00Z</updated>
					<content type="xhtml">
						<div xmlns="http://www.w3.org/1999/xhtml">
							<p>Hello <strong>XHTML</strong> world!</p>
							<img src="/inline/diagram.png" alt="diagram" />
						</div>
					</content>
				</entry>
			</feed>`;

		const parsed = parseFeedText(xml, "https://atom.example.com/feed.atom");
		expect(parsed.items[0].url).toBe("https://atom.example.com/entries/1");
		expect(parsed.items[0].contentHtml).toContain("Hello <strong>XHTML</strong> world!");
		expect(parsed.items[0].contentHtml).toContain("/inline/diagram.png");
		expect(parsed.items[0].contentHtml).toContain("https://atom.example.com/covers/1.png");
	});

	it("extracts JSON Feed banner_image / image / attachments", () => {
		const json = JSON.stringify({
			version: "https://jsonfeed.org/version/1.1",
			title: "JSON Visual Blog",
			home_page_url: "https://visual.example.com",
			items: [
				{
					id: "j-img-1",
					url: "/posts/1",
					title: "Banner Post",
					banner_image: "/banners/hero.webp",
					content_html: "<p>Article paragraph.</p>",
				},
			],
		});
		const parsed = parseFeedText(json, "https://visual.example.com/feed.json");
		expect(parsed.iconUrl).toBe("https://visual.example.com/favicon.ico");
		expect(parsed.items[0].url).toBe("https://visual.example.com/posts/1");
		expect(parsed.items[0].contentHtml).toContain("https://visual.example.com/banners/hero.webp");
	});
});

describe("Fulltext pre-pass & image-aware overwrite guard", () => {
	it("promotes WeChat and Jianshu lazy images before Readability runs", () => {
		const html = `<!DOCTYPE html><html><head><title>WeChat Post</title></head><body>
			<article>
				<p>这是一篇测试公众号与简书懒加载图片在 Readability 提取前被正确提升的较长正文内容段落，用来确保 Readability 识别出这是主要文章区域而不会丢弃任何节点。</p>
				<p>第二段补充更多技术背景说明和上下文信息，以确保正文得分充足且稳定通过 Readability 的各项启发式判断。</p>
				<p><img class="rich_pages wxw-img" data-src="https://mmbiz.qpic.cn/mmbiz_png/abc123/640?wx_fmt=png&amp;from=appmsg" /></p>
				<p><img data-original-src="//upload-images.jianshu.io/upload_images/999.png" /></p>
			</article>
		</body></html>`;
		const { document } = parseHTML(html);
		preNormalizeLazyImagesForReadability(document);
		const parsed = new Readability(document as unknown as ConstructorParameters<typeof Readability>[0]).parse();
		expect(parsed?.content).toContain("mmbiz.qpic.cn/mmbiz_png/abc123/640?wx_fmt=png");
		expect(parsed?.content).toContain("upload-images.jianshu.io/upload_images/999.png");
	});

	it("blocks 0-image scrape from overwriting image-bearing RSS article unless RSS was a tiny stub or forced", () => {
		const rssWithImages =
			'<p><img src="https://cdn.example.com/photo1.jpg" /></p>' +
			"<p>This RSS photo essay already contains meaningful editorial commentary and visual context for the reader to enjoy directly.</p>";
		const scrapeWithoutImages = "<p>" + "Scraped text without any images. ".repeat(30) + "</p>";

		expect(
			shouldOverwriteWithFulltext({
				existingHtml: rssWithImages,
				extractedHtml: scrapeWithoutImages,
				force: false,
			}),
		).toBe(false);

		expect(
			shouldOverwriteWithFulltext({
				existingHtml: rssWithImages,
				extractedHtml: scrapeWithoutImages,
				force: true,
			}),
		).toBe(true);

		// Tiny RSS stub with only a thumbnail + long fulltext scrape SHOULD overwrite
		const tinyRssStub = '<img src="https://cdn.example.com/thumb.jpg" /><p>Read more...</p>';
		expect(
			shouldOverwriteWithFulltext({
				existingHtml: tinyRssStub,
				extractedHtml: scrapeWithoutImages,
				force: false,
			}),
		).toBe(true);
	});
});

describe("Newsletter cid: inline image attachment resolution", () => {
	it("inlines small <=64KB cid images as data URIs and stores larger >64KB cid images in R2", async () => {
		// 200-byte fake PNG (> tiny 1x1 threshold after base64? 200 bytes -> ~268 chars + header ~290; use 300 bytes -> ~422 chars)
		const smallBytes = new Uint8Array(300).fill(0x41);
		// 70 KB fake JPEG (> 64 KB -> stored in R2)
		const largeBytes = new Uint8Array(70 * 1024).fill(0x42);

		const attachments: Attachment[] = [
			{
				filename: "logo.png",
				mimeType: "image/png",
				disposition: "inline",
				contentId: "<logo-001@newsletter.example>",
				content: smallBytes,
			},
			{
				filename: "chart.jpg",
				mimeType: "image/jpeg",
				disposition: "inline",
				contentId: "<chart-002@newsletter.example>",
				content: largeBytes,
			},
		];

		const rawHtml = `
			<p>Logo: <img src="cid:logo-001@newsletter.example" alt="logo" /></p>
			<p>Chart: <img src="cid:chart-002@newsletter.example" alt="chart" /></p>
		`;

		const resolved = await resolveInlineCidImages(env.BUCKET, rawHtml, attachments, {
			feedId: "feed-nl-1",
			articleId: "art-nl-1",
		});

		expect(resolved).toContain("data:image/png;base64,");
		expect(resolved).toMatch(/\/api\/cid-image\?key=articles%2Ffeed-nl-1%2Fart-nl-1%2Fcid%2F[0-9a-f]{64}\.jpg/);

		// Extract R2 key and verify the object was actually persisted in R2
		const keyMatch = resolved.match(/\/api\/cid-image\?key=([^"']+)/);
		expect(keyMatch).not.toBeNull();
		const r2Key = decodeURIComponent(keyMatch![1]);
		const stored = await env.BUCKET.get(r2Key);
		expect(stored).not.toBeNull();
		expect(stored?.httpMetadata?.contentType).toBe("image/jpeg");

		// Verify sanitizeHtml preserves both the inlined data URI and the /api/cid-image path
		const sanitized = await sanitizeHtml(resolved, { baseUrl: "https://newsletter.example/" });
		expect(sanitized).toContain("data:image/png;base64,");
		expect(sanitized).toContain(`/api/cid-image?key=${encodeURIComponent(r2Key)}`);
	});
});
