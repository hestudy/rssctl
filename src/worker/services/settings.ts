import type { AppSettings, DailyAiUsage, FulltextMode } from "../../shared/types";

export const DEFAULT_AI_MIN_WORDS = 300;
export const DEFAULT_AI_DAILY_LIMIT = 150;
export const DEFAULT_AUTO_DECAY_HOURS = 72;
export const DEFAULT_AUTO_DECAY_MAX_SCORE = 3;

export function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number.parseInt(raw.trim(), 10);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

export function getTodayUtcDateKey(nowMs = Date.now()): string {
	return new Date(nowMs).toISOString().slice(0, 10);
}

export function parseNonNegativeInt(raw: string | undefined, fallback: number, max = 100_000): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number.parseInt(raw.trim(), 10);
	if (!Number.isFinite(n) || n < 0) return fallback;
	return Math.min(max, n);
}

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
		ai_model: map.get("ai_model") || env.DEFAULT_AI_MODEL || "@cf/zai-org/glm-4.7-flash",
		external_ai_base_url: map.get("external_ai_base_url") || env.EXTERNAL_AI_BASE_URL || "",
		external_ai_model: map.get("external_ai_model") || env.EXTERNAL_AI_MODEL || "",
		target_language: map.get("target_language") || env.TARGET_LANGUAGE || "zh-CN",
		digest_min_score: map.get("digest_min_score") || "4",
		default_fulltext_mode: fulltextMode,
		newsletter_address:
			map.get("newsletter_address") ||
			(env.NEWSLETTER_DOMAIN ? `news@${env.NEWSLETTER_DOMAIN}` : "news@yourdomain.com"),
		ai_min_words: String(parseNonNegativeInt(map.get("ai_min_words"), DEFAULT_AI_MIN_WORDS, 20_000)),
		ai_daily_limit: String(parseNonNegativeInt(map.get("ai_daily_limit"), DEFAULT_AI_DAILY_LIMIT, 10_000)),
		batch_title_translate: map.get("batch_title_translate") ?? "true",
		interest_topics: (map.get("interest_topics") ?? "").slice(0, 2000),
		avoid_topics: (map.get("avoid_topics") ?? "").slice(0, 2000),
		auto_decay_enabled: map.get("auto_decay_enabled") === "false" ? "false" : "true",
		auto_decay_hours: String(parseBoundedInt(map.get("auto_decay_hours"), DEFAULT_AUTO_DECAY_HOURS, 12, 720)),
		auto_decay_max_score: String(
			parseBoundedInt(map.get("auto_decay_max_score"), DEFAULT_AUTO_DECAY_MAX_SCORE, 1, 3),
		),
	};
}

export async function getDailyAutoAiUsage(env: Env, settings?: AppSettings): Promise<DailyAiUsage> {
	const resolved = settings || (await getAppSettings(env));
	const date = getTodayUtcDateKey();
	const usageKey = `ai_daily_usage_${date}`;
	const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
		.bind(usageKey)
		.first<{ value: string }>();

	return {
		date,
		used: parseNonNegativeInt(row?.value, 0, 1_000_000),
		limit: parseNonNegativeInt(resolved.ai_daily_limit, DEFAULT_AI_DAILY_LIMIT, 10_000),
	};
}

export async function incrementDailyAutoAiUsage(env: Env, delta = 1): Promise<number> {
	const safeDelta = Math.max(1, Math.round(delta));
	const date = getTodayUtcDateKey();
	const usageKey = `ai_daily_usage_${date}`;
	const now = Math.floor(Date.now() / 1000);

	await env.DB.prepare(
		`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET
			value = CAST(CAST(value AS INTEGER) + ? AS TEXT),
			updated_at = excluded.updated_at`,
	)
		.bind(usageKey, String(safeDelta), now, safeDelta)
		.run();

	const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
		.bind(usageKey)
		.first<{ value: string }>();
	return parseNonNegativeInt(row?.value, safeDelta, 1_000_000);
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
		"ai_min_words",
		"ai_daily_limit",
		"batch_title_translate",
		"interest_topics",
		"avoid_topics",
		"auto_decay_enabled",
		"auto_decay_hours",
		"auto_decay_max_score",
	]);

	const statements: D1PreparedStatement[] = [];
	const now = Math.floor(Date.now() / 1000);
	for (const [key, value] of Object.entries(updates)) {
		if (!allowedKeys.has(key) || typeof value !== "string") continue;
		let normalized = value.trim();
		if (key === "ai_min_words") {
			normalized = String(parseNonNegativeInt(normalized, DEFAULT_AI_MIN_WORDS, 20_000));
		} else if (key === "ai_daily_limit") {
			normalized = String(parseNonNegativeInt(normalized, DEFAULT_AI_DAILY_LIMIT, 10_000));
		} else if (key === "batch_title_translate" || key === "ai_enabled" || key === "auto_decay_enabled") {
			normalized = normalized === "false" ? "false" : "true";
		} else if (key === "auto_decay_hours") {
			normalized = String(parseBoundedInt(normalized, DEFAULT_AUTO_DECAY_HOURS, 12, 720));
		} else if (key === "auto_decay_max_score") {
			normalized = String(parseBoundedInt(normalized, DEFAULT_AUTO_DECAY_MAX_SCORE, 1, 3));
		} else if (key === "interest_topics" || key === "avoid_topics") {
			normalized = normalized.slice(0, 2000);
		}
		statements.push(
			env.DB.prepare(
				"INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
			).bind(key, normalized, now),
		);
	}

	if (statements.length > 0) {
		await env.DB.batch(statements);
	}

	return getAppSettings(env);
}
