import { describe, expect, it } from "vitest";
import {
	buildRoutePath,
	isAppHistoryState,
	isSameSelection,
	parseRoutePath,
} from "../src/react-app/lib/navigation";
import { isFastNewsFolderName } from "../src/worker/routes/feeds";
import { isSafeHttpUrl, signUrl, verifyUrlSignature } from "../src/worker/services/crypto";
import { generateOpml, parseFeedText, parseOpml } from "../src/worker/services/rss-fetcher";
import {
	countEffectiveWords,
	createExcerpt,
	extractTranslatableParagraphs,
	needsTitleTranslation,
	sanitizeHtml,
} from "../src/worker/services/sanitizer";
import { parseNonNegativeInt } from "../src/worker/services/settings";

describe("RSS / Atom / JSON Feed parser", () => {
	it("parses RSS 2.0 feed", () => {
		const xml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
				<channel>
					<title>Cloudflare Blog</title>
					<link>https://blog.cloudflare.com/</link>
					<description>Updates from Cloudflare</description>
					<item>
						<guid>post-1</guid>
						<title>Workers Workflows Deep Dive</title>
						<link>https://blog.cloudflare.com/workflows</link>
						<pubDate>Mon, 01 Dec 2026 08:00:00 GMT</pubDate>
						<content:encoded><![CDATA[<p>Hello <b>Workers</b>!</p>]]></content:encoded>
					</item>
				</channel>
			</rss>`;
		const parsed = parseFeedText(xml, "https://blog.cloudflare.com/rss/");
		expect(parsed.title).toBe("Cloudflare Blog");
		expect(parsed.items).toHaveLength(1);
		expect(parsed.items[0].guid).toBe("post-1");
		expect(parsed.items[0].title).toBe("Workers Workflows Deep Dive");
		expect(parsed.items[0].contentHtml).toContain("Hello <b>Workers</b>!");
	});

	it("parses Atom 1.0 feed", () => {
		const xml = `<?xml version="1.0" encoding="utf-8"?>
			<feed xmlns="http://www.w3.org/2005/Atom">
				<title>Atom Feed</title>
				<link href="https://example.com/" rel="alternate" />
				<entry>
					<id>urn:uuid:1</id>
					<title>Atom Entry</title>
					<link href="https://example.com/a1" rel="alternate" />
					<updated>2026-12-01T10:00:00Z</updated>
					<summary>Summary text</summary>
				</entry>
			</feed>`;
		const parsed = parseFeedText(xml, "https://example.com/atom.xml");
		expect(parsed.title).toBe("Atom Feed");
		expect(parsed.items[0].url).toBe("https://example.com/a1");
	});

	it("parses JSON Feed 1.1", () => {
		const json = JSON.stringify({
			version: "https://jsonfeed.org/version/1.1",
			title: "JSON Blog",
			home_page_url: "https://json.example.com",
			items: [{ id: "j1", title: "Hello JSON", url: "https://json.example.com/1", content_html: "<p>Hi</p>" }],
		});
		const parsed = parseFeedText(json, "https://json.example.com/feed.json");
		expect(parsed.title).toBe("JSON Blog");
		expect(parsed.items[0].guid).toBe("j1");
	});

	it("round-trips OPML 2.0 folders and feeds", () => {
		const opml = generateOpml(
			[{ id: "f1", name: "Engineering" }],
			[
				{
					folder_id: "f1",
					type: "rss",
					title: "Cloudflare Blog",
					feed_url: "https://blog.cloudflare.com/rss/",
					site_url: "https://blog.cloudflare.com/",
				},
				{
					folder_id: null,
					type: "newsletter",
					title: "Hidden Newsletter",
					feed_url: "mailto:news@example.com",
					site_url: null,
				},
			],
		);
		const items = parseOpml(opml);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			title: "Cloudflare Blog",
			feedUrl: "https://blog.cloudflare.com/rss/",
			folderName: "Engineering",
		});
	});
});

describe("Security: HMAC proxy signing, SSRF guard, HTMLRewriter sanitizer", () => {
	it("signs and verifies URLs with constant-time HMAC", async () => {
		const url = "https://example.com/photo.jpg";
		const secret = "super-secret-key";
		const sig = await signUrl(url, secret);
		expect(await verifyUrlSignature(url, sig, secret)).toBe(true);
		expect(await verifyUrlSignature("https://evil.com/photo.jpg", sig, secret)).toBe(false);
		expect(await verifyUrlSignature(url, "tampered", secret)).toBe(false);
	});

	it("blocks non-public / SSRF URLs", () => {
		expect(isSafeHttpUrl("https://blog.cloudflare.com/rss/")).toBe(true);
		expect(isSafeHttpUrl("http://127.0.0.1:8787/admin")).toBe(false);
		expect(isSafeHttpUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
		expect(isSafeHttpUrl("http://192.168.1.1/")).toBe(false);
		expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
	});

	it("strips scripts, tracking pixels, and rewrites images through signed proxy", async () => {
		const dirty = `
			<div>
				<script>alert('xss')</script>
				<p onclick="evil()">Read <a href="/post">more</a></p>
				<img src="https://open.substack.com/o/track.gif" width="1" height="1" />
				<img src="/cover.png" alt="cover" />
			</div>
		`;
		const clean = await sanitizeHtml(dirty, {
			baseUrl: "https://blog.example.com/articles/1",
			imageProxySecret: "test-secret",
		});

		expect(clean).not.toContain("<script");
		expect(clean).not.toContain("onclick");
		expect(clean).not.toContain("substack.com");
		expect(clean).toContain('href="https://blog.example.com/post"');
		expect(clean).toContain("/api/image-proxy?url=https%3A%2F%2Fblog.example.com%2Fcover.png");
	});

	it("generates excerpts and translatable paragraphs", () => {
		const html =
			"<p>Cloudflare Workers run JavaScript and TypeScript across a global network with near-zero cold starts for fast edge APIs.</p>" +
			"<p>Combining D1 for metadata, R2 for article bodies, and Workflows for AI pipelines gives a durable personal RSS reader architecture.</p>";
		expect(createExcerpt(html, 40)).toContain("Cloudflare Workers");
		const paragraphs = extractTranslatableParagraphs(html);
		expect(paragraphs).toHaveLength(2);
	});
});

describe("AI quota guardrails: word count, title translation, and fast-news folder detection", () => {
	it("counts mixed CJK and English effective words accurately", () => {
		expect(countEffectiveWords("<p>Hello world from Cloudflare Workers!</p>")).toBe(5);
		expect(countEffectiveWords("<p>今天天气很好，适合写 TypeScript 代码。</p>")).toBe(12);
		expect(countEffectiveWords("   ")).toBe(0);
	});

	it("detects which titles need translation into target language", () => {
		expect(needsTitleTranslation("OpenAI announces GPT-5.2 with lower latency", "zh-CN")).toBe(true);
		expect(needsTitleTranslation("Cloudflare Workers 免费额度与最佳实践指南", "zh-CN")).toBe(false);
		expect(needsTitleTranslation("React 19 正式发布，带来全新编译器", "zh-CN")).toBe(false);
		expect(needsTitleTranslation("React 19 正式发布", "en")).toBe(true);
		expect(needsTitleTranslation("React 19 released today", "en")).toBe(false);
	});

	it("identifies fast-news/forum/social folder names for default quota-saving policy", () => {
		expect(isFastNewsFolderName("时讯与快讯")).toBe(true);
		expect(isFastNewsFolderName("论坛即时热点")).toBe(true);
		expect(isFastNewsFolderName("社交与类推特动态")).toBe(true);
		expect(isFastNewsFolderName("Breaking News")).toBe(true);
		expect(isFastNewsFolderName("AI 与前沿")).toBe(false);
		expect(isFastNewsFolderName("前端与 Web")).toBe(false);
	});

	it("clamps non-negative integer settings cleanly", () => {
		expect(parseNonNegativeInt("300", 100)).toBe(300);
		expect(parseNonNegativeInt("0", 100)).toBe(0);
		expect(parseNonNegativeInt("-5", 100)).toBe(100);
		expect(parseNonNegativeInt("abc", 150)).toBe(150);
		expect(parseNonNegativeInt("999999", 150, 10000)).toBe(10000);
	});
});

describe("Path-based SPA navigation routes", () => {
	it("parses and builds smart view & article paths cleanly", () => {
		expect(parseRoutePath("/")).toEqual({ selection: { kind: "view", view: "unread" }, articleId: null });
		expect(parseRoutePath("/unread")).toEqual({ selection: { kind: "view", view: "unread" }, articleId: null });
		expect(parseRoutePath("/articles/art-123")).toEqual({
			selection: { kind: "view", view: "unread" },
			articleId: "art-123",
		});
		expect(parseRoutePath("/unread/articles/art-123")).toEqual({
			selection: { kind: "view", view: "unread" },
			articleId: "art-123",
		});
		expect(parseRoutePath("/starred/articles/art-456")).toEqual({
			selection: { kind: "view", view: "starred" },
			articleId: "art-456",
		});
		expect(parseRoutePath("/digest")).toEqual({ selection: { kind: "view", view: "digest" }, articleId: null });

		expect(buildRoutePath({ kind: "view", view: "unread" }, null)).toBe("/");
		expect(buildRoutePath({ kind: "view", view: "unread" }, "art-123")).toBe("/articles/art-123");
		expect(buildRoutePath({ kind: "view", view: "high-score" }, "art-123")).toBe("/high-score/articles/art-123");
		expect(buildRoutePath({ kind: "view", view: "digest" }, "ignored")).toBe("/digest");
	});

	it("round-trips folder and feed article routes including special characters", () => {
		const folderPath = buildRoutePath({ kind: "folder", folderId: "folder-ai", name: "AI" }, "a/b 1");
		expect(folderPath).toBe("/folders/folder-ai/articles/a%2Fb%201");
		expect(parseRoutePath(folderPath)).toEqual({
			selection: { kind: "folder", folderId: "folder-ai", name: "" },
			articleId: "a/b 1",
		});

		const feedPath = buildRoutePath({ kind: "feed", feedId: "feed-01", name: "Blog" }, null);
		expect(feedPath).toBe("/feeds/feed-01");
		expect(parseRoutePath(feedPath)).toEqual({
			selection: { kind: "feed", feedId: "feed-01", name: "" },
			articleId: null,
		});

		expect(parseRoutePath("/feeds/feed-01/articles/art-99/?foo=bar")).toEqual({
			selection: { kind: "feed", feedId: "feed-01", name: "" },
			articleId: "art-99",
		});
	});

	it("falls back to default unread view for unrecognized paths and validates history state", () => {
		expect(parseRoutePath("/not-a-valid/route/here")).toEqual({
			selection: { kind: "view", view: "unread" },
			articleId: null,
		});
		expect(
			isSameSelection(
				{ kind: "feed", feedId: "f1", name: "Old Name" },
				{ kind: "feed", feedId: "f1", name: "" },
			),
		).toBe(true);
		expect(isAppHistoryState({ __cfRss: true, layer: "article", inApp: true })).toBe(true);
		expect(isAppHistoryState({ layer: "article" })).toBe(false);
		expect(isAppHistoryState(null)).toBe(false);
	});
});
