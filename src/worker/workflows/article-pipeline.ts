import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { ArticlePipelinePayload, FulltextMode } from "../../shared/types";
import { enrichArticleIfEligible, translateArticleBilingual } from "../services/ai";
import { extractFulltextForArticle } from "../services/fulltext";
import { hasExpiringImageUrls, mirrorArticleImagesToR2 } from "../services/image-proxy";
import { getAppSettings } from "../services/settings";

/**
 * Durable per-article processing pipeline powered by Cloudflare Workflows.
 * Keeps large content payloads in R2 and passes only small metadata between steps.
 */
export class ArticlePipelineWorkflow extends WorkflowEntrypoint<Env, ArticlePipelinePayload> {
	async run(event: WorkflowEvent<ArticlePipelinePayload>, step: WorkflowStep): Promise<void> {
		const { articleId, feedId, forceFulltext, skipFulltext, forceAi, preferBrowser } = event.payload;

		// Step 1: Check feed & global policies first so we skip unnecessary steps
		const policy = await step.do("check-policy", async () => {
			const [settings, feed] = await Promise.all([
				getAppSettings(this.env),
				this.env.DB.prepare("SELECT fulltext_mode, ai_summary_enabled, auto_translate FROM feeds WHERE id = ?")
					.bind(feedId)
					.first<{ fulltext_mode: FulltextMode; ai_summary_enabled: number; auto_translate: number }>(),
			]);

			const fulltextMode = feed?.fulltext_mode || settings.default_fulltext_mode || "auto";
			return {
				runFulltext: !skipFulltext && Boolean(forceFulltext || fulltextMode !== "off"),
				runAi: Boolean(forceAi || (settings.ai_enabled === "true" && (feed?.ai_summary_enabled ?? 1) === 1)),
				runAutoTranslate: (feed?.auto_translate ?? 0) === 1,
			};
		});

		// Step 2: Full-text extraction (Tier 1 RSS -> Tier 2 Fetch+Readability -> Tier 3 Browser Run)
		if (policy.runFulltext) {
			await step.do(
				"extract-fulltext",
				{
					retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
					timeout: "45 seconds",
				},
				async () => {
					return extractFulltextForArticle(this.env, articleId, {
						force: forceFulltext,
						preferBrowser,
					});
				},
			);
		}

		// Step 3: AI summarization, title translation, tagging, and relevance scoring
		// Automatic runs respect `ai_min_words` and `ai_daily_limit`; manual `forceAi` bypasses both.
		let aiScore: number | null = null;
		if (policy.runAi) {
			const aiResult = await step.do(
				"ai-summarize",
				{
					retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
					timeout: "60 seconds",
				},
				async () => {
					const result = await enrichArticleIfEligible(this.env, articleId, { force: forceAi });
					if (result.skipped) {
						return { skipped: true, reason: result.reason, wordCount: result.wordCount ?? 0, score: null as number | null };
					}
					return {
						skipped: false,
						score: result.summary.score,
						score100: result.summary.score_100,
						contentType: result.summary.content_type,
						hasTitleZh: Boolean(result.summary.title_zh),
						wordCount: result.wordCount,
					};
				},
			);
			aiScore = aiResult.score;
		}

		// Step 3.5: Single batched R2 image mirroring step for high-score, starred, or expiring-URL articles
		await step.do(
			"mirror-images",
			{
				retries: { limit: 1, delay: "5 seconds" },
				timeout: "45 seconds",
			},
			async () => {
				try {
					const row = await this.env.DB.prepare(
						"SELECT content_r2_key, url, ai_score, is_starred FROM articles WHERE id = ?",
					)
						.bind(articleId)
						.first<{
							content_r2_key: string | null;
							url: string | null;
							ai_score: number | null;
							is_starred: number;
						}>();
					if (!row?.content_r2_key) {
						return { skipped: true, reason: "no-content" };
					}
					const obj = await this.env.BUCKET.get(row.content_r2_key);
					if (!obj) {
						return { skipped: true, reason: "missing-r2-body" };
					}
					const html = await obj.text();
					const isStarred = row.is_starred === 1;
					const effectiveScore = row.ai_score ?? aiScore ?? 0;
					const isHighScore = effectiveScore >= 4;
					const hasExpiring = hasExpiringImageUrls(html, row.url);

					if (!isStarred && !isHighScore && !hasExpiring) {
						return { skipped: true, reason: "not-eligible" };
					}

					const result = await mirrorArticleImagesToR2(this.env, {
						html,
						articleUrl: row.url,
						pin: isStarred,
						forceAll: isStarred || isHighScore,
						maxImages: 12,
					});
					return {
						skipped: false,
						scanned: result.scanned,
						mirrored: result.mirrored,
						alreadyCached: result.skipped,
						failed: result.failed,
					};
				} catch (err) {
					return {
						skipped: true,
						reason: "error",
						error: err instanceof Error ? err.message : String(err),
					};
				}
			},
		);

		// Step 4: Optional auto bilingual translation for priority feeds
		if (policy.runAutoTranslate) {
			await step.do(
				"auto-translate",
				{
					retries: { limit: 2, delay: "15 seconds", backoff: "exponential" },
					timeout: "2 minutes",
				},
				async () => {
					const translation = await translateArticleBilingual(this.env, articleId);
					return { segmentCount: translation.segments.length };
				},
			);
		}
	}
}
