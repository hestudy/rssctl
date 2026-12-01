import type { AppSettings, FulltextMode } from "../../shared/types";

export async function getAppSettings(env: Env): Promise<AppSettings> {
	const rows = await env.DB.prepare("SELECT key, value FROM settings").all<{
		key: string;
		value: string;
	}>();

	const map = new Map<string, string>();
	for (const row of rows.results) {
		map.set(row.key, row.value);
	}

	const provider = (map.get("ai_provider") || env.AI_PROVIDER || "workers-ai") as AppSettings["ai_provider"];
	const fulltextMode = (map.get("default_fulltext_mode") || "auto") as FulltextMode;

	return {
		ai_enabled: map.get("ai_enabled") ?? "true",
		ai_provider: provider === "openai-compatible" ? "openai-compatible" : "workers-ai",
		ai_model: map.get("ai_model") || env.DEFAULT_AI_MODEL || "@cf/meta/llama-3.1-8b-instruct-fast",
		external_ai_base_url: map.get("external_ai_base_url") || env.EXTERNAL_AI_BASE_URL || "",
		external_ai_model: map.get("external_ai_model") || env.EXTERNAL_AI_MODEL || "",
		target_language: map.get("target_language") || env.TARGET_LANGUAGE || "zh-CN",
		digest_min_score: map.get("digest_min_score") || "4",
		default_fulltext_mode: fulltextMode,
		newsletter_address:
			map.get("newsletter_address") ||
			(env.NEWSLETTER_DOMAIN ? `news@${env.NEWSLETTER_DOMAIN}` : "news@yourdomain.com"),
	};
}

export async function updateAppSettings(
	env: Env,
	updates: Partial<Record<keyof AppSettings, string>>,
): Promise<AppSettings> {
	const allowedKeys = new Set<string>([
		"ai_enabled",
		"ai_provider",
		"ai_model",
		"external_ai_base_url",
		"external_ai_model",
		"target_language",
		"digest_min_score",
		"default_fulltext_mode",
		"newsletter_address",
	]);

	const statements: D1PreparedStatement[] = [];
	const now = Math.floor(Date.now() / 1000);
	for (const [key, value] of Object.entries(updates)) {
		if (!allowedKeys.has(key) || typeof value !== "string") continue;
		statements.push(
			env.DB.prepare(
				"INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
			).bind(key, value.trim(), now),
		);
	}

	if (statements.length > 0) {
		await env.DB.batch(statements);
	}

	return getAppSettings(env);
}
