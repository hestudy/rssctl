import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import migration0001 from "../migrations/0001_init.sql?raw";
import migration0002 from "../migrations/0002_noise_reduction.sql?raw";
import migration0003 from "../migrations/0003_d1_query_indexes.sql?raw";
import migration0004 from "../migrations/0004_ai_enrichment_v2.sql?raw";
import migration0005 from "../migrations/0005_article_dedup.sql?raw";
import migration0006 from "../migrations/0006_reader_display_metadata.sql?raw";
import migration0007 from "../migrations/0007_implicit_feedback.sql?raw";
import migration0008 from "../migrations/0008_d1_read_optimization.sql?raw";
import migration0009 from "../migrations/0009_d1_write_optimization.sql?raw";
import {
	buildSemanticCard,
	canonicalizeUrl,
	computeArticleFingerprint,
	computeCanonicalQualityScore,
	computeContentHash,
	computeSimHash64,
	cosineSimilarity,
	type DedupFeedMeta,
	type DedupIncomingItem,
	extractCommentsUrl,
	extractTitleBigrams,
	hammingDistance64,
	hasNumericOrSeriesConflict,
	isAggregatorDiscussionUrl,
	isEligibleTitleForDedup,
	isSafeCanonicalRedirect,
	jaccardSimilarity,
	linkAsDuplicate,
	matchAndClusterBatch,
	normalizeTitleForDedup,
	promoteClusterCanonical,
	pruneExpiredDedupVectors,
	recheckCanonicalAfterFulltext,
	repairClustersBeforeFeedDelete,
	runDedupBackfill,
	runSemanticDedupBatch,
	sweepDuplicateCanonicals,
	unmergeArticle,
} from "../src/worker/services/dedup";
import { getAppSettings, updateAppSettings } from "../src/worker/services/settings";

/** Splits SQL migration text into executable statements while preserving BEGIN...END trigger blocks. */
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
	for (const sql of [migration0001, migration0002, migration0003, migration0004, migration0005, migration0006, migration0007, migration0008, migration0009]) {
		for (const stmt of splitSqlStatements(sql)) {
			// Skip PRAGMA foreign_keys inside prepared statements if unsupported; run all DDL/DML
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

describe("Dedup Layer 1: URL, Title & Content Normalization", () => {
	it("canonicalizes URLs by stripping tracking params while preserving identity params", () => {
		const u1 = canonicalizeUrl(
			"http://www.ifanr.com/1599999/?utm_source=rss&utm_medium=rss&fbclid=abc&from=timeline#section-2",
		);
		const u2 = canonicalizeUrl("https://m.ifanr.com/1599999?gclid=xyz&spm=1001");
		expect(u1).toBe("https://ifanr.com/1599999");
		expect(u2).toBe("https://ifanr.com/1599999");

		// Preserves identity params (?id=, ?p=, ?s=) and sorts deterministically
		const preserved = canonicalizeUrl("https://example.com/post?s=query&id=42&utm_campaign=fall&p=2");
		expect(preserved).toBe("https://example.com/post?id=42&p=2&s=query");

		// Preserves m.weibo.cn
		expect(canonicalizeUrl("https://m.weibo.cn/detail/123456?from=feed")).toBe("https://m.weibo.cn/detail/123456");
	});

	it("applies platform-specific canonicalizers (WeChat, arXiv, Zhihu, Bilibili, YouTube)", () => {
		expect(
			canonicalizeUrl(
				"http://mp.weixin.qq.com/s?__biz=MzA1&mid=2650&idx=1&sn=abc&chksm=999&scene=21#wechat_redirect",
			),
		).toBe("https://mp.weixin.qq.com/s?__biz=MzA1&idx=1&mid=2650");
		expect(canonicalizeUrl("https://mp.weixin.qq.com/s/ShortSlug123?from=singlemessage")).toBe(
			"https://mp.weixin.qq.com/s/ShortSlug123",
		);

		expect(canonicalizeUrl("https://arxiv.org/pdf/2501.12345v3.pdf")).toBe("https://arxiv.org/abs/2501.12345");
		expect(canonicalizeUrl("http://export.arxiv.org/abs/2501.12345v1")).toBe("https://arxiv.org/abs/2501.12345");

		expect(canonicalizeUrl("https://zhuanlan.zhihu.com/p/67890123?utm_id=0")).toBe(
			"https://zhuanlan.zhihu.com/p/67890123",
		);
		expect(canonicalizeUrl("https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007&p=1")).toBe(
			"https://bilibili.com/video/BV1xx411c7mD",
		);
		expect(canonicalizeUrl("https://www.bilibili.com/video/BV1xx411c7mD?p=3&vd_source=abc")).toBe(
			"https://bilibili.com/video/BV1xx411c7mD?p=3",
		);
		expect(canonicalizeUrl("https://youtu.be/dQw4w9WgXcQ?si=share123")).toBe(
			"https://youtube.com/watch?v=dQw4w9WgXcQ",
		);
		expect(canonicalizeUrl("https://m.youtube.com/shorts/dQw4w9WgXcQ?feature=share")).toBe(
			"https://youtube.com/watch?v=dQw4w9WgXcQ",
		);
	});

	it("identifies aggregator discussion URLs and validates safe canonical redirects", () => {
		expect(isAggregatorDiscussionUrl("https://news.ycombinator.com/item?id=42000001")).toBe(true);
		expect(isAggregatorDiscussionUrl("https://www.v2ex.com/t/1098765")).toBe(true);
		expect(isAggregatorDiscussionUrl("https://blog.cloudflare.com/workers-ai")).toBe(false);

		expect(
			extractCommentsUrl({
				url: "https://blog.cloudflare.com/post",
				contentHtml: '<p><a href="https://news.ycombinator.com/item?id=12345">Comments</a></p>',
			}),
		).toBe("https://news.ycombinator.com/item?id=12345");

		// Redirect safety checks
		expect(isSafeCanonicalRedirect("https://www.sspai.com/post/123", "https://sspai.com/post/123")).toBe(true);
		expect(isSafeCanonicalRedirect("https://plink.anyfeeder.com/sspai/1", "https://sspai.com/post/123")).toBe(true);
		expect(isSafeCanonicalRedirect("https://sspai.com/post/123", "https://sspai.com/")).toBe(false);
		expect(isSafeCanonicalRedirect("https://sspai.com/post/123", "https://sspai.com/login?next=/post/123")).toBe(false);
		expect(isSafeCanonicalRedirect("https://sspai.com/post/123", "https://evil-hijack.example/post/123")).toBe(false);
	});

	it("normalizes titles, preserves issue digits, and applies entropy gates", () => {
		expect(normalizeTitleForDedup("【快讯】Cloudflare 发布 Workers AI 新特性 - IT之家")).toBe(
			normalizeTitleForDedup("Cloudflare 发布 Workers AI 新特性 | 36氪"),
		);
		// Preserves digits so weekly issues never collide
		expect(normalizeTitleForDedup("科技爱好者周刊（第 345 期）")).not.toBe(
			normalizeTitleForDedup("科技爱好者周刊（第 346 期）"),
		);

		expect(isEligibleTitleForDedup("Untitled", "exact")).toBe(false);
		expect(isEligibleTitleForDedup("早报", "exact")).toBe(false);
		expect(isEligibleTitleForDedup("AI News", "exact")).toBe(false);
		expect(isEligibleTitleForDedup("Cloudflare Launches New Distributed Vectorize Pipeline", "exact")).toBe(true);
		expect(isEligibleTitleForDedup("Cloudflare 推出新一代分布式边缘数据库架构深度解析", "fuzzy")).toBe(true);
	});

	it("computes normalized content hash with 120-char/30-word gate and newsletter boilerplate stripping", async () => {
		const shortRes = await computeContentHash("<p>Read more...</p>");
		expect(shortRes.hash).toBeNull();

		const body =
			"Cloudflare Workers now supports high-throughput distributed deduplication pipelines across D1 SQLite databases, R2 object storage, and Workflows durable execution. Engineering teams can combine canonical URL hashing with 64-bit SimHash fingerprints and multilingual embeddings to remove syndicated reposts cleanly.";
		const resA = await computeContentHash(`<article><p>${body}</p></article>`);
		const resB = await computeContentHash(
			`<div><p>${body}</p><footer>Unsubscribe from this newsletter at any time.</footer></div>`,
		);
		expect(resA.hash).not.toBeNull();
		expect(resA.hash).toBe(resB.hash);
	});
});

describe("Dedup Layer 2: SimHash64, CJK+EN Jaccard & Numeric/Series Conflict Guard", () => {
	it("produces close SimHash64 Hamming distance for lightly-edited Chinese & English reposts", () => {
		const baseZh = [
			"近日，云计算基础设施厂商发布了全新的边缘计算运行时升级方案，大幅降低了全球分布式应用在冷启动和数据库查询上的尾延迟。工程师们在基准测试中发现，结合本地索引与批处理写入后，吞吐量提升了三倍以上，同时保持了极低的内存占用。",
			"架构团队在技术博客中详细拆解了请求调度与存储引擎的协同优化：通过将高频读路径下沉到边缘节点的覆盖索引，并将异步富文本解析与摘要生成交由持久化工作流编排，系统在面对突发流量时依然能够维持稳定的毫秒级响应。",
			"此外，新版本还引入了针对多语言内容流的分层指纹校验机制，能够在文章入库前精准识别跨站点转载与带有追踪参数的重复链接，从而显著减少重复计算开销与存储冗余，为个人与团队订阅源管理提供更高信噪比的阅读体验。",
		].join("\n");
		const editedZh = `本文首发于科技前沿。\n${baseZh}\n欢迎关注公众号。`;
		const unrelatedZh = [
			"今年秋季的消费电子展会上，多家新能源车企展示了最新的固态电池快充技术和智能座舱交互系统。根据现场公布的实测数据，新款车型在零下二十度低温环境下依然能够实现十分钟补能四百公里，预计明年正式量产交付。",
			"在自动驾驶感知方案方面，厂商普遍转向纯视觉与端到端大模型融合架构，减少了对昂贵激光雷达硬件的依赖。业内分析师认为，随着供应链成本持续下探，高阶辅助驾驶功能将在十五万元级别的家用车型中加速普及。",
		].join("\n");

		const shBase = computeSimHash64("边缘计算运行时升级方案发布", baseZh);
		const shEdited = computeSimHash64("边缘计算运行时升级方案发布", editedZh);
		const shOther = computeSimHash64("固态电池快充技术亮相秋季展会", unrelatedZh);

		expect(shBase).not.toBeNull();
		expect(shEdited).not.toBeNull();
		expect(shOther).not.toBeNull();
		expect(hammingDistance64(shBase!.hi, shBase!.lo, shEdited!.hi, shEdited!.lo)).toBeLessThanOrEqual(3);
		expect(hammingDistance64(shBase!.hi, shBase!.lo, shOther!.hi, shOther!.lo)).toBeGreaterThan(10);

		const baseEn = [
			"Cloudflare Workers developers often aggregate dozens of overlapping engineering blogs, release feeds, and news aggregators into a single personal reader. Without cross-feed deduplication, syndicated articles with tracking query parameters or mirrored syndication feeds repeatedly consume storage, full-text extraction budgets, and AI summarization quotas. By combining deterministic canonical URL normalization with 64-bit SimHash body fingerprints and multilingual semantic embeddings, a lightweight serverless pipeline can cluster duplicate stories cleanly inside edge CPU limits while preserving original source attribution.",
			"In production deployments running on D1 SQLite and R2 object storage, batching database queries and keeping sliding time windows bounded ensures predictable latency and free-tier compatibility. When multiple feeds publish the same announcement within a single polling interval, deterministic canonical quality scoring elects the authoritative primary source, retains aggregator discussion links, and prevents redundant workflow executions across downstream summarization and translation stages.",
		].join("\n");
		const editedEn = `Originally published on DevBlog.\n${baseEn}\nSubscribe for updates.`;
		const unrelatedEn =
			"Astronomers using the James Webb Space Telescope have observed unexpected carbon-rich dust clouds forming around ancient binary star systems in the outer halo of the Milky Way galaxy, challenging existing models of stellar nucleosynthesis and interstellar chemistry.";
		const shEnA = computeSimHash64("Serverless RSS Deduplication", baseEn);
		const shEnB = computeSimHash64("Serverless RSS Deduplication", editedEn);
		const shEnOther = computeSimHash64("JWST Stellar Dust Discovery", unrelatedEn);
		expect(hammingDistance64(shEnA!.hi, shEnA!.lo, shEnA!.hi, shEnA!.lo)).toBe(0);
		expect(hammingDistance64(shEnA!.hi, shEnA!.lo, shEnB!.hi, shEnB!.lo)).toBeLessThanOrEqual(5);
		expect(hammingDistance64(shEnA!.hi, shEnA!.lo, shEnOther!.hi, shEnOther!.lo)).toBeGreaterThan(12);

		// Short text gated to null
		expect(computeSimHash64("Short", "Too short body")).toBeNull();
	});

	it("matches CJK + EN title bigrams accurately and enforces numeric/series conflict guards", () => {
		const sA = extractTitleBigrams("OpenAI 正式发布 GPT-5 模型，全面支持原生智能体记忆");
		const sB = extractTitleBigrams("OpenAI 正式发布 GPT5 模型，支持原生智能体记忆能力");
		expect(jaccardSimilarity(sA, sB)).toBeGreaterThan(0.65);

		// Hard conflict guardrails
		expect(hasNumericOrSeriesConflict("科技爱好者周刊（第 345 期）", "科技爱好者周刊（第 346 期）")).toBe(true);
		expect(hasNumericOrSeriesConflict("Frontend Weekly #101", "Frontend Weekly #102")).toBe(true);
		expect(hasNumericOrSeriesConflict("每日科技早报 2026-12-01", "每日科技早报 2026-12-02")).toBe(true);
		expect(hasNumericOrSeriesConflict("React v19.1 Released", "React v19.2 Released")).toBe(true);
		expect(hasNumericOrSeriesConflict("苹果发布M5芯片MacBook Pro", "苹果发布M4芯片MacBook Pro")).toBe(true);
		expect(hasNumericOrSeriesConflict("OpenAI发布GPT-5模型", "OpenAI发布GPT-4模型")).toBe(true);
		expect(hasNumericOrSeriesConflict("Startup raises $10M Series A", "Startup raises $50M Series A")).toBe(true);

		// Matching numbers do NOT conflict
		expect(hasNumericOrSeriesConflict("OpenAI 正式发布 GPT-5 模型", "OpenAI 发布全新 GPT-5 模型")).toBe(false);
		expect(hasNumericOrSeriesConflict("科技爱好者周刊 第 345 期", "阮一峰：科技爱好者周刊（第345期）")).toBe(false);
	});

	it("ranks canonical quality scores according to source authority, tier, and content richness", () => {
		const originalScore = computeCanonicalQualityScore({
			sourceRole: "auto",
			feedTier: "core",
			feedUrl: "https://sspai.com/feed",
			feedSiteUrl: "https://sspai.com",
			articleUrl: "https://sspai.com/post/99999",
			fulltextStatus: "fetched",
			effectiveWords: 1200,
			author: "Author A",
			langHint: "zh",
			targetLanguage: "zh-CN",
		});
		const proxyScore = computeCanonicalQualityScore({
			sourceRole: "auto",
			feedTier: "normal",
			feedUrl: "https://plink.anyfeeder.com/ssapi/matrix",
			feedSiteUrl: "https://sspai.com/matrix",
			articleUrl: "https://sspai.com/post/99999",
			fulltextStatus: "rss",
			effectiveWords: 150,
			langHint: "zh",
			targetLanguage: "zh-CN",
		});
		const aggScore = computeCanonicalQualityScore({
			sourceRole: "aggregator",
			feedTier: "normal",
			feedUrl: "https://v2ex.com/index.xml",
			feedSiteUrl: "https://v2ex.com",
			articleUrl: "https://v2ex.com/t/1098765",
			fulltextStatus: "rss",
			effectiveWords: 80,
			langHint: "zh",
			targetLanguage: "zh-CN",
		});

		expect(originalScore).toBeGreaterThan(proxyScore + 15);
		expect(proxyScore).toBeGreaterThan(aggScore);
	});
});

describe("Dedup D1 Integration: Clustering, Mutations, Triggers, Semantic & Backfill", () => {
	beforeAll(async () => {
		await applyAllMigrations(env.DB);
	});

	beforeEach(async () => {
		await env.DB.batch([
			env.DB.prepare("DELETE FROM dedup_exclusions"),
			env.DB.prepare("DELETE FROM articles"),
			env.DB.prepare("DELETE FROM feeds"),
		]);
		await updateAppSettings(env, {
			dedup_enabled: "true",
			dedup_sensitivity: "balanced",
			dedup_window_hours: "72",
			dedup_keep_aggregator_links: "true",
			dedup_semantic_enabled: "true",
			dedup_llm_tiebreaker_enabled: "false",
		});
	});

	async function seedFeeds(): Promise<Map<string, DedupFeedMeta>> {
		const now = Math.floor(Date.now() / 1000);
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, dedup_mode, source_role, created_at, updated_at)
				 VALUES ('f-orig', 'rss', '少数派', 'https://sspai.com/feed', 'https://sspai.com', 'core', 'inherit', 'original', ?, ?)`,
			).bind(now, now),
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, dedup_mode, source_role, created_at, updated_at)
				 VALUES ('f-proxy', 'rss', '少数派 Matrix', 'https://plink.anyfeeder.com/ssapi/matrix', 'https://sspai.com/matrix', 'normal', 'inherit', 'auto', ?, ?)`,
			).bind(now, now),
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, dedup_mode, source_role, created_at, updated_at)
				 VALUES ('f-agg', 'rss', 'V2EX', 'https://v2ex.com/index.xml', 'https://v2ex.com', 'normal', 'inherit', 'aggregator', ?, ?)`,
			).bind(now, now),
			env.DB.prepare(
				`INSERT INTO feeds (id, type, title, feed_url, site_url, tier, dedup_mode, source_role, created_at, updated_at)
				 VALUES ('f-exempt', 'rss', 'Exempt Feed', 'https://exempt.example/rss', 'https://exempt.example', 'normal', 'disabled', 'auto', ?, ?)`,
			).bind(now, now),
		]);

		return new Map<string, DedupFeedMeta>([
			[
				"f-orig",
				{
					id: "f-orig",
					type: "rss",
					tier: "core",
					feed_url: "https://sspai.com/feed",
					site_url: "https://sspai.com",
					dedup_mode: "inherit",
					source_role: "original",
				},
			],
			[
				"f-proxy",
				{
					id: "f-proxy",
					type: "rss",
					tier: "normal",
					feed_url: "https://plink.anyfeeder.com/ssapi/matrix",
					site_url: "https://sspai.com/matrix",
					dedup_mode: "inherit",
					source_role: "auto",
				},
			],
			[
				"f-agg",
				{
					id: "f-agg",
					type: "rss",
					tier: "normal",
					feed_url: "https://v2ex.com/index.xml",
					site_url: "https://v2ex.com",
					dedup_mode: "inherit",
					source_role: "aggregator",
				},
			],
			[
				"f-exempt",
				{
					id: "f-exempt",
					type: "rss",
					tier: "normal",
					feed_url: "https://exempt.example/rss",
					site_url: "https://exempt.example",
					dedup_mode: "disabled",
					source_role: "auto",
				},
			],
		]);
	}

	it("persists and normalizes all 6 dedup settings via settings service", async () => {
		const initial = await getAppSettings(env);
		expect(initial.dedup_enabled).toBe("true");
		expect(initial.dedup_sensitivity).toBe("balanced");
		expect(initial.dedup_window_hours).toBe("72");
		expect(initial.dedup_keep_aggregator_links).toBe("true");
		expect(initial.dedup_semantic_enabled).toBe("true");
		expect(initial.dedup_llm_tiebreaker_enabled).toBe("false");

		const updated = await updateAppSettings(env, {
			dedup_enabled: "false",
			dedup_sensitivity: "aggressive",
			dedup_window_hours: "168",
			dedup_llm_tiebreaker_enabled: "true",
		});
		expect(updated.dedup_enabled).toBe("false");
		expect(updated.dedup_sensitivity).toBe("aggressive");
		expect(updated.dedup_window_hours).toBe("168");
		expect(updated.dedup_llm_tiebreaker_enabled).toBe("true");
	});

	it("resolves intra-batch races deterministically, respects dedup_mode=disabled and same-feed series guards", async () => {
		const feeds = await seedFeeds();
		const now = Math.floor(Date.now() / 1000);
		const longBody =
			"<p>这是一篇深度评测文章，详细介绍了一款跨平台 RSS 阅读器在边缘节点上如何构建去重与聚类流水线。我们从链接规范化、正文哈希、SimHash 局部敏感指纹以及多语言语义向量四个维度展开了系统测试与性能剖析。</p>";

		const items: DedupIncomingItem[] = [
			// Proxy arrives first in array, original arrives second — original MUST win as canonical!
			{
				id: "art-proxy",
				feedId: "f-proxy",
				guid: "proxy-1",
				url: "https://sspai.com/post/88888?utm_source=anyfeeder",
				title: "边缘计算 RSS 去重架构深度剖析",
				publishedAt: now - 60,
				fetchedAt: now,
				contentHtml: longBody,
				fulltextStatus: "rss",
			},
			{
				id: "art-orig",
				feedId: "f-orig",
				guid: "orig-1",
				url: "https://www.sspai.com/post/88888/",
				title: "边缘计算 RSS 去重架构深度剖析",
				publishedAt: now - 120,
				fetchedAt: now,
				contentHtml: longBody,
				fulltextStatus: "fetched",
			},
			// Exempt feed must NOT be folded
			{
				id: "art-exempt",
				feedId: "f-exempt",
				guid: "exempt-1",
				url: "https://sspai.com/post/88888",
				title: "边缘计算 RSS 去重架构深度剖析",
				publishedAt: now - 30,
				fetchedAt: now,
				contentHtml: longBody,
				fulltextStatus: "rss",
			},
			// Same-feed weekly issues must NOT merge
			{
				id: "art-week-1",
				feedId: "f-orig",
				guid: "week-345",
				url: "https://sspai.com/weekly/345",
				title: "科技爱好者周刊（第 345 期）：开源工具与边缘架构精选",
				publishedAt: now - 3600,
				fetchedAt: now,
				contentHtml: "<p>Weekly 345 content</p>",
				fulltextStatus: "rss",
			},
			{
				id: "art-week-2",
				feedId: "f-orig",
				guid: "week-346",
				url: "https://sspai.com/weekly/346",
				title: "科技爱好者周刊（第 346 期）：开源工具与边缘架构精选",
				publishedAt: now - 1800,
				fetchedAt: now,
				contentHtml: "<p>Weekly 346 content</p>",
				fulltextStatus: "rss",
			},
		];

		const res = await matchAndClusterBatch(env, items, feeds);
		expect(res.canonicalIds).toContain("art-orig");
		expect(res.canonicalIds).toContain("art-exempt");
		expect(res.canonicalIds).toContain("art-week-1");
		expect(res.canonicalIds).toContain("art-week-2");

		expect(res.duplicateIds).toEqual(["art-proxy"]);
		const dec = res.decisions.get("art-proxy");
		expect(dec?.matchedArticleId).toBe("art-orig");
		expect(dec?.reason).toBe("exact_url");
		expect(dec?.matchedSource).toBe("batch");
	});

	it("handles linkAsDuplicate, promoteClusterCanonical, unmergeArticle, exclusions & AFTER DELETE trigger", async () => {
		await seedFeeds();
		const now = Math.floor(Date.now() / 1000);

		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, content_r2_key,
				  fulltext_status, ai_tldr, ai_score, ai_status, is_read, is_starred)
				 VALUES ('a1', 'f-proxy', 'g1', 'https://sspai.com/post/1', 'Article One', ?, ?, 'short excerpt',
				  'articles/f-proxy/a1/content.html', 'fetched', 'Great TLDR', 5, 'done', 1, 0)`,
			).bind(now, now),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, content_r2_key,
				  fulltext_status, ai_status, is_read, is_starred)
				 VALUES ('a2', 'f-orig', 'g2', 'https://sspai.com/post/1?ref=rss', 'Article One', ?, ?, 'richer fulltext excerpt',
				  'articles/f-orig/a2/content.html', 'fetched', 'pending', 0, 0)`,
			).bind(now, now),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, content_r2_key,
				  fulltext_status, ai_status, is_read, is_starred)
				 VALUES ('a3', 'f-agg', 'g3', 'https://v2ex.com/t/1', 'Article One', ?, ?, 'v2ex blurb',
				  NULL, 'rss', 'pending', 0, 0)`,
			).bind(now, now),
		]);

		// Link a2 and a3 as duplicates of a1
		const { clusterId } = await linkAsDuplicate(env, {
			duplicateId: "a2",
			canonicalId: "a1",
			reason: "exact_url",
			score: 1.0,
		});
		await linkAsDuplicate(env, {
			duplicateId: "a3",
			canonicalId: "a1",
			reason: "title_sim",
			score: 0.92,
			clusterId,
		});

		const a1AfterLink = await env.DB.prepare(
			"SELECT dedup_state, dedup_sibling_count, is_read FROM articles WHERE id = 'a1'",
		).first<{ dedup_state: string; dedup_sibling_count: number; is_read: number }>();
		expect(a1AfterLink).toEqual({ dedup_state: "canonical", dedup_sibling_count: 2, is_read: 1 });

		// Duplicate inherited read state and skipped AI
		const a2AfterLink = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_state, ai_status, is_read FROM articles WHERE id = 'a2'",
		).first<{ canonical_article_id: string; dedup_state: string; ai_status: string; is_read: number }>();
		expect(a2AfterLink).toEqual({
			canonical_article_id: "a1",
			dedup_state: "duplicate",
			ai_status: "skipped",
			is_read: 1,
		});

		// Promote a2 to canonical -> copies AI summary & inherits is_read=1
		const prom = await promoteClusterCanonical(env, "a2", { force: true });
		expect(prom.promoted).toBe(true);
		expect(prom.copiedAiSummary).toBe(true);

		const a2Promoted = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_state, dedup_sibling_count, ai_tldr, ai_status, is_read FROM articles WHERE id = 'a2'",
		).first<{
			canonical_article_id: string | null;
			dedup_state: string;
			dedup_sibling_count: number;
			ai_tldr: string | null;
			ai_status: string;
			is_read: number;
		}>();
		expect(a2Promoted).toEqual({
			canonical_article_id: null,
			dedup_state: "canonical",
			dedup_sibling_count: 2,
			ai_tldr: "Great TLDR",
			ai_status: "done",
			is_read: 1,
		});

		// Unmerge a3 -> inserts dedup_exclusions & decrements canonical count to 1
		const unm = await unmergeArticle(env, "a3", { markUnread: true });
		expect(unm.unmerged).toBe(true);
		expect(unm.exclusionRecorded).toBe(true);

		const a3Row = await env.DB.prepare(
			"SELECT dedup_state, canonical_article_id, is_read, content_r2_key FROM articles WHERE id = 'a3'",
		).first<{ dedup_state: string; canonical_article_id: string | null; is_read: number; content_r2_key: string | null }>();
		expect(a3Row?.dedup_state).toBe("unmerged");
		expect(a3Row?.canonical_article_id).toBeNull();
		expect(a3Row?.is_read).toBe(0);
		// Inherited canonical's R2 key since a3 had NULL
		expect(a3Row?.content_r2_key).toBe("articles/f-orig/a2/content.html");

		// Delete remaining duplicate a1 -> AFTER DELETE trigger resets a2 to 'none' & count 0!
		await env.DB.prepare("DELETE FROM articles WHERE id = 'a1'").run();
		const a2Final = await env.DB.prepare(
			"SELECT dedup_state, dedup_sibling_count, dedup_cluster_id FROM articles WHERE id = 'a2'",
		).first<{ dedup_state: string; dedup_sibling_count: number; dedup_cluster_id: string | null }>();
		expect(a2Final).toEqual({ dedup_state: "none", dedup_sibling_count: 0, dedup_cluster_id: null });
	});

	it("repairs clusters before feed delete and preserves shared R2 keys", async () => {
		await seedFeeds();
		const now = Math.floor(Date.now() / 1000);

		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, content_r2_key)
				 VALUES ('c1', 'f-orig', 'g1', 'https://sspai.com/p/1', 'Shared Story', ?, ?, 'body', 'articles/f-orig/c1/content.html')`,
			).bind(now, now),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, content_r2_key)
				 VALUES ('c2', 'f-proxy', 'g2', 'https://sspai.com/p/1', 'Shared Story', ?, ?, 'body', NULL)`,
			).bind(now, now),
		]);

		await linkAsDuplicate(env, { duplicateId: "c2", canonicalId: "c1", reason: "exact_url", score: 1.0 });

		const repair = await repairClustersBeforeFeedDelete(env, "f-orig");
		expect(repair.affectedClusters).toBe(1);
		expect(repair.promotedCount).toBe(1);
		expect(repair.preservedR2Keys.has("articles/f-orig/c1/content.html")).toBe(true);

		// Deleting f-orig leaves c2 cleanly promoted as standalone ('none' after trigger fires for deleted c1)
		await env.DB.prepare("DELETE FROM feeds WHERE id = 'f-orig'").run();
		const c2Row = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_state, dedup_sibling_count, content_r2_key FROM articles WHERE id = 'c2'",
		).first<{
			canonical_article_id: string | null;
			dedup_state: string;
			dedup_sibling_count: number;
			content_r2_key: string | null;
		}>();
		expect(c2Row).toEqual({
			canonical_article_id: null,
			dedup_state: "none",
			dedup_sibling_count: 0,
			content_r2_key: "articles/f-orig/c1/content.html",
		});
	});

	it("sweeps concurrent duplicate canonicals and rechecks post-fulltext canonical links", async () => {
		await seedFeeds();
		const now = Math.floor(Date.now() / 1000);
		const fp = await computeArticleFingerprint({
			url: "https://sspai.com/post/777",
			title: "Concurrent Race Test",
			contentHtml: "<p>Body text</p>",
		});

		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, canonical_url, canonical_url_hash, title, published_at, fetched_at, excerpt)
				 VALUES ('r1', 'f-orig', 'g1', 'https://sspai.com/post/777', ?, ?, 'Concurrent Race Test', ?, ?, 'body')`,
			).bind(fp.canonicalUrl, fp.canonicalUrlHash, now, now),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, canonical_url, canonical_url_hash, title, published_at, fetched_at, excerpt)
				 VALUES ('r2', 'f-proxy', 'g2', 'https://sspai.com/post/777?utm_source=x', ?, ?, 'Concurrent Race Test', ?, ?, 'body')`,
			).bind(fp.canonicalUrl, fp.canonicalUrlHash, now, now),
			// Article inserted with proxy redirect URL, later resolved by fulltext to https://sspai.com/post/777
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt)
				 VALUES ('r3', 'f-agg', 'g3', 'https://plink.anyfeeder.com/r/777', 'Redirected Article', ?, ?, 'short')`,
			).bind(now, now),
		]);

		const sweep = await sweepDuplicateCanonicals(env, 72);
		expect(sweep.groupsFound).toBe(1);
		expect(sweep.foldedCount).toBe(1);

		const recheck = await recheckCanonicalAfterFulltext(env, "r3", {
			canonicalLink: "https://www.sspai.com/post/777?from=canonical",
			extractedHtml: "<p>Full extracted text for redirected article</p>",
		});
		expect(recheck.matched).toBe(true);
		expect(recheck.action).toBe("folded_self");
		expect(recheck.canonicalArticleId).toBe("r1");
		expect(recheck.reason).toBe("canonical_link");
	});

	it("runs Layer 3 semantic dedup (in-batch cosine, Vectorize query, cross-lang gate, LLM tie-breaker, pruning)", async () => {
		await seedFeeds();
		const now = Math.floor(Date.now() / 1000);

		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, semantic_state)
				 VALUES ('sem-zh1', 'f-orig', 'sz1', 'https://sspai.com/sem1', '苹果发布全新桌面处理器性能大幅跃升', ?, ?,
				  '苹果今日正式公布了新一代桌面级处理器架构细节，多核性能与能效比均实现显著突破，全面支持端侧大模型推理。', 0)`,
			).bind(now, now),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, semantic_state)
				 VALUES ('sem-zh2', 'f-proxy', 'sz2', 'https://proxy.example/sem2', '新款苹果桌面芯片亮相，多核与端侧AI算力大涨', ?, ?,
				  '新款桌面级处理器架构今日揭晓，主打更高能效比以及更快的本地大模型运行体验。', 0)`,
			).bind(now, now),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, semantic_state)
				 VALUES ('sem-en1', 'f-agg', 'se1', 'https://tech.example/en1', 'Apple unveils next-gen desktop chip with major AI leap', ?, ?,
				  'Apple officially revealed its next-generation desktop silicon architecture with major multi-core efficiency gains and local LLM acceleration.', 0)`,
			).bind(now, now),
			// Old indexed vector eligible for 7-day TTL pruning
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, semantic_state)
				 VALUES ('sem-old', 'f-orig', 'so1', 'https://sspai.com/old', 'Old Indexed Article', ?, ?, 'old content', 1)`,
			).bind(now - 10 * 86400, now - 10 * 86400),
		]);

		expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1);
		expect(buildSemanticCard("Title", "中文标题", "<p>Lead body</p>")).toContain("中文标题");

		const upsertedIds: string[] = [];
		const deletedIds: string[] = [];

		// Mock AI + Vectorize on a shallow clone of env
		const mockEnv = {
			...env,
			AI: {
				run: async (_model: string, input: { text?: string[] }) => {
					// Return nearly identical vectors for sem-zh1 & sem-zh2 (cos ~ 0.98) and cross-lang ~0.87 for sem-en1
					const count = input.text?.length ?? 0;
					const vectors: number[][] = [];
					for (let i = 0; i < count; i++) {
						const t = input.text![i];
						if (t.includes("苹果发布全新")) vectors.push([1, 0, 0, 0]);
						else if (t.includes("新款苹果桌面")) vectors.push([0.98, 0.19, 0, 0]);
						else vectors.push([0.87, 0.49, 0, 0]);
					}
					return { data: vectors };
				},
			},
			VECTORIZE: {
				query: async () => ({ matches: [], count: 0 }),
				upsert: async (vecs: Array<{ id: string }>) => {
					for (const v of vecs) upsertedIds.push(v.id);
					return { mutationId: "m1" };
				},
				deleteByIds: async (ids: string[]) => {
					deletedIds.push(...ids);
					return { mutationId: "m2" };
				},
			},
		} as unknown as Env;

		// In balanced mode: ZH-ZH (~0.98) merges in-batch, EN-ZH (~0.87) stays separate!
		const balRes = await runSemanticDedupBatch(mockEnv, { maxVectorizeQueries: 10 });
		expect(balRes.embeddedCount).toBe(3);
		expect(balRes.mergedCount).toBe(1);
		expect(upsertedIds).toContain("sem-zh1");
		expect(upsertedIds).toContain("sem-en1");
		expect(upsertedIds).not.toContain("sem-zh2");

		// Prune vectors older than 7 days
		const pruneRes = await pruneExpiredDedupVectors(mockEnv, 7);
		expect(pruneRes.deletedCount).toBe(1);
		expect(deletedIds).toEqual(["sem-old"]);

		// Test aggressive mode cross-lingual + gray-zone LLM tie-breaker
		await env.DB.prepare("UPDATE articles SET semantic_state = 0 WHERE id = 'sem-en1'").run();
		await updateAppSettings(env, {
			dedup_sensitivity: "aggressive",
			dedup_llm_tiebreaker_enabled: "true",
		});
		const llmMockEnv = {
			...env,
			AI: {
				run: async (model: string, input: { text?: string[] }) => {
					if (model === "@cf/baai/bge-m3") {
						return { data: (input.text || []).map(() => [0.8, 0.6, 0, 0]) };
					}
					return { response: JSON.stringify({ verdict: "same_event", confidence: 0.91, reason: "Same Apple chip launch" }) };
				},
			},
			VECTORIZE: {
				query: async () => ({
					matches: [{ id: "sem-zh1", score: 0.8 }],
					count: 1,
				}),
				upsert: async () => ({ mutationId: "m3" }),
				deleteByIds: async () => ({ mutationId: "m4" }),
			},
		} as unknown as Env;

		const aggRes = await runSemanticDedupBatch(llmMockEnv, { candidateIds: ["sem-en1"], maxVectorizeQueries: 5 });
		expect(aggRes.llmTieBreakerCalls).toBe(1);
		expect(aggRes.mergedCount).toBe(1);

		const enRow = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_match_reason FROM articles WHERE id = 'sem-en1'",
		).first<{ canonical_article_id: string | null; dedup_match_reason: string | null }>();
		expect(enRow).toEqual({ canonical_article_id: "sem-zh1", dedup_match_reason: "cross_lang_semantic" });
	});

	it("runs cursor-paginated backfill cleanly in dryRun and live modes without cycles", async () => {
		await seedFeeds();
		const now = Math.floor(Date.now() / 1000);

		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt)
				 VALUES ('bf1', 'f-orig', 'bg1', 'https://sspai.com/post/555', 'Backfill Target Story', ?, ?, 'body A')`,
			).bind(now - 100, now),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt)
				 VALUES ('bf2', 'f-proxy', 'bg2', 'https://sspai.com/post/555?utm_source=test', 'Backfill Target Story', ?, ?, 'body B')`,
			).bind(now - 90, now),
		]);

		const dry = await runDedupBackfill(env, { days: 7, dryRun: true });
		expect(dry.scanned).toBe(2);
		expect(dry.fingerprinted).toBe(2);
		expect(dry.merged).toBe(1);
		expect(dry.dry_run).toBe(true);

		// Dry run must NOT modify DB
		const beforeLive = await env.DB.prepare(
			"SELECT canonical_article_id FROM articles WHERE id = 'bf2'",
		).first<{ canonical_article_id: string | null }>();
		expect(beforeLive?.canonical_article_id).toBeNull();

		const live = await runDedupBackfill(env, { days: 7, dryRun: false });
		expect(live.merged).toBe(1);
		expect(live.done).toBe(true);

		const bf1 = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_state, dedup_sibling_count FROM articles WHERE id = 'bf1'",
		).first<{ canonical_article_id: string | null; dedup_state: string; dedup_sibling_count: number }>();
		const bf2 = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_state FROM articles WHERE id = 'bf2'",
		).first<{ canonical_article_id: string | null; dedup_state: string }>();

		expect(bf1).toEqual({ canonical_article_id: null, dedup_state: "canonical", dedup_sibling_count: 1 });
		expect(bf2).toEqual({ canonical_article_id: "bf1", dedup_state: "duplicate" });
	});

	it("handles >50 candidate exclusions without exceeding D1 100-bind-param limit", async () => {
		const feeds = await seedFeeds();
		const now = Math.floor(Date.now() / 1000);

		// Insert 65 existing articles into D1 (>50 so dual IN without chunking would bind >130 params and crash D1!)
		const stmts: D1PreparedStatement[] = [];
		for (let i = 0; i < 65; i++) {
			stmts.push(
				env.DB.prepare(
					`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt)
					 VALUES (?, 'f-proxy', ?, ?, ?, ?, ?, 'filler excerpt')`,
				).bind(`many-${i}`, `mg-${i}`, `https://example.com/item/${i}`, `Independent Story #${i} About Systems`, now - i, now - i),
			);
		}
		await env.DB.batch(stmts);

		// Add an existing article 'inc-target' with an explicit exclusion against 'many-0' (as in backfill/re-eval)
		const fp0 = await computeArticleFingerprint({
			url: "https://example.com/item/0",
			title: "Independent Story #0 About Systems",
			contentHtml: "<p>filler excerpt</p>",
		});
		await env.DB.batch([
			env.DB.prepare("UPDATE articles SET canonical_url = ?, canonical_url_hash = ? WHERE id = 'many-0'").bind(
				fp0.canonicalUrl,
				fp0.canonicalUrlHash,
			),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt)
				 VALUES ('inc-target', 'f-orig', 'inc-g0', 'https://example.com/item/0?utm_source=test', 'Independent Story #0 About Systems', ?, ?, 'filler excerpt')`,
			).bind(now, now),
			env.DB.prepare(
				"INSERT INTO dedup_exclusions (id, article_id_a, article_id_b, created_at) VALUES ('ex-1', 'inc-target', 'many-0', ?)",
			).bind(now),
		]);

		const res = await matchAndClusterBatch(
			env,
			[
				{
					id: "inc-target",
					feedId: "f-orig",
					guid: "inc-g0",
					url: "https://example.com/item/0?utm_source=test",
					title: "Independent Story #0 About Systems",
					publishedAt: now,
					fetchedAt: now,
					contentHtml: "<p>filler excerpt</p>",
					fulltextStatus: "rss",
				},
			],
			feeds,
		);

		// Must succeed without D1 bind-param error AND honor the exclusion against many-0
		expect(res.decisions.has("inc-target")).toBe(false);
		expect(res.canonicalIds).toEqual(["inc-target"]);

		// Also verify sweepDuplicateCanonicals handles >50 duplicate rows with chunked exclusions
		const dupHash = fp0.canonicalUrlHash!;
		const dupStmts: D1PreparedStatement[] = [];
		for (let i = 1; i <= 55; i++) {
			dupStmts.push(
				env.DB.prepare("UPDATE articles SET canonical_url_hash = ? WHERE id = ?").bind(dupHash, `many-${i}`),
			);
		}
		await env.DB.batch(dupStmts);
		const sweepRes = await sweepDuplicateCanonicals(env, 72);
		expect(sweepRes.groupsFound).toBe(1);
		expect(sweepRes.foldedCount).toBe(55);
	});

	it("preserves is_starred & AI summary on recheckCanonicalAfterFulltext, semantic promotion, and avoids 2-hop chains in backfill", async () => {
		await seedFeeds();
		const now = Math.floor(Date.now() / 1000);
		const fpStar = await computeArticleFingerprint({
			url: "https://sspai.com/post/star-test",
			title: "Starred Canonical Protection",
			contentHtml: "<p>Full body</p>",
		});
		const fpAi = await computeArticleFingerprint({
			url: "https://sspai.com/post/ai-carry",
			title: "AI Carryover Promotion",
			contentHtml: "<p>Full body</p>",
		});

		await env.DB.batch([
			// Starred fetched aggregator row — must NOT be replaced by auto-promotion in recheckCanonicalAfterFulltext
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, canonical_url, canonical_url_hash, title, published_at, fetched_at,
				  excerpt, fulltext_status, is_starred, ai_status, ai_tldr)
				 VALUES ('star-old', 'f-agg', 'sg1', 'https://sspai.com/post/star-test', ?, ?, 'Starred Canonical Protection', ?, ?,
				  'existing fulltext body', 'fetched', 1, 'done', 'Starred TLDR')`,
			).bind(fpStar.canonicalUrl, fpStar.canonicalUrlHash, now - 100, now - 100),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, fulltext_status)
				 VALUES ('star-new', 'f-orig', 'sg2', 'https://plink.anyfeeder.com/star-test', 'Starred Canonical Protection', ?, ?, 'body', 'fetched')`,
			).bind(now, now),

			// Unstarred aggregator row with completed fulltext AI summary — stronger original promotes AND copies AI summary
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, canonical_url, canonical_url_hash, title, published_at, fetched_at,
				  excerpt, fulltext_status, is_read, is_starred, ai_status, ai_tldr, ai_score, ai_meta_json)
				 VALUES ('ai-old', 'f-agg', 'ag1', 'https://sspai.com/post/ai-carry', ?, ?, 'AI Carryover Promotion', ?, ?,
				  'existing fulltext excerpt text here', 'fetched', 1, 0, 'done', 'Carried Over Summary', 5, '{"summary_source":"fulltext"}')`,
			).bind(fpAi.canonicalUrl, fpAi.canonicalUrlHash, now - 100, now - 100),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, fulltext_status, ai_status)
				 VALUES ('ai-new', 'f-orig', 'ag2', 'https://plink.anyfeeder.com/ai-carry', 'AI Carryover Promotion', ?, ?,
				  'existing fulltext excerpt text here', 'fetched', 'pending')`,
			).bind(now, now),
		]);

		// 1. Starred canonical is protected
		const starCheck = await recheckCanonicalAfterFulltext(env, "star-new", {
			canonicalLink: "https://sspai.com/post/star-test",
			extractedHtml: "<p>Full body from original feed with plenty of details and architecture notes.</p>",
		});
		expect(starCheck.matched).toBe(true);
		expect(starCheck.action).toBe("folded_self");
		expect(starCheck.canonicalArticleId).toBe("star-old");

		// 2. Unstarred weaker canonical is replaced AND AI summary + is_read carry over
		const aiCheck = await recheckCanonicalAfterFulltext(env, "ai-new", {
			canonicalLink: "https://sspai.com/post/ai-carry",
			extractedHtml: "<p>Full body from original feed with plenty of details and architecture notes.</p>",
		});
		expect(aiCheck.matched).toBe(true);
		expect(aiCheck.action).toBe("promoted_self");
		const aiNewRow = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_state, dedup_sibling_count, ai_status, ai_tldr, is_read FROM articles WHERE id = 'ai-new'",
		).first<{
			canonical_article_id: string | null;
			dedup_state: string;
			dedup_sibling_count: number;
			ai_status: string;
			ai_tldr: string | null;
			is_read: number;
		}>();
		expect(aiNewRow).toEqual({
			canonical_article_id: null,
			dedup_state: "canonical",
			dedup_sibling_count: 1,
			ai_status: "done",
			ai_tldr: "Carried Over Summary",
			is_read: 1,
		});

		// 3. Semantic promotion carries over historical canonical's AI summary
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, fulltext_status,
				  ai_status, ai_tldr, ai_meta_json, semantic_state)
				 VALUES ('sem-hist', 'f-agg', 'sh1', 'https://v2ex.com/t/999', '全新分布式边缘存储引擎发布', ?, ?,
				  '深度介绍新一代边缘存储引擎的核心设计与基准测试表现。', 'fetched', 'done', 'Semantic Carried Summary', '{"summary_source":"fulltext"}', 1)`,
			).bind(now - 200, now - 200),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, fulltext_status, ai_status, semantic_state)
				 VALUES ('sem-better', 'f-orig', 'sb1', 'https://sspai.com/post/edge-db', '新一代分布式边缘存储引擎正式亮相', ?, ?,
				  '深度介绍新一代边缘存储引擎的核心设计与基准测试表现，附带完整架构拆解与性能对比。', 'fetched', 'pending', 0)`,
			).bind(now, now),
		]);

		const semMockEnv = {
			...env,
			AI: {
				run: async () => ({ data: [[1, 0, 0, 0]] }),
			},
			VECTORIZE: {
				query: async () => ({ matches: [{ id: "sem-hist", score: 0.95 }], count: 1 }),
				upsert: async () => ({ mutationId: "m-prom" }),
				deleteByIds: async () => ({ mutationId: "m-del" }),
			},
		} as unknown as Env;

		const semPromRes = await runSemanticDedupBatch(semMockEnv, { candidateIds: ["sem-better"], maxVectorizeQueries: 5 });
		expect(semPromRes.promotedCount).toBe(1);
		const semBetterRow = await env.DB.prepare(
			"SELECT canonical_article_id, dedup_state, dedup_sibling_count, ai_status, ai_tldr FROM articles WHERE id = 'sem-better'",
		).first<{
			canonical_article_id: string | null;
			dedup_state: string;
			dedup_sibling_count: number;
			ai_status: string;
			ai_tldr: string | null;
		}>();
		expect(semBetterRow).toEqual({
			canonical_article_id: null,
			dedup_state: "canonical",
			dedup_sibling_count: 1,
			ai_status: "done",
			ai_tldr: "Semantic Carried Summary",
		});

		// 4. Backfill prevents 2-hop chains when item1 promotes over DB canonical X and item2 also matches X
		const fpBf = await computeArticleFingerprint({
			url: "https://sspai.com/post/no-2hop",
			title: "Backfill Flat Cluster Test",
			contentHtml: "<p>Full body</p>",
		});
		const oldTs = now - 10 * 86400; // Outside the 7-day backfill scan window, but inside 30-day L1 URL match window
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, canonical_url, canonical_url_hash, title, published_at, fetched_at,
				  excerpt, fulltext_status, ai_status, ai_tldr, ai_meta_json)
				 VALUES ('bf-x', 'f-agg', 'bx', 'https://sspai.com/post/no-2hop', ?, ?, 'Backfill Flat Cluster Test', ?, ?,
				  'short', 'fetched', 'done', 'Old X Summary', '{"summary_source":"fulltext"}')`,
			).bind(fpBf.canonicalUrl, fpBf.canonicalUrlHash, oldTs, oldTs),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, fulltext_status, ai_status)
				 VALUES ('bf-item1', 'f-orig', 'bi1', 'https://sspai.com/post/no-2hop?utm_source=1', 'Backfill Flat Cluster Test', ?, ?,
				  'rich original body', 'fetched', 'pending')`,
			).bind(now - 50, now - 50),
			env.DB.prepare(
				`INSERT INTO articles (id, feed_id, guid, url, title, published_at, fetched_at, excerpt, fulltext_status, ai_status)
				 VALUES ('bf-item2', 'f-proxy', 'bi2', 'https://sspai.com/post/no-2hop?utm_source=2', 'Backfill Flat Cluster Test', ?, ?,
				  'proxy snippet', 'rss', 'pending')`,
			).bind(now - 40, now - 40),
		]);

		await runDedupBackfill(env, { days: 7, dryRun: false });

		const [xRow, i1Row, i2Row] = await Promise.all([
			env.DB.prepare("SELECT canonical_article_id, dedup_state FROM articles WHERE id = 'bf-x'").first<{
				canonical_article_id: string | null;
				dedup_state: string;
			}>(),
			env.DB.prepare("SELECT canonical_article_id, dedup_state, dedup_sibling_count, ai_tldr FROM articles WHERE id = 'bf-item1'").first<{
				canonical_article_id: string | null;
				dedup_state: string;
				dedup_sibling_count: number;
				ai_tldr: string | null;
			}>(),
			env.DB.prepare("SELECT canonical_article_id, dedup_state FROM articles WHERE id = 'bf-item2'").first<{
				canonical_article_id: string | null;
				dedup_state: string;
			}>(),
		]);

		// Flat 1-hop cluster: both bf-x and bf-item2 point directly to bf-item1, and bf-item1 inherited AI summary!
		expect(i1Row).toEqual({
			canonical_article_id: null,
			dedup_state: "canonical",
			dedup_sibling_count: 2,
			ai_tldr: "Old X Summary",
		});
		expect(xRow).toEqual({ canonical_article_id: "bf-item1", dedup_state: "duplicate" });
		expect(i2Row).toEqual({ canonical_article_id: "bf-item1", dedup_state: "duplicate" });
	});
});
