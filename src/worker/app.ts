import { Hono } from "hono";
import { articlesRoutes } from "./routes/articles";
import { dedupRoutes } from "./routes/dedup";
import { extrasRoutes } from "./routes/extras";
import { feedsRoutes } from "./routes/feeds";

const app = new Hono<{ Bindings: Env }>()
	.onError((err, c) => {
		console.error(
			JSON.stringify({
				message: "unhandled worker api error",
				path: c.req.path,
				method: c.req.method,
				error: err instanceof Error ? err.message : String(err),
			}),
		);
		return c.json({ error: err instanceof Error ? err.message : "Internal Server Error" }, 500);
	})
	.route("/api", feedsRoutes)
	.route("/api", articlesRoutes)
	.route("/api", extrasRoutes)
	.route("/api/dedup", dedupRoutes);

export type AppType = typeof app;
export default app;
