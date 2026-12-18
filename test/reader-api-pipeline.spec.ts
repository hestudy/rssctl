import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import migration0001 from "../migrations/0001_init.sql?raw";
import migration0002 from "../migrations/0002_noise_reduction.sql?raw";
import migration0003 from "../migrations/0003_d1_query_indexes.sql?raw";
import migration0004 from "../migrations/0004_ai_enrichment_v2.sql?raw";
import migration0005 from "../migrations/0005_article_dedup.sql?raw";
import migration0006 from "../migrations/0006_reader_display_metadata.sql?raw";
import migration0007 from "../migrations/0007_implicit_feedback.sql?raw";
import migration0008 from "../migrations/0008_d1_read_optimization.sql?raw";
import migration0009 from "../migrations/0009_d1_write_optimization.sql?raw";
import type { ArticleDetail, ArticleSummary, ArticleTranslation, Feed } from "../src/shared/types";
import app from "../src/worker/app";
import {
	cleanAiPoint,
	MAX_TRANSLATABLE_BLOCKS,
	normalizeAiPoints,
	normalizeAiTldr,
	summarizeArticleContent,
	translateArticleBilingual,
} from "../src/worker/services/ai";
import {
	computeArticleDisplayMetadata,
	contentContainsImageUrl,
	decodeFeedResponse,
	parseFeedText,
	parseItunesDuration,
	refreshFeed,
	refreshSingleArticle,
} from "../src/worker/services/rss-fetcher";
import {
	ALLOWED_SETTING_KEYS,
	DEFAULT_SETTINGS,
	getAppSettings,
	isValidReaderPrefs,
	normalizeReaderPrefs,
	updateAppSettings,
} from "../src/worker/services/settings";

function splitSqlStatements(sql: string): string[] {
	const cleaned = sql
		.split(/\r?\n/)
		.filter((line) => !line.trim().startsWith("--"))
		.join("\n");

	const statements: string[] = [];
	let current = "";
	let inTrigger = false;

	for (const chunk of cleaned.split(";")) {
		const trimmed = chunk.trim();
		if (!trimmed) continue;
		current = current ? `${current};\n${trimmed}` : trimmed;

		if (!inTrigger && /\bCREATE\s+TRIGGER\b/i.test(current)) {
			inTrigger = true;
		}
		if (inTrigger) {
			if (/\bEND\s*$/i.test(trimmed)) {
				statements.push(`${current};`);
				current = "";
				inTrigger = false;
			}
		} else {
			statements.push(`${current};`);
			current = "";
		}
	}
	if (current.trim()) statements.push(current.trim());
	return statements;
}

async function applyAllMigrations(db: D1Database): Promise<void> {
	for (const sql of [
		migration0001,
		migration0002,
		migration0003,
		migration0004,
		migration0005,
		migration0006,
		migration0007,
		migration0008,
		migration0009,
	]) {
		for (const stmt of splitSqlStatements(sql)) {
			if (/^PRAGMA\s+/i.test(stmt)) continue;
			try {
				await db.prepare(stmt).run();
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/duplicate column name/i.test(msg)) continue;
				throw new Error(`Migration statement failed: ${stmt}\nError: ${msg}`);
			}
		}
	}
}

async function resetTables(db: D1Database): Promise<void> {
	await db.batch([
		db.prepare("DELETE FROM dedup_exclusions"),
		db.prepare("DELETE FROM articles"),
		db.prepare("DELETE FROM feeds"),
		db.prepare("DELETE FROM digests"),
		db.prepare("DELETE FROM filter_rules"),
		db.prepare("DELETE FROM settings WHERE key = 'reader_prefs'"),
		db.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES ('batch_title_translate', 'false', unixepoch()) ON CONFLICT(key) DO UPDATE SET value = 'false'",
		),
	]);
}

function makeTestFeed(overrides: Partial<Feed> = {}): Feed {
	const now = Math.floor(Date.now() / 1000);
	return {
		id: "feed-1",
		folder_id: null,
		type: "rss",
		title: "Test Feed",
		feed_url: "https://example.com/feed.xml",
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
		fulltext_mode: "off",
		ai_summary_enabled: 0,
		auto_translate: 0,
		dedup_mode: "disabled",
		source_role: "original",
		created_at: now,
		updated_at: now,
		...overrides,
	};
}

function makeMockEnv(overrides: Partial<Env> = {}): Env {
	return {
		...env,
		IMAGE_PROXY_SECRET: "test-proxy-secret-key",
		ARTICLE_PIPELINE: {
			create: vi.fn().mockResolvedValue({ id: "wf-mock" }),
		} as unknown as Env["ARTICLE_PIPELINE"],
		...overrides,
	};
}

describe("RSS Fetcher: Encoding, CDATA Entities, Plain Text, Media Selection, Dedup & Podcasts", () => {
	it("decodes GBK XML feeds via <?xml encoding=\"GBK\"?> sniffing", () => {
		// "中文标题" in GBK: D6 D0 CE C4 B1 EA CC E2
		const prefix = new TextEncoder().encode(
			'<?xml version="1.0" encoding="GBK"?><rss version="2.0"><channel><title>',
		);
		const gbkChinese = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2]);
		const suffix = new TextEncoder().encode(
			"</title><link>https://gbk.example.com/</link><item><guid>g1</guid><title>",
		);
		const suffix2 = new TextEncoder().encode(
			"</title><link>https://gbk.example.com/1</link><description>Body</description></item></channel></rss>",
		);

		const totalLen = prefix.length + gbkChinese.length + suffix.length + gbkChinese.length + suffix2.length;
		const combined = new Uint8Array(totalLen);
		let offset = 0;
		for (const part of [prefix, gbkChinese, suffix, gbkChinese, suffix2]) {
			combined.set(part, offset);
			offset += part.length;
		}

		const decoded = decodeFeedResponse(combined.buffer, "application/xml");
		expect(decoded).toContain("中文标题");

		const parsed = parseFeedText(decoded, "https://gbk.example.com/rss.xml");
		expect(parsed.title).toBe("中文标题");
		expect(parsed.items[0].title).toBe("中文标题");
	});

	it("decodes stray HTML entities in CDATA title and author for RSS and Atom", () => {
		const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
				<channel>
					<title><![CDATA[Tech &amp; Design &mdash; Daily]]></title>
					<link>https://blog.example.com/</link>
					<item>
						<guid>ent-1</guid>
						<title><![CDATA[Apple&#8217;s M5 &mdash; &quot;Fast&quot; &amp; Quiet]]></title>
						<link>https://blog.example.com/m5</link>
						<dc:creator><![CDATA[O&#8217;Reilly &amp; Co.]]></dc:creator>
						<description><![CDATA[<p>Body text</p>]]></description>
					</item>
				</channel>
			</rss>`;

		const rss = parseFeedText(rssXml, "https://blog.example.com/rss.xml");
		expect(rss.title).toBe("Tech & Design — Daily");
		expect(rss.items[0].title).toBe('Apple’s M5 — "Fast" & Quiet');
		expect(rss.items[0].author).toBe("O’Reilly & Co.");

		const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
			<feed xmlns="http://www.w3.org/2005/Atom">
				<title><![CDATA[Atom &amp; Friends]]></title>
				<link href="https://atom.example.com/" rel="alternate" />
				<entry>
					<id>a-1</id>
					<title><![CDATA[Rust&#8217;s Async &mdash; Part 2]]></title>
					<author><name><![CDATA[Jane &amp; Bob]]></name></author>
					<link href="https://atom.example.com/p2" rel="alternate" />
					<content type="html">&lt;p&gt;Hello&lt;/p&gt;</content>
				</entry>
			</feed>`;

		const atom = parseFeedText(atomXml, "https://atom.example.com/atom.xml");
		expect(atom.title).toBe("Atom & Friends");
		expect(atom.items[0].title).toBe("Rust’s Async — Part 2");
		expect(atom.items[0].author).toBe("Jane & Bob");
	});

	it("escapes <T> generics and wraps paragraphs for Atom type=\"text\" and JSON Feed plain text", () => {
		const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
			<feed xmlns="http://www.w3.org/2005/Atom">
				<title>Plain Atom</title>
				<link href="https://plain.example.com/" rel="alternate" />
				<entry>
					<id>p-1</id>
					<title>Generics</title>
					<link href="https://plain.example.com/1" rel="alternate" />
					<content type="text">Use Vec&lt;T&gt; and Result&lt;T, E&gt;.
Second line in same para.

Second paragraph with &quot;quotes&quot;.</content>
				</entry>
				<entry>
					<id>p-2</id>
					<title>Plain Summary</title>
					<link href="https://plain.example.com/2" rel="alternate" />
					<summary type="text"><![CDATA[Map<K, V> intro

Line A
Line B]]></summary>
				</entry>
			</feed>`;

		const atom = parseFeedText(atomXml, "https://plain.example.com/atom.xml");
		expect(atom.items[0].contentHtml).toBe(
			'<p>Use Vec&lt;T&gt; and Result&lt;T, E&gt;.<br>Second line in same para.</p>\n<p>Second paragraph with &quot;quotes&quot;.</p>',
		);
		expect(atom.items[1].contentHtml).toBe("<p>Map&lt;K, V&gt; intro</p>\n<p>Line A<br>Line B</p>");

		const jsonFeed = JSON.stringify({
			version: "https://jsonfeed.org/version/1.1",
			title: "JSON Plain",
			home_page_url: "https://jsonplain.example.com",
			items: [
				{
					id: "jp-1",
					url: "https://jsonplain.example.com/1",
					title: "Content Text Priority",
					summary: "Short summary with <S>",
					content_text: "Full Option<T> body\nLine 2\n\nParagraph 2",
				},
				{
					id: "jp-2",
					url: "https://jsonplain.example.com/2",
					title: "Summary Only",
					summary: "Only summary with Array<string>\nNext line",
				},
			],
		});

		const jf = parseFeedText(jsonFeed, "https://jsonplain.example.com/feed.json");
		expect(jf.items[0].contentHtml).toBe("<p>Full Option&lt;T&gt; body<br>Line 2</p>\n<p>Paragraph 2</p>");
		expect(jf.items[1].contentHtml).toBe("<p>Only summary with Array&lt;string&gt;<br>Next line</p>");
	});

	it("selects largest <media:content> width >= 200px and skips tiny <200px thumbnails", () => {
		const xml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
				<channel>
					<title>Media Width Feed</title>
					<link>https://media.example.com/</link>
					<item>
						<guid>m-1</guid>
						<title>Multi Width</title>
						<link>https://media.example.com/1</link>
						<description><![CDATA[<p>Article body</p>]]></description>
						<media:content url="https://cdn.example.com/tiny.jpg" medium="image" width="120" />
						<media:content url="https://cdn.example.com/medium.jpg" medium="image" width="480" />
						<media:content url="https://cdn.example.com/large.jpg" medium="image" width="1440" />
					</item>
					<item>
						<guid>m-2</guid>
						<title>Only Tiny Thumbnail</title>
						<link>https://media.example.com/2</link>
						<description><![CDATA[<p>Body only</p>]]></description>
						<media:content url="https://cdn.example.com/avatar-64.png" medium="image" width="64" />
					</item>
				</channel>
			</rss>`;

		const parsed = parseFeedText(xml, "https://media.example.com/rss.xml");
		expect(parsed.items[0].leadImageUrl).toBe("https://cdn.example.com/large.jpg");
		expect(parsed.items[0].contentHtml).toContain('src="https://cdn.example.com/large.jpg"');
		expect(parsed.items[0].contentHtml).not.toContain("tiny.jpg");
		expect(parsed.items[0].contentHtml).not.toContain("medium.jpg");

		expect(parsed.items[1].leadImageUrl).toBeNull();
		expect(parsed.items[1].contentHtml).not.toContain("avatar-64.png");
	});

	it("deduplicates lead images across resize query params and CDN path transforms", () => {
		// WordPress resize query params (?w=1200 vs ?w=800) & -800x600 suffix
		expect(
			contentContainsImageUrl(
				'<p><img src="https://blog.example.com/wp-content/uploads/2026/hero-banner-800x600.jpg?w=800" /></p>',
				"https://blog.example.com/wp-content/uploads/2026/hero-banner.jpg?w=1200",
			),
		).toBe(true);

		// Substack CDN fetch wrapper vs direct S3 URL
		expect(
			contentContainsImageUrl(
				'<figure><img src="https://substackcdn.com/image/fetch/w_800,c_limit/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fabc12345.png" /></figure>',
				"https://substack-post-media.s3.amazonaws.com/public/images/abc12345.png",
			),
		).toBe(true);

		// Ghost /size/w600/ & 36Kr !heading
		expect(
			contentContainsImageUrl(
				'<img src="https://ghost.example.com/content/images/size/w600/2026/12/architecture-diagram.webp" />',
				"https://ghost.example.com/content/images/2026/12/architecture-diagram.webp",
			),
		).toBe(true);
		expect(
			contentContainsImageUrl(
				'<img src="https://img.36krcdn.com/hsossms/20261204/v2_aabbccdd1234.jpg!heading" />',
				"https://img.36krcdn.com/hsossms/20261204/v2_aabbccdd1234.jpg?x-oss-process=image/resize,w_1200",
			),
		).toBe(true);

		// Different images with generic names must NOT false-positive
		expect(
			contentContainsImageUrl(
				'<img src="https://example.com/a/cover.jpg" />',
				"https://example.com/b/cover.jpg",
			),
		).toBe(false);
	});

	it("extracts podcast audio enclosures and parses itunes:duration formats", () => {
		expect(parseItunesDuration("01:23:45")).toBe(5025);
		expect(parseItunesDuration("45:12")).toBe(2712);
		expect(parseItunesDuration("3600")).toBe(3600);
		expect(parseItunesDuration("125.6")).toBe(126);
		expect(parseItunesDuration("0")).toBeNull();
		expect(parseItunesDuration("invalid")).toBeNull();

		const podcastXml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:media="http://search.yahoo.com/mrss/">
				<channel>
					<title>Engineering Podcast</title>
					<link>https://pod.example.com/</link>
					<item>
						<guid>ep-1</guid>
						<title>Episode 1: Workers</title>
						<link>https://pod.example.com/ep1</link>
						<description><![CDATA[<p>Show notes for episode 1.</p>]]></description>
						<enclosure url="https://cdn.pod.example.com/ep1.mp3" type="audio/mpeg" length="52428800" />
						<itunes:duration>01:05:30</itunes:duration>
					</item>
					<item>
						<guid>ep-2</guid>
						<title>Episode 2: Media Audio</title>
						<link>https://pod.example.com/ep2</link>
						<description><![CDATA[<p>Show notes for episode 2.</p>]]></description>
						<media:content url="https://cdn.pod.example.com/ep2.m4a" medium="audio" duration="1845" />
					</item>
				</channel>
			</rss>`;

		const parsed = parseFeedText(podcastXml, "https://pod.example.com/feed.xml");
		expect(parsed.items[0].enclosureUrl).toBe("https://cdn.pod.example.com/ep1.mp3");
		expect(parsed.items[0].enclosureType).toBe("audio/mpeg");
		expect(parsed.items[0].enclosureDuration).toBe(3930);

		expect(parsed.items[1].enclosureUrl).toBe("https://cdn.pod.example.com/ep2.m4a");
		expect(parsed.items[1].enclosureType).toBe("audio/mp4");
		expect(parsed.items[1].enclosureDuration).toBe(1845);
	});

	it("computes word_count excluding <pre> code blocks, reading_time_min, and cover_image_url", () => {
		const codeBlock = `<pre><code class="language-ts">${"const value = computeThing(arg1, arg2);\n".repeat(40)}</code></pre>`;
		const proseWords = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");
		const html = `<p>${proseWords}</p>${codeBlock}<p><img data-inline="true" src="https://cdn.example.com/emoji.png" /><img src="https://cdn.example.com/real-cover.jpg" width="1200" height="630" /></p>`;

		const meta = computeArticleDisplayMetadata(html, { baseUrl: "https://blog.example.com/post" });
		expect(meta.wordCount).toBe(300);
		expect(meta.readingTimeMin).toBe(2); // Math.ceil(300 / 260) === 2
		expect(meta.coverImageUrl).toBe("https://cdn.example.com/real-cover.jpg");
	});
});

describe("AI Service: Summary Cleanup, No-JSON-Leak TLDR & Bilingual Translation Fixes", () => {
	beforeAll(async () => {
		await applyAllMigrations(env.DB);
	});

	beforeEach(async () => {
		await resetTables(env.DB);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("never leaks raw JSON into tldr when parsed JSON has empty tldr, and cleans points", async () => {
		expect(normalizeAiTldr("", '{"tldr":"","points":["a"],"score":4}')).toBe("");
		expect(normalizeAiTldr("   ", '```json\n{"tldr":""}\n```')).toBe("");
		expect(normalizeAiTldr('{"tldr":"nested"}', '{"tldr":""}')).toBe("");
		expect(normalizeAiTldr("", "Clean plain text summary fallback.")).toBe("Clean plain text summary fallback.");

		expect(cleanAiPoint("- **核心突破**：吞吐量翻倍")).toBe("**核心突破**：吞吐量翻倍");
		expect(cleanAiPoint("* 性能提升 40%**")).toBe("性能提升 40%");
		expect(cleanAiPoint("• 1. **支持边缘缓存**: 延迟大幅降低**")).toBe("**支持边缘缓存**: 延迟大幅降低");
		expect(cleanAiPoint("2) **未闭合加粗标题：说明文本")).toBe("未闭合加粗标题：说明文本");
		expect(normalizeAiPoints(["- First item**", "1. Second item", "  ", "* First item"], 4)).toEqual([
			"First item",
			"Second item",
		]);

		const mockEnv = makeMockEnv({
			AI: {
				run: vi.fn().mockResolvedValue({
					choices: [
						{
							message: {
								content: JSON.stringify({
									title_zh: "测试标题",
									tldr: "",
									points: ["- **要点一**：内容 A**", "1. 要点二：内容 B", "• 要点三"],
									tags: ["Workers"],
									score: 4,
									content_type: "engineering",
								}),
							},
							finish_reason: "stop",
						},
					],
				}),
			} as unknown as Env["AI"],
		});

		const summary = await summarizeArticleContent(mockEnv, {
			id: "art-sum-1",
			title: "Test Summary Cleanup",
			contentHtml: "<p>This is a detailed engineering article about Cloudflare Workers performance.</p>",
		});

		expect(summary.tldr).toBe("");
		expect(summary.tldr).not.toContain("{");
		expect(summary.points).toEqual(["**要点一**：内容 A", "要点二：内容 B", "要点三"]);
	});

	it("omits missed translation blocks without echoing original text, uses canonical R2 fallback, and escapes excerpt", async () => {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO feeds (id, type, title, feed_url, created_at, updated_at) VALUES (?, 'rss', ?, ?, ?, ?)",
			).bind("f-tr", "English Tech", "https://eng.example.com/rss", now, now),
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, published_at, fetched_at, excerpt, content_r2_key, fulltext_status, ai_status
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'rss', 'done')`,
			).bind(
				"a-canon",
				"f-tr",
				"g-canon",
				"https://eng.example.com/canon",
				"Canonical Full Article",
				now,
				now,
				"Short excerpt only",
				"articles/f-tr/a-canon/content.html",
			),
			// Collapsed duplicate with NO own content_r2_key pointing to a-canon
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, published_at, fetched_at, excerpt, content_r2_key, canonical_article_id, dedup_state, fulltext_status, ai_status
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'duplicate', 'rss', 'skipped')`,
			).bind(
				"a-dup",
				"f-tr",
				"g-dup",
				"https://eng.example.com/dup",
				"Collapsed Duplicate Article",
				now,
				now,
				"Tiny duplicate excerpt",
				"a-canon",
			),
			// Article with missing R2 content and generic <T> in excerpt
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, published_at, fetched_at, excerpt, content_r2_key, fulltext_status, ai_status
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'rss', 'skipped')`,
			).bind(
				"a-excerpt-only",
				"f-tr",
				"g-exc",
				"https://eng.example.com/exc",
				"Generic Excerpt",
				now,
				now,
				"Rust Vec<T> and Option<String> survive escaping in translation fallback.",
			),
		]);

		await env.BUCKET.put(
			"articles/f-tr/a-canon/content.html",
			"<p>First full paragraph from canonical article about distributed systems.</p><p>Second paragraph intentionally omitted by LLM response.</p><p>Third paragraph translated cleanly into Chinese.</p>",
		);

		const aiRunMock = vi.fn().mockImplementation(async (_model: string, input: { messages: Array<{ content: string }> }) => {
			const userMsg = input.messages[1]?.content || "";
			if (userMsg.includes("First full paragraph")) {
				// Intentionally omit b1 and return empty string for b1 to verify NO original-text echo!
				return {
					choices: [
						{
							message: {
								content: JSON.stringify({
									translations: {
										b0: "来自主文章的关于分布式系统的第一段完整内容。",
										b1: "",
										b2: "第三段清晰地翻译成了中文。",
									},
								}),
							},
						},
					],
				};
			}
			// Excerpt-only article check: verify `<T>` was preserved in block text sent to LLM
			expect(userMsg).toContain("Vec<T>");
			expect(userMsg).toContain("Option<String>");
			return {
				choices: [
					{
						message: {
							content: JSON.stringify({
								translations: {
									b0: "Rust 的 Vec<T> 和 Option<String> 在转义回退中得以保留。",
								},
							}),
						},
					},
				],
			};
		});

		const mockEnv = makeMockEnv({
			AI: { run: aiRunMock } as unknown as Env["AI"],
		});

		// 1. Translating collapsed duplicate reads canonical's R2 content and omits missed b1
		const dupTranslation = await translateArticleBilingual(mockEnv, "a-dup", { force: true });
		expect(dupTranslation.total_blocks).toBe(3);
		expect(dupTranslation.truncated).toBe(false);
		expect(dupTranslation.blocks?.b0).toBe("来自主文章的关于分布式系统的第一段完整内容。");
		expect(dupTranslation.blocks?.b1).toBeUndefined();
		expect(dupTranslation.blocks?.b2).toBe("第三段清晰地翻译成了中文。");
		expect(dupTranslation.segments.map((s) => s.id)).toEqual(["b0", "b2"]);

		// Verify persisted R2 JSON also carries total_blocks & truncated
		const cachedObj = await env.BUCKET.get("articles/f-tr/a-dup/translation-zh-CN.json");
		expect(cachedObj).not.toBeNull();
		const cachedJson = (await cachedObj!.json()) as ArticleTranslation;
		expect(cachedJson.total_blocks).toBe(3);
		expect(cachedJson.truncated).toBe(false);
		expect(cachedJson.blocks?.b1).toBeUndefined();

		// 2. Excerpt-only article preserves `<T>` instead of stripping it as an HTML tag
		const excTranslation = await translateArticleBilingual(mockEnv, "a-excerpt-only", { force: true });
		expect(excTranslation.total_blocks).toBe(1);
		expect(excTranslation.truncated).toBe(false);
		expect(excTranslation.blocks?.b0).toContain("Vec&lt;T&gt;");
	});

	it("caps bilingual translation at 240 blocks and reports total_blocks + truncated in R2 and SSE done event", async () => {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO feeds (id, type, title, feed_url, created_at, updated_at) VALUES (?, 'rss', ?, ?, ?, ?)",
			).bind("f-long", "Long Form", "https://long.example.com/rss", now, now),
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, published_at, fetched_at, excerpt, content_r2_key, fulltext_status, ai_status
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'fetched', 'done')`,
			).bind(
				"a-long",
				"f-long",
				"g-long",
				"https://long.example.com/post",
				"Very Long Essay",
				now,
				now,
				"Long essay excerpt",
				"articles/f-long/a-long/content.html",
			),
		]);

		const totalParagraphs = MAX_TRANSLATABLE_BLOCKS + 15; // 255 blocks
		const longHtml = Array.from(
			{ length: totalParagraphs },
			(_, i) => `<p>Paragraph number ${i} discussing Cloudflare Workers architecture in English.</p>`,
		).join("\n");
		await env.BUCKET.put("articles/f-long/a-long/content.html", longHtml);

		const aiRunMock = vi.fn().mockImplementation(async (_model: string, input: { messages: Array<{ content: string }> }) => {
			const userMsg = input.messages[1]?.content || "";
			const ids = Array.from(userMsg.matchAll(/\[(b\d+)\]/g), (m) => m[1]);
			const translations: Record<string, string> = {};
			for (const id of ids) {
				translations[id] = `译文 ${id}`;
			}
			return {
				choices: [{ message: { content: JSON.stringify({ translations }) } }],
			};
		});

		const mockEnv = makeMockEnv({
			AI: { run: aiRunMock } as unknown as Env["AI"],
		});

		const ctx = createExecutionContext();
		const res = await app.fetch(
			new Request("http://localhost/api/articles/a-long/translate?force=true", {
				method: "POST",
				headers: { Accept: "text/event-stream" },
			}),
			mockEnv,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		const sseText = await res.text();
		const doneMatch = /event: done\ndata: (.+)\n/.exec(sseText);
		expect(doneMatch).not.toBeNull();
		const donePayload = JSON.parse(doneMatch![1]) as ArticleTranslation;
		expect(donePayload.total_blocks).toBe(255);
		expect(donePayload.truncated).toBe(true);
		expect(Object.keys(donePayload.blocks || {}).length).toBe(240);
		expect(donePayload.segments.length).toBe(240);
	});
});

describe("Settings: reader_prefs default and validation", () => {
	beforeAll(async () => {
		await applyAllMigrations(env.DB);
	});

	beforeEach(async () => {
		await resetTables(env.DB);
	});

	it("exposes reader_prefs default and validates JSON object <= 4096 bytes", async () => {
		expect(DEFAULT_SETTINGS.reader_prefs).toBe("");
		expect(ALLOWED_SETTING_KEYS.has("reader_prefs")).toBe(true);

		expect(isValidReaderPrefs("")).toBe(true);
		expect(isValidReaderPrefs('{"paperTheme":"sepia","fontSize":"lg"}')).toBe(true);
		expect(isValidReaderPrefs("{invalid json")).toBe(false);
		expect(isValidReaderPrefs("[1,2,3]")).toBe(false);
		expect(isValidReaderPrefs('"string-only"')).toBe(false);
		expect(isValidReaderPrefs("null")).toBe(false);
		expect(isValidReaderPrefs(JSON.stringify({ pad: "x".repeat(4100) }))).toBe(false);
		expect(normalizeReaderPrefs("not-json")).toBe("");

		const initial = await getAppSettings(env);
		expect(initial.reader_prefs).toBe("");

		// Persist valid JSON prefs
		const validPrefs = JSON.stringify({ paperTheme: "sepia", fontSize: "lg", codeWrap: true });
		const updated = await updateAppSettings(env, { reader_prefs: validPrefs });
		expect(updated.reader_prefs).toBe(validPrefs);

		// Invalid updates must be rejected without clobbering existing valid prefs
		const afterInvalidJson = await updateAppSettings(env, { reader_prefs: "{broken" });
		expect(afterInvalidJson.reader_prefs).toBe(validPrefs);

		const afterArray = await updateAppSettings(env, { reader_prefs: '["a","b"]' });
		expect(afterArray.reader_prefs).toBe(validPrefs);

		const afterOversized = await updateAppSettings(env, {
			reader_prefs: JSON.stringify({ huge: "a".repeat(4200) }),
		});
		expect(afterOversized.reader_prefs).toBe(validPrefs);

		// Clearing with empty string succeeds
		const cleared = await updateAppSettings(env, { reader_prefs: "" });
		expect(cleared.reader_prefs).toBe("");
	});
});

describe("Routes & End-to-End Pipeline: Metadata, Cover Proxy, Excerpt Escaping, Refresh & Fulltext Backfill", () => {
	beforeAll(async () => {
		await applyAllMigrations(env.DB);
	});

	beforeEach(async () => {
		await resetTables(env.DB);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("escapes <T> excerpt fallback and returns proxied cover_image_url + display/enclosure metadata in list & detail routes", async () => {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO feeds (id, type, title, feed_url, site_url, icon_url, created_at, updated_at) VALUES (?, 'rss', ?, ?, ?, ?, ?, ?)",
			).bind(
				"f-meta",
				"Podcast & Blog",
				"https://podblog.example.com/rss.xml",
				"https://podblog.example.com",
				"https://podblog.example.com/favicon.ico",
				now,
				now,
			),
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, published_at, fetched_at, excerpt,
					content_r2_key, fulltext_status, ai_status,
					word_count, reading_time_min, cover_image_url,
					enclosure_url, enclosure_type, enclosure_duration
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'rss', 'done', ?, ?, ?, ?, ?, ?)`,
			).bind(
				"a-meta-1",
				"f-meta",
				"g-meta-1",
				"https://podblog.example.com/posts/generics",
				"TypeScript Array<T> Deep Dive",
				now,
				now,
				"Understanding Array<T> & <script>alert(1)</script> safely.",
				520,
				2,
				"https://cdn.podblog.example.com/covers/hero.jpg",
				"https://cdn.podblog.example.com/audio/ep10.mp3",
				"audio/mpeg",
				2410,
			),
		]);

		const mockEnv = makeMockEnv();
		const ctx1 = createExecutionContext();
		const listRes = await app.fetch(new Request("http://localhost/api/articles?limit=10"), mockEnv, ctx1);
		await waitOnExecutionContext(ctx1);
		expect(listRes.status).toBe(200);
		const listBody = (await listRes.json()) as { articles: ArticleSummary[] };
		expect(listBody.articles).toHaveLength(1);
		const listed = listBody.articles[0];
		expect(listed.word_count).toBe(520);
		expect(listed.reading_time_min).toBe(2);
		expect(listed.cover_image_url).toMatch(/^\/api\/image-proxy\?url=/);
		expect(listed.cover_image_url).toContain(encodeURIComponent("https://cdn.podblog.example.com/covers/hero.jpg"));
		expect(listed.cover_image_url).toContain("&sig=");
		expect(listed.enclosure_url).toBe("https://cdn.podblog.example.com/audio/ep10.mp3");
		expect(listed.enclosure_type).toBe("audio/mpeg");
		expect(listed.enclosure_duration).toBe(2410);

		const ctx2 = createExecutionContext();
		const detailRes = await app.fetch(new Request("http://localhost/api/articles/a-meta-1"), mockEnv, ctx2);
		await waitOnExecutionContext(ctx2);
		expect(detailRes.status).toBe(200);
		const detailBody = (await detailRes.json()) as { article: ArticleDetail };
		expect(detailBody.article.word_count).toBe(520);
		expect(detailBody.article.reading_time_min).toBe(2);
		expect(detailBody.article.cover_image_url).toMatch(/^\/api\/image-proxy\?url=/);
		expect(detailBody.article.enclosure_url).toBe("https://cdn.podblog.example.com/audio/ep10.mp3");
		expect(detailBody.article.enclosure_type).toBe("audio/mpeg");
		expect(detailBody.article.enclosure_duration).toBe(2410);
		// Escaped excerpt fallback: <T> and <script> are safely entity-encoded
		expect(detailBody.article.content_html).toContain("Array&lt;T&gt;");
		expect(detailBody.article.content_html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(detailBody.article.content_html).not.toContain("<script>");
	});

	it("persists display/enclosure metadata on refreshFeed and resets stale AI state on refreshSingleArticle", async () => {
		const feed = makeTestFeed({
			id: "f-sync",
			feed_url: "https://sync.example.com/rss.xml",
			site_url: "https://sync.example.com",
			fulltext_mode: "off",
		});
		const now = Math.floor(Date.now() / 1000);
		await env.DB.prepare(
			`INSERT INTO feeds (id, type, title, feed_url, site_url, fulltext_mode, ai_summary_enabled, dedup_mode, created_at, updated_at)
			 VALUES (?, 'rss', ?, ?, ?, 'off', 0, 'disabled', ?, ?)`,
		)
			.bind(feed.id, feed.title, feed.feed_url, feed.site_url, now, now)
			.run();

		const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:media="http://search.yahoo.com/mrss/">
				<channel>
					<title>Sync Feed</title>
					<link>https://sync.example.com/</link>
					<item>
						<guid>sync-1</guid>
						<title><![CDATA[Episode&#8217;s Notes &mdash; Live]]></title>
						<link>https://sync.example.com/ep1</link>
						<description><![CDATA[<p>${"Cloudflare Workers edge compute architecture ".repeat(40)}</p>]]></description>
						<media:content url="https://cdn.sync.example.com/hero-large.jpg" medium="image" width="1280" />
						<enclosure url="https://cdn.sync.example.com/ep1.mp3" type="audio/mpeg" />
						<itunes:duration>20:30</itunes:duration>
					</item>
				</channel>
			</rss>`;

		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			return new Response(rssXml, {
				status: 200,
				headers: { "content-type": "application/rss+xml; charset=utf-8" },
			});
		});

		const mockEnv = makeMockEnv();
		const res = await refreshFeed(mockEnv, feed, { force: true, runSemanticBarrier: false });
		expect(res.status).toBe("updated");
		expect(res.insertedCount).toBe(1);

		const inserted = await env.DB.prepare(
			`SELECT id, title, word_count, reading_time_min, cover_image_url, enclosure_url, enclosure_type, enclosure_duration
			 FROM articles WHERE feed_id = ?`,
		)
			.bind(feed.id)
			.first<{
				id: string;
				title: string;
				word_count: number | null;
				reading_time_min: number | null;
				cover_image_url: string | null;
				enclosure_url: string | null;
				enclosure_type: string | null;
				enclosure_duration: number | null;
			}>();

		expect(inserted).not.toBeNull();
		expect(inserted!.title).toBe("Episode’s Notes — Live");
		expect(inserted!.word_count).toBeGreaterThanOrEqual(160);
		expect(inserted!.reading_time_min).toBe(1);
		expect(inserted!.cover_image_url).toBe("https://cdn.sync.example.com/hero-large.jpg");
		expect(inserted!.enclosure_url).toBe("https://cdn.sync.example.com/ep1.mp3");
		expect(inserted!.enclosure_type).toBe("audio/mpeg");
		expect(inserted!.enclosure_duration).toBe(1230);

		// Seed stale AI fields, then call refreshSingleArticle and confirm complete AI reset + metadata update
		await env.DB.prepare(
			`UPDATE articles SET
				ai_tldr = 'Stale TLDR',
				ai_points_json = '["Old point"]',
				ai_tags_json = '["OldTag"]',
				ai_meta_json = '{"verdict":"stale"}',
				ai_score = 5,
				ai_score_100 = 92,
				ai_status = 'done',
				word_count = 1,
				reading_time_min = 99
			 WHERE id = ?`,
		)
			.bind(inserted!.id)
			.run();

		const singleRes = await refreshSingleArticle(mockEnv, inserted!.id);
		expect(singleRes?.updated).toBe(true);
		expect(singleRes?.source).toBe("rss");

		const afterRefresh = await env.DB.prepare(
			`SELECT ai_tldr, ai_points_json, ai_tags_json, ai_meta_json, ai_score, ai_score_100, ai_status,
			        word_count, reading_time_min, cover_image_url
			 FROM articles WHERE id = ?`,
		)
			.bind(inserted!.id)
			.first<{
				ai_tldr: string | null;
				ai_points_json: string | null;
				ai_tags_json: string | null;
				ai_meta_json: string | null;
				ai_score: number | null;
				ai_score_100: number | null;
				ai_status: string;
				word_count: number | null;
				reading_time_min: number | null;
				cover_image_url: string | null;
			}>();

		expect(afterRefresh).toEqual({
			ai_tldr: null,
			ai_points_json: "[]",
			ai_tags_json: "[]",
			ai_meta_json: null,
			ai_score: null,
			ai_score_100: null,
			ai_status: "pending",
			word_count: inserted!.word_count,
			reading_time_min: 1,
			cover_image_url: "https://cdn.sync.example.com/hero-large.jpg",
		});
	});

	it("updates word_count, reading_time_min, cover_image_url and backfills missing author on POST /api/articles/:id/fulltext", async () => {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO feeds (id, type, title, feed_url, site_url, fulltext_mode, created_at, updated_at) VALUES (?, 'rss', ?, ?, ?, 'auto', ?, ?)",
			).bind("f-ft", "Fulltext Blog", "https://ft.example.com/rss", "https://ft.example.com", now, now),
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, author, published_at, fetched_at, excerpt,
					content_r2_key, fulltext_status, ai_status, word_count, reading_time_min, cover_image_url
				) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'rss', 'pending', 10, 1, NULL)`,
			).bind(
				"a-ft-1",
				"f-ft",
				"g-ft-1",
				"https://ft.example.com/posts/deep-dive",
				"Deep Dive Fulltext",
				now,
				now,
				"Short RSS snippet...",
				"articles/f-ft/a-ft-1/content.html",
			),
		]);
		await env.BUCKET.put("articles/f-ft/a-ft-1/content.html", "<p>Short RSS snippet...</p>");

		const longArticleBody = Array.from(
			{ length: 6 },
			(_, idx) =>
				`<p>Section ${idx + 1}: ${"Cloudflare Workers runtime isolation and performance benchmarking details across global edge nodes. ".repeat(6)}</p>`,
		).join("\n");
		const fullPageHtml = `<!DOCTYPE html>
			<html lang="en">
			<head>
				<meta charset="utf-8" />
				<meta name="author" content="Alice &amp; Bob" />
				<title>Deep Dive Fulltext</title>
			</head>
			<body>
				<article>
					<h1>Deep Dive Fulltext</h1>
					<p class="byline">By Alice &amp; Bob</p>
					<figure><img src="https://cdn.ft.example.com/fulltext-cover.webp" width="1200" height="630" alt="cover" /></figure>
					${longArticleBody}
				</article>
			</body>
			</html>`;

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(fullPageHtml, {
				status: 200,
				headers: { "content-type": "text/html; charset=utf-8" },
			}),
		);

		const mockEnv = makeMockEnv();
		const ctx = createExecutionContext();
		const res = await app.fetch(
			new Request("http://localhost/api/articles/a-ft-1/fulltext", { method: "POST" }),
			mockEnv,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { result: { updated: boolean; status: string } };
		expect(body.result.updated).toBe(true);
		expect(body.result.status).toBe("fetched");

		const row = await env.DB.prepare(
			"SELECT author, word_count, reading_time_min, cover_image_url FROM articles WHERE id = ?",
		)
			.bind("a-ft-1")
			.first<{
				author: string | null;
				word_count: number | null;
				reading_time_min: number | null;
				cover_image_url: string | null;
			}>();

		expect(row).not.toBeNull();
		expect(row!.author).toBe("Alice & Bob");
		expect(row!.word_count).toBeGreaterThan(260);
		expect(row!.reading_time_min).toBeGreaterThanOrEqual(2);
		expect(row!.cover_image_url).toBe("https://cdn.ft.example.com/fulltext-cover.webp");
	});

	it("pins more than 12 images (up to 30) to R2 when starring an article", async () => {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO feeds (id, type, title, feed_url, created_at, updated_at) VALUES (?, 'rss', ?, ?, ?, ?)",
			).bind("f-pin", "Gallery Feed", "https://gallery.example.com/rss", now, now),
			env.DB.prepare(
				`INSERT INTO articles (
					id, feed_id, guid, url, title, published_at, fetched_at, excerpt, content_r2_key, fulltext_status, ai_status
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'rss', 'done')`,
			).bind(
				"a-pin-1",
				"f-pin",
				"g-pin-1",
				"https://gallery.example.com/post-1",
				"Photo Essay",
				now,
				now,
				"Photo essay excerpt",
				"articles/f-pin/a-pin-1/content.html",
			),
		]);

		const imgsHtml = Array.from(
			{ length: 16 },
			(_, i) => `<p><img src="https://img.gallery.example.com/pic-${i + 1}.png" /></p>`,
		).join("\n");
		await env.BUCKET.put("articles/f-pin/a-pin-1/content.html", imgsHtml);

		// Minimal valid 1x1 PNG bytes so magic-byte sniffing succeeds
		const pngBytes = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
			0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
			0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
			0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
			0x42, 0x60, 0x82,
		]);
		const fetchedUrls: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
			fetchedUrls.push(url);
			return new Response(pngBytes, {
				status: 200,
				headers: { "content-type": "image/png" },
			});
		});

		const mockEnv = makeMockEnv();
		const ctx = createExecutionContext();
		const res = await app.fetch(
			new Request("http://localhost/api/articles/a-pin-1", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ is_starred: true }),
			}),
			mockEnv,
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		expect(fetchedUrls.length).toBe(16);
	});
});
