import app from "./app";
import { generateDailyDigest } from "./services/ai";
import { ingestNewsletterEmail } from "./services/email-ingest";
import { refreshDueFeeds } from "./services/rss-fetcher";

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

		// Daily digest cron (UTC 00:00 -> Beijing 08:00)
		if (controller.cron === "0 0 * * *") {
			const digest = await generateDailyDigest(env);
			console.log(
				JSON.stringify({
					message: "daily digest generated",
					date: digest.digest_date,
					articles: digest.article_count,
				}),
			);
			return;
		}

		// Recurring feed polling (every 5 minutes, batched to stay well within limits)
		const results = await refreshDueFeeds(env, 12);
		const inserted = results.reduce((sum, r) => sum + r.insertedCount, 0);

		// Gently drain up to 6 recent pending AI summaries per tick (published within last 14 days)
		const cutoff = Math.floor(Date.now() / 1000) - 14 * 86400;
		const { results: pendingRows } = await env.DB.prepare(
			`SELECT a.id, a.feed_id FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.ai_status = 'pending' AND f.ai_summary_enabled = 1 AND a.published_at >= ?
			 ORDER BY a.published_at DESC
			 LIMIT 6`,
		)
			.bind(cutoff)
			.all<{ id: string; feed_id: string }>();

		let requeued = 0;
		for (const row of pendingRows) {
			try {
				await env.ARTICLE_PIPELINE.create({
					id: `retry-${row.id.slice(0, 24)}-${Math.floor(Date.now() / 60000)}`,
					params: { articleId: row.id, feedId: row.feed_id, forceAi: true },
				});
				await env.DB.prepare("UPDATE articles SET ai_status = 'processing' WHERE id = ?").bind(row.id).run();
				requeued++;
			} catch {
				// ignore duplicate or quota transient error; will retry next tick
			}
		}

		console.log(
			JSON.stringify({
				message: "cron feed batch finished",
				checked: results.length,
				inserted,
				requeued,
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
