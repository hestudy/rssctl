import { Hono } from "hono";
import type {
	AiContentType,
	AiMeta,
	DigestContent,
	DigestDetail,
	DigestEditionType,
	DigestGenerateOptions,
	DigestHydratedArticle,
	DigestMeta,
	DigestRecord,
	DigestScope,
	SettingsUpdate,
} from "../../shared/types";
import { evolveInterestProfile, generateDailyDigest } from "../services/ai";
import { ingestNewsletterEmail } from "../services/email-ingest";
import { handleCidImageRequest, handleImageProxyRequest, resolveDisplayIconUrl } from "../services/image-proxy";
import { runLowScoreAutoDecay } from "../services/maintenance";
import { getAppSettings, getDailyAutoAiUsage, updateAppSettings } from "../services/settings";

const VALID_AI_CONTENT_TYPES = new Set<string>([
	"news",
	"release",
	"engineering",
	"tutorial",
	"opinion",
	"research",
	"roundup",
	"other",
]);
const VALID_DIGEST_WINDOW_HOURS = new Set<number>([24, 48, 168]);
const VALID_DIGEST_SCOPES = new Set<string>(["all", "unread", "folder"]);
const VALID_DIGEST_EDITIONS = new Set<string>(["daily", "weekly"]);
const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEEK_KEY_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;

interface DigestListRow {
	id: string;
	digest_date: string;
	title: string;
	content_md: string;
	meta_json: string | null;
	article_ids_json: string;
	article_count: number;
	created_at: number;
}

interface DigestFullRow extends DigestListRow {
	content_json: string | null;
}

interface HydratedArticleRow {
	id: string;
	title: string;
	title_zh: string | null;
	url: string | null;
	feed_id: string;
	feed_title: string | null;
	feed_icon_url: string | null;
	ai_score: number | null;
	ai_score_100: number | null;
	ai_content_type: string | null;
	ai_tags_json: string | null;
	ai_tldr: string | null;
	ai_meta_json: string | null;
	is_read: number;
	is_starred: number;
	is_boosted: number;
	published_at: number;
}

function safeParseStringArray(raw: string | null | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
	} catch {
		return [];
	}
}

function safeParseAiContentType(raw: string | null | undefined): AiContentType | null {
	if (!raw) return null;
	const normalized = raw.trim().toLowerCase();
	return VALID_AI_CONTENT_TYPES.has(normalized) ? (normalized as AiContentType) : null;
}

function safeParseAiMeta(raw: string | null | undefined): AiMeta | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as AiMeta;
	} catch {
		return null;
	}
}

function safeParseDigestContent(raw: string | null | undefined): DigestContent | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const obj = parsed as Record<string, unknown>;
		if (typeof obj.headline !== "string") return null;
		return {
			headline: obj.headline,
			overview: Array.isArray(obj.overview) ? obj.overview : [],
			must_reads: Array.isArray(obj.must_reads) ? obj.must_reads : [],
			clusters: Array.isArray(obj.clusters) ? obj.clusters : [],
			quick_hits: Array.isArray(obj.quick_hits) ? obj.quick_hits : [],
		};
	} catch {
		return null;
	}
}

function safeParseDigestMeta(raw: string | null | undefined): DigestMeta | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as DigestMeta;
	} catch {
		return null;
	}
}

function isValidDigestDateKey(value: string): boolean {
	if (WEEK_KEY_RE.test(value)) return true;
	const match = DATE_KEY_RE.exec(value);
	if (!match) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const dt = new Date(Date.UTC(year, month - 1, day));
	return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function parseDigestGenerateOptions(raw: unknown): { options?: DigestGenerateOptions; error?: string } {
	if (raw === undefined || raw === null) return { options: {} };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { error: "请求参数必须是 JSON 对象" };
	}

	const input = raw as Record<string, unknown>;
	const options: DigestGenerateOptions = {};

	if (input.date !== undefined && input.date !== null && input.date !== "") {
		if (typeof input.date !== "string") {
			return { error: "date 必须是字符串（YYYY-MM-DD 或 YYYY-Www）" };
		}
		const trimmed = input.date.trim();
		if (!isValidDigestDateKey(trimmed)) {
			return { error: "无效的简报日期格式，仅支持 YYYY-MM-DD 或 YYYY-Www" };
		}
		options.date = trimmed;
	}

	if (input.window_hours !== undefined && input.window_hours !== null) {
		if (typeof input.window_hours !== "number" || !VALID_DIGEST_WINDOW_HOURS.has(input.window_hours)) {
			return { error: "window_hours 仅支持 24、48 或 168" };
		}
		options.window_hours = input.window_hours as 24 | 48 | 168;
	}

	if (input.scope !== undefined && input.scope !== null && input.scope !== "") {
		if (typeof input.scope !== "string" || !VALID_DIGEST_SCOPES.has(input.scope)) {
			return { error: "scope 仅支持 all、unread 或 folder" };
		}
		options.scope = input.scope as DigestScope;
	}

	if (input.folder_id !== undefined && input.folder_id !== null && input.folder_id !== "") {
		if (typeof input.folder_id !== "string") {
			return { error: "folder_id 必须是字符串" };
		}
		const trimmed = input.folder_id.trim();
		if (!trimmed || trimmed.length > 128) {
			return { error: "无效的 folder_id" };
		}
		options.folder_id = trimmed;
	}

	if (options.scope === "folder" && !options.folder_id) {
		return { error: "按分组生成简报时必须指定 folder_id" };
	}

	if (input.focus_topic !== undefined && input.focus_topic !== null) {
		if (typeof input.focus_topic !== "string") {
			return { error: "focus_topic 必须是字符串" };
		}
		const trimmed = input.focus_topic.trim().slice(0, 200);
		if (trimmed) {
			options.focus_topic = trimmed;
		}
	}

	if (input.min_score !== undefined && input.min_score !== null) {
		if (
			typeof input.min_score !== "number" ||
			!Number.isInteger(input.min_score) ||
			input.min_score < 1 ||
			input.min_score > 5
		) {
			return { error: "min_score 必须是 1 到 5 之间的整数" };
		}
		options.min_score = input.min_score;
	}

	if (input.edition_type !== undefined && input.edition_type !== null && input.edition_type !== "") {
		if (typeof input.edition_type !== "string" || !VALID_DIGEST_EDITIONS.has(input.edition_type)) {
			return { error: "edition_type 仅支持 daily 或 weekly" };
		}
		options.edition_type = input.edition_type as DigestEditionType;
	}

	return { options };
}

async function hydrateDigestArticles(
	db: D1Database,
	rawArticleIds: string[],
	imageProxySecret?: string,
): Promise<{ articles: DigestHydratedArticle[]; unread_count: number }> {
	const orderedIds: string[] = [];
	const seen = new Set<string>();
	for (const id of rawArticleIds) {
		if (typeof id === "string" && id.trim() && !seen.has(id)) {
			seen.add(id);
			orderedIds.push(id);
		}
	}
	if (orderedIds.length === 0) {
		return { articles: [], unread_count: 0 };
	}

	const CHUNK_SIZE = 90;
	const byId = new Map<string, DigestHydratedArticle>();
	const iconCache = new Map<string, Promise<string | null>>();
	const getDisplayIcon = (feedId: string, iconUrl: string | null, articleUrl: string | null) => {
		let pending = iconCache.get(feedId);
		if (!pending) {
			pending = resolveDisplayIconUrl(iconUrl, articleUrl, imageProxySecret);
			iconCache.set(feedId, pending);
		}
		return pending;
	};
	for (let i = 0; i < orderedIds.length; i += CHUNK_SIZE) {
		const chunk = orderedIds.slice(i, i + CHUNK_SIZE);
		const placeholders = chunk.map(() => "?").join(", ");
		const { results } = await db
			.prepare(
				`SELECT
					a.id,
					a.title,
					a.title_zh,
					a.url,
					a.feed_id,
					COALESCE(f.title, '') AS feed_title,
					f.icon_url AS feed_icon_url,
					a.ai_score,
					a.ai_score_100,
					a.ai_content_type,
					a.ai_tags_json,
					a.ai_tldr,
					a.ai_meta_json,
					a.is_read,
					a.is_starred,
					a.is_boosted,
					a.published_at
				 FROM articles a
				 LEFT JOIN feeds f ON f.id = a.feed_id
				 WHERE a.id IN (${placeholders})`,
			)
			.bind(...chunk)
			.all<HydratedArticleRow>();

		for (const row of results) {
			const displayIconUrl = await getDisplayIcon(row.feed_id, row.feed_icon_url, row.url);
			byId.set(row.id, {
				id: row.id,
				title: row.title,
				title_zh: row.title_zh,
				url: row.url,
				feed_id: row.feed_id,
				feed_title: row.feed_title || "",
				feed_icon_url: displayIconUrl,
				ai_score: row.ai_score,
				ai_score_100: typeof row.ai_score_100 === "number" ? row.ai_score_100 : null,
				ai_content_type: safeParseAiContentType(row.ai_content_type),
				ai_tags: safeParseStringArray(row.ai_tags_json),
				ai_tldr: row.ai_tldr,
				ai_meta: safeParseAiMeta(row.ai_meta_json),
				is_read: row.is_read === 1,
				is_starred: row.is_starred === 1,
				is_boosted: row.is_boosted === 1,
				published_at: row.published_at,
			});
		}
	}

	const articles: DigestHydratedArticle[] = [];
	let unreadCount = 0;
	for (const id of orderedIds) {
		const item = byId.get(id);
		if (item) {
			articles.push(item);
			if (!item.is_read) unreadCount++;
		}
	}

	return { articles, unread_count: unreadCount };
}

export const extrasRoutes = new Hono<{ Bindings: Env }>()
	.get("/health", async (c) => {
		const row = await c.env.DB.prepare("SELECT COUNT(*) AS feeds FROM feeds").first<{ feeds: number }>();
		return c.json({
			ok: true,
			app: c.env.APP_NAME || "cf-rss",
			feeds: row?.feeds ?? 0,
			timestamp: Math.floor(Date.now() / 1000),
		});
	})
	.get("/digests", async (c) => {
		const [{ results }, unreadRows] = await Promise.all([
			c.env.DB.prepare(
				`SELECT id, digest_date, title, content_md, meta_json, article_ids_json, article_count, created_at
				 FROM digests
				 ORDER BY digest_date DESC
				 LIMIT 30`,
			).all<DigestListRow>(),
			c.env.DB.prepare(
				`SELECT d.id AS digest_id, COUNT(DISTINCT a.id) AS unread_count
				 FROM (
					SELECT id, article_ids_json
					FROM digests
					ORDER BY digest_date DESC
					LIMIT 30
				 ) d
				 JOIN json_each(
					CASE
						WHEN json_valid(d.article_ids_json) AND json_type(d.article_ids_json) = 'array'
						THEN d.article_ids_json
						ELSE '[]'
					END
				 ) je
				 JOIN articles a ON a.id = je.value AND a.is_read = 0
				 GROUP BY d.id`,
			)
				.all<{ digest_id: string; unread_count: number }>()
				.catch(() => ({ results: [] as Array<{ digest_id: string; unread_count: number }> })),
		]);

		const unreadMap = new Map<string, number>();
		for (const row of unreadRows.results) {
			unreadMap.set(row.digest_id, Number(row.unread_count ?? 0));
		}

		const digests: DigestRecord[] = results.map((r) => ({
			id: r.id,
			digest_date: r.digest_date,
			title: r.title,
			content_md: r.content_md,
			meta: safeParseDigestMeta(r.meta_json),
			article_ids: safeParseStringArray(r.article_ids_json),
			article_count: r.article_count,
			unread_count: unreadMap.get(r.id) ?? 0,
			created_at: r.created_at,
		}));

		return c.json({ digests });
	})
	.post("/digests/generate", async (c) => {
		const rawText = await c.req.text();
		let parsedBody: unknown = {};
		if (rawText.trim().length > 0) {
			try {
				parsedBody = JSON.parse(rawText);
			} catch {
				return c.json({ error: "无效的 JSON 请求体" }, 400);
			}
		}

		const { options, error } = parseDigestGenerateOptions(parsedBody);
		if (error || !options) {
			return c.json({ error: error || "无效的简报生成参数" }, 400);
		}

		try {
			const generated = await generateDailyDigest(c.env, options);
			const { articles, unread_count } = await hydrateDigestArticles(
				c.env.DB,
				generated.article_ids,
				c.env.IMAGE_PROXY_SECRET,
			);
			const digest: DigestDetail = {
				...generated,
				content_json: generated.content_json ?? null,
				meta: generated.meta ?? null,
				articles,
				unread_count,
			};
			return c.json({ digest });
		} catch (err) {
			return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
		}
	})
	.get("/digests/:date", async (c) => {
		const date = c.req.param("date").trim();
		if (!date) return c.json({ error: "缺少简报日期" }, 400);

		const row = await c.env.DB.prepare(
			`SELECT id, digest_date, title, content_md, content_json, meta_json, article_ids_json, article_count, created_at
			 FROM digests
			 WHERE digest_date = ?`,
		)
			.bind(date)
			.first<DigestFullRow>();

		if (!row) return c.json({ error: "未找到该日期的简报" }, 404);

		const articleIds = safeParseStringArray(row.article_ids_json);
		const { articles, unread_count } = await hydrateDigestArticles(
			c.env.DB,
			articleIds,
			c.env.IMAGE_PROXY_SECRET,
		);

		const digest: DigestDetail = {
			id: row.id,
			digest_date: row.digest_date,
			title: row.title,
			content_md: row.content_md,
			content_json: safeParseDigestContent(row.content_json),
			meta: safeParseDigestMeta(row.meta_json),
			article_ids: articleIds,
			article_count: row.article_count,
			unread_count,
			articles,
			created_at: row.created_at,
		};

		return c.json({ digest });
	})
	.post("/digests/:date/mark-read", async (c) => {
		const date = c.req.param("date").trim();
		if (!date) return c.json({ error: "缺少简报日期" }, 400);

		const row = await c.env.DB.prepare("SELECT article_ids_json FROM digests WHERE digest_date = ?")
			.bind(date)
			.first<{ article_ids_json: string }>();

		if (!row) return c.json({ error: "未找到该日期的简报" }, 404);

		const articleIds = Array.from(
			new Set(safeParseStringArray(row.article_ids_json).filter((id) => id.trim().length > 0)),
		);
		if (articleIds.length === 0) {
			return c.json({ updated: 0 });
		}

		let updated = 0;
		const CHUNK_SIZE = 80;
		for (let i = 0; i < articleIds.length; i += CHUNK_SIZE) {
			const chunk = articleIds.slice(i, i + CHUNK_SIZE);
			const placeholders = chunk.map(() => "?").join(", ");
			const [siblingRes, mainRes] = await c.env.DB.batch([
				c.env.DB.prepare(
					`UPDATE articles
					 SET is_read = 1, read_at = COALESCE(read_at, unixepoch()), read_source = COALESCE(read_source, 'digest')
					 WHERE is_read = 0
					   AND dedup_cluster_id IN (
					     SELECT dedup_cluster_id FROM articles
					     WHERE id IN (${placeholders}) AND dedup_cluster_id IS NOT NULL
					   )`,
				).bind(...chunk),
				c.env.DB.prepare(
					`UPDATE articles
					 SET is_read = 1, read_at = COALESCE(read_at, unixepoch()), read_source = COALESCE(read_source, 'digest')
					 WHERE is_read = 0 AND id IN (${placeholders})`,
				).bind(...chunk),
			]);
			updated += (mainRes.meta?.changes ?? 0) + (siblingRes.meta?.changes ?? 0);
		}

		return c.json({ updated });
	})
	.get("/settings", async (c) => {
		const settings = await getAppSettings(c.env);
		const dailyAiUsage = await getDailyAutoAiUsage(c.env, settings);
		return c.json({
			settings,
			dailyAiUsage,
			capabilities: {
				hasExternalAiKey: Boolean(c.env.EXTERNAL_AI_API_KEY),
				hasAiGateway: Boolean(c.env.AI_GATEWAY_ID),
				hasBrowserBinding: Boolean(c.env.BROWSER),
				hasImageProxySecret: Boolean(c.env.IMAGE_PROXY_SECRET),
				hasVectorizeBinding: Boolean(c.env.VECTORIZE),
			},
		});
	})
	.patch("/settings", async (c) => {
		const body = await c.req.json<SettingsUpdate>().catch(() => ({} as SettingsUpdate));
		const settings = await updateAppSettings(c.env, body);
		return c.json({ settings });
	})
	.post("/profile/evolve", async (c) => {
		try {
			const suggestion = await evolveInterestProfile(c.env);
			return c.json({ suggestion });
		} catch (err) {
			return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
		}
	})
	.post("/profile/draft/dismiss", async (c) => {
		const now = Math.floor(Date.now() / 1000);
		await c.env.DB.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES ('profile_evolution_draft_json', '', ?)
			 ON CONFLICT(key) DO UPDATE SET value = '', updated_at = excluded.updated_at`,
		)
			.bind(now)
			.run();
		return c.json({ ok: true });
	})
	.post("/maintenance/decay", async (c) => {
		const result = await runLowScoreAutoDecay(c.env, { force: true });
		return c.json({ result });
	})
	.post("/newsletter/simulate", async (c) => {
		const body = await c.req
			.json<{
				from?: string;
				subject?: string;
				html?: string;
				text?: string;
				raw?: string;
			}>()
			.catch(() => ({} as Record<string, string | undefined>));

		const encoder = new TextEncoder();
		let rawEmail = body.raw?.trim();
		if (!rawEmail) {
			const from = body.from?.trim() || "Tech Weekly <digest@example-newsletter.com>";
			const subject = body.subject?.trim() || "示例 Newsletter：Cloudflare Workers 生态最新进展";
			const htmlBody =
				body.html?.trim() ||
				`<h1>${subject}</h1><p>这是一封通过 Cloudflare Email Routing 模拟入库的 Newsletter 邮件。追踪像素会被自动剥离，并进入同一条 AI 摘要管线。</p><p>你可以在真实域名下将 <code>news@yourdomain.com</code> 路由到此 Worker。</p>`;
			rawEmail = [
				`From: ${from}`,
				`To: news@yourdomain.com`,
				`Subject: ${subject}`,
				`Date: ${new Date().toUTCString()}`,
				`Message-ID: <sim-${crypto.randomUUID()}@cf-rss.local>`,
				`MIME-Version: 1.0`,
				`Content-Type: text/html; charset=UTF-8`,
				"",
				htmlBody,
			].join("\r\n");
		}

		const buffer = encoder.encode(rawEmail).buffer as ArrayBuffer;
		const result = await ingestNewsletterEmail(c.env, buffer, body.from, "news@yourdomain.com");
		return c.json({ result }, 201);
	})
	.get("/image-proxy", async (c) => {
		return handleImageProxyRequest(c);
	})
	.get("/cid-image", async (c) => {
		return handleCidImageRequest(c);
	});
