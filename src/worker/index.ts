import app from "./app";
import { drainPendingBatchTitleTranslations, generateDailyDigest, maybeRunWeeklyProfileDraft } from "./services/ai";
import {
	pruneExpiredDedupVectors,
	runSemanticDedupBatch,
	sweepDuplicateCanonicals,
} from "./services/dedup";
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
			const [digest, decay, vectorPrune] = await Promise.all([
				generateDailyDigest(env),
				runLowScoreAutoDecay(env),
				pruneExpiredDedupVectors(env, 7).catch((pruneErr) => {
					console.error(
						JSON.stringify({
							message: "daily dedup vector pruning failed",
							error: pruneErr instanceof Error ? pruneErr.message : String(pruneErr),
						}),
					);
					return { deletedCount: 0, skippedReason: "error" };
				}),
			]);
			const profileDraftRes = await maybeRunWeeklyProfileDraft(env).catch((draftErr) => {
				console.error(
					JSON.stringify({
						message: "weekly profile draft generation failed",
						error: draftErr instanceof Error ? draftErr.message : String(draftErr),
					}),
				);
				return { ran: false, skippedReason: "error" };
			});
			// Daily D1 maintenance: reconcile O(1) canonical counter & refresh sqlite_stat1 via PRAGMA optimize
			await env.DB.prepare(
				`INSERT OR REPLACE INTO stats_counters (key, value)
				 SELECT 'canonical_unmuted', COUNT(*) FROM articles WHERE is_muted = 0 AND canonical_article_id IS NULL`,
			)
				.run()
				.catch(() => {});
			await env.DB.prepare("PRAGMA optimize").run().catch(() => {});
			console.log(
				JSON.stringify({
					message: "daily digest generated",
					date: digest.digest_date,
					articles: digest.article_count,
					scanned: digest.meta?.scanned_count ?? null,
					usedFallback: digest.meta?.used_fallback ?? false,
					timezone: digest.meta?.timezone ?? null,
					autoDecayed: decay.archivedCount,
					seenAutoDecayed: decay.seenArchivedCount,
					ttlAutoDecayed: decay.ttlArchivedCount,
					prunedVectors: vectorPrune.deletedCount,
					weeklyProfileDraftRan: profileDraftRes.ran,
				}),
			);
			return;
		}

		// Recurring feed polling (every 5 minutes, 3-stage barrier batched across up to 12 feeds)
		const results = await refreshDueFeeds(env, 12);
		const inserted = results.reduce((sum, r) => sum + r.insertedCount, 0);
		const deduped = results.reduce((sum, r) => sum + (r.dedupedCount ?? 0), 0);

		const settings = await getAppSettings(env);

		// Drain any remaining `semantic_state = 0` canonicals within remaining subrequest budget
		let semanticMerged = 0;
		const remainingSemanticBudget = Math.max(0, 12 - results.length);
		if (
			remainingSemanticBudget > 0 &&
			settings.dedup_enabled !== "false" &&
			settings.dedup_semantic_enabled !== "false"
		) {
			try {
				const semRes = await runSemanticDedupBatch(env, {
					maxVectorizeQueries: remainingSemanticBudget,
					settings,
				});
				semanticMerged = semRes.mergedCount;
			} catch (semErr) {
				console.error(
					JSON.stringify({
						message: "cron semantic dedup drain failed",
						error: semErr instanceof Error ? semErr.message : String(semErr),
					}),
				);
			}
		}

		const scheduledDate = new Date(controller.scheduledTime);
		const isHourlyWindow = scheduledDate.getUTCMinutes() < 5;
		const isUtcMidnightWindow = scheduledDate.getUTCHours() === 0 && isHourlyWindow;

		// Lightweight idempotent cross-isolate safety net for duplicate canonical_url_hash groups.
		// Runs immediately when this tick inserted new articles, plus hourly as a safety net for manual/email ingests.
		let sweptDuplicates = 0;
		if (inserted > 0 || isHourlyWindow) {
			try {
				const sweepRes = await sweepDuplicateCanonicals(env, undefined, settings);
				sweptDuplicates = sweepRes.foldedCount;
			} catch (sweepErr) {
				console.error(
					JSON.stringify({
						message: "cron duplicate canonical sweep failed",
						error: sweepErr instanceof Error ? sweepErr.message : String(sweepErr),
					}),
				);
			}
		}

		// Gently drain up to 6 recent pending canonical AI summaries per tick (respecting global toggle & daily cap)
		const usage = await getDailyAutoAiUsage(env, settings);
		const remainingQuota = usage.limit > 0 ? Math.max(0, usage.limit - usage.used) : 6;
		const requeueLimit = settings.ai_enabled === "true" ? Math.min(6, remainingQuota) : 0;

		let requeued = 0;
		if (requeueLimit > 0) {
			const cutoff = Math.floor(Date.now() / 1000) - 14 * 86400;
			const { results: pendingRows } = await env.DB.prepare(
				`SELECT a.id, a.feed_id FROM articles a
				 JOIN feeds f ON f.id = a.feed_id
				 WHERE a.ai_status = 'pending'
				   AND a.canonical_article_id IS NULL
				   AND a.is_muted = 0
				   AND a.is_disliked = 0
				   AND f.ai_summary_enabled = 1
				   AND a.published_at >= ?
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
			const bt = await drainPendingBatchTitleTranslations(env, 20, settings);
			batchTranslated = bt.translatedCount;
		} catch (btErr) {
			console.error(
				JSON.stringify({
					message: "cron batch title translation failed",
					error: btErr instanceof Error ? btErr.message : String(btErr),
				}),
			);
		}

		// Auto-archive expired unread low-score articles once per hour (decay windows are 24h-72h).
		// Skip UTC 00:00 since the `0 0 * * *` daily cron already runs `runLowScoreAutoDecay`.
		let autoDecayed = 0;
		if (isHourlyWindow && !isUtcMidnightWindow) {
			try {
				const decay = await runLowScoreAutoDecay(env, { settings });
				autoDecayed = decay.archivedCount;
			} catch (decayErr) {
				console.error(
					JSON.stringify({
						message: "cron auto decay failed",
						error: decayErr instanceof Error ? decayErr.message : String(decayErr),
					}),
				);
			}
		}

		console.log(
			JSON.stringify({
				message: "cron feed batch finished",
				checked: results.length,
				inserted,
				deduped,
				semanticMerged,
				sweptDuplicates,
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
