import type { ArticleDetail, ArticleSummary, Feed } from "../../shared/types";

export const ARTICLES_PAGE_SIZE = 60;

export interface RetainedArticleState {
	scopeKey: string;
	index: number;
	article: ArticleSummary;
}

/**
 * Flattens paginated article responses while deduplicating by article ID so
 * newly ingested items or read-state shifts between pages never produce duplicate cards.
 */
export function flattenArticlePages(
	pages: ReadonlyArray<{ articles: ArticleSummary[] }> | undefined,
): ArticleSummary[] {
	if (!pages || pages.length === 0) return [];
	const seen = new Set<string>();
	const result: ArticleSummary[] = [];
	for (const page of pages) {
		for (const article of page.articles) {
			if (!seen.has(article.id)) {
				seen.add(article.id);
				result.push(article);
			}
		}
	}
	return result;
}

/**
 * Selects active (non-paused) RSS feeds ordered oldest-fetched first and splits their IDs
 * into fixed-size batches suitable for Cloudflare Workers Free Plan limits.
 */
export function buildRefreshFeedBatches(feeds: Feed[], batchSize = 8): string[][] {
	const safeSize = Math.max(1, Math.min(12, Math.floor(batchSize)));
	const activeRss = feeds
		.filter((f) => f.type === "rss" && f.is_paused === 0)
		.slice()
		.sort((a, b) => (a.last_fetched_at ?? 0) - (b.last_fetched_at ?? 0));

	const batches: string[][] = [];
	for (let i = 0; i < activeRss.length; i += safeSize) {
		batches.push(activeRss.slice(i, i + safeSize).map((f) => f.id));
	}
	return batches;
}

/**
 * Computes the index an article will occupy after any previously-read articles
 * (other than the newly selected one) are evicted from an unread-filtered list.
 */
export function computeRetainedArticleIndex(
	visibleArticles: ArticleSummary[],
	targetArticleId: string,
	isUnreadFiltered: boolean,
): number {
	const remaining = isUnreadFiltered
		? visibleArticles.filter((item) => !item.is_read || item.id === targetArticleId)
		: visibleArticles;
	const idx = remaining.findIndex((item) => item.id === targetArticleId);
	return idx >= 0 ? idx : 0;
}

/**
 * Resolves the visible article list for `ArticleList`:
 * - In unread-filtered views, keeps the currently active article visible even after
 *   it is marked read, and evicts previously-read items once selection moves away.
 * - If a background refetch drops the active read article, re-inserts it at its
 *   remembered position merged with the latest `ArticleDetail` metadata.
 */
export function resolveVisibleArticles(params: {
	rawArticles: ArticleSummary[];
	isUnreadFiltered: boolean;
	selectedArticleId: string | null;
	retainedArticle: RetainedArticleState | null;
	scopeKey: string;
	activeDetail?: ArticleDetail | null;
}): ArticleSummary[] {
	const { rawArticles, isUnreadFiltered, selectedArticleId, retainedArticle, scopeKey, activeDetail } = params;

	let list = isUnreadFiltered
		? rawArticles.filter((a) => !a.is_read || a.id === selectedArticleId)
		: rawArticles;

	if (
		isUnreadFiltered &&
		selectedArticleId &&
		retainedArticle &&
		retainedArticle.scopeKey === scopeKey &&
		retainedArticle.article.id === selectedArticleId &&
		!list.some((a) => a.id === selectedArticleId)
	) {
		const merged: ArticleSummary =
			activeDetail && activeDetail.id === selectedArticleId
				? {
						...retainedArticle.article,
						title: activeDetail.title,
						title_zh: activeDetail.title_zh,
						excerpt: activeDetail.excerpt,
						fulltext_status: activeDetail.fulltext_status,
						ai_tldr: activeDetail.ai_tldr,
						ai_points: activeDetail.ai_points,
						ai_tags: activeDetail.ai_tags,
						ai_score: activeDetail.ai_score,
						ai_status: activeDetail.ai_status,
						ai_error: activeDetail.ai_error,
						is_read: activeDetail.is_read,
						is_starred: activeDetail.is_starred,
						is_disliked: activeDetail.is_disliked,
						read_at: activeDetail.read_at,
						has_translation: activeDetail.has_translation,
					}
				: retainedArticle.article;

		const insertAt = Math.min(Math.max(0, retainedArticle.index), list.length);
		list = [...list.slice(0, insertAt), merged, ...list.slice(insertAt)];
	}

	return list;
}
