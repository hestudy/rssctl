import { describe, expect, it } from "vitest";
import { isSafeHttpUrl, signUrl, verifyUrlSignature } from "../src/worker/services/crypto";
import { generateOpml, parseFeedText, parseOpml } from "../src/worker/services/rss-fetcher";
import { createExcerpt, extractTranslatableParagraphs, sanitizeHtml } from "../src/worker/services/sanitizer";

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
