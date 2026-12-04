import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { ArticlePipelinePayload, FulltextMode } from "../../shared/types";
import { enrichArticleIfEligible, translateArticleBilingual } from "../services/ai";
import { extractFulltextForArticle } from "../services/fulltext";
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
		if (policy.runAi) {
			await step.do(
				"ai-summarize",
				{
					retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
					timeout: "60 seconds",
				},
				async () => {
					const result = await enrichArticleIfEligible(this.env, articleId, { force: forceAi });
					if (result.skipped) {
						return { skipped: true, reason: result.reason, wordCount: result.wordCount ?? 0 };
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
		}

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
