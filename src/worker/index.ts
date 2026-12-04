import app from "./app";
import { drainPendingBatchTitleTranslations, generateDailyDigest } from "./services/ai";
import { ingestNewsletterEmail } from "./services/email-ingest";
import { runLowScoreAutoDecay } from "./services/maintenance";
import { refreshDueFeeds } from "./services/rss-fetcher";
import { getAppSettings, getDailyAutoAiUsage } from "./services/settings";

export { ArticlePipelineWorkflow } from "./workflows/article-pipeline";

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		return app.fetch(request, env, ctx);
	},

	async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
		console.log(
			JSON.stringify({
				message: "cron triggered",
				cron: controller.cron,
				scheduledTime: controller.scheduledTime,
			}),
		);

		// Daily digest cron (UTC 00:00 -> Beijing 08:00; date resolved via settings.digest_timezone)
		if (controller.cron === "0 0 * * *") {
			const [digest, decay] = await Promise.all([generateDailyDigest(env), runLowScoreAutoDecay(env)]);
			console.log(
				JSON.stringify({
					message: "daily digest generated",
					date: digest.digest_date,
					articles: digest.article_count,
					scanned: digest.meta?.scanned_count ?? null,
					usedFallback: digest.meta?.used_fallback ?? false,
					timezone: digest.meta?.timezone ?? null,
					autoDecayed: decay.archivedCount,
				}),
			);
			return;
		}

		// Recurring feed polling (every 5 minutes, batched to stay well within limits)
		const results = await refreshDueFeeds(env, 12);
		const inserted = results.reduce((sum, r) => sum + r.insertedCount, 0);

		// Gently drain up to 6 recent pending AI summaries per tick (respecting global toggle & daily cap)
		const settings = await getAppSettings(env);
		const usage = await getDailyAutoAiUsage(env, settings);
		const remainingQuota = usage.limit > 0 ? Math.max(0, usage.limit - usage.used) : 6;
		const requeueLimit = settings.ai_enabled === "true" ? Math.min(6, remainingQuota) : 0;

		let requeued = 0;
		if (requeueLimit > 0) {
			const cutoff = Math.floor(Date.now() / 1000) - 14 * 86400;
			const { results: pendingRows } = await env.DB.prepare(
				`SELECT a.id, a.feed_id FROM articles a
				 JOIN feeds f ON f.id = a.feed_id
				 WHERE a.ai_status = 'pending' AND a.is_muted = 0 AND a.is_disliked = 0 AND f.ai_summary_enabled = 1 AND a.published_at >= ?
				 ORDER BY a.is_boosted DESC, a.published_at DESC
				 LIMIT ?`,
			)
				.bind(cutoff, requeueLimit)
				.all<{ id: string; feed_id: string }>();

			for (const row of pendingRows) {
				try {
					await env.ARTICLE_PIPELINE.create({
						id: `retry-${row.id.slice(0, 24)}-${Math.floor(Date.now() / 60000)}`,
						params: { articleId: row.id, feedId: row.feed_id },
					});
					await env.DB.prepare("UPDATE articles SET ai_status = 'processing' WHERE id = ?").bind(row.id).run();
					requeued++;
				} catch {
					// ignore duplicate or quota transient error; will retry next tick
				}
			}
		}

		// Batch-translate recent foreign titles that skipped full AI summary (fast-news feeds or short posts)
		let batchTranslated = 0;
		try {
			const bt = await drainPendingBatchTitleTranslations(env, 20);
			batchTranslated = bt.translatedCount;
		} catch (btErr) {
			console.error(
				JSON.stringify({
					message: "cron batch title translation failed",
					error: btErr instanceof Error ? btErr.message : String(btErr),
				}),
			);
		}

		// Auto-archive expired unread low-score articles
		let autoDecayed = 0;
		try {
			const decay = await runLowScoreAutoDecay(env);
			autoDecayed = decay.archivedCount;
		} catch (decayErr) {
			console.error(
				JSON.stringify({
					message: "cron auto decay failed",
					error: decayErr instanceof Error ? decayErr.message : String(decayErr),
				}),
			);
		}

		console.log(
			JSON.stringify({
				message: "cron feed batch finished",
				checked: results.length,
				inserted,
				requeued,
				batchTranslated,
				autoDecayed,
				dailyAiUsed: usage.used,
				dailyAiLimit: usage.limit,
				errors: results.filter((r) => r.status === "error").length,
			}),
		);
	},

	async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext): Promise<void> {
		// Buffer single-use raw stream once before passing to postal-mime & R2 archive
		const rawBuffer = await new Response(message.raw).arrayBuffer();
		await ingestNewsletterEmail(env, rawBuffer, message.from, message.to);
	},
} satisfies ExportedHandler<Env>;
