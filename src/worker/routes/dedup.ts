import { Hono } from "hono";
import { runDedupBackfill } from "../services/dedup";

export const dedupRoutes = new Hono<{ Bindings: Env }>()
	.post("/backfill", async (c) => {
		const body = await c.req
			.json<{
				days?: number;
				dryRun?: boolean;
				cursor?: string | null;
				limit?: number;
			}>()
			.catch(() => ({} as Record<string, never>));

		const days = typeof body.days === "number" && Number.isFinite(body.days) ? body.days : undefined;
		const limit = typeof body.limit === "number" && Number.isFinite(body.limit) ? body.limit : undefined;
		const cursor = typeof body.cursor === "string" && body.cursor.trim() ? body.cursor.trim() : null;
		const dryRun = Boolean(body.dryRun);

		const result = await runDedupBackfill(c.env, {
			days,
			dryRun,
			cursor,
			limit,
		});
		return c.json(result);
	})
	.get("/stats", async (c) => {
		const row = await c.env.DB.prepare(
			`SELECT
				COALESCE(SUM(CASE WHEN canonical_article_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS total_duplicates,
				COUNT(DISTINCT CASE WHEN dedup_cluster_id IS NOT NULL AND canonical_article_id IS NOT NULL THEN dedup_cluster_id END) AS total_clusters,
				COALESCE(SUM(CASE WHEN canonical_article_id IS NULL AND semantic_state = 0 AND is_muted = 0 AND is_disliked = 0 AND dedup_state != 'unmerged' THEN 1 ELSE 0 END), 0) AS pending_semantic
			 FROM articles`,
		).first<{
			total_duplicates: number;
			total_clusters: number;
			pending_semantic: number;
		}>();

		return c.json({
			total_duplicates: Number(row?.total_duplicates ?? 0),
			total_clusters: Number(row?.total_clusters ?? 0),
			pending_semantic: Number(row?.pending_semantic ?? 0),
		});
	});
