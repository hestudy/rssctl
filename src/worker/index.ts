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
		console.log(
			JSON.stringify({
				message: "cron feed batch finished",
				checked: results.length,
				inserted,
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
