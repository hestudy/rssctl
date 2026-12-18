import type {
	AppSettings,
	FeedHealthItem,
	FeedHealthRecommendation,
	FeedHealthResponse,
	FeedTier,
	FeedType,
	ProfileEvolutionDraft,
	ScoreDistribution,
	ScoreDistributionBucket,
} from "../../shared/types";
import {
	DEFAULT_AUTO_DECAY_HOURS,
	DEFAULT_AUTO_DECAY_MAX_SCORE,
	DEFAULT_SEEN_4STAR_DECAY_HOURS,
	DEFAULT_SEEN_DECAY_HOURS,
	getAppSettings,
	parseBoundedInt,
	parseOptionalDecayHours,
} from "./settings";

export interface AutoDecayResult {
	enabled: boolean;
	archivedCount: number;
	seenArchivedCount: number;
	ttlArchivedCount: number;
	cutoffHours: number;
	maxScore: number;
}

async function markCanonicalsAndSiblingsRead(
	db: D1Database,
	rows: Array<{ id: string; dedup_cluster_id: string | null }>,
	now: number,
	readSource: "auto_decay_seen" | "auto_decay_ttl",
): Promise<number> {
	if (rows.length === 0) return 0;

	const canonicalIds = rows.map((r) => r.id);
	const clusterIds = Array.from(
		new Set(rows.map((r) => r.dedup_cluster_id).filter((id): id is string => Boolean(id))),
	);

	const statements: D1PreparedStatement[] = [];
	const CHUNK_SIZE = 80;
	for (let i = 0; i < canonicalIds.length; i += CHUNK_SIZE) {
		const chunk = canonicalIds.slice(i, i + CHUNK_SIZE);
		const ph = chunk.map(() => "?").join(",");
		statements.push(
			db
				.prepare(
					`UPDATE articles
					 SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, ?)
					 WHERE is_read = 0 AND id IN (${ph})`,
				)
				.bind(now, readSource, ...chunk),
		);
	}
	for (let i = 0; i < clusterIds.length; i += CHUNK_SIZE) {
		const chunk = clusterIds.slice(i, i + CHUNK_SIZE);
		const ph = chunk.map(() => "?").join(",");
		statements.push(
			db
				.prepare(
					`UPDATE articles
					 SET is_read = 1, read_at = COALESCE(read_at, ?), read_source = COALESCE(read_source, ?)
					 WHERE is_read = 0 AND dedup_cluster_id IS NOT NULL AND dedup_cluster_id IN (${ph})`,
				)
				.bind(now, readSource, ...chunk),
		);
	}

	for (let i = 0; i < statements.length; i += 90) {
		await db.batch(statements.slice(i, i + 90));
	}

	return canonicalIds.length;
}

/**
 * Automatically marks seen-and-skipped articles and old, unread, low-score articles as read
 * without touching `opened_at`, starred items, boosted items, 5★ articles, or pending AI items.
 */
export async function runLowScoreAutoDecay(
	env: Env,
	options: { force?: boolean; settings?: AppSettings } = {},
): Promise<AutoDecayResult> {
	const settings = options.settings || (await getAppSettings(env));
	const enabled = settings.auto_decay_enabled === "true";
	const cutoffHours = parseBoundedInt(settings.auto_decay_hours, DEFAULT_AUTO_DECAY_HOURS, 12, 720);
	const maxScore = parseBoundedInt(settings.auto_decay_max_score, DEFAULT_AUTO_DECAY_MAX_SCORE, 1, 3);
	const seenDecayHours = parseOptionalDecayHours(settings.seen_decay_hours, DEFAULT_SEEN_DECAY_HOURS, 6, 720);
	const seen4StarDecayHours = parseOptionalDecayHours(
		settings.seen_4star_decay_hours,
		DEFAULT_SEEN_4STAR_DECAY_HOURS,
		12,
		720,
	);

	if (!enabled && !options.force) {
		return {
			enabled: false,
			archivedCount: 0,
			seenArchivedCount: 0,
			ttlArchivedCount: 0,
			cutoffHours,
			maxScore,
		};
	}

	const now = Math.floor(Date.now() / 1000);
	let seenArchivedCount = 0;

	// Pass 1: Exposure-aware soft archive for seen-but-unopened articles (<=3★ and optional 4★; never 5★/starred/boosted)
	if (seenDecayHours > 0 || seen4StarDecayHours > 0) {
		const seenClauses: string[] = [];
		const seenBinds: unknown[] = [];
		let maxSeenCutoff = 0;
		if (seenDecayHours > 0) {
			const c1 = now - seenDecayHours * 3600;
			maxSeenCutoff = Math.max(maxSeenCutoff, c1);
			seenClauses.push(
				`(a.first_impressed_at <= ? AND ((a.ai_score IS NOT NULL AND a.ai_score <= ?) OR (a.ai_status = 'skipped' AND a.feed_id IN (SELECT id FROM feeds WHERE tier != 'core'))))`,
			);
			seenBinds.push(c1, maxScore);
		}
		if (seen4StarDecayHours > 0) {
			const c2 = now - seen4StarDecayHours * 3600;
			maxSeenCutoff = Math.max(maxSeenCutoff, c2);
			seenClauses.push(`(a.first_impressed_at <= ? AND a.ai_score = 4)`);
			seenBinds.push(c2);
		}

		// Top-level first_impressed_at <= maxSeenCutoff bounds the idx_articles_seen_decay_v2 range scan
		const { results: seenCanonicals } = await env.DB.prepare(
			`SELECT a.id, a.dedup_cluster_id
			 FROM articles a
			 WHERE a.is_read = 0
			   AND a.is_starred = 0
			   AND a.is_boosted = 0
			   AND a.canonical_article_id IS NULL
			   AND a.first_impressed_at IS NOT NULL
			   AND a.first_impressed_at <= ?
			   AND a.opened_at IS NULL
			   AND a.outbound_clicked = 0
			   AND (${seenClauses.join(" OR ")})
			   AND (
			     a.dedup_cluster_id IS NULL
			     OR NOT EXISTS (
			       SELECT 1 FROM articles s
			       WHERE s.dedup_cluster_id = a.dedup_cluster_id
			         AND (s.is_starred = 1 OR s.is_boosted = 1)
			     )
			   )
			 LIMIT 1000`,
		)
			.bind(maxSeenCutoff, ...seenBinds)
			.all<{ id: string; dedup_cluster_id: string | null }>();

		seenArchivedCount = await markCanonicalsAndSiblingsRead(env.DB, seenCanonicals, now, "auto_decay_seen");
	}

	// Pass 2: Unseen low-score TTL decay (materialized CTE reuses idx_articles_unread_canonical_pub range scan)
	const cutoffTs = now - cutoffHours * 3600;
	const { results: eligibleCanonicals } = await env.DB.prepare(
		`WITH candidates AS MATERIALIZED (
			SELECT a.id, a.feed_id, a.ai_score, a.ai_status, a.dedup_cluster_id
			FROM articles a
			WHERE a.is_read = 0
			  AND a.is_muted = 0
			  AND a.is_disliked = 0
			  AND a.is_starred = 0
			  AND a.is_boosted = 0
			  AND a.canonical_article_id IS NULL
			  AND a.published_at < ?
		 )
		 SELECT c.id, c.dedup_cluster_id
		 FROM candidates c
		 WHERE (
		     (c.ai_score IS NOT NULL AND c.ai_score <= ?)
		     OR (c.ai_status = 'skipped' AND c.feed_id IN (SELECT id FROM feeds WHERE tier != 'core'))
		   )
		   AND (
		     c.dedup_cluster_id IS NULL
		     OR NOT EXISTS (
		       SELECT 1 FROM articles s
		       WHERE s.dedup_cluster_id = c.dedup_cluster_id
		         AND (s.is_starred = 1 OR s.is_boosted = 1)
		     )
		   )
		 LIMIT 1000`,
	)
		.bind(cutoffTs, maxScore)
		.all<{ id: string; dedup_cluster_id: string | null }>();

	const ttlArchivedCount = await markCanonicalsAndSiblingsRead(env.DB, eligibleCanonicals, now, "auto_decay_ttl");

	return {
		enabled,
		archivedCount: seenArchivedCount + ttlArchivedCount,
		seenArchivedCount,
		ttlArchivedCount,
		cutoffHours,
		maxScore,
	};
}

export interface RawFeedHealthInput {
	tier: FeedTier;
	is_paused: number;
	error_count: number;
	article_count: number;
	scored_count: number;
	high_score_count: number;
	avg_score: number | null;
	opened_count: number;
	exposed_count?: number;
	engaged_count?: number;
	starred_count: number;
	disliked_count: number;
	muted_count: number;
}

export function computeFeedHealthMetrics(input: RawFeedHealthInput): {
	high_score_rate: number | null;
	open_rate: number;
	exposure_open_rate: number | null;
	signal_score: number;
	recommendation: FeedHealthRecommendation;
	recommendation_reason: string;
} {
	const highScoreRate = input.scored_count > 0 ? input.high_score_count / input.scored_count : null;
	const openRate = input.article_count > 0 ? input.opened_count / input.article_count : 0;
	const exposedCount = Math.max(0, Number(input.exposed_count ?? 0));
	const engagedCount = Math.max(0, Number(input.engaged_count ?? input.opened_count));
	const exposureOpenRate = exposedCount > 0 ? Math.min(1, input.opened_count / exposedCount) : null;
	const effectiveOpenRate = exposedCount >= 5 && exposureOpenRate !== null ? exposureOpenRate : openRate;

	// Signal score (0-100): blends AI quality, user genuine opens (exposure-conditioned when available), stars, and dislike/mute penalties
	const qualityPart = highScoreRate !== null ? highScoreRate * 50 : input.avg_score ? (input.avg_score / 5) * 40 : 25;
	const engagePart = Math.min(35, effectiveOpenRate * 70) + Math.min(20, input.starred_count * 7);
	const penaltyPart = Math.min(35, input.disliked_count * 10 + (input.article_count > 0 ? (input.muted_count / input.article_count) * 20 : 0));
	const rawScore = Math.round(Math.min(100, Math.max(0, qualityPart + engagePart - penaltyPart)));

	if (input.error_count >= 5) {
		return {
			high_score_rate: highScoreRate,
			open_rate: openRate,
			exposure_open_rate: exposureOpenRate,
			signal_score: Math.min(rawScore, 20),
			recommendation: "suggest_unsubscribe",
			recommendation_reason: `连续抓取失败 ${input.error_count} 次，建议检查链接或取消订阅`,
		};
	}

	if (input.article_count === 0) {
		return {
			high_score_rate: null,
			open_rate: 0,
			exposure_open_rate: null,
			signal_score: 50,
			recommendation: "quiet",
			recommendation_reason: "统计周期内暂无新文章",
		};
	}

	const legacyUnsubscribe =
		input.article_count >= 15 &&
		input.opened_count === 0 &&
		input.starred_count === 0 &&
		(input.disliked_count >= 2 || (highScoreRate !== null && highScoreRate < 0.05));
	const exposureUnsubscribe =
		input.tier !== "core" &&
		exposedCount >= 30 &&
		input.opened_count === 0 &&
		input.starred_count === 0 &&
		(highScoreRate === null || highScoreRate < 0.15);

	if (legacyUnsubscribe || exposureUnsubscribe) {
		return {
			high_score_rate: highScoreRate,
			open_rate: openRate,
			exposure_open_rate: exposureOpenRate,
			signal_score: rawScore,
			recommendation: "suggest_unsubscribe",
			recommendation_reason: exposureUnsubscribe && !legacyUnsubscribe
				? `近周期曝光 ${exposedCount} 篇但打开 0 篇，建议暂停或退订`
				: `近周期发文 ${input.article_count} 篇但 0 打开且高分极少，建议暂停或退订`,
		};
	}

	const legacyFilter =
		input.tier !== "filter" &&
		input.article_count >= 10 &&
		input.starred_count === 0 &&
		((highScoreRate !== null && highScoreRate < 0.25) || (openRate < 0.1 && input.disliked_count >= 1));
	const exposureFilter =
		input.tier !== "filter" &&
		exposedCount >= 15 &&
		input.starred_count === 0 &&
		exposureOpenRate !== null &&
		exposureOpenRate < 0.08 &&
		engagedCount <= 1;

	if (legacyFilter || exposureFilter) {
		return {
			high_score_rate: highScoreRate,
			open_rate: openRate,
			exposure_open_rate: exposureOpenRate,
			signal_score: rawScore,
			recommendation: "suggest_filter",
			recommendation_reason:
				highScoreRate !== null && highScoreRate < 0.25
					? `发文 ${input.article_count} 篇但 4★+ 仅占 ${Math.round(highScoreRate * 100)}%，建议降级为「仅看精选」`
					: exposureFilter
						? `近周期曝光 ${exposedCount} 篇仅打开 ${input.opened_count} 篇（${Math.round((exposureOpenRate ?? 0) * 100)}%），建议降级为「仅看精选」`
						: `发文 ${input.article_count} 篇、打开率仅 ${Math.round(openRate * 100)}%，建议降级为「仅看精选」`,
		};
	}

	return {
		high_score_rate: highScoreRate,
		open_rate: openRate,
		exposure_open_rate: exposureOpenRate,
		signal_score: rawScore,
		recommendation: "healthy",
		recommendation_reason:
			input.tier === "filter"
				? "已处于「仅看精选」降噪池，仅高分与必看文章入箱"
				: highScoreRate !== null && highScoreRate >= 0.45
					? `高分占比 ${Math.round(highScoreRate * 100)}%，信噪比优秀`
					: "信噪比表现正常",
	};
}

interface FeedHealthSqlRow {
	feed_id: string;
	title: string;
	feed_url: string;
	icon_url: string | null;
	type: FeedType;
	folder_id: string | null;
	folder_name: string | null;
	tier: FeedTier;
	is_paused: number;
	error_count: number;
	last_error: string | null;
	ai_summary_enabled: number;
	article_count: number;
	scored_count: number;
	high_score_count: number;
	avg_score: number | null;
	opened_count: number;
	exposed_count: number;
	engaged_count: number;
	starred_count: number;
	disliked_count: number;
	muted_count: number;
	duplicate_count: number;
	unread_count: number;
}

interface ScoreCountRow {
	score: number;
	count: number;
}

const SCORE_BUCKETS: ReadonlyArray<1 | 2 | 3 | 4 | 5> = [1, 2, 3, 4, 5];

export function buildScoreDistribution(rows7: ScoreCountRow[], rows30: ScoreCountRow[]): ScoreDistribution {
	const map7 = new Map<number, number>();
	for (const row of rows7) {
		const s = Math.round(Number(row.score));
		if (s >= 1 && s <= 5) {
			map7.set(s, (map7.get(s) ?? 0) + Number(row.count ?? 0));
		}
	}

	const map30 = new Map<number, number>();
	for (const row of rows30) {
		const s = Math.round(Number(row.score));
		if (s >= 1 && s <= 5) {
			map30.set(s, (map30.get(s) ?? 0) + Number(row.count ?? 0));
		}
	}

	const days7: ScoreDistributionBucket[] = SCORE_BUCKETS.map((score) => ({
		score,
		count: map7.get(score) ?? 0,
	}));
	const days30: ScoreDistributionBucket[] = SCORE_BUCKETS.map((score) => ({
		score,
		count: map30.get(score) ?? 0,
	}));

	const total7 = days7.reduce((sum, b) => sum + b.count, 0);
	const total30 = days30.reduce((sum, b) => sum + b.count, 0);

	let dominantBucket7: number | null = null;
	let dominantShare7 = 0;
	if (total7 > 0) {
		let topBucket = days7[0];
		for (const bucket of days7) {
			if (bucket.count > topBucket.count) {
				topBucket = bucket;
			}
		}
		dominantBucket7 = topBucket.score;
		dominantShare7 = Math.round((topBucket.count / total7) * 10000) / 10000;
	}

	return {
		days7,
		days30,
		total7,
		total30,
		dominantBucket7,
		dominantShare7,
	};
}

export function parseProfileEvolutionDraft(raw: string | null | undefined): ProfileEvolutionDraft | null {
	if (!raw || !raw.trim()) return null;
	try {
		const parsed = JSON.parse(raw) as Partial<ProfileEvolutionDraft>;
		if (
			!parsed ||
			typeof parsed !== "object" ||
			typeof parsed.reasoning !== "string" ||
			typeof parsed.generated_at !== "number"
		) {
			return null;
		}
		return {
			suggested_interest_topics:
				typeof parsed.suggested_interest_topics === "string" ? parsed.suggested_interest_topics : "",
			suggested_avoid_topics:
				typeof parsed.suggested_avoid_topics === "string" ? parsed.suggested_avoid_topics : "",
			reasoning: parsed.reasoning,
			positive_count: Number(parsed.positive_count ?? 0),
			negative_count: Number(parsed.negative_count ?? 0),
			implicit_positive_count:
				typeof parsed.implicit_positive_count === "number" ? parsed.implicit_positive_count : undefined,
			implicit_negative_count:
				typeof parsed.implicit_negative_count === "number" ? parsed.implicit_negative_count : undefined,
			generated_at: parsed.generated_at,
		};
	} catch {
		return null;
	}
}

export async function getFeedHealthReport(env: Env, rawDays = 30): Promise<FeedHealthResponse> {
	const days = Math.min(90, Math.max(7, Math.round(rawDays || 30)));
	const now = Math.floor(Date.now() / 1000);
	const cutoff = now - days * 86400;
	const cutoff7 = now - 7 * 86400;
	const cutoff30 = now - 30 * 86400;

	const [{ results: rows }, feedbackRow, { results: scoreRows7 }, { results: scoreRows30 }, draftRow] =
		await Promise.all([
			env.DB.prepare(
				`SELECT
					f.id AS feed_id,
					f.title,
					f.feed_url,
					f.icon_url,
					f.type,
					f.folder_id,
					fo.name AS folder_name,
					f.tier,
					f.is_paused,
					f.error_count,
					f.last_error,
					f.ai_summary_enabled,
					COUNT(a.id) AS article_count,
					SUM(CASE WHEN a.ai_score IS NOT NULL THEN 1 ELSE 0 END) AS scored_count,
					SUM(CASE WHEN a.ai_score >= 4 THEN 1 ELSE 0 END) AS high_score_count,
					AVG(CASE WHEN a.ai_score IS NOT NULL THEN CAST(a.ai_score AS REAL) ELSE NULL END) AS avg_score,
					SUM(CASE WHEN a.opened_at IS NOT NULL THEN 1 ELSE 0 END) AS opened_count,
					SUM(CASE WHEN a.first_impressed_at IS NOT NULL THEN 1 ELSE 0 END) AS exposed_count,
					SUM(CASE WHEN a.is_starred = 1 OR a.outbound_clicked = 1 OR a.read_dwell_sec >= 15 OR (a.opened_at IS NOT NULL AND a.read_dwell_sec = 0) THEN 1 ELSE 0 END) AS engaged_count,
					SUM(CASE WHEN a.is_starred = 1 THEN 1 ELSE 0 END) AS starred_count,
					SUM(CASE WHEN a.is_disliked = 1 THEN 1 ELSE 0 END) AS disliked_count,
					SUM(CASE WHEN a.is_muted = 1 THEN 1 ELSE 0 END) AS muted_count,
					SUM(CASE WHEN a.canonical_article_id IS NOT NULL THEN 1 ELSE 0 END) AS duplicate_count,
					SUM(CASE
						WHEN a.id IS NOT NULL
						  AND a.canonical_article_id IS NULL
						  AND a.is_read = 0
						  AND a.is_muted = 0
						  AND a.is_disliked = 0
						  AND (f.tier != 'filter' OR a.is_boosted = 1 OR a.ai_score >= 4)
						THEN 1 ELSE 0 END) AS unread_count
				 FROM feeds f
				 LEFT JOIN folders fo ON fo.id = f.folder_id
				 LEFT JOIN articles a ON a.feed_id = f.id AND a.published_at >= ?
				 GROUP BY f.id
				 ORDER BY article_count DESC, f.title COLLATE NOCASE ASC`,
			)
				.bind(cutoff)
				.all<FeedHealthSqlRow>(),
			env.DB.prepare(
				`SELECT
					SUM(CASE WHEN is_starred = 1 THEN 1 ELSE 0 END) AS starred_recent,
					SUM(CASE WHEN is_disliked = 1 THEN 1 ELSE 0 END) AS disliked_recent
				 FROM articles
				 WHERE published_at >= ? OR read_at >= ?`,
			)
				.bind(cutoff, cutoff)
				.first<{ starred_recent: number | null; disliked_recent: number | null }>(),
			env.DB.prepare(
				`SELECT ai_score AS score, COUNT(*) AS count
				 FROM articles
				 WHERE ai_score IS NOT NULL AND published_at >= ?
				 GROUP BY ai_score`,
			)
				.bind(cutoff7)
				.all<ScoreCountRow>(),
			env.DB.prepare(
				`SELECT ai_score AS score, COUNT(*) AS count
				 FROM articles
				 WHERE ai_score IS NOT NULL AND published_at >= ?
				 GROUP BY ai_score`,
			)
				.bind(cutoff30)
				.all<ScoreCountRow>(),
			env.DB.prepare("SELECT value FROM settings WHERE key = 'profile_evolution_draft_json'")
				.first<{ value: string }>()
				.catch(() => null),
		]);

	const feeds: FeedHealthItem[] = rows.map((row) => {
		const articleCount = Number(row.article_count ?? 0);
		const scoredCount = Number(row.scored_count ?? 0);
		const highScoreCount = Number(row.high_score_count ?? 0);
		const openedCount = Number(row.opened_count ?? 0);
		const exposedCount = Number(row.exposed_count ?? 0);
		const engagedCount = Number(row.engaged_count ?? 0);
		const starredCount = Number(row.starred_count ?? 0);
		const dislikedCount = Number(row.disliked_count ?? 0);
		const mutedCount = Number(row.muted_count ?? 0);
		const duplicateCount = Number(row.duplicate_count ?? 0);
		const duplicateRate = articleCount > 0 ? Math.round((duplicateCount / articleCount) * 10000) / 10000 : 0;
		const unreadCount = Number(row.unread_count ?? 0);
		const avgScore = row.avg_score !== null && row.avg_score !== undefined ? Math.round(Number(row.avg_score) * 10) / 10 : null;

		const metrics = computeFeedHealthMetrics({
			tier: row.tier || "normal",
			is_paused: row.is_paused,
			error_count: row.error_count,
			article_count: articleCount,
			scored_count: scoredCount,
			high_score_count: highScoreCount,
			avg_score: avgScore,
			opened_count: openedCount,
			exposed_count: exposedCount,
			engaged_count: engagedCount,
			starred_count: starredCount,
			disliked_count: dislikedCount,
			muted_count: mutedCount,
		});

		return {
			feed_id: row.feed_id,
			title: row.title,
			feed_url: row.feed_url,
			icon_url: row.icon_url,
			type: row.type,
			folder_id: row.folder_id,
			folder_name: row.folder_name,
			tier: row.tier || "normal",
			is_paused: row.is_paused,
			error_count: row.error_count,
			last_error: row.last_error,
			ai_summary_enabled: row.ai_summary_enabled,
			article_count: articleCount,
			scored_count: scoredCount,
			high_score_count: highScoreCount,
			avg_score: avgScore,
			opened_count: openedCount,
			exposed_count: exposedCount,
			engaged_count: engagedCount,
			starred_count: starredCount,
			disliked_count: dislikedCount,
			muted_count: mutedCount,
			duplicate_count: duplicateCount,
			duplicate_rate: duplicateRate,
			unread_count: unreadCount,
			...metrics,
		};
	});

	const priorityOrder: Record<FeedHealthRecommendation, number> = {
		suggest_unsubscribe: 0,
		suggest_filter: 1,
		healthy: 2,
		quiet: 3,
	};

	feeds.sort((a, b) => {
		const pDiff = priorityOrder[a.recommendation] - priorityOrder[b.recommendation];
		if (pDiff !== 0) return pDiff;
		return b.article_count - a.article_count;
	});

	const profileDraft = parseProfileEvolutionDraft(draftRow?.value);
	const suggestFilterCount = feeds.filter((f) => f.recommendation === "suggest_filter").length;
	const suggestUnsubscribeCount = feeds.filter((f) => f.recommendation === "suggest_unsubscribe").length;

	if (days === 30) {
		await writeFeedHealthCountCache(env.DB, suggestFilterCount + suggestUnsubscribeCount, now);
	}

	return {
		days,
		summary: {
			total_feeds: feeds.length,
			core_feeds: feeds.filter((f) => f.tier === "core").length,
			normal_feeds: feeds.filter((f) => f.tier === "normal").length,
			filter_feeds: feeds.filter((f) => f.tier === "filter").length,
			suggest_filter_count: suggestFilterCount,
			suggest_unsubscribe_count: suggestUnsubscribeCount,
			starred_recent: Number(feedbackRow?.starred_recent ?? 0),
			disliked_recent: Number(feedbackRow?.disliked_recent ?? 0),
		},
		feeds,
		score_distribution: buildScoreDistribution(scoreRows7, scoreRows30),
		profile_draft: profileDraft,
	};
}

const HEALTH_ACTION_CACHE_KEY = "health_action_count_cache";
const HEALTH_ACTION_CACHE_TTL_SEC = 1800;

async function writeFeedHealthCountCache(db: D1Database, feedActionableCount: number, now: number): Promise<void> {
	await db
		.prepare(
			"INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
		)
		.bind(HEALTH_ACTION_CACHE_KEY, JSON.stringify({ count: feedActionableCount, computed_at: now }), now)
		.run()
		.catch(() => {});
}

export async function invalidateFeedHealthCountCache(db: D1Database): Promise<void> {
	await db
		.prepare("DELETE FROM settings WHERE key = ?")
		.bind(HEALTH_ACTION_CACHE_KEY)
		.run()
		.catch(() => {});
}

export async function countActionableFeedHealth(env: Env, days = 30): Promise<number> {
	const resolvedDays = Math.min(90, Math.max(7, days));
	const now = Math.floor(Date.now() / 1000);

	const [cacheRow, draftRow] = await Promise.all([
		resolvedDays === 30
			? env.DB.prepare("SELECT value FROM settings WHERE key = ?")
					.bind(HEALTH_ACTION_CACHE_KEY)
					.first<{ value: string }>()
					.catch(() => null)
			: Promise.resolve(null),
		env.DB.prepare("SELECT value FROM settings WHERE key = 'profile_evolution_draft_json'")
			.first<{ value: string }>()
			.catch(() => null),
	]);

	const draftBonus = parseProfileEvolutionDraft(draftRow?.value) ? 1 : 0;

	if (resolvedDays === 30 && cacheRow?.value) {
		try {
			const parsed = JSON.parse(cacheRow.value) as { count?: unknown; computed_at?: unknown };
			if (
				typeof parsed.count === "number" &&
				Number.isFinite(parsed.count) &&
				typeof parsed.computed_at === "number" &&
				now - parsed.computed_at >= 0 &&
				now - parsed.computed_at < HEALTH_ACTION_CACHE_TTL_SEC
			) {
				return parsed.count + draftBonus;
			}
		} catch {
			// Fall through and recompute on malformed cache
		}
	}

	const cutoff = now - resolvedDays * 86400;
	const { results: rows } = await env.DB.prepare(
		`SELECT
			f.tier,
			f.is_paused,
			f.error_count,
			COUNT(a.id) AS article_count,
			SUM(CASE WHEN a.ai_score IS NOT NULL THEN 1 ELSE 0 END) AS scored_count,
			SUM(CASE WHEN a.ai_score >= 4 THEN 1 ELSE 0 END) AS high_score_count,
			AVG(CASE WHEN a.ai_score IS NOT NULL THEN CAST(a.ai_score AS REAL) ELSE NULL END) AS avg_score,
			SUM(CASE WHEN a.opened_at IS NOT NULL THEN 1 ELSE 0 END) AS opened_count,
			SUM(CASE WHEN a.first_impressed_at IS NOT NULL THEN 1 ELSE 0 END) AS exposed_count,
			SUM(CASE WHEN a.is_starred = 1 OR a.outbound_clicked = 1 OR a.read_dwell_sec >= 15 OR (a.opened_at IS NOT NULL AND a.read_dwell_sec = 0) THEN 1 ELSE 0 END) AS engaged_count,
			SUM(CASE WHEN a.is_starred = 1 THEN 1 ELSE 0 END) AS starred_count,
			SUM(CASE WHEN a.is_disliked = 1 THEN 1 ELSE 0 END) AS disliked_count,
			SUM(CASE WHEN a.is_muted = 1 THEN 1 ELSE 0 END) AS muted_count
		 FROM feeds f
		 LEFT JOIN articles a ON a.feed_id = f.id AND a.published_at >= ?
		 GROUP BY f.id`,
	)
		.bind(cutoff)
		.all<RawFeedHealthInput>();

	let feedActionable = 0;
	for (const row of rows) {
		const metrics = computeFeedHealthMetrics({
			tier: row.tier || "normal",
			is_paused: Number(row.is_paused ?? 0),
			error_count: Number(row.error_count ?? 0),
			article_count: Number(row.article_count ?? 0),
			scored_count: Number(row.scored_count ?? 0),
			high_score_count: Number(row.high_score_count ?? 0),
			avg_score: row.avg_score !== null && row.avg_score !== undefined ? Number(row.avg_score) : null,
			opened_count: Number(row.opened_count ?? 0),
			exposed_count: Number(row.exposed_count ?? 0),
			engaged_count: Number(row.engaged_count ?? 0),
			starred_count: Number(row.starred_count ?? 0),
			disliked_count: Number(row.disliked_count ?? 0),
			muted_count: Number(row.muted_count ?? 0),
		});
		if (metrics.recommendation === "suggest_filter" || metrics.recommendation === "suggest_unsubscribe") {
			feedActionable++;
		}
	}

	if (resolvedDays === 30) {
		await writeFeedHealthCountCache(env.DB, feedActionable, now);
	}

	return feedActionable + draftBonus;
}
