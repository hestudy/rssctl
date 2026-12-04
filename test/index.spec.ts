import { env } from "cloudflare:test";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import {
	type DomDocumentLike,
	hydrateTranslatedInline,
	indexTranslatableBlocks,
	needsBlockTranslation,
	normalizeArticleDocument,
} from "../src/shared/article-dom";
import {
	buildRefreshFeedBatches,
	computeRetainedArticleIndex,
	resolveVisibleArticles,
} from "../src/react-app/lib/article-list";
import {
	buildRoutePath,
	isAppHistoryState,
	isSameSelection,
	parseRoutePath,
} from "../src/react-app/lib/navigation";
import type { ArticleSummary, Feed, FilterRule, Folder } from "../src/shared/types";
import app from "../src/worker/app";
import { isFastNewsFolderName, mergeFeedsWithUnreadCounts } from "../src/worker/routes/feeds";
import { buildSummarySystemPrompt } from "../src/worker/services/ai";
import { isSafeHttpUrl, signUrl, verifyUrlSignature } from "../src/worker/services/crypto";
import { evaluateFilterRules, splitKeywords, validateRulePattern } from "../src/worker/services/filter-rules";
import { isBlockedOrErrorPage } from "../src/worker/services/fulltext";
import { computeFeedHealthMetrics } from "../src/worker/services/maintenance";
import {
	clampFetchIntervalMin,
	computeErrorBackoffMin,
	computeNextFetchIntervalMin,
	findMatchingFeedItem,
	generateOpml,
	parseFeedText,
	parseOpml,
} from "../src/worker/services/rss-fetcher";
import {
	countEffectiveWords,
	createExcerpt,
	extractTranslatableParagraphs,
	needsTitleTranslation,
	sanitizeHtml,
} from "../src/worker/services/sanitizer";
import { parseBoundedInt, parseNonNegativeInt } from "../src/worker/services/settings";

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
		expect(parseRoutePath("/")).toEqual({ selection: { kind: "view", view: "high-score" }, articleId: null });
		expect(parseRoutePath("/high-score")).toEqual({ selection: { kind: "view", view: "high-score" }, articleId: null });
		expect(parseRoutePath("/articles/art-123")).toEqual({
			selection: { kind: "view", view: "high-score" },
			articleId: "art-123",
		});
		expect(parseRoutePath("/high-score/articles/art-123")).toEqual({
			selection: { kind: "view", view: "high-score" },
			articleId: "art-123",
		});
		expect(parseRoutePath("/unread")).toEqual({ selection: { kind: "view", view: "unread" }, articleId: null });
		expect(parseRoutePath("/unread/articles/art-123")).toEqual({
			selection: { kind: "view", view: "unread" },
			articleId: "art-123",
		});
		expect(parseRoutePath("/starred/articles/art-456")).toEqual({
			selection: { kind: "view", view: "starred" },
			articleId: "art-456",
		});
		expect(parseRoutePath("/digest")).toEqual({ selection: { kind: "view", view: "digest" }, articleId: null });
		expect(parseRoutePath("/health")).toEqual({ selection: { kind: "view", view: "health" }, articleId: null });

		expect(buildRoutePath({ kind: "view", view: "high-score" }, null)).toBe("/");
		expect(buildRoutePath({ kind: "view", view: "high-score" }, "art-123")).toBe("/articles/art-123");
		expect(buildRoutePath({ kind: "view", view: "unread" }, null)).toBe("/unread");
		expect(buildRoutePath({ kind: "view", view: "unread" }, "art-123")).toBe("/unread/articles/art-123");
		expect(buildRoutePath({ kind: "view", view: "digest" }, "ignored")).toBe("/digest");
		expect(buildRoutePath({ kind: "view", view: "health" }, "ignored")).toBe("/health");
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

	it("falls back to default high-score view for unrecognized paths and validates history state", () => {
		expect(parseRoutePath("/not-a-valid/route/here")).toEqual({
			selection: { kind: "view", view: "high-score" },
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

describe("Reader DOM normalization & in-place translation block engine", () => {
	it("strips polluting Tailwind classes, unwraps newsletter layout tables, and preserves real data tables", async () => {
		const messyHtml = `
			<h1 class="text-xs hidden fixed">Duplicate Article Title</h1>
			<table role="presentation" width="600" bgcolor="#fff">
				<tr><td><p class="p-10 bg-black">Newsletter paragraph one.</p></td></tr>
				<tr><td><table><tr><td>Nested newsletter paragraph two.</td></tr></table></td></tr>
			</table>
			<table>
				<thead><tr><th>Name</th><th>Latency</th></tr></thead>
				<tbody><tr><td>Workers</td><td>10ms</td></tr></tbody>
			</table>
		`;
		const clean = await sanitizeHtml(messyHtml, {
			baseUrl: "https://news.example.com/",
			articleTitle: "Duplicate Article Title",
		});

		expect(clean).not.toContain("Duplicate Article Title");
		expect(clean).not.toContain("bg-black");
		expect(clean).not.toContain("hidden");
		expect(clean).not.toContain("bgcolor");
		expect(clean).toContain("Newsletter paragraph one.");
		expect(clean).toContain("Nested newsletter paragraph two.");
		// Layout tables unwrapped, real data table preserved inside scroll wrapper
		expect(clean).toContain('class="article-table-wrap"');
		expect((clean.match(/<table/g) || []).length).toBe(1);
	});

	it("rescues lazy-loaded images, marks inline emojis, collapses code tables, and converts iframes to cards", async () => {
		const raw = `
			<p>Hello <img src="https://cdn.example.com/twemoji/1f680.png" width="18" height="18" alt="🚀" /> world</p>
			<img src="data:image/svg+xml,<svg/>" data-src="/real-photo.jpg" />
			<noscript><img src="/fallback-photo.jpg" /></noscript>
			<table><tr><td><pre>1\n2</pre></td><td><pre><code class="language-ts">const x = 1;\nconst y = 2;</code></pre></td></tr></table>
			<iframe src="https://www.youtube.com/watch?v=dQw4w9WgXcQ"></iframe>
			<h2>Heading <a href="#sec"><svg width="16" height="16"><path d="M0 0"/></svg></a></h2>
		`;
		const clean = await sanitizeHtml(raw, {
			baseUrl: "https://blog.example.com/p/1",
		});

		expect(clean).toContain('data-inline="true"');
		expect(clean).toContain('src="https://blog.example.com/real-photo.jpg"');
		expect(clean).toContain('src="https://blog.example.com/fallback-photo.jpg"');
		expect(clean).toContain('class="language-ts"');
		expect(clean).not.toContain("<table");
		expect(clean).toContain('class="article-embed-card"');
		expect(clean).toContain("YouTube");
		expect(clean).not.toContain("<svg");
	});

	it("indexes leaf translatable blocks deterministically while skipping code and preserving nested lists & inline markup", () => {
		const html = `
			<h2>Overview</h2>
			<p>Use <a href="https://developers.cloudflare.com/workers/">Cloudflare Workers</a> with <code>wrangler dev</code> for <strong>fast</strong> edge apps.</p>
			<pre><code>export default { fetch() { return new Response("ok"); } };</code></pre>
			<ul>
				<li>Parent bullet point
					<ul><li>Nested child item</li></ul>
				</li>
			</ul>
			<p>这一段本来就是中文，不需要再次翻译。</p>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		const doc = document as unknown as DomDocumentLike;
		normalizeArticleDocument(doc);
		const blocks = indexTranslatableBlocks(doc);

		// Should index: h2, p, parent li head, nested li, Chinese p — and SKIP <pre><code>
		expect(blocks.map((b) => b.id)).toEqual(["b0", "b1", "b2", "b3", "b4"]);
		expect(blocks[0].tag).toBe("h2");
		expect(blocks[0].plainText).toBe("Overview");

		expect(blocks[1].hasInlineMarkup).toBe(true);
		expect(blocks[1].taggedText).toContain("<a0>Cloudflare Workers</a0>");
		expect(blocks[1].taggedText).toContain("<c0/>");
		expect(blocks[1].taggedText).toContain("<b>fast</b>");

		expect(blocks[2].plainText).toBe("Parent bullet point");
		expect(blocks[3].plainText).toBe("Nested child item");

		// Language filter keeps short English heading & skips Chinese paragraph
		expect(needsBlockTranslation(blocks[0].plainText, "zh-CN")).toBe(true);
		expect(needsBlockTranslation(blocks[4].plainText, "zh-CN")).toBe(false);

		// Safe inline hydration restores links, protected code, bold, and strips XSS or stray tags
		const hydrated = hydrateTranslatedInline(
			'使用 <a0>Cloudflare Workers</a0> 与 <c0/> 构建 <b>快速</b> 边缘应用 <script>alert(1)</script> <a9>stray</a9>',
			blocks[1].inlineMap,
		);
		expect(hydrated).toContain('<a href="https://developers.cloudflare.com/workers/" target="_blank"');
		expect(hydrated).toContain("<code>wrangler dev</code>");
		expect(hydrated).toContain("<strong>快速</strong>");
		expect(hydrated).not.toContain("<script>");
		expect(hydrated).not.toContain("<a9>");
	});
});

describe("Fulltext blocked/error page guard", () => {
	it("rejects NodeSeek IPv6 block notice and Cloudflare challenge pages", () => {
		const nodeseekNotice =
			"NodeSeek提醒 The forum has closed IPv6 access, please refresh the local DNS cache. If you are using the hosts file to specify resolution records, please remove the hosts record. 论坛已关闭IPv6访问，请刷新本地DNS缓存。";
		expect(isBlockedOrErrorPage(nodeseekNotice, "NodeSeek提醒")).toBe(true);
		expect(isBlockedOrErrorPage("Checking your browser before accessing example.com", "Just a moment...")).toBe(true);
		expect(isBlockedOrErrorPage("Access Denied. You don't have permission to access this page.", "403 Forbidden")).toBe(
			true,
		);
	});

	it("allows normal article content mentioning IPv6 or Cloudflare", () => {
		const normalArticle =
			"Cloudflare Workers lets you run JavaScript at the edge with native D1, R2, and Workflows bindings. In this post we explain how IPv6 dual-stack networking behaves in modern cloud environments and how to benchmark latency globally across regions.".repeat(
				4,
			);
		expect(isBlockedOrErrorPage(normalArticle, "Networking on Cloudflare Workers")).toBe(false);
	});
});

describe("Unread article retention during reading", () => {
	const makeArticle = (id: string, is_read = false): ArticleSummary => ({
		id,
		feed_id: "feed-1",
		feed_title: "NodeSeek",
		feed_type: "rss",
		feed_icon_url: null,
		guid: id,
		url: `https://example.com/${id}`,
		title: `Article ${id}`,
		title_zh: null,
		author: null,
		published_at: 1700000000,
		fetched_at: 1700000000,
		excerpt: "excerpt",
		fulltext_status: "rss",
		ai_tldr: null,
		ai_points: [],
		ai_tags: [],
		ai_score: null,
		ai_status: "skipped",
		ai_error: null,
		is_read,
		is_starred: false,
		is_muted: false,
		is_boosted: false,
		is_disliked: false,
		matched_rule_id: null,
		opened_at: null,
		read_at: is_read ? 1700000010 : null,
		has_translation: false,
	});

	it("keeps active article visible after marking read and removes it when switching to the next article", () => {
		const a = makeArticle("a", true);
		const b = makeArticle("b", false);
		const c = makeArticle("c", false);

		// Active article A stays visible even though it is now marked read
		const whileReadingA = resolveVisibleArticles({
			rawArticles: [a, b, c],
			isUnreadFiltered: true,
			selectedArticleId: "a",
			retainedArticle: { scopeKey: "unread", index: 0, article: a },
			scopeKey: "unread",
		});
		expect(whileReadingA.map((x) => x.id)).toEqual(["a", "b", "c"]);

		// Background refetch returns only unread [b, c]; active A is still re-inserted at index 0
		const afterRefetchWhileReadingA = resolveVisibleArticles({
			rawArticles: [b, c],
			isUnreadFiltered: true,
			selectedArticleId: "a",
			retainedArticle: { scopeKey: "unread", index: 0, article: a },
			scopeKey: "unread",
		});
		expect(afterRefetchWhileReadingA.map((x) => x.id)).toEqual(["a", "b", "c"]);

		// Switching to B evicts read A and anchors B at index 0
		const nextIndexForB = computeRetainedArticleIndex(whileReadingA, "b", true);
		expect(nextIndexForB).toBe(0);
		const whileReadingB = resolveVisibleArticles({
			rawArticles: [a, { ...b, is_read: true }, c],
			isUnreadFiltered: true,
			selectedArticleId: "b",
			retainedArticle: { scopeKey: "unread", index: nextIndexForB, article: { ...b, is_read: true } },
			scopeKey: "unread",
		});
		expect(whileReadingB.map((x) => x.id)).toEqual(["b", "c"]);
	});
});

describe("Single-article RSS item matching", () => {
	it("matches by guid first and falls back to URL", () => {
		const items = [
			{ guid: "g-1", title: "One", url: "https://example.com/1", author: null, publishedAt: 1, contentHtml: "<p>1</p>" },
			{ guid: "g-2", title: "Two", url: "https://example.com/2", author: null, publishedAt: 2, contentHtml: "<p>2</p>" },
		];
		expect(findMatchingFeedItem(items, "g-2", "https://example.com/1")?.title).toBe("Two");
		expect(findMatchingFeedItem(items, "changed-guid", "https://example.com/1")?.title).toBe("One");
		expect(findMatchingFeedItem(items, "missing", "https://example.com/999")).toBeNull();
	});
});

describe("Adaptive polling backoff & batched manual refresh", () => {
	it("clamps fetch intervals cleanly between 5m and 1440m", () => {
		expect(clampFetchIntervalMin(1)).toBe(5);
		expect(clampFetchIntervalMin(10)).toBe(10);
		expect(clampFetchIntervalMin(5000)).toBe(1440);
		expect(clampFetchIntervalMin(undefined, 30)).toBe(30);
	});

	it("grows quiet standard feed intervals progressively up to 6h and resets immediately on new items", () => {
		const base = 30;
		let lastFetchedAt = 1_700_000_000;
		let nextFetchAt = lastFetchedAt + base * 60;
		const progression: number[] = [];

		for (let i = 0; i < 8; i++) {
			const now = nextFetchAt;
			const nextMin = computeNextFetchIntervalMin({
				baseIntervalMin: base,
				lastFetchedAt,
				nextFetchAt,
				errorCount: 0,
				nowSec: now,
				hasChanges: false,
			});
			progression.push(nextMin);
			lastFetchedAt = now;
			nextFetchAt = now + nextMin * 60;
		}

		expect(progression).toEqual([45, 68, 102, 153, 230, 345, 360, 360]);

		// As soon as new articles appear, reset back to base interval immediately
		const afterUpdate = computeNextFetchIntervalMin({
			baseIntervalMin: base,
			lastFetchedAt,
			nextFetchAt,
			errorCount: 0,
			nowSec: nextFetchAt,
			hasChanges: true,
		});
		expect(afterUpdate).toBe(30);
	});

	it("caps fast-news adaptive backoff at 60m and does not penalize early manual refreshes", () => {
		let lastFetchedAt = 1_700_000_000;
		let nextFetchAt = lastFetchedAt + 10 * 60;
		const steps: number[] = [];

		for (let i = 0; i < 6; i++) {
			const now = nextFetchAt;
			const nextMin = computeNextFetchIntervalMin({
				baseIntervalMin: 10,
				lastFetchedAt,
				nextFetchAt,
				errorCount: 0,
				nowSec: now,
				hasChanges: false,
			});
			steps.push(nextMin);
			lastFetchedAt = now;
			nextFetchAt = now + nextMin * 60;
		}
		expect(steps).toEqual([15, 23, 35, 53, 60, 60]);

		// Early manual refresh before nextFetchAt preserves previous interval (23m) instead of multiplying
		const earlyManual = computeNextFetchIntervalMin({
			baseIntervalMin: 10,
			lastFetchedAt: 1_700_000_000,
			nextFetchAt: 1_700_000_000 + 23 * 60,
			errorCount: 0,
			nowSec: 1_700_000_000 + 5 * 60,
			hasChanges: false,
			isManual: true,
		});
		expect(earlyManual).toBe(23);

		// Recovery after previous errors ignores old error backoff and restarts from base
		const afterErrorRecovery = computeNextFetchIntervalMin({
			baseIntervalMin: 10,
			lastFetchedAt: 1_700_000_000,
			nextFetchAt: 1_700_000_000 + 240 * 60,
			errorCount: 4,
			nowSec: 1_700_000_000 + 240 * 60,
			hasChanges: false,
		});
		expect(afterErrorRecovery).toBe(15);
	});

	it("computes exponential error backoff capped at 24h", () => {
		expect(computeErrorBackoffMin(1, 10)).toBe(15);
		expect(computeErrorBackoffMin(2, 10)).toBe(30);
		expect(computeErrorBackoffMin(1, 30)).toBe(30);
		expect(computeErrorBackoffMin(3, 30)).toBe(120);
		expect(computeErrorBackoffMin(10, 30)).toBe(1440);
	});

	it("builds oldest-first active RSS refresh batches excluding paused and newsletter feeds", () => {
		const makeFeed = (id: string, overrides: Partial<Feed> = {}): Feed => ({
			id,
			folder_id: null,
			type: "rss",
			title: id,
			feed_url: `https://example.com/${id}.xml`,
			site_url: null,
			description: null,
			icon_url: null,
			etag: null,
			last_modified: null,
			fetch_interval_min: 30,
			next_fetch_at: 0,
			last_fetched_at: 100,
			error_count: 0,
			last_error: null,
			is_paused: 0,
			tier: "normal",
			fulltext_mode: "auto",
			ai_summary_enabled: 1,
			auto_translate: 0,
			created_at: 1,
			updated_at: 1,
			...overrides,
		});

		const feeds = [
			makeFeed("recent", { last_fetched_at: 300 }),
			makeFeed("paused", { is_paused: 1, last_fetched_at: 10 }),
			makeFeed("newsletter", { type: "newsletter", last_fetched_at: 5 }),
			makeFeed("never", { last_fetched_at: null }),
			makeFeed("old", { last_fetched_at: 100 }),
			makeFeed("mid", { last_fetched_at: 200 }),
		];

		expect(buildRefreshFeedBatches(feeds, 2)).toEqual([
			["never", "old"],
			["mid", "recent"],
		]);
	});
});

describe("Noise reduction: filter rules, personalized AI prompt, and feed health", () => {
	const makeRule = (overrides: Partial<FilterRule>): FilterRule => ({
		id: "r-1",
		name: "Rule",
		action: "mute",
		scope: "global",
		target_id: null,
		field: "title",
		match_type: "keyword",
		pattern: "促销|抽奖",
		is_enabled: 1,
		match_count: 0,
		created_at: 1,
		updated_at: 1,
		...overrides,
	});

	it("validates keyword and regex patterns safely", () => {
		expect(splitKeywords("促销|抽奖，招聘\n早报")).toEqual(["促销", "抽奖", "招聘", "早报"]);
		expect(validateRulePattern("keyword", "促销|抽奖")).toEqual({ ok: true, pattern: "促销|抽奖" });
		expect(validateRulePattern("keyword", "   ").ok).toBe(false);
		expect(validateRulePattern("regex", "^(早报|晚报)").ok).toBe(true);
		expect(validateRulePattern("regex", "[unclosed").ok).toBe(false);
	});

	it("evaluates scoped rules and prioritizes boost over mute", () => {
		const rules: FilterRule[] = [
			makeRule({ id: "r-mute-global", action: "mute", scope: "global", pattern: "早报|促销" }),
			makeRule({ id: "r-boost-topic", action: "boost", scope: "global", pattern: "Cloudflare|Workers" }),
			makeRule({ id: "r-mute-folder", action: "mute", scope: "folder", target_id: "folder-news", pattern: "娱乐" }),
			makeRule({
				id: "r-mute-feed",
				action: "mute",
				scope: "feed",
				target_id: "feed-2",
				field: "author",
				match_type: "regex",
				pattern: "^sponsored",
			}),
			makeRule({ id: "r-disabled", action: "mute", is_enabled: 0, pattern: "disabled" }),
		];

		// Normal global mute hit
		const res1 = evaluateFilterRules(
			rules,
			{ title: "今日早报：市场动态", contentText: "" },
			{ feedId: "feed-1", folderId: "folder-tech" },
		);
		expect(res1.action).toBe("mute");
		expect(res1.rule?.id).toBe("r-mute-global");

		// Boost overrides mute when both match
		const res2 = evaluateFilterRules(
			rules,
			{ title: "早报：Cloudflare 发布新能力", contentText: "" },
			{ feedId: "feed-1", folderId: "folder-tech" },
		);
		expect(res2.action).toBe("boost");
		expect(res2.rule?.id).toBe("r-boost-topic");

		// Folder-scoped rule only matches its target folder
		expect(
			evaluateFilterRules(
				rules,
				{ title: "娱乐圈热点", contentText: "" },
				{ feedId: "feed-1", folderId: "folder-tech" },
			).action,
		).toBeNull();
		expect(
			evaluateFilterRules(
				rules,
				{ title: "娱乐圈热点", contentText: "" },
				{ feedId: "feed-1", folderId: "folder-news" },
			).action,
		).toBe("mute");

		// Feed-scoped regex on author field
		expect(
			evaluateFilterRules(
				rules,
				{ title: "Normal post", contentText: "", author: "Sponsored Partner" },
				{ feedId: "feed-2", folderId: null },
			).action,
		).toBe("mute");
	});

	it("injects personal interest profile into AI summary prompt only when configured", () => {
		const plainPrompt = buildSummarySystemPrompt("zh-CN", "", "");
		expect(plainPrompt).not.toContain("Personal Reader Profile");

		const personalPrompt = buildSummarySystemPrompt("zh-CN", "AI Agent、前端架构", "促销广告、明星八卦");
		expect(personalPrompt).toContain("Personal Reader Profile");
		expect(personalPrompt).toContain("AI Agent、前端架构");
		expect(personalPrompt).toContain("促销广告、明星八卦");
	});

	it("computes feed health recommendations accurately and clamps bounded settings", () => {
		expect(parseBoundedInt("72", 72, 12, 720)).toBe(72);
		expect(parseBoundedInt("3", 72, 12, 720)).toBe(12);
		expect(parseBoundedInt("9999", 72, 12, 720)).toBe(720);

		const noisy = computeFeedHealthMetrics({
			tier: "normal",
			is_paused: 0,
			error_count: 0,
			article_count: 40,
			scored_count: 40,
			high_score_count: 4,
			avg_score: 2.3,
			opened_count: 1,
			starred_count: 0,
			disliked_count: 1,
			muted_count: 5,
		});
		expect(noisy.recommendation).toBe("suggest_filter");

		const deadNoise = computeFeedHealthMetrics({
			tier: "normal",
			is_paused: 0,
			error_count: 0,
			article_count: 25,
			scored_count: 25,
			high_score_count: 0,
			avg_score: 1.8,
			opened_count: 0,
			starred_count: 0,
			disliked_count: 3,
			muted_count: 2,
		});
		expect(deadNoise.recommendation).toBe("suggest_unsubscribe");

		const broken = computeFeedHealthMetrics({
			tier: "core",
			is_paused: 0,
			error_count: 6,
			article_count: 0,
			scored_count: 0,
			high_score_count: 0,
			avg_score: null,
			opened_count: 0,
			starred_count: 0,
			disliked_count: 0,
			muted_count: 0,
		});
		expect(broken.recommendation).toBe("suggest_unsubscribe");

		const great = computeFeedHealthMetrics({
			tier: "core",
			is_paused: 0,
			error_count: 0,
			article_count: 12,
			scored_count: 12,
			high_score_count: 9,
			avg_score: 4.3,
			opened_count: 8,
			starred_count: 3,
			disliked_count: 0,
			muted_count: 0,
		});
		expect(great.recommendation).toBe("healthy");
		expect(great.signal_score).toBeGreaterThanOrEqual(80);
	});
});

function makeFeed(overrides: Partial<Feed> & Pick<Feed, "id" | "title">): Feed {
	return {
		folder_id: null,
		type: "rss",
		feed_url: `https://example.com/${overrides.id}.xml`,
		site_url: "https://example.com",
		description: null,
		icon_url: null,
		etag: null,
		last_modified: null,
		fetch_interval_min: 30,
		next_fetch_at: 0,
		last_fetched_at: null,
		error_count: 0,
		last_error: null,
		is_paused: 0,
		tier: "normal",
		fulltext_mode: "auto",
		ai_summary_enabled: 1,
		auto_translate: 0,
		created_at: 1000,
		updated_at: 1000,
		...overrides,
	};
}

describe("Feed and folder unread aggregation", () => {
	it("merges unread counts by feed tier and computes inbox totals", () => {
		const feeds: Feed[] = [
			makeFeed({ id: "feed-core", title: "Core Feed", tier: "core" }),
			makeFeed({ id: "feed-normal", title: "Normal Feed", tier: "normal" }),
			makeFeed({ id: "feed-filter", title: "Filter Feed", tier: "filter" }),
			makeFeed({ id: "feed-news", title: "Newsletter", type: "newsletter", tier: "filter" }),
			makeFeed({ id: "feed-empty", title: "Empty Feed", tier: "normal" }),
		];

		const merged = mergeFeedsWithUnreadCounts(
			feeds,
			[
				{ feed_id: "feed-core", raw_unread: 5, high_score_unread: 2 },
				{ feed_id: "feed-normal", raw_unread: 4, high_score_unread: 1 },
				{ feed_id: "feed-filter", raw_unread: 10, high_score_unread: 3 },
				{ feed_id: "feed-news", raw_unread: 6, high_score_unread: 2 },
			],
			{ total: 40, starred: 7, latest_fetched_at: 1796347500 },
		);

		expect(merged.feeds.map((f) => [f.id, f.unread_count])).toEqual([
			["feed-core", 5],
			["feed-normal", 4],
			["feed-filter", 3],
			["feed-news", 2],
			["feed-empty", 0],
		]);
		expect(merged.counts).toEqual({
			total: 40,
			unread: 14,
			starred: 7,
			high_score_unread: 8,
			newsletter_unread: 6,
			latest_fetched_at: 1796347500,
		});
	});

	it("returns accurate counts and uses covering/index scans on D1 for /api/feeds and /api/folders", async () => {
		const schemaStatements = [
			`CREATE TABLE IF NOT EXISTS folders (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL UNIQUE,
				sort_order INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL DEFAULT (unixepoch())
			)`,
			`CREATE TABLE IF NOT EXISTS feeds (
				id TEXT PRIMARY KEY,
				folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
				type TEXT NOT NULL DEFAULT 'rss' CHECK (type IN ('rss', 'newsletter')),
				title TEXT NOT NULL,
				feed_url TEXT NOT NULL UNIQUE,
				site_url TEXT,
				description TEXT,
				icon_url TEXT,
				etag TEXT,
				last_modified TEXT,
				fetch_interval_min INTEGER NOT NULL DEFAULT 30,
				next_fetch_at INTEGER NOT NULL DEFAULT 0,
				last_fetched_at INTEGER,
				error_count INTEGER NOT NULL DEFAULT 0,
				last_error TEXT,
				is_paused INTEGER NOT NULL DEFAULT 0,
				fulltext_mode TEXT NOT NULL DEFAULT 'auto' CHECK (fulltext_mode IN ('auto', 'always', 'browser', 'off')),
				ai_summary_enabled INTEGER NOT NULL DEFAULT 1,
				auto_translate INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL DEFAULT (unixepoch()),
				updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
				tier TEXT NOT NULL DEFAULT 'normal' CHECK (tier IN ('core', 'normal', 'filter'))
			)`,
			`CREATE TABLE IF NOT EXISTS articles (
				id TEXT PRIMARY KEY,
				feed_id TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
				guid TEXT NOT NULL,
				url TEXT,
				title TEXT NOT NULL,
				title_zh TEXT,
				author TEXT,
				published_at INTEGER NOT NULL DEFAULT (unixepoch()),
				fetched_at INTEGER NOT NULL DEFAULT (unixepoch()),
				excerpt TEXT NOT NULL DEFAULT '',
				content_r2_key TEXT,
				translation_r2_key TEXT,
				raw_email_r2_key TEXT,
				fulltext_status TEXT NOT NULL DEFAULT 'rss',
				ai_tldr TEXT,
				ai_points_json TEXT,
				ai_tags_json TEXT,
				ai_score INTEGER,
				ai_status TEXT NOT NULL DEFAULT 'pending',
				ai_error TEXT,
				is_read INTEGER NOT NULL DEFAULT 0,
				is_starred INTEGER NOT NULL DEFAULT 0,
				read_at INTEGER,
				is_muted INTEGER NOT NULL DEFAULT 0,
				is_boosted INTEGER NOT NULL DEFAULT 0,
				is_disliked INTEGER NOT NULL DEFAULT 0,
				matched_rule_id TEXT,
				opened_at INTEGER,
				UNIQUE (feed_id, guid)
			)`,
			`CREATE INDEX IF NOT EXISTS idx_articles_noise ON articles (is_muted, is_disliked, is_read, published_at DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_articles_unread_feed_signal ON articles (is_read, is_muted, is_disliked, feed_id, is_boosted, ai_score)`,
			`CREATE INDEX IF NOT EXISTS idx_articles_starred_unmuted ON articles (is_starred, is_muted)`,
			`CREATE INDEX IF NOT EXISTS idx_articles_fetched_at ON articles (fetched_at DESC)`,
			`DELETE FROM articles`,
			`DELETE FROM feeds`,
			`DELETE FROM folders`,
		];
		await env.DB.batch(schemaStatements.map((sql) => env.DB.prepare(sql)));

		await env.DB.batch([
			env.DB.prepare("INSERT INTO folders (id, name, sort_order) VALUES ('fld-core', 'Core', 10)"),
			env.DB.prepare("INSERT INTO folders (id, name, sort_order) VALUES ('fld-noise', 'High Noise', 20)"),
			env.DB.prepare("INSERT INTO folders (id, name, sort_order) VALUES ('fld-empty', 'Empty', 30)"),
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('f-core', 'fld-core', 'rss', 'Core Blog', 'https://core.example.com/rss', 'core')",
			),
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('f-normal', 'fld-noise', 'rss', 'Normal Blog', 'https://normal.example.com/rss', 'normal')",
			),
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('f-filter', 'fld-noise', 'rss', 'Filter Blog', 'https://filter.example.com/rss', 'filter')",
			),
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('f-news', NULL, 'newsletter', 'Weekly News', 'mailto:weekly@example.com', 'normal')",
			),
			// Core: 1 unread (score 2), 1 read & starred
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read, is_starred) VALUES ('a1', 'f-core', 'g1', 'Core Unread', 100, 1000, 2, 0, 0)",
			),
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read, is_starred) VALUES ('a2', 'f-core', 'g2', 'Core Starred', 101, 1010, 5, 1, 1)",
			),
			// Normal: 1 unread normal, 1 muted (excluded from total & unread), 1 disliked (included in total, excluded from unread)
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read) VALUES ('a3', 'f-normal', 'g3', 'Normal Unread', 102, 1020, 3, 0)",
			),
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read, is_muted, is_starred) VALUES ('a4', 'f-normal', 'g4', 'Muted Star', 103, 1030, 5, 0, 1, 1)",
			),
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read, is_disliked) VALUES ('a5', 'f-normal', 'g5', 'Disliked', 104, 1040, 1, 0, 1)",
			),
			// Filter: 1 low-score unread (hidden), 1 high-score unread (visible), 1 boosted low-score unread (visible)
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read) VALUES ('a6', 'f-filter', 'g6', 'Filter Low', 105, 1050, 2, 0)",
			),
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read) VALUES ('a7', 'f-filter', 'g7', 'Filter High', 106, 1060, 4, 0)",
			),
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read, is_boosted) VALUES ('a8', 'f-filter', 'g8', 'Filter Boosted', 107, 1070, 2, 0, 1)",
			),
			// Newsletter: 2 unread (1 high score)
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read) VALUES ('a9', 'f-news', 'g9', 'News 1', 108, 1080, 4, 0)",
			),
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read) VALUES ('a10', 'f-news', 'g10', 'News 2', 109, 1090, 2, 0)",
			),
		]);

		const feedsRes = await app.request("/api/feeds", {}, env);
		expect(feedsRes.status).toBe(200);
		const feedsPayload = (await feedsRes.json()) as {
			feeds: Feed[];
			counts: {
				total: number;
				unread: number;
				starred: number;
				high_score_unread: number;
				newsletter_unread: number;
				latest_fetched_at: number;
			};
		};

		const unreadByFeed = Object.fromEntries(feedsPayload.feeds.map((f) => [f.id, f.unread_count]));
		expect(unreadByFeed).toEqual({
			"f-core": 1,
			"f-normal": 1,
			"f-filter": 2,
			"f-news": 2,
		});
		expect(feedsPayload.counts).toEqual({
			total: 9,
			unread: 6,
			starred: 1,
			high_score_unread: 3,
			newsletter_unread: 2,
			latest_fetched_at: 1090,
		});

		const foldersRes = await app.request("/api/folders", {}, env);
		expect(foldersRes.status).toBe(200);
		const foldersPayload = (await foldersRes.json()) as { folders: Folder[] };
		const unreadByFolder = Object.fromEntries(foldersPayload.folders.map((fo) => [fo.id, fo.unread_count]));
		expect(unreadByFolder).toEqual({
			"fld-core": 1,
			"fld-noise": 3,
			"fld-empty": 0,
		});

		const [eqpUnread, eqpFolders, eqpLatest, eqpStarred] = await env.DB.batch([
			env.DB.prepare(
				`EXPLAIN QUERY PLAN
				 SELECT feed_id, COUNT(*) AS raw_unread, SUM(CASE WHEN is_boosted = 1 OR ai_score >= 4 THEN 1 ELSE 0 END) AS high_score_unread
				 FROM articles
				 WHERE is_read = 0 AND is_muted = 0 AND is_disliked = 0
				 GROUP BY feed_id`,
			),
			env.DB.prepare(
				`EXPLAIN QUERY PLAN
				 SELECT fo.*, COALESCE(agg.unread_count, 0) AS unread_count
				 FROM folders fo
				 LEFT JOIN (
					SELECT
						f.folder_id,
						SUM(CASE WHEN f.tier != 'filter' THEN u.raw_unread ELSE u.high_score_unread END) AS unread_count
					FROM feeds f
					JOIN (
						SELECT
							feed_id,
							COUNT(*) AS raw_unread,
							SUM(CASE WHEN is_boosted = 1 OR ai_score >= 4 THEN 1 ELSE 0 END) AS high_score_unread
						FROM articles
						WHERE is_read = 0 AND is_muted = 0 AND is_disliked = 0
						GROUP BY feed_id
					) u ON u.feed_id = f.id
					WHERE f.folder_id IS NOT NULL
					GROUP BY f.folder_id
				 ) agg ON agg.folder_id = fo.id
				 ORDER BY fo.sort_order ASC, fo.name ASC`,
			),
			env.DB.prepare("EXPLAIN QUERY PLAN SELECT COALESCE(MAX(fetched_at), 0) AS latest FROM articles"),
			env.DB.prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) AS cnt FROM articles WHERE is_starred = 1 AND is_muted = 0"),
		]);

		const planText = (res: { results?: unknown[] }) =>
			((res.results ?? []) as Array<{ detail?: string }>).map((r) => r.detail ?? "").join("\n");

		expect(planText(eqpUnread)).toContain("COVERING INDEX idx_articles_unread_feed_signal");
		expect(planText(eqpUnread)).not.toContain("TEMP B-TREE");
		expect(planText(eqpFolders)).toContain("COVERING INDEX idx_articles_unread_feed_signal");
		expect(planText(eqpLatest)).toContain("idx_articles_fetched_at");
		expect(planText(eqpStarred)).toContain("COVERING INDEX idx_articles_starred_unmuted");
	});

	it("filters unread articles consistently across high-score, newsletters, and starred views", async () => {
		await env.DB.batch([
			env.DB.prepare("DELETE FROM articles"),
			env.DB.prepare("DELETE FROM feeds"),
			env.DB.prepare("DELETE FROM folders"),
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('f-normal', NULL, 'rss', 'Normal RSS', 'https://normal.example.com/rss', 'normal')",
			),
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('f-filter', NULL, 'rss', 'Filter RSS', 'https://filter.example.com/rss', 'filter')",
			),
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('f-news-filter', NULL, 'newsletter', 'Filtered Newsletter', 'mailto:news@example.com', 'filter')",
			),
			// High-score unread vs read
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read, is_boosted) VALUES ('hs-unread', 'f-normal', 'hs-1', 'High Unread', 200, 200, 4, 0, 0)",
			),
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read, is_boosted) VALUES ('hs-boosted', 'f-filter', 'hs-2', 'Boosted Unread', 201, 201, 2, 0, 1)",
			),
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read, is_boosted) VALUES ('hs-read', 'f-normal', 'hs-3', 'High Read', 202, 202, 5, 1, 0)",
			),
			// Newsletter from a 'filter'-tier feed (low score, unread)
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read) VALUES ('nl-unread', 'f-news-filter', 'nl-1', 'Filter Newsletter Unread', 203, 203, 2, 0)",
			),
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read) VALUES ('nl-read', 'f-news-filter', 'nl-2', 'Filter Newsletter Read', 204, 204, 5, 1)",
			),
			// Starred unread from a 'filter'-tier feed (low score) vs starred read
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read, is_starred) VALUES ('st-unread', 'f-filter', 'st-1', 'Starred Filter Unread', 205, 205, 1, 0, 1)",
			),
			env.DB.prepare(
				"INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, is_read, is_starred) VALUES ('st-read', 'f-normal', 'st-2', 'Starred Normal Read', 206, 206, 5, 1, 1)",
			),
		]);

		const fetchIds = async (query: string) => {
			const res = await app.request(`/api/articles?${query}`, {}, env);
			expect(res.status).toBe(200);
			const payload = (await res.json()) as { articles: Array<{ id: string }> };
			return payload.articles.map((a) => a.id);
		};

		expect(await fetchIds("view=high-score&unreadOnly=true")).toEqual(["hs-boosted", "hs-unread"]);
		expect(await fetchIds("view=newsletters&unreadOnly=true")).toEqual(["nl-unread"]);
		expect(await fetchIds("view=starred&unreadOnly=true")).toEqual(["st-unread"]);
	});
});
