import type {
	FeedHealthItem,
	FeedHealthRecommendation,
	FeedHealthResponse,
	FeedTier,
	FeedType,
	ScoreDistribution,
	ScoreDistributionBucket,
} from "../../shared/types";
import {
	DEFAULT_AUTO_DECAY_HOURS,
	DEFAULT_AUTO_DECAY_MAX_SCORE,
	getAppSettings,
	parseBoundedInt,
} from "./settings";

export interface AutoDecayResult {
	enabled: boolean;
	archivedCount: number;
	cutoffHours: number;
	maxScore: number;
}

/**
 * Automatically marks old, unread, low-score articles as read without touching `opened_at`,
 * starred items, boosted items, high-score articles, or articles still waiting for AI scoring.
 */
export async function runLowScoreAutoDecay(
	env: Env,
	options: { force?: boolean } = {},
): Promise<AutoDecayResult> {
	const settings = await getAppSettings(env);
	const enabled = settings.auto_decay_enabled === "true";
	const cutoffHours = parseBoundedInt(settings.auto_decay_hours, DEFAULT_AUTO_DECAY_HOURS, 12, 720);
	const maxScore = parseBoundedInt(settings.auto_decay_max_score, DEFAULT_AUTO_DECAY_MAX_SCORE, 1, 3);

	if (!enabled && !options.force) {
		return { enabled: false, archivedCount: 0, cutoffHours, maxScore };
	}

	const now = Math.floor(Date.now() / 1000);
	const cutoffTs = now - cutoffHours * 3600;

	// Decay only canonical/standalone articles (skipping any cluster that has a starred or boosted member),
	// and cascade is_read = 1 to all siblings sharing their dedup_cluster_id.
	const { results: eligibleCanonicals } = await env.DB.prepare(
		`SELECT a.id, a.dedup_cluster_id
		 FROM articles a
		 WHERE a.is_read = 0
		   AND a.is_starred = 0
		   AND a.is_boosted = 0
		   AND a.canonical_article_id IS NULL
		   AND a.published_at < ?
		   AND (
		     (a.ai_score IS NOT NULL AND a.ai_score <= ?)
		     OR (a.ai_status = 'skipped' AND a.feed_id IN (SELECT id FROM feeds WHERE tier != 'core'))
		   )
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
		.bind(cutoffTs, maxScore)
		.all<{ id: string; dedup_cluster_id: string | null }>();

	if (eligibleCanonicals.length === 0) {
		return {
			enabled,
			archivedCount: 0,
			cutoffHours,
			maxScore,
		};
	}

	const canonicalIds = eligibleCanonicals.map((r) => r.id);
	const clusterIds = Array.from(
		new Set(eligibleCanonicals.map((r) => r.dedup_cluster_id).filter((id): id is string => Boolean(id))),
	);

	const statements: D1PreparedStatement[] = [];
	const CHUNK_SIZE = 80;
	for (let i = 0; i < canonicalIds.length; i += CHUNK_SIZE) {
		const chunk = canonicalIds.slice(i, i + CHUNK_SIZE);
		const ph = chunk.map(() => "?").join(",");
		statements.push(
			env.DB.prepare(
				`UPDATE articles
				 SET is_read = 1, read_at = COALESCE(read_at, ?)
				 WHERE is_read = 0 AND id IN (${ph})`,
			).bind(now, ...chunk),
		);
	}
	for (let i = 0; i < clusterIds.length; i += CHUNK_SIZE) {
		const chunk = clusterIds.slice(i, i + CHUNK_SIZE);
		const ph = chunk.map(() => "?").join(",");
		statements.push(
			env.DB.prepare(
				`UPDATE articles
				 SET is_read = 1, read_at = COALESCE(read_at, ?)
				 WHERE is_read = 0 AND dedup_cluster_id IN (${ph})`,
			).bind(now, ...chunk),
		);
	}

	for (let i = 0; i < statements.length; i += 90) {
		await env.DB.batch(statements.slice(i, i + 90));
	}

	return {
		enabled,
		archivedCount: canonicalIds.length,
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
	starred_count: number;
	disliked_count: number;
	muted_count: number;
}

export function computeFeedHealthMetrics(input: RawFeedHealthInput): {
	high_score_rate: number | null;
	open_rate: number;
	signal_score: number;
	recommendation: FeedHealthRecommendation;
	recommendation_reason: string;
} {
	const highScoreRate = input.scored_count > 0 ? input.high_score_count / input.scored_count : null;
	const openRate = input.article_count > 0 ? input.opened_count / input.article_count : 0;

	// Signal score (0-100): blends AI quality, user genuine opens, stars, and dislike/mute penalties
	const qualityPart = highScoreRate !== null ? highScoreRate * 50 : input.avg_score ? (input.avg_score / 5) * 40 : 25;
	const engagePart = Math.min(35, openRate * 70) + Math.min(20, input.starred_count * 7);
	const penaltyPart = Math.min(35, input.disliked_count * 10 + (input.article_count > 0 ? (input.muted_count / input.article_count) * 20 : 0));
	const rawScore = Math.round(Math.min(100, Math.max(0, qualityPart + engagePart - penaltyPart)));

	if (input.error_count >= 5) {
		return {
			high_score_rate: highScoreRate,
			open_rate: openRate,
			signal_score: Math.min(rawScore, 20),
			recommendation: "suggest_unsubscribe",
			recommendation_reason: `连续抓取失败 ${input.error_count} 次，建议检查链接或取消订阅`,
		};
	}

	if (input.article_count === 0) {
		return {
			high_score_rate: null,
			open_rate: 0,
			signal_score: 50,
			recommendation: "quiet",
			recommendation_reason: "统计周期内暂无新文章",
		};
	}

	const highNoiseUnsubscribe =
		input.article_count >= 15 &&
		input.opened_count === 0 &&
		input.starred_count === 0 &&
		(input.disliked_count >= 2 || (highScoreRate !== null && highScoreRate < 0.05));

	if (highNoiseUnsubscribe) {
		return {
			high_score_rate: highScoreRate,
			open_rate: openRate,
			signal_score: rawScore,
			recommendation: "suggest_unsubscribe",
			recommendation_reason: `近周期发文 ${input.article_count} 篇但 0 打开且高分极少，建议暂停或退订`,
		};
	}

	const noisyCandidateForFilter =
		input.tier !== "filter" &&
		input.article_count >= 10 &&
		input.starred_count === 0 &&
		((highScoreRate !== null && highScoreRate < 0.25) || (openRate < 0.1 && input.disliked_count >= 1));

	if (noisyCandidateForFilter) {
		return {
			high_score_rate: highScoreRate,
			open_rate: openRate,
			signal_score: rawScore,
			recommendation: "suggest_filter",
			recommendation_reason:
				highScoreRate !== null && highScoreRate < 0.25
					? `发文 ${input.article_count} 篇但 4★+ 仅占 ${Math.round(highScoreRate * 100)}%，建议降级为「仅看精选」`
					: `发文 ${input.article_count} 篇、打开率仅 ${Math.round(openRate * 100)}%，建议降级为「仅看精选」`,
		};
	}

	return {
		high_score_rate: highScoreRate,
		open_rate: openRate,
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

export async function getFeedHealthReport(env: Env, rawDays = 30): Promise<FeedHealthResponse> {
	const days = Math.min(90, Math.max(7, Math.round(rawDays || 30)));
	const now = Math.floor(Date.now() / 1000);
	const cutoff = now - days * 86400;
	const cutoff7 = now - 7 * 86400;
	const cutoff30 = now - 30 * 86400;

	const [{ results: rows }, feedbackRow, { results: scoreRows7 }, { results: scoreRows30 }] = await Promise.all([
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
	]);

	const feeds: FeedHealthItem[] = rows.map((row) => {
		const articleCount = Number(row.article_count ?? 0);
		const scoredCount = Number(row.scored_count ?? 0);
		const highScoreCount = Number(row.high_score_count ?? 0);
		const openedCount = Number(row.opened_count ?? 0);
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

	return {
		days,
		summary: {
			total_feeds: feeds.length,
			core_feeds: feeds.filter((f) => f.tier === "core").length,
			normal_feeds: feeds.filter((f) => f.tier === "normal").length,
			filter_feeds: feeds.filter((f) => f.tier === "filter").length,
			suggest_filter_count: feeds.filter((f) => f.recommendation === "suggest_filter").length,
			suggest_unsubscribe_count: feeds.filter((f) => f.recommendation === "suggest_unsubscribe").length,
			starred_recent: Number(feedbackRow?.starred_recent ?? 0),
			disliked_recent: Number(feedbackRow?.disliked_recent ?? 0),
		},
		feeds,
		score_distribution: buildScoreDistribution(scoreRows7, scoreRows30),
	};
}
