import { Hono } from "hono";
import type { AppSettings, DigestRecord } from "../../shared/types";
import { evolveInterestProfile, generateDailyDigest } from "../services/ai";
import { isSafeHttpUrl, verifyUrlSignature } from "../services/crypto";
import { ingestNewsletterEmail } from "../services/email-ingest";
import { runLowScoreAutoDecay } from "../services/maintenance";
import { getAppSettings, getDailyAutoAiUsage, updateAppSettings } from "../services/settings";

export const extrasRoutes = new Hono<{ Bindings: Env }>()
	.get("/health", async (c) => {
		const row = await c.env.DB.prepare("SELECT COUNT(*) AS feeds FROM feeds").first<{ feeds: number }>();
		return c.json({
			ok: true,
			app: c.env.APP_NAME || "cf-rss",
			feeds: row?.feeds ?? 0,
			timestamp: Math.floor(Date.now() / 1000),
		});
	})
	.get("/digests", async (c) => {
		const { results } = await c.env.DB.prepare(
			"SELECT * FROM digests ORDER BY digest_date DESC LIMIT 30",
		).all<{
			id: string;
			digest_date: string;
			title: string;
			content_md: string;
			article_ids_json: string;
			article_count: number;
			created_at: number;
		}>();

		const digests: DigestRecord[] = results.map((r) => ({
			id: r.id,
			digest_date: r.digest_date,
			title: r.title,
			content_md: r.content_md,
			article_ids: JSON.parse(r.article_ids_json || "[]") as string[],
			article_count: r.article_count,
			created_at: r.created_at,
		}));

		return c.json({ digests });
	})
	.post("/digests/generate", async (c) => {
		const body = await c.req.json<{ date?: string }>().catch(() => ({} as { date?: string }));
		const digest = await generateDailyDigest(c.env, body.date);
		return c.json({ digest });
	})
	.get("/settings", async (c) => {
		const settings = await getAppSettings(c.env);
		const dailyAiUsage = await getDailyAutoAiUsage(c.env, settings);
		return c.json({
			settings,
			dailyAiUsage,
			capabilities: {
				hasExternalAiKey: Boolean(c.env.EXTERNAL_AI_API_KEY),
				hasAiGateway: Boolean(c.env.AI_GATEWAY_ID),
				hasBrowserBinding: Boolean(c.env.BROWSER),
				hasImageProxySecret: Boolean(c.env.IMAGE_PROXY_SECRET),
			},
		});
	})
	.patch("/settings", async (c) => {
		const body = await c.req.json<Partial<Record<keyof AppSettings, string>>>().catch(() => ({}));
		const settings = await updateAppSettings(c.env, body);
		return c.json({ settings });
	})
	.post("/profile/evolve", async (c) => {
		try {
			const suggestion = await evolveInterestProfile(c.env);
			return c.json({ suggestion });
		} catch (err) {
			return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
		}
	})
	.post("/maintenance/decay", async (c) => {
		const result = await runLowScoreAutoDecay(c.env, { force: true });
		return c.json({ result });
	})
	.post("/newsletter/simulate", async (c) => {
		const body = await c.req
			.json<{
				from?: string;
				subject?: string;
				html?: string;
				text?: string;
				raw?: string;
			}>()
			.catch(() => ({} as Record<string, string | undefined>));

		const encoder = new TextEncoder();
		let rawEmail = body.raw?.trim();
		if (!rawEmail) {
			const from = body.from?.trim() || "Tech Weekly <digest@example-newsletter.com>";
			const subject = body.subject?.trim() || "示例 Newsletter：Cloudflare Workers 生态最新进展";
			const htmlBody =
				body.html?.trim() ||
				`<h1>${subject}</h1><p>这是一封通过 Cloudflare Email Routing 模拟入库的 Newsletter 邮件。追踪像素会被自动剥离，并进入同一条 AI 摘要管线。</p><p>你可以在真实域名下将 <code>news@yourdomain.com</code> 路由到此 Worker。</p>`;
			rawEmail = [
				`From: ${from}`,
				`To: news@yourdomain.com`,
				`Subject: ${subject}`,
				`Date: ${new Date().toUTCString()}`,
				`Message-ID: <sim-${crypto.randomUUID()}@cf-rss.local>`,
				`MIME-Version: 1.0`,
				`Content-Type: text/html; charset=UTF-8`,
				"",
				htmlBody,
			].join("\r\n");
		}

		const buffer = encoder.encode(rawEmail).buffer as ArrayBuffer;
		const result = await ingestNewsletterEmail(c.env, buffer, body.from, "news@yourdomain.com");
		return c.json({ result }, 201);
	})
	.get("/image-proxy", async (c) => {
		const targetUrl = c.req.query("url");
		const sig = c.req.query("sig");
		const secret = c.env.IMAGE_PROXY_SECRET;

		if (!targetUrl || !isSafeHttpUrl(targetUrl)) {
			return c.text("Invalid image URL", 400);
		}
		if (secret) {
			if (!sig || !(await verifyUrlSignature(targetUrl, sig, secret))) {
				return c.text("Invalid signature", 403);
			}
		}

		const cache = caches.default;
		const cacheKey = new Request(c.req.url, { method: "GET" });
		const cached = await cache.match(cacheKey);
		if (cached) return cached;

		try {
			const upstream = await fetch(targetUrl, {
				headers: {
					"User-Agent": "Mozilla/5.0 (compatible; cf-rss-image-proxy/1.0)",
					Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
				},
				redirect: "follow",
				signal: AbortSignal.timeout(10_000),
			});

			if (!upstream.ok) {
				return c.text("Upstream image unavailable", 502);
			}

			const contentType = upstream.headers.get("content-type") || "application/octet-stream";
			if (!contentType.startsWith("image/")) {
				return c.text("Not an image", 415);
			}

			const response = new Response(upstream.body, {
				status: 200,
				headers: {
					"Content-Type": contentType,
					"Cache-Control": "public, max-age=604800, immutable",
					"X-Content-Type-Options": "nosniff",
				},
			});

			c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
			return response;
		} catch {
			return c.text("Failed to fetch image", 502);
		}
	});
