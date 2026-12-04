import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import migration0006 from "../migrations/0006_reader_display_metadata.sql?raw";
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
import { renderInline } from "../src/react-app/lib/markdown";
import {
	buildRoutePath,
	isAppHistoryState,
	isSameSelection,
	parseRoutePath,
} from "../src/react-app/lib/navigation";
import type {
	ArticleDetail,
	ArticleSummary,
	DigestDetail,
	DigestRecord,
	Feed,
	FeedHealthResponse,
	FilterRule,
	Folder,
} from "../src/shared/types";
import app from "../src/worker/app";
import { isFastNewsFolderName, mergeFeedsWithUnreadCounts } from "../src/worker/routes/feeds";
import {
	buildDigestFallbackContent,
	buildSummarySystemPrompt,
	computeCalibratedScore,
	curateDigestCandidates,
	detectRecentDuplicateCoverage,
	extractJsonObject,
	generateDailyDigest,
	parseAiMeta,
	parseDigestContent,
	parseDigestMeta,
	renderDigestMarkdownFromContent,
	resolveDigestWindow,
} from "../src/worker/services/ai";
import { isSafeHttpUrl, signUrl, verifyUrlSignature } from "../src/worker/services/crypto";
import { evaluateFilterRules, splitKeywords, validateRulePattern } from "../src/worker/services/filter-rules";
import { isBlockedOrErrorPage } from "../src/worker/services/fulltext";
import { buildScoreDistribution, computeFeedHealthMetrics } from "../src/worker/services/maintenance";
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
	decodeHtmlEntities,
	extractTranslatableParagraphs,
	htmlToLlmContext,
	needsTitleTranslation,
	sanitizeHtml,
} from "../src/worker/services/sanitizer";
import {
	getDateKeyInTimeZone,
	normalizeDigestTimezone,
	normalizeSummaryFocus,
	normalizeSummaryStyle,
	parseBoundedInt,
	parseNonNegativeInt,
} from "../src/worker/services/settings";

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

	it("preserves nested real data tables inside outer layout tables and unwraps single-row/nav tables without <th>", () => {
		const html = `
			<table role="presentation">
				<tr>
					<td>
						<p>Newsletter intro</p>
						<table>
							<thead><tr><th>Runtime</th><th>Cold Start</th></tr></thead>
							<tbody>
								<tr><td>Workers</td><td>0ms</td></tr>
								<tr><td>Lambda</td><td>120ms</td></tr>
							</tbody>
						</table>
					</td>
				</tr>
			</table>
			<table>
				<tr><td>Brand Logo</td><td>View in browser</td></tr>
			</table>
			<table>
				<tr><td><a href="https://x.com/test"><img src="https://cdn.example.com/x.png" width="24" height="24" /></a></td><td><a href="https://github.com/test"><img src="https://cdn.example.com/gh.png" width="24" height="24" /></a></td></tr>
				<tr><td><a href="https://example.com/about">About</a></td><td><a href="https://example.com/unsubscribe">Unsubscribe</a></td></tr>
			</table>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike);

		// Only the real nested data table survives, completely intact inside .article-table-wrap
		const tables = Array.from(document.querySelectorAll("table"));
		expect(tables).toHaveLength(1);
		expect(tables[0].parentElement?.className).toBe("article-table-wrap");
		const rows = Array.from(tables[0].querySelectorAll("tr"));
		expect(rows).toHaveLength(3);
		expect(tables[0].textContent).toContain("Workers");
		expect(tables[0].textContent).toContain("120ms");
		expect(document.body.textContent).toContain("Newsletter intro");
		expect(document.body.textContent).toContain("View in browser");
	});

	it("removes hidden non-image preheaders before stripping style and strips zero-width / empty figcaption containers", () => {
		const html = `
			<div style="display:none;max-height:0;overflow:hidden">Hidden preheader text</div>
			<span style="visibility: hidden">Invisible tracker copy</span>
			<div style="mso-hide: all">Outlook only block</div>
			<p style="font-size: 0px">Zero font preheader</p>
			<div hidden>Native hidden block</div>
			<div style="max-height: 0; overflow: hidden">Collapsed zero-height preheader</div>
			<div style="display: none"><img src="https://cdn.example.com/real-photo.jpg" /></div>
			<p>\u200c\u200d\ufeff\u034f\u00ad</p>
			<figure><img src="https://cdn.example.com/pic.jpg" /><figcaption>   \u200c  </figcaption></figure>
			<p>Visible body paragraph.</p>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike);

		const out = document.body.innerHTML;
		expect(out).not.toContain("Hidden preheader text");
		expect(out).not.toContain("Invisible tracker copy");
		expect(out).not.toContain("Outlook only block");
		expect(out).not.toContain("Zero font preheader");
		expect(out).not.toContain("Native hidden block");
		expect(out).not.toContain("Collapsed zero-height preheader");
		// Container holding a real image is NOT removed
		expect(out).toContain("https://cdn.example.com/real-photo.jpg");
		// Empty figcaption & zero-width-only paragraph are removed
		expect(document.querySelectorAll("figcaption")).toHaveLength(0);
		expect(document.querySelectorAll("p")).toHaveLength(1);
		expect(document.querySelector("p")?.textContent).toBe("Visible body paragraph.");
	});

	it("strips duplicate leading h1/h2 nested inside Readability or article/header wrappers", () => {
		const readabilityHtml = `
			<div id="readability-page-1" class="page">
				<div>
					<h1>Deep Dive into Cloudflare Workers</h1>
					<p>First paragraph of the post.</p>
				</div>
			</div>
		`;
		const { document: doc1 } = parseHTML(`<!DOCTYPE html><html><body>${readabilityHtml}</body></html>`);
		normalizeArticleDocument(doc1 as unknown as DomDocumentLike, {
			articleTitle: "Deep Dive into Cloudflare Workers",
		});
		expect(doc1.querySelectorAll("h1")).toHaveLength(0);
		expect(doc1.body.textContent).toContain("First paragraph of the post.");

		const articleHeaderHtml = `
			<article><header><h2>Deep Dive into Cloudflare Workers</h2></header><p>Body text.</p></article>
		`;
		const { document: doc2 } = parseHTML(`<!DOCTYPE html><html><body>${articleHeaderHtml}</body></html>`);
		normalizeArticleDocument(doc2 as unknown as DomDocumentLike, {
			articleTitle: "Deep Dive into Cloudflare Workers",
		});
		expect(doc2.querySelectorAll("h2")).toHaveLength(0);
		expect(doc2.querySelectorAll("header")).toHaveLength(0);
	});

	it("hoists code languages (including c#/vb.net), preserves blank lines in <pre>, and collapses multi-row code tables", () => {
		const html = `
			<div class="highlight highlight-source-ts"><pre>const x = 1;</pre></div>
			<div class="language-c#"><pre><code>Console.WriteLine("hi");</code></pre></div>
			<pre data-lang="vb.net"><code>Dim x As Integer = 1</code></pre>
			<pre><code data-language="f#">let x = 1</code></pre>
			<pre><div class="line">line 1</div><div class="line"></div><div class="line">line 3<br><br>line 4</div></pre>
			<table class="highlight">
				<tr><td>1</td><td>function add(a: number, b: number) {</td></tr>
				<tr><td>2</td><td>  return a + b;</td></tr>
				<tr><td>3</td><td>}</td></tr>
			</table>
			<table>
				<tr><td>1</td><td>Rust</td></tr>
				<tr><td>2</td><td>Go</td></tr>
				<tr><td>3</td><td>TypeScript</td></tr>
			</table>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike);

		const codes = Array.from(document.querySelectorAll("pre > code"));
		const classes = codes.map((c) => c.getAttribute("class"));
		expect(classes).toContain("language-ts");
		expect(classes).toContain("language-c#");
		expect(classes).toContain("language-vb.net");
		expect(classes).toContain("language-f#");

		// Blank line <div> and <br><br> inside <pre> are preserved (not deleted or split into <p>)
		const pres = Array.from(document.querySelectorAll("pre"));
		const lineDivPre = pres.find((p) => p.textContent?.includes("line 1"));
		expect(lineDivPre).toBeDefined();
		expect(lineDivPre!.querySelectorAll("div")).toHaveLength(3);
		expect(lineDivPre!.querySelectorAll("p")).toHaveLength(0);

		// Multi-row code table collapsed to <pre><code>, while plain numbered ranking table remains a <table>
		const collapsedCode = codes.find((c) => c.textContent?.includes("function add"));
		expect(collapsedCode?.textContent).toBe("function add(a: number, b: number) {\n  return a + b;\n}");
		const remainingTables = Array.from(document.querySelectorAll("table"));
		expect(remainingTables).toHaveLength(1);
		expect(remainingTables[0].textContent).toContain("Rust");
	});

	it("scopes footnotes & in-page anchors safely, preserves mailto:, and stays idempotent", () => {
		const html = `
			<p>Read the <a href="#fn:1" target="_blank">first note</a> or jump to <a href="#custom-sec">section</a> or <a href="mailto:hi@example.com" target="_blank">email us</a>.</p>
			<h2 id="custom-sec">Custom Section</h2>
			<ol><li id="fn:1">Footnote body <a href="#fnref:1">back</a></li></ol>
			<sup id="fnref:1">1</sup>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		const doc = document as unknown as DomDocumentLike;
		normalizeArticleDocument(doc);
		// Second pass must remain idempotent
		normalizeArticleDocument(doc);

		const fnLink = document.querySelector('a[href="#cf-anchor-fn-1"]');
		expect(fnLink).not.toBeNull();
		expect(fnLink!.getAttribute("target")).toBeNull();
		expect(document.getElementById("cf-anchor-fn-1")).not.toBeNull();

		const secLink = document.querySelector('a[href="#cf-anchor-custom-sec"]');
		expect(secLink).not.toBeNull();
		expect(document.querySelector("h2")?.getAttribute("id")).toBe("cf-anchor-custom-sec");

		const mailLink = document.querySelector('a[href="mailto:hi@example.com"]');
		expect(mailLink).not.toBeNull();
		expect(mailLink!.getAttribute("target")).toBeNull();
	});

	it("cleans KaTeX/MathJax into clean <math> and scopes/preserves diagram <svg> styles & IDs", () => {
		const html = `
			<div class="katex-display">
				<span class="katex">
					<span class="katex-mathml">
						<math xmlns="http://www.w3.org/1998/Math/MathML">
							<semantics>
								<mrow><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow>
								<annotation encoding="application/x-tex">E=mc^2</annotation>
								<annotation-xml>extra</annotation-xml>
							</semantics>
						</math>
					</span>
					<span class="katex-html" aria-hidden="true"><span>E</span><span>=</span><span>mc2</span></span>
				</span>
			</div>
			<svg viewBox="0 0 200 100" width="200" height="100">
				<defs>
					<linearGradient id="g1"><stop offset="0%" style="stop-color:#ff0000" /></linearGradient>
					<marker id="arrow"><path d="M0 0 L10 5 L0 10 z" /></marker>
				</defs>
				<rect x="0" y="0" width="120" height="60" style="fill: url(#g1); stroke: #333; stroke-width: 2; opacity: 0.9" />
				<line x1="0" y1="50" x2="100" y2="50" style="stroke: #000; marker-end: url(#arrow)" />
				<use href="#g1" />
			</svg>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		const doc = document as unknown as DomDocumentLike;
		normalizeArticleDocument(doc);
		// Second pass must remain idempotent
		normalizeArticleDocument(doc);

		const math = document.querySelector("math");
		expect(math).not.toBeNull();
		expect(math!.getAttribute("display")).toBe("block");
		expect(document.querySelector(".katex-html")).toBeNull();
		expect(document.querySelector("annotation")).toBeNull();
		expect(document.querySelector("annotation-xml")).toBeNull();
		expect(document.body.textContent).not.toContain("E=mc^2");

		const svg = document.querySelector("svg");
		expect(svg).not.toBeNull();
		const grad = svg!.querySelector("linearGradient");
		expect(grad?.getAttribute("id")).toBe("cf-svg-0-g1");
		const rect = svg!.querySelector("rect");
		expect(rect?.getAttribute("style")).toBeNull();
		expect(rect?.getAttribute("fill")).toBe("url(#cf-svg-0-g1)");
		expect(rect?.getAttribute("stroke")).toBe("#333");
		expect(rect?.getAttribute("stroke-width")).toBe("2");
		expect(rect?.getAttribute("width")).toBe("120");
		expect(rect?.getAttribute("height")).toBe("60");
		const line = svg!.querySelector("line");
		expect(line?.getAttribute("marker-end")).toBe("url(#cf-svg-0-arrow)");
		const use = svg!.querySelector("use");
		expect(use?.getAttribute("href")).toBe("#cf-svg-0-g1");
	});

	it("normalizes table alignment, converts Markdown task list checkboxes, preserves dir/lang, and tags h1-h4 TOC IDs", () => {
		const html = `
			<div dir="rtl" lang="ar">مرحبا بالعالم</div>
			<p dir="invalid" lang="bad lang!">Fallback paragraph</p>
			<h1>Chapter One</h1>
			<h2>Section One</h2>
			<h3>Subsection</h3>
			<h4>Detail</h4>
			<ul>
				<li><input type="checkbox" checked /> Completed task</li>
				<li><input type="checkbox" /> Pending task</li>
			</ul>
			<input type="text" value="should be stripped" />
			<table>
				<thead><tr><th align="left">Metric</th><th style="text-align: right">Value</th></tr></thead>
				<tbody><tr><td>Latency</td><td style="text-align: center">12ms</td></tr></tbody>
			</table>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike);

		const rtlDiv = document.querySelector('div[dir="rtl"]');
		expect(rtlDiv?.getAttribute("lang")).toBe("ar");
		const badP = document.querySelector("p");
		expect(badP?.getAttribute("dir")).toBeNull();
		expect(badP?.getAttribute("lang")).toBeNull();

		// Dynamic h1-h4 TOC IDs
		expect(document.querySelector("h1")?.getAttribute("id")).toBe("cf-h-0");
		expect(document.querySelector("h2")?.getAttribute("id")).toBe("cf-h-1");
		expect(document.querySelector("h3")?.getAttribute("id")).toBe("cf-h-2");
		expect(document.querySelector("h4")?.getAttribute("id")).toBe("cf-h-3");

		// Task list checkboxes converted; other <input> stripped
		expect(document.querySelectorAll("input")).toHaveLength(0);
		const boxes = Array.from(document.querySelectorAll(".cf-task-checkbox"));
		expect(boxes).toHaveLength(2);
		expect(boxes[0].getAttribute("data-checked")).toBe("true");
		expect(boxes[0].getAttribute("aria-label")).toBe("已完成");
		expect(boxes[1].getAttribute("data-checked")).toBe("false");
		expect(boxes[1].getAttribute("aria-label")).toBe("未完成");

		// Table column alignments normalized to data-align
		const ths = Array.from(document.querySelectorAll("th"));
		expect(ths[0].getAttribute("data-align")).toBe("left");
		expect(ths[0].getAttribute("align")).toBeNull();
		expect(ths[1].getAttribute("data-align")).toBe("right");
		const tds = Array.from(document.querySelectorAll("td"));
		expect(tds[1].getAttribute("data-align")).toBe("center");
	});

	it("preserves sup, sub, del/s, mark, br, and inline emoji images in bilingual serialization and hydration", () => {
		const html = `
			<p>Water is H<sub>2</sub>O and O(n<sup>2</sup>), <del>old</del> <s>legacy</s> <mark>important</mark><br/>Second line <img src="https://cdn.example.com/twemoji/1f680.png" width="18" height="18" alt="🚀" /> <a href="#fn-1">ref</a></p>
			<div id="fn-1">Footnote text here.</div>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
		const doc = document as unknown as DomDocumentLike;
		normalizeArticleDocument(doc);
		const blocks = indexTranslatableBlocks(doc);

		expect(blocks[0].taggedText).toContain("<sub>2</sub>");
		expect(blocks[0].taggedText).toContain("<sup>2</sup>");
		expect(blocks[0].taggedText).toContain("<del>old</del>");
		expect(blocks[0].taggedText).toContain("<del>legacy</del>");
		expect(blocks[0].taggedText).toContain("<mark>important</mark>");
		expect(blocks[0].taggedText).toContain("<br/>");
		expect(blocks[0].taggedText).toContain("<img0/>");
		expect(blocks[0].inlineMap.inlineImages).toHaveLength(1);
		expect(blocks[0].inlineMap.inlineImages?.[0]).toEqual({
			src: "https://cdn.example.com/twemoji/1f680.png",
			alt: "🚀",
		});

		const hydrated = hydrateTranslatedInline(
			'水是 H<sub>2</sub>O 与 O(n<sup>2</sup>)，<del>旧版</del> <mark>重点</mark><br/>第二行 <img0/> <a0>引用</a0> <script>bad()</script>',
			blocks[0].inlineMap,
		);
		expect(hydrated).toContain("<sub>2</sub>");
		expect(hydrated).toContain("<sup>2</sup>");
		expect(hydrated).toContain("<del>旧版</del>");
		expect(hydrated).toContain("<mark>重点</mark>");
		expect(hydrated).toContain("<br>");
		expect(hydrated).toContain('src="https://cdn.example.com/twemoji/1f680.png"');
		expect(hydrated).toContain('data-inline="true"');
		expect(hydrated).toContain('<a href="#cf-anchor-fn-1">引用</a>');
		expect(hydrated).not.toContain('target="_blank"');
		expect(hydrated).not.toContain("<script>");
	});

	it("blocks data:text/html, and data:text/html;base64, XSS payloads in normalizeArticleDocument and sanitizeHtml", async () => {
		const rawHtml = `
			<p>
				<a id="a1" href="data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;">Data HTML comma</a>
				<a id="a2" href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">Data HTML base64</a>
				<a id="a3" href="javascript:alert(1)">JS</a>
				<a id="a4" href="vbscript:msgbox(1)">VBS</a>
				<a id="a5" href="https://example.com/safe">Safe Link</a>
			</p>
			<p>
				<img id="i1" src="data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;" alt="bad1" />
				<img id="i2" data-src="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==" alt="bad2" />
				<img id="i3" data-src="https://cdn.example.com/real.jpg" alt="good" />
			</p>
			<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" viewBox="0 0 120 40">
				<a xlink:href="data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;"><rect x="0" y="0" width="120" height="40" /></a>
			</svg>
		`;
		const { document } = parseHTML(`<!DOCTYPE html><html><body>${rawHtml}</body></html>`);
		normalizeArticleDocument(document as unknown as DomDocumentLike, { baseUrl: "https://example.com/post" });

		const outHtml = document.body.innerHTML;
		expect(outHtml).not.toMatch(/data:text\/html/i);
		expect(outHtml).not.toMatch(/javascript:/i);
		expect(outHtml).not.toMatch(/vbscript:/i);
		expect(outHtml).toContain('href="https://example.com/safe"');
		expect(outHtml).toContain('src="https://cdn.example.com/real.jpg"');

		const sanitized = await sanitizeHtml(rawHtml, "https://example.com/post");
		expect(sanitized).not.toMatch(/data:text\/html/i);
		expect(sanitized).not.toMatch(/javascript:/i);
		expect(sanitized).not.toMatch(/vbscript:/i);
		expect(sanitized).toContain('href="https://example.com/safe"');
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
				tier TEXT NOT NULL DEFAULT 'normal' CHECK (tier IN ('core', 'normal', 'filter')),
				dedup_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (dedup_mode IN ('inherit', 'enabled', 'disabled')),
				source_role TEXT NOT NULL DEFAULT 'auto' CHECK (source_role IN ('auto', 'original', 'aggregator'))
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
				ai_score_100 INTEGER,
				ai_content_type TEXT,
				ai_meta_json TEXT,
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
				first_impressed_at INTEGER,
				read_dwell_sec INTEGER NOT NULL DEFAULT 0,
				outbound_clicked INTEGER NOT NULL DEFAULT 0,
				read_source TEXT,
				canonical_url TEXT,
				canonical_url_hash TEXT,
				norm_title_hash TEXT,
				content_hash TEXT,
				simhash_hi INTEGER,
				simhash_lo INTEGER,
				comments_url TEXT,
				dedup_cluster_id TEXT,
				canonical_article_id TEXT REFERENCES articles(id) ON DELETE SET NULL,
				dedup_state TEXT NOT NULL DEFAULT 'none' CHECK (dedup_state IN ('none', 'canonical', 'duplicate', 'unmerged')),
				dedup_sibling_count INTEGER NOT NULL DEFAULT 0,
				dedup_match_reason TEXT,
				dedup_score REAL,
				semantic_state INTEGER NOT NULL DEFAULT 0,
				UNIQUE (feed_id, guid)
			)`,
			`CREATE TABLE IF NOT EXISTS dedup_exclusions (
				id TEXT PRIMARY KEY,
				article_id_a TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
				article_id_b TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
				feed_pair_key TEXT,
				created_at INTEGER NOT NULL DEFAULT (unixepoch()),
				UNIQUE (article_id_a, article_id_b)
			)`,
			`CREATE TABLE IF NOT EXISTS settings (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL,
				updated_at INTEGER NOT NULL DEFAULT (unixepoch())
			)`,
			`CREATE INDEX IF NOT EXISTS idx_articles_noise ON articles (is_muted, is_disliked, is_read, published_at DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_articles_unread_feed_signal ON articles (is_read, is_muted, is_disliked, feed_id, is_boosted, ai_score)`,
			`CREATE INDEX IF NOT EXISTS idx_articles_unread_feed_dedup ON articles (is_read, is_muted, is_disliked, canonical_article_id, feed_id, is_boosted, ai_score)`,
			`CREATE INDEX IF NOT EXISTS idx_articles_starred_unmuted ON articles (is_starred, is_muted)`,
			`CREATE INDEX IF NOT EXISTS idx_articles_fetched_at ON articles (fetched_at DESC)`,
			`DELETE FROM dedup_exclusions`,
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
			auto_archived_recent_count: 0,
			health_action_count: 0,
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

describe("LLM context preprocessing (htmlToLlmContext & decodeHtmlEntities)", () => {
	it("preserves headings, blockquotes, lists, decodes named & numeric entities, and collapses >300-char code blocks", () => {
		const longCode = Array.from({ length: 18 }, (_, i) => `const workerStep${i} = await step.do("step-${i}", run);`).join(
			"\n",
		);
		expect(longCode.length).toBeGreaterThan(300);

		const html = `
			<article>
				<h1>Cloudflare Workers &amp; D1 &mdash; Latency Report &#8217;26 &#x2014; Deep Dive</h1>
				<p>Short intro with &ldquo;quoted&rdquo; text &hellip; and &nbsp; spaces.</p>
				<blockquote><p>Tail latency dropped by 42% after moving hot indexes to covering scans.</p></blockquote>
				<h3>Short Code Example</h3>
				<pre><code class="language-ts">const x = 1 &lt; 2 &amp;&amp; 3 &gt; 2;</code></pre>
				<h3>Long Benchmark Script</h3>
				<pre><code class="language-typescript">${longCode}</code></pre>
				<ul><li>First concrete finding</li><li>Second concrete finding</li></ul>
				<footer><p>You are receiving this email because you subscribed. Click here to unsubscribe at any time.</p></footer>
			</article>
		`;

		const ctx = htmlToLlmContext(html, 9000);
		expect(ctx).toContain("## Cloudflare Workers & D1 — Latency Report ’26 — Deep Dive");
		expect(ctx).toContain("> Tail latency dropped by 42% after moving hot indexes to covering scans.");
		expect(ctx).toContain("```ts\nconst x = 1 < 2 && 3 > 2;\n```");
		expect(ctx).toContain("[Code: typescript, ~18 lines]");
		expect(ctx).not.toContain("workerStep10");
		expect(ctx).toContain("- First concrete finding");
		expect(ctx).toContain("“quoted” text …");
		expect(ctx).not.toContain("unsubscribe");

		// Single-pass decoding: &amp;lt; decodes to &lt;, never double-decoded into <
		expect(decodeHtmlEntities("&amp;lt;script&amp;gt; &#8217; &#x2014; &mdash;")).toBe("&lt;script&gt; ’ — —");
	});

	it("applies Head + omitted Heading Outline + Tail budgeting when content exceeds maxChars", () => {
		const intro = `<p>INTRODUCTION_ANCHOR: ${"Opening benchmark context and architecture summary. ".repeat(18)}</p>`;
		const middle = `
			<h2>Middle Section One: Storage Engine Internals</h2>
			<p>${"Detailed middle body paragraph about B-tree page layouts and write amplification. ".repeat(22)}</p>
			<h3>Middle Section Two: Query Planner Tradeoffs</h3>
			<p>${"More middle body details about covering indexes and lock contention. ".repeat(22)}</p>
		`;
		const conclusion = `<h2>Final Conclusion</h2><p>CONCLUSION_ANCHOR: Production p99 dropped from 180ms to 24ms with zero downtime.</p>`;

		const ctx = htmlToLlmContext(`${intro}${middle}${conclusion}`, 1200);
		expect(ctx.length).toBeLessThanOrEqual(1200);
		expect(ctx).toContain("INTRODUCTION_ANCHOR");
		expect(ctx).toContain("CONCLUSION_ANCHOR");
		expect(ctx).toContain("Middle Section");
	});
});

describe("Calibrated AI scoring, prompt craft & 48h novelty deduplication", () => {
	it("computes calibrated score_100 and 1-5 tiers from 3-axis subscores and hard-caps promotional/avoid topics", () => {
		// Baseline ordinary tech post (no profile): depth=1, novelty=1 -> 20 + 20 + 11 = 51 -> 3★ (breaks score-4 collapse!)
		const baseline = computeCalibratedScore({ subscores: { depth: 1, novelty: 1 }, hasProfile: false });
		expect(baseline.score_100).toBe(51);
		expect(baseline.score).toBe(3);

		// Strong engineering piece: depth=2, novelty=1 -> 20 + 40 + 11 = 71 -> 4★
		const solid = computeCalibratedScore({ subscores: { depth: 2, novelty: 1 }, hasProfile: false });
		expect(solid.score_100).toBe(71);
		expect(solid.score).toBe(4);

		// Landmark primary-source deep dive: depth=3, novelty=2 -> 20 + 60 + 22 = 100 -> 5★
		const landmark = computeCalibratedScore({ subscores: { depth: 3, novelty: 2 }, hasProfile: false });
		expect(landmark.score_100).toBe(100);
		expect(landmark.score).toBe(5);

		// With user profile (3-axis): depth=2, novelty=2, relevance=3 -> 14 + 34 + 20 + 27 = 95 -> 5★
		const aligned = computeCalibratedScore({
			subscores: { depth: 2, novelty: 2, relevance: 3 },
			hasProfile: true,
		});
		expect(aligned.score_100).toBe(95);
		expect(aligned.score).toBe(5);
		expect(aligned.subscores).toEqual({ depth: 2, novelty: 2, relevance: 3 });

		// Hard cap <= 2★ when promotional flag is present, even with max subscores
		const promo = computeCalibratedScore({
			subscores: { depth: 3, novelty: 2, relevance: 3 },
			flags: ["promotional"],
			hasProfile: true,
		});
		expect(promo.score).toBeLessThanOrEqual(2);
		expect(promo.score_100).toBeLessThanOrEqual(45);

		// Hard cap <= 2★ when avoidTopicHit is triggered, even with max subscores
		const avoided = computeCalibratedScore({
			subscores: { depth: 3, novelty: 2, relevance: 3 },
			avoidTopicHit: true,
			hasProfile: true,
		});
		expect(avoided.score).toBeLessThanOrEqual(2);
		expect(avoided.score_100).toBeLessThanOrEqual(45);

		// Novelty penalty adds duplicate_coverage flag and lowers score
		const dup = computeCalibratedScore({
			subscores: { depth: 2, novelty: 1 },
			noveltyPenalty: 22,
			hasProfile: false,
		});
		expect(dup.flags).toContain("duplicate_coverage");
		expect(dup.score_100).toBe(49);
		expect(dup.score).toBe(2);
	});

	it("omits literal score-4 anchor and injects summary_style, summary_focus, deep lens, and few-shot anchors", () => {
		const defaultPrompt = buildSummarySystemPrompt("zh-CN", "", "");
		expect(defaultPrompt).not.toMatch(/"score"\s*:\s*4/);
		expect(defaultPrompt).not.toContain("Personal Reader Profile");
		expect(defaultPrompt).toContain("Style = sharp");
		expect(defaultPrompt).toContain("本文介绍了");

		const customizedPrompt = buildSummarySystemPrompt("zh-CN", "Rust, Cloudflare Workers", "加密货币", {
			summaryStyle: "deep",
			summaryFocus: "关注性能基准与架构权衡",
			mode: "deep",
			starredExamples: ["How Cloudflare Built D1 Read Replication"],
			dislikedExamples: ["10 Shocking AI Tools You Need Today"],
		});
		expect(customizedPrompt).toContain("Personal Reader Profile");
		expect(customizedPrompt).toContain("Style = deep");
		expect(customizedPrompt).toContain("关注性能基准与架构权衡");
		expect(customizedPrompt).toContain("Deep Critique Lens");
		expect(customizedPrompt).toContain("How Cloudflare Built D1 Read Replication");
		expect(customizedPrompt).toContain("10 Shocking AI Tools You Need Today");
		expect(customizedPrompt).not.toMatch(/"score"\s*:\s*4/);
	});

	it("detects 48h duplicate coverage across Chinese and English titles/entities while sparing deeper primary pieces", () => {
		const recentArticles = [
			{
				id: "r-zh",
				title: "OpenAI 正式发布 GPT-5 模型，大幅降低推理延迟",
				entities: ["OpenAI", "GPT-5"],
				ai_score: 4,
				ai_score_100: 76,
				fetched_at: 1_700_000_000,
			},
			{
				id: "r-en",
				title: "Cloudflare launches D1 global read replication in open beta",
				url: "https://blog.cloudflare.com/d1-read-replication",
				entities: ["Cloudflare", "D1"],
				ai_score: 4,
				ai_score_100: 80,
				fetched_at: 1_700_000_100,
			},
		];

		// Chinese rehash of the same story
		const zhDup = detectRecentDuplicateCoverage(
			{
				id: "cand-zh",
				title: "重磅：OpenAI 正式发布 GPT-5 模型，推理延迟大幅下降",
				entities: ["OpenAI", "GPT-5"],
				fetched_at: 1_700_003_600,
				baseScore100: 68,
				noveltySubscore: 1,
			},
			recentArticles,
		);
		expect(zhDup.isDuplicate).toBe(true);
		expect(zhDup.matchedArticleId).toBe("r-zh");
		expect(zhDup.penalty).toBeGreaterThanOrEqual(12);

		// English rehash of the same story
		const enDup = detectRecentDuplicateCoverage(
			{
				id: "cand-en",
				title: "Cloudflare announces D1 global read replication beta",
				entities: ["Cloudflare", "D1"],
				fetched_at: 1_700_004_000,
				baseScore100: 70,
				noveltySubscore: 1,
			},
			recentArticles,
		);
		expect(enDup.isDuplicate).toBe(true);
		expect(enDup.matchedArticleId).toBe("r-en");
		expect(enDup.penalty).toBeGreaterThanOrEqual(12);

		// Canonical URL match with utm query params -> max penalty
		const urlDup = detectRecentDuplicateCoverage(
			{
				id: "cand-url",
				title: "Completely Rewritten Headline",
				url: "https://blog.cloudflare.com/d1-read-replication/?utm_source=hn&ref=rss",
				fetched_at: 1_700_005_000,
				baseScore100: 72,
			},
			recentArticles,
		);
		expect(urlDup.isDuplicate).toBe(true);
		expect(urlDup.penalty).toBe(22);

		// Strictly deeper primary-source piece (novelty=2, base >= recent + 12) is NOT penalized over shallow blurb
		const primaryPiece = detectRecentDuplicateCoverage(
			{
				id: "cand-primary",
				title: "OpenAI 正式发布 GPT-5 模型：系统架构与基准测试深度解析",
				entities: ["OpenAI", "GPT-5"],
				fetched_at: 1_700_006_000,
				baseScore100: 92,
				noveltySubscore: 2,
			},
			recentArticles,
		);
		expect(primaryPiece.isDuplicate).toBe(false);
		expect(primaryPiece.penalty).toBe(0);

		// Unrelated story is unaffected
		const unrelated = detectRecentDuplicateCoverage(
			{
				id: "cand-other",
				title: "SQLite 3.50 introduces new query optimizer hints",
				entities: ["SQLite"],
				fetched_at: 1_700_006_000,
				baseScore100: 74,
			},
			recentArticles,
		);
		expect(unrelated.isDuplicate).toBe(false);
	});
});

describe("Digest curation, windowing, structured rendering & deterministic fallback", () => {
	it("enforces per-feed cap, deduplicates overlapping stories, and prioritizes core/boosted/focus items", () => {
		const noisyTitles = [
			"Kubernetes Horizontal Pod Autoscaler v3 Architecture",
			"PostgreSQL Vacuum Freeze Memory Tuning Guide",
			"WebAssembly Garbage Collection Spec Reaches Milestone",
			"Linux Kernel eBPF Zero-Copy Socket Routing",
			"Rust Async Trait Stabilization Roadmap Overview",
		];
		const candidates = [
			// 5 distinct articles from a single noisy feed (daily cap = 3)
			...noisyTitles.map((title, idx) => ({
				id: `noisy-${idx}`,
				feed_id: "feed-noisy",
				title,
				title_zh: null,
				url: `https://noisy.example.com/post-${idx}`,
				published_at: 1_700_000_000 + idx * 60,
				excerpt: "excerpt",
				ai_tldr: `TLDR ${idx}`,
				ai_tags_json: JSON.stringify(["Systems"]),
				ai_score: 4,
				ai_score_100: 78 - idx,
				ai_content_type: "engineering",
				feed_title: "Noisy Tech",
				feed_tier: "normal",
				feed_type: "rss",
			})),
			// Core-tier high-score primary piece
			{
				id: "core-1",
				feed_id: "feed-core",
				title: "Cloudflare Workers RPC Benchmarks",
				title_zh: "Cloudflare Workers RPC 性能基准测试",
				url: "https://core.example.com/workers-rpc",
				published_at: 1_700_000_200,
				excerpt: "excerpt",
				ai_tldr: "实测 RPC 延迟下降 40%",
				ai_tags_json: JSON.stringify(["Cloudflare", "Workers"]),
				ai_score: 5,
				ai_score_100: 88,
				ai_content_type: "engineering",
				ai_meta_json: JSON.stringify({ entities: ["Cloudflare", "Workers"] }),
				feed_title: "Core Blog",
				feed_tier: "core",
				feed_type: "rss",
			},
			// Near-duplicate coverage of core-1 from another feed -> should merge into core-1.merged_siblings
			{
				id: "dup-1",
				feed_id: "feed-other",
				title: "Cloudflare Workers RPC 性能基准测试解读",
				title_zh: null,
				url: "https://other.example.com/workers-rpc-recap",
				published_at: 1_700_000_300,
				excerpt: "excerpt",
				ai_tldr: "转载解读 Workers RPC 测试",
				ai_tags_json: JSON.stringify(["Cloudflare"]),
				ai_score: 4,
				ai_score_100: 72,
				ai_content_type: "news",
				ai_meta_json: JSON.stringify({ entities: ["Cloudflare", "Workers"] }),
				feed_title: "Other News",
				feed_tier: "normal",
				feed_type: "rss",
			},
		];

		const daily = curateDigestCandidates(candidates, { editionType: "daily", focusTopic: "Workers" });
		expect(daily.droppedByFeedCap).toBe(2);
		expect(daily.mergedDuplicates).toBe(1);
		expect(daily.items[0].id).toBe("core-1");
		expect(daily.items[0].ref).toBe("A1");
		expect(daily.items[0].merged_siblings).toHaveLength(1);
		expect(daily.items[0].merged_siblings[0].id).toBe("dup-1");
		expect(daily.items.filter((i) => i.feed_id === "feed-noisy")).toHaveLength(3);

		// Weekly edition allows perFeedCap=5
		const weekly = curateDigestCandidates(candidates, { editionType: "weekly" });
		expect(weekly.items.filter((i) => i.feed_id === "feed-noisy")).toHaveLength(5);
	});

	it("resolves timezone-aware daily and ISO-week weekly digest windows accurately", () => {
		// 2026-12-03T20:00:00Z == 2026-12-04 04:00:00 Asia/Shanghai
		const nowMs = Date.UTC(2026, 11, 3, 20, 0, 0);
		expect(getDateKeyInTimeZone("Asia/Shanghai", nowMs)).toBe("2026-12-04");
		expect(getDateKeyInTimeZone("UTC", nowMs)).toBe("2026-12-03");

		// Explicit past date in Asia/Shanghai: 2026-12-01 00:00:00..23:59:59 CST
		// = 2026-11-30T16:00:00Z .. 2026-12-01T15:59:59Z
		const pastDaily = resolveDigestWindow({ date: "2026-12-01", timeZone: "Asia/Shanghai" }, nowMs);
		expect(pastDaily.digestDate).toBe("2026-12-01");
		expect(pastDaily.editionType).toBe("daily");
		expect(pastDaily.windowHours).toBe(24);
		expect(pastDaily.windowStartSec).toBe(Math.floor(Date.UTC(2026, 10, 30, 16, 0, 0) / 1000));
		expect(pastDaily.windowEndSec).toBe(Math.floor(Date.UTC(2026, 11, 1, 15, 59, 59) / 1000));

		// Weekly edition produces ISO week key YYYY-Www and 168h window
		const weekly = resolveDigestWindow({ editionType: "weekly", timeZone: "Asia/Shanghai" }, nowMs);
		expect(weekly.digestDate).toBe("2026-W49");
		expect(weekly.editionType).toBe("weekly");
		expect(weekly.windowHours).toBe(168);
		expect(weekly.windowEndSec - weekly.windowStartSec).toBeGreaterThanOrEqual(168 * 3600);
	});

	it("builds structured fallback content and renders H1-free Markdown with internal links", () => {
		const items = [
			{
				ref: "A1",
				id: "art-1",
				title: "Deep Dive on D1",
				title_zh: "D1 深入解析",
				url: "https://blog.cloudflare.com/d1",
				feed_title: "Cloudflare Blog",
				ai_score: 5,
				ai_score_100: 91,
				ai_content_type: "engineering" as const,
				ai_tldr: "D1 读副本上线，延迟降低 60%",
				ai_points: ["**架构**：全球边缘只读副本"],
				ai_tags: ["Cloudflare"],
			},
			{
				ref: "A2",
				id: "art-2",
				title: "Vite 8 Release",
				title_zh: "Vite 8 发布",
				url: "https://vite.dev/blog/8",
				feed_title: "Vite Blog",
				ai_score: 4,
				ai_score_100: 78,
				ai_content_type: "release" as const,
				ai_tldr: "Rolldown 默认启用，构建提速 4 倍",
				ai_points: ["**性能**：冷构建耗时减少 75%"],
				ai_tags: ["前端"],
			},
		];

		const fallback = buildDigestFallbackContent(items, { digestDate: "2026-12-04", editionType: "daily" });
		expect(fallback.headline).toContain("D1 深入解析");
		expect(fallback.must_reads).toHaveLength(2);
		expect(fallback.must_reads[0].article_id).toBe("art-1");

		const articleMap = new Map(items.map((item) => [item.ref, item]));
		const md = renderDigestMarkdownFromContent(fallback, articleMap, {
			digestDate: "2026-12-04",
			editionType: "daily",
		});
		// H1-free so DigestView never renders duplicate H1
		expect(md).not.toMatch(/^#\s+/m);
		expect(md).toContain("## 今日概览");
		expect(md).toContain("## 今日必读");
		expect(md).toContain("/digest/2026-12-04/articles/art-1");

		// Round-trip parsers handle valid and malformed payloads safely
		expect(parseDigestContent(JSON.stringify(fallback))?.headline).toBe(fallback.headline);
		expect(parseDigestContent("not-json")).toBeNull();
		expect(parseAiMeta(JSON.stringify({ subscores: { depth: 2, novelty: 1 }, verdict: "Solid" }))?.verdict).toBe("Solid");
		expect(parseDigestMeta(JSON.stringify({ scanned_count: 10, feed_count: 3, curated_count: 2, window_hours: 24 }))?.scanned_count).toBe(10);
	});
});

describe("Inline Markdown XSS/URL safety & dated digest navigation routes", () => {
	it("formats bold/code/safe links and neutralizes raw HTML and unsafe URL schemes", () => {
		const html = renderInline(
			'**性能**：使用 `wrangler dev` 查看 [文章](/digest/2026-12-04/articles/a1) 和 [官网](https://example.com) <script>alert(1)</script> [恶意](javascript:alert(1)) [伪协议](data:text/html,xss)',
		);
		expect(html).toContain("<strong>性能</strong>");
		expect(html).toContain("<code>wrangler dev</code>");
		expect(html).toContain('<a href="/digest/2026-12-04/articles/a1">文章</a>');
		expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">官网</a>');
		expect(html).not.toContain("<script>");
		expect(html).not.toContain("javascript:");
		expect(html).not.toContain("data:text/html");
	});

	it("round-trips /digest/:date and /digest/:date/articles/:id routes cleanly", () => {
		expect(parseRoutePath("/digest/2026-12-04")).toEqual({
			selection: { kind: "view", view: "digest", digestDate: "2026-12-04" },
			articleId: null,
			digestDate: "2026-12-04",
		});
		expect(parseRoutePath("/digest/2026-W49/articles/art-7")).toEqual({
			selection: { kind: "view", view: "digest", digestDate: "2026-W49" },
			articleId: "art-7",
			digestDate: "2026-W49",
		});
		expect(buildRoutePath({ kind: "view", view: "digest", digestDate: "2026-12-04" }, null)).toBe("/digest/2026-12-04");
		expect(buildRoutePath({ kind: "view", view: "digest", digestDate: "2026-12-04" }, "art-7")).toBe(
			"/digest/2026-12-04/articles/art-7",
		);
		expect(
			isSameSelection(
				{ kind: "view", view: "digest", digestDate: "2026-12-04" },
				{ kind: "view", view: "digest", digestDate: "2026-12-03" },
			),
		).toBe(false);
	});
});

describe("End-to-end D1 & Hono API integration: AI enrichment v2, digests, sort=score, settings & feed health", () => {
	async function resetFullV2Schema() {
		const statements = [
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
				tier TEXT NOT NULL DEFAULT 'normal' CHECK (tier IN ('core', 'normal', 'filter')),
				dedup_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (dedup_mode IN ('inherit', 'enabled', 'disabled')),
				source_role TEXT NOT NULL DEFAULT 'auto' CHECK (source_role IN ('auto', 'original', 'aggregator'))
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
				ai_score_100 INTEGER,
				ai_content_type TEXT,
				ai_meta_json TEXT,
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
				first_impressed_at INTEGER,
				read_dwell_sec INTEGER NOT NULL DEFAULT 0,
				outbound_clicked INTEGER NOT NULL DEFAULT 0,
				read_source TEXT,
				canonical_url TEXT,
				canonical_url_hash TEXT,
				norm_title_hash TEXT,
				content_hash TEXT,
				simhash_hi INTEGER,
				simhash_lo INTEGER,
				comments_url TEXT,
				dedup_cluster_id TEXT,
				canonical_article_id TEXT REFERENCES articles(id) ON DELETE SET NULL,
				dedup_state TEXT NOT NULL DEFAULT 'none' CHECK (dedup_state IN ('none', 'canonical', 'duplicate', 'unmerged')),
				dedup_sibling_count INTEGER NOT NULL DEFAULT 0,
				dedup_match_reason TEXT,
				dedup_score REAL,
				semantic_state INTEGER NOT NULL DEFAULT 0,
				UNIQUE (feed_id, guid)
			)`,
			`CREATE TABLE IF NOT EXISTS dedup_exclusions (
				id TEXT PRIMARY KEY,
				article_id_a TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
				article_id_b TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
				feed_pair_key TEXT,
				created_at INTEGER NOT NULL DEFAULT (unixepoch()),
				UNIQUE (article_id_a, article_id_b)
			)`,
			`CREATE TABLE IF NOT EXISTS settings (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL,
				updated_at INTEGER NOT NULL DEFAULT (unixepoch())
			)`,
			`CREATE TABLE IF NOT EXISTS digests (
				id TEXT PRIMARY KEY,
				digest_date TEXT NOT NULL UNIQUE,
				title TEXT NOT NULL,
				content_md TEXT NOT NULL,
				content_json TEXT,
				meta_json TEXT,
				article_ids_json TEXT NOT NULL DEFAULT '[]',
				article_count INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL DEFAULT (unixepoch())
			)`,
			`CREATE TABLE IF NOT EXISTS settings (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL,
				updated_at INTEGER NOT NULL DEFAULT (unixepoch())
			)`,
			`CREATE INDEX IF NOT EXISTS idx_articles_score100_pub ON articles (ai_score_100 DESC, published_at DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_articles_unread_feed_dedup ON articles (is_read, is_muted, is_disliked, canonical_article_id, feed_id, is_boosted, ai_score)`,
			`DELETE FROM dedup_exclusions`,
			`DELETE FROM digests`,
			`DELETE FROM articles`,
			`DELETE FROM feeds`,
			`DELETE FROM folders`,
			`DELETE FROM settings`,
			`INSERT OR IGNORE INTO settings (key, value) VALUES
				('ai_enabled', 'true'),
				('ai_provider', 'workers-ai'),
				('ai_model', '@cf/zai-org/glm-4.7-flash'),
				('target_language', 'zh-CN'),
				('digest_min_score', '4'),
				('summary_style', 'sharp'),
				('summary_focus', ''),
				('digest_timezone', 'Asia/Shanghai'),
				('dedup_enabled', 'true'),
				('dedup_sensitivity', 'balanced'),
				('dedup_window_hours', '72'),
				('dedup_keep_aggregator_links', 'true'),
				('dedup_semantic_enabled', 'true'),
				('dedup_llm_tiebreaker_enabled', 'false')`,
		];
		await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
	}

	function makeMockAiEnv(
		handler: (model: string, payload: Record<string, unknown>) => Promise<unknown> | unknown,
	): Env {
		return {
			...env,
			AI: {
				run: async (model: string, payload: Record<string, unknown>) => handler(model, payload),
			} as unknown as Ai,
		};
	}

	it("persists and validates new settings fields (summary_style, summary_focus, digest_timezone)", async () => {
		await resetFullV2Schema();

		expect(normalizeSummaryStyle("deep")).toBe("deep");
		expect(normalizeSummaryStyle("invalid")).toBe("sharp");
		expect(normalizeSummaryFocus("  关注架构权衡  ")).toBe("关注架构权衡");
		expect(normalizeDigestTimezone("America/New_York")).toBe("America/New_York");
		expect(normalizeDigestTimezone("Mars/Olympus_Mons")).toBe("Asia/Shanghai");

		const patchRes = await app.request(
			"/api/settings",
			{
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					summary_style: "plain",
					summary_focus: "重点提炼量化基准与迁移成本",
					digest_timezone: "Asia/Tokyo",
				}),
			},
			env,
		);
		expect(patchRes.status).toBe(200);
		const patched = (await patchRes.json()) as {
			settings: { summary_style: string; summary_focus: string; digest_timezone: string };
		};
		expect(patched.settings.summary_style).toBe("plain");
		expect(patched.settings.summary_focus).toBe("重点提炼量化基准与迁移成本");
		expect(patched.settings.digest_timezone).toBe("Asia/Tokyo");

		const getRes = await app.request("/api/settings", {}, env);
		expect(getRes.status).toBe(200);
		const loaded = (await getRes.json()) as {
			settings: { summary_style: string; summary_focus: string; digest_timezone: string };
		};
		expect(loaded.settings.summary_style).toBe("plain");
		expect(loaded.settings.summary_focus).toBe("重点提炼量化基准与迁移成本");
		expect(loaded.settings.digest_timezone).toBe("Asia/Tokyo");
	});

	it("supports GET /api/articles?sort=score and POST /api/articles/:id/summarize?mode=deep", async () => {
		await resetFullV2Schema();
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare("INSERT INTO folders (id, name, sort_order) VALUES ('fld-ai', 'AI 与前沿', 10)"),
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('f-1', 'fld-ai', 'rss', 'Deep Tech', 'https://deeptech.example.com/rss', 'core')",
			),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, fulltext_status, ai_score, ai_score_100, ai_content_type, ai_meta_json, ai_status)
				 VALUES
				 ('a-low', 'f-1', 'g-low', 'https://deeptech.example.com/low', 'Newest Low Score', ?, ?, 'Low excerpt', 'rss', 3, 55, 'news', '{"verdict":"常规快讯","summary_source":"rss"}', 'done'),
				 ('a-high', 'f-1', 'g-high', 'https://deeptech.example.com/high', 'Older High Score', ?, ?, 'High excerpt with concrete architecture details and benchmarks.', 'fetched', 5, 92, 'engineering', '{"subscores":{"depth":3,"novelty":2},"verdict":"一线实测深度文","summary_source":"fulltext"}', 'done')`,
			).bind(now, now, now - 3600, now - 3600),
		]);

		// sort=latest returns newest first; sort=score returns highest score_100 first
		const latestRes = await app.request("/api/articles?sort=latest", {}, env);
		expect(latestRes.status).toBe(200);
		const latestJson = (await latestRes.json()) as { articles: ArticleSummary[] };
		expect(latestJson.articles.map((a) => a.id)).toEqual(["a-low", "a-high"]);

		const scoreRes = await app.request("/api/articles?sort=score", {}, env);
		expect(scoreRes.status).toBe(200);
		const scoreJson = (await scoreRes.json()) as { articles: ArticleSummary[] };
		expect(scoreJson.articles.map((a) => a.id)).toEqual(["a-high", "a-low"]);
		expect(scoreJson.articles[0].ai_score_100).toBe(92);
		expect(scoreJson.articles[0].ai_content_type).toBe("engineering");
		expect(scoreJson.articles[0].ai_meta?.verdict).toBe("一线实测深度文");

		// Detail endpoint also returns ai_score_100, ai_content_type, ai_meta
		const detailCtx = createExecutionContext();
		const detailRes = await app.request("/api/articles/a-high", {}, env, detailCtx);
		await waitOnExecutionContext(detailCtx);
		expect(detailRes.status).toBe(200);
		const detailJson = (await detailRes.json()) as { article: ArticleDetail };
		expect(detailJson.article.ai_score_100).toBe(92);
		expect(detailJson.article.ai_content_type).toBe("engineering");
		expect(detailJson.article.ai_meta?.subscores?.depth).toBe(3);

		// POST /api/articles/:id/summarize?mode=deep invokes LLM with deep critique prompt + thinking disabled (prevents token starvation) and persists calibrated score
		let capturedPayload: Record<string, unknown> | null = null;
		const aiEnv = makeMockAiEnv((_model, payload) => {
			capturedPayload = payload;
			return {
				response: JSON.stringify({
					title_zh: "旧文高分架构深度拆解",
					content_type: "engineering",
					tldr: "通过覆盖索引和边缘缓存将 p99 延迟从 180ms 压降至 24ms。",
					points: [
						"**瓶颈**：全表回表扫描引发高尾延迟",
						"**机制**：六列复合覆盖索引消除临时 B-Tree",
						"**权衡**：写入放大约 8%，需控制索引宽度",
					],
					tags: ["D1", "性能"],
					entities: ["Cloudflare D1"],
					subscores: { depth: 3, novelty: 2 },
					flags: [],
					verdict: "一手生产实测数据充分，工程团队必读",
				}),
			};
		});

		const sumRes = await app.request("/api/articles/a-high/summarize?mode=deep", { method: "POST" }, aiEnv);
		expect(sumRes.status).toBe(200);
		const sumJson = (await sumRes.json()) as {
			summary: {
				score: number;
				score_100: number;
				content_type: string;
				meta: { mode?: string; summary_source?: string; verdict?: string };
			};
		};
		expect(sumJson.summary.score).toBe(5);
		expect(sumJson.summary.score_100).toBe(100);
		expect(sumJson.summary.content_type).toBe("engineering");
		expect(sumJson.summary.meta.mode).toBe("deep");
		expect(sumJson.summary.meta.summary_source).toBe("fulltext");
		expect(capturedPayload?.max_tokens).toBe(2200);
		expect(capturedPayload?.chat_template_kwargs).toEqual({ enable_thinking: false });
		const capturedMessages = capturedPayload?.messages as Array<{ role: string; content: string }> | undefined;
		expect(capturedMessages?.[0]?.content).toContain("Deep Critique Lens (mode=deep)");
	});

	it("generates structured digests with date window isolation, unscored exclusion, ref validation, fallback, empty ON CONFLICT, weekly edition, hydration & mark-read", async () => {
		await resetFullV2Schema();
		// Fixed past date: 2026-11-15 in Asia/Shanghai -> [2026-11-14T16:00:00Z .. 2026-11-15T15:59:59Z]
		const targetDayTs = Math.floor(Date.UTC(2026, 10, 15, 2, 0, 0) / 1000); // 2026-11-15 10:00 CST
		const otherDayTs = Math.floor(Date.UTC(2026, 10, 20, 2, 0, 0) / 1000); // 5 days later

		await env.DB.batch([
			env.DB.prepare("INSERT INTO folders (id, name, sort_order) VALUES ('fld-1', '工程', 10)"),
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('f-core', 'fld-1', 'rss', 'Core Eng', 'https://core.example.com/rss', 'core')",
			),
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('f-norm', 'fld-1', 'rss', 'Norm News', 'https://norm.example.com/rss', 'normal')",
			),
			// Qualifying scored articles on 2026-11-15
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, title_zh, published_at, fetched_at, excerpt, ai_tldr, ai_points_json, ai_tags_json, ai_score, ai_score_100, ai_content_type, ai_status, is_read)
				 VALUES
				 ('d-a1', 'f-core', 'g1', 'https://core.example.com/1', 'Workers Runtime Update', 'Workers 运行时升级', ?, ?, 'e1', '冷启动降至 2ms', '["**延迟**：冷启动降至 2ms"]', '["Workers"]', 5, 90, 'release', 'done', 0),
				 ('d-a2', 'f-norm', 'g2', 'https://norm.example.com/2', 'SQLite Query Plans', 'SQLite 查询计划实践', ?, ?, 'e2', '覆盖索引减少 80% IO', '["**索引**：避免回表"]', '["SQLite"]', 4, 76, 'engineering', 'done', 0),
				 ('d-a3', 'f-norm', 'g3', 'https://norm.example.com/3', 'TypeScript 6 Preview', 'TypeScript 6 预览', ?, ?, 'e3', '类型检查提速 3 倍', '["**编译器**：原生提速"]', '["TypeScript"]', 4, 74, 'release', 'done', 1)`,
			).bind(targetDayTs, targetDayTs, targetDayTs - 600, targetDayTs - 600, targetDayTs - 1200, targetDayTs - 1200),
			// Unscored article on 2026-11-15 (must NOT leak in even when min_score=3!)
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, ai_score, ai_status, is_boosted)
				 VALUES ('d-unscored', 'f-norm', 'g-unscored', 'https://norm.example.com/unscored', 'Unscored Snippet', ?, ?, 'short', NULL, 'skipped', 0)`,
			).bind(targetDayTs - 100, targetDayTs - 100),
			// Article on a DIFFERENT date (must NOT leak into 2026-11-15!)
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, ai_tldr, ai_score, ai_score_100, ai_status)
				 VALUES ('d-other-day', 'f-core', 'g-other', 'https://core.example.com/other', 'Future Day Story', ?, ?, 'future', '其他日期文章', 5, 95, 'done')`,
			).bind(otherDayTs, otherDayTs),
		]);

		// 1. Structured JSON synthesis with hallucinated ref A999 -> server must validate & drop A999, hydrate real article_ids
		const goodAiEnv = makeMockAiEnv(() => ({
			response: JSON.stringify({
				headline: "Workers 冷启动压至 2ms，SQLite 与 TS6 同步提速",
				overview: [{ text: "边缘运行时与工具链性能全面突破", article_refs: ["A1", "A999"] }],
				must_reads: [
					{
						article_ref: "A1",
						why_it_matters: "边缘冷启动再创新低",
						key_takeaways: ["冷启动 2ms"],
						reading_angle: "后端架构师必读",
					},
					{
						article_ref: "A999",
						why_it_matters: "幻觉条目应被丢弃",
						key_takeaways: ["无效"],
					},
				],
				clusters: [
					{
						theme: "存储与语言工具链",
						summary: "SQLite 索引与 TS 编译器双双加速",
						items: [{ article_refs: ["A2", "A3", "A999"], one_liner: "覆盖索引与原生编译显著降低延迟" }],
					},
				],
				quick_hits: [],
			}),
		}));

		const genRes = await app.request(
			"/api/digests/generate",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ date: "2026-11-15", min_score: 3, scope: "all" }),
			},
			goodAiEnv,
		);
		expect(genRes.status).toBe(200);
		const genJson = (await genRes.json()) as { digest: DigestDetail };
		expect(genJson.digest.digest_date).toBe("2026-11-15");
		expect(genJson.digest.article_ids).toEqual(["d-a1", "d-a2", "d-a3"]);
		expect(genJson.digest.article_ids).not.toContain("d-unscored");
		expect(genJson.digest.article_ids).not.toContain("d-other-day");
		expect(genJson.digest.meta?.used_fallback).toBe(false);
		expect(genJson.digest.content_json?.overview[0].article_refs).toEqual(["A1"]);
		expect(genJson.digest.content_json?.overview[0].article_ids).toEqual(["d-a1"]);
		expect(genJson.digest.content_json?.must_reads).toHaveLength(1);
		expect(genJson.digest.content_json?.must_reads[0].article_id).toBe("d-a1");
		expect(genJson.digest.content_json?.clusters[0].items[0].article_refs).toEqual(["A2", "A3"]);
		expect(genJson.digest.content_md).not.toMatch(/^#\s+/m);
		expect(genJson.digest.articles.map((a) => a.id)).toEqual(["d-a1", "d-a2", "d-a3"]);
		expect(genJson.digest.unread_count).toBe(2);

		// 2. GET /api/digests/:date hydrates articles in exact order and returns 404 for unknown date
		const detailRes = await app.request("/api/digests/2026-11-15", {}, env);
		expect(detailRes.status).toBe(200);
		const detailJson = (await detailRes.json()) as { digest: DigestDetail };
		expect(detailJson.digest.articles.map((a) => a.id)).toEqual(["d-a1", "d-a2", "d-a3"]);
		expect(detailJson.digest.articles[0].feed_title).toBe("Core Eng");
		expect(detailJson.digest.unread_count).toBe(2);

		const missingRes = await app.request("/api/digests/2099-01-01", {}, env);
		expect(missingRes.status).toBe(404);

		// 3. GET /api/digests list returns meta + unread_count
		const listRes = await app.request("/api/digests", {}, env);
		expect(listRes.status).toBe(200);
		const listJson = (await listRes.json()) as { digests: DigestRecord[] };
		expect(listJson.digests[0].digest_date).toBe("2026-11-15");
		expect(listJson.digests[0].unread_count).toBe(2);

		// 4. POST /api/digests/:date/mark-read marks only unread articles in this digest read
		const markRes = await app.request("/api/digests/2026-11-15/mark-read", { method: "POST" }, env);
		expect(markRes.status).toBe(200);
		const markJson = (await markRes.json()) as { updated: number };
		expect(markJson.updated).toBe(2);

		const afterMarkRes = await app.request("/api/digests/2026-11-15", {}, env);
		const afterMarkJson = (await afterMarkRes.json()) as { digest: DigestDetail };
		expect(afterMarkJson.digest.unread_count).toBe(0);

		// 5. Fallback when LLM fails: produces deterministic structured content_json and sets used_fallback = true
		const failingAiEnv = makeMockAiEnv(() => {
			throw new Error("Simulated Workers AI 503");
		});
		const fallbackDigest = await generateDailyDigest(failingAiEnv, { date: "2026-11-15", min_score: 4 });
		expect(fallbackDigest.meta?.used_fallback).toBe(true);
		expect(fallbackDigest.content_json?.must_reads.length).toBeGreaterThan(0);
		expect(fallbackDigest.article_count).toBe(3);

		// 6. Empty-digest ON CONFLICT(digest_date) DO UPDATE clears stale article_ids_json, article_count, content_json
		// Using scope='unread' now that all 2026-11-15 articles are read yields 0 articles on the SAME date!
		const emptyOverwrite = await generateDailyDigest(goodAiEnv, {
			date: "2026-11-15",
			scope: "unread",
			min_score: 4,
		});
		expect(emptyOverwrite.article_count).toBe(0);
		expect(emptyOverwrite.article_ids).toEqual([]);
		expect(emptyOverwrite.content_json).toBeNull();

		const dbRowAfterEmpty = await env.DB.prepare(
			"SELECT article_ids_json, article_count, content_json FROM digests WHERE digest_date = '2026-11-15'",
		).first<{ article_ids_json: string; article_count: number; content_json: string | null }>();
		expect(dbRowAfterEmpty).toEqual({
			article_ids_json: "[]",
			article_count: 0,
			content_json: null,
		});

		// 7. Weekly edition generation (edition_type: 'weekly')
		const weeklyDigest = await generateDailyDigest(failingAiEnv, {
			date: "2026-11-15",
			edition_type: "weekly",
			window_hours: 168,
		});
		expect(weeklyDigest.digest_date).toMatch(/^\d{4}-W\d{2}$/);
		expect(weeklyDigest.meta?.edition_type).toBe("weekly");
		expect(weeklyDigest.meta?.window_hours).toBe(168);

		// 8. Validation errors on POST /api/digests/generate return 400
		const badScopeRes = await app.request(
			"/api/digests/generate",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ scope: "folder" }),
			},
			env,
		);
		expect(badScopeRes.status).toBe(400);

		const badDateRes = await app.request(
			"/api/digests/generate",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ date: "2026-99-99" }),
			},
			env,
		);
		expect(badDateRes.status).toBe(400);
	});

	it("returns 7d/30d score_distribution histogram in GET /api/feeds/health", async () => {
		await resetFullV2Schema();
		const now = Math.floor(Date.now() / 1000);
		const day3 = now - 3 * 86400;
		const day15 = now - 15 * 86400;

		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('fh-1', NULL, 'rss', 'Health Blog', 'https://health.example.com/rss', 'normal')",
			),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, title, published_at, fetched_at, ai_score, ai_status) VALUES
				 ('h1', 'fh-1', 'g1', 'S4-a', ?, ?, 4, 'done'),
				 ('h2', 'fh-1', 'g2', 'S4-b', ?, ?, 4, 'done'),
				 ('h3', 'fh-1', 'g3', 'S4-c', ?, ?, 4, 'done'),
				 ('h4', 'fh-1', 'g4', 'S3-a', ?, ?, 3, 'done'),
				 ('h5', 'fh-1', 'g5', 'S5-old', ?, ?, 5, 'done'),
				 ('h6', 'fh-1', 'g6', 'Unscored', ?, ?, NULL, 'skipped')`,
			).bind(day3, day3, day3, day3, day3, day3, day3, day3, day15, day15, day3, day3),
		]);

		const res = await app.request("/api/feeds/health?days=30", {}, env);
		expect(res.status).toBe(200);
		const report = (await res.json()) as FeedHealthResponse;
		expect(report.score_distribution).toBeDefined();
		expect(report.score_distribution?.total7).toBe(4);
		expect(report.score_distribution?.total30).toBe(5);
		expect(report.score_distribution?.dominantBucket7).toBe(4);
		expect(report.score_distribution?.dominantShare7).toBe(0.75);
		expect(report.score_distribution?.days7.find((b) => b.score === 4)?.count).toBe(3);
		expect(report.score_distribution?.days30.find((b) => b.score === 5)?.count).toBe(1);

		const emptyDist = buildScoreDistribution([], []);
		expect(emptyDist.total7).toBe(0);
		expect(emptyDist.dominantBucket7).toBeNull();
		expect(emptyDist.dominantShare7).toBe(0);
	});

	it("extractJsonObject handles think tags, embedded fences, trailing commas, and rejects truncated JSON", () => {
		expect(
			extractJsonObject('<think>reasoning step 1</think>\n{"tldr":"ok","points":["a"],"subscores":{"depth":1,"novelty":1}}'),
		).toEqual({
			tldr: "ok",
			points: ["a"],
			subscores: { depth: 1, novelty: 1 },
		});

		expect(
			extractJsonObject('unmatched thinking prose</think>\n```json\n{"tldr":"after close",}\n```'),
		).toEqual({ tldr: "after close" });

		expect(
			extractJsonObject('Here is the result:\n```json\n{"tldr":"embedded","tags":["AI",],}\n```\nDone.'),
		).toEqual({ tldr: "embedded", tags: ["AI"] });

		expect(extractJsonObject('{"title_zh": null, "flags": [\n   ')).toBeNull();
	});

	it("retries deep summarization on truncated JSON, preserves existing done summaries on failure, and respects model-specific reasoning parameters", async () => {
		await resetFullV2Schema();
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO feeds (id, folder_id, type, title, feed_url, tier) VALUES ('f-deep', NULL, 'rss', 'Deep Feed', 'https://deep.example.com/rss', 'normal')",
			),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, fulltext_status, ai_tldr, ai_score, ai_status)
				 VALUES ('a-deep', 'f-deep', 'g-deep', 'https://deep.example.com/1', 'White House AI Safety', ?, ?, 'Original excerpt', 'rss', '既有有效摘要', 4, 'done')`,
			).bind(now, now),
		]);

		// 1) First response truncated (finish_reason=length), second attempt succeeds
		const calls: Array<{ model: string; payload: Record<string, unknown> }> = [];
		const retrySuccessEnv = makeMockAiEnv((model, payload) => {
			calls.push({ model, payload });
			if (calls.length === 1) {
				return {
					choices: [
						{
							finish_reason: "length",
							message: { content: '{"title_zh": null, "flags": [\n   ' },
						},
					],
				};
			}
			return {
				choices: [
					{
						finish_reason: "stop",
						message: {
							content: JSON.stringify({
								title_zh: null,
								content_type: "news",
								tldr: "深度拆解成功摘要",
								points: ["**机制**：外部审计与内部团队", "**局限**：关键领域未定义", "**权衡**：非约束承诺"],
								tags: ["AI安全"],
								entities: ["OpenAI"],
								subscores: { depth: 2, novelty: 1 },
								flags: [],
								verdict: "重点关注执行细则落地",
							}),
						},
					},
				],
			};
		});

		const retryRes = await app.request("/api/articles/a-deep/summarize?mode=deep", { method: "POST" }, retrySuccessEnv);
		expect(retryRes.status).toBe(200);
		const retryJson = (await retryRes.json()) as { summary: { tldr: string; meta: { mode?: string } } };
		expect(retryJson.summary.tldr).toBe("深度拆解成功摘要");
		expect(retryJson.summary.meta.mode).toBe("deep");
		expect(calls).toHaveLength(2);
		expect(calls[1].payload.max_tokens).toBe(3200);
		expect(calls[1].payload.temperature).toBe(0.15);
		expect(calls[1].payload.chat_template_kwargs).toEqual({ enable_thinking: false });

		// 2) Both attempts return malformed JSON -> returns 500, preserves existing ai_status='done' & ai_tldr
		const alwaysMalformedEnv = makeMockAiEnv(() => ({
			choices: [{ finish_reason: "stop", message: { content: "not valid json at all" } }],
		}));
		const failRes = await app.request("/api/articles/a-deep/summarize?mode=deep", { method: "POST" }, alwaysMalformedEnv);
		expect(failRes.status).toBe(500);
		const failJson = (await failRes.json()) as { error: string };
		expect(failJson.error).toBe("Model returned malformed JSON summary");

		const preservedRow = await env.DB.prepare("SELECT ai_status, ai_tldr, ai_error FROM articles WHERE id = 'a-deep'").first<{
			ai_status: string;
			ai_tldr: string | null;
			ai_error: string | null;
		}>();
		expect(preservedRow?.ai_status).toBe("done");
		expect(preservedRow?.ai_tldr).toBe("深度拆解成功摘要");
		expect(preservedRow?.ai_error).toBeNull();

		// 3) Truncated failure returns truncated error message while still preserving existing summary
		const alwaysTruncatedEnv = makeMockAiEnv(() => ({
			choices: [{ finish_reason: "length", message: { content: '{"title_zh": null, "flags": [' } }],
		}));
		const truncRes = await app.request("/api/articles/a-deep/summarize?mode=deep", { method: "POST" }, alwaysTruncatedEnv);
		expect(truncRes.status).toBe(500);
		const truncJson = (await truncRes.json()) as { error: string };
		expect(truncJson.error).toBe("Model returned truncated JSON summary");

		// 4) Model-specific reasoning parameters: glm-5.3-flash & qwen3.8-27b
		await env.DB.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('ai_model', '@cf/zai-org/glm-5.3-flash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		)
			.bind(now)
			.run();
		let glm53Payload: Record<string, unknown> | null = null;
		const glm53Env = makeMockAiEnv((_model, payload) => {
			glm53Payload = payload;
			return {
				response: {
					title_zh: null,
					content_type: "news",
					tldr: "GLM-5.3 object response",
					points: ["**要点1**：内容1", "**要点2**：内容2", "**要点3**：内容3"],
					tags: ["AI"],
					entities: [],
					subscores: { depth: 1, novelty: 1 },
					flags: [],
					verdict: "ok",
				},
			};
		});
		const glm53Res = await app.request("/api/articles/a-deep/summarize?mode=deep", { method: "POST" }, glm53Env);
		expect(glm53Res.status).toBe(200);
		expect(glm53Payload?.reasoning_effort).toBe("low");
		expect(glm53Payload?.max_tokens).toBe(4096);
		expect(glm53Payload?.chat_template_kwargs).toBeUndefined();

		await env.DB.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('ai_model', '@cf/qwen/qwen3.8-27b', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		)
			.bind(now)
			.run();
		let qwenPayload: Record<string, unknown> | null = null;
		const qwenEnv = makeMockAiEnv((_model, payload) => {
			qwenPayload = payload;
			return {
				response: JSON.stringify({
					title_zh: null,
					content_type: "news",
					tldr: "Qwen3.8 response",
					points: ["**要点1**：内容1", "**要点2**：内容2", "**要点3**：内容3"],
					tags: ["AI"],
					entities: [],
					subscores: { depth: 1, novelty: 1 },
					flags: [],
					verdict: "ok",
				}),
			};
		});
		const qwenRes = await app.request("/api/articles/a-deep/summarize?mode=deep", { method: "POST" }, qwenEnv);
		expect(qwenRes.status).toBe(200);
		expect(qwenPayload?.chat_template_kwargs).toEqual({ enable_thinking: false });
		expect(qwenPayload?.reasoning_effort).toBeUndefined();
	});

	it("applies D1 migration 0006_reader_display_metadata.sql cleanly on top of full articles schema", async () => {
		await resetFullV2Schema();
		const existingCols = await env.DB.prepare("PRAGMA table_info(articles)").all<{ name: string }>();
		const colNames = new Set(existingCols.results.map((r) => r.name));
		if (!colNames.has("word_count")) {
			const stmts = migration0006
				.split(/\r?\n/)
				.filter((line) => !line.trim().startsWith("--"))
				.join("\n")
				.split(";")
				.map((s) => s.trim())
				.filter(Boolean);
			for (const stmt of stmts) {
				await env.DB.prepare(stmt).run();
			}
		}

		const afterCols = await env.DB.prepare("PRAGMA table_info(articles)").all<{ name: string; type: string; notnull: number }>();
		const afterMap = new Map(afterCols.results.map((c) => [c.name, c]));
		for (const expectedCol of [
			"word_count",
			"reading_time_min",
			"cover_image_url",
			"enclosure_url",
			"enclosure_type",
			"enclosure_duration",
		]) {
			expect(afterMap.has(expectedCol)).toBe(true);
			expect(afterMap.get(expectedCol)?.notnull).toBe(0);
		}
		const prefRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'reader_prefs'").first<{ value: string }>();
		expect(prefRow?.value).toBe("");
	});
});
