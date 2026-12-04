import type {
	AppSettings,
	DailyAiUsage,
	DedupSensitivity,
	FulltextMode,
	SettingsUpdate,
	SummaryStyle,
} from "../../shared/types";

export const DEFAULT_AI_MIN_WORDS = 300;
export const DEFAULT_AI_DAILY_LIMIT = 150;
export const DEFAULT_AUTO_DECAY_HOURS = 72;
export const DEFAULT_AUTO_DECAY_MAX_SCORE = 3;
export const DEFAULT_SEEN_DECAY_HOURS = 24;
export const DEFAULT_SEEN_4STAR_DECAY_HOURS = 72;
export const DEFAULT_SUMMARY_STYLE: SummaryStyle = "sharp";
export const DEFAULT_DIGEST_TIMEZONE = "Asia/Shanghai";
export const MAX_SUMMARY_FOCUS_LENGTH = 200;
export const DEFAULT_DEDUP_SENSITIVITY: DedupSensitivity = "balanced";
export const DEFAULT_DEDUP_WINDOW_HOURS = 72;
export const DEFAULT_READER_PREFS = "";
export const MAX_READER_PREFS_BYTES = 4096;

export const DEFAULT_SETTINGS: Readonly<Record<keyof AppSettings, string>> = {
	ai_enabled: "true",
	ai_provider: "workers-ai",
	ai_model: "@cf/zai-org/glm-4.7-flash",
	external_ai_base_url: "",
	external_ai_model: "",
	target_language: "zh-CN",
	digest_min_score: "4",
	default_fulltext_mode: "auto",
	newsletter_address: "news@yourdomain.com",
	ai_min_words: String(DEFAULT_AI_MIN_WORDS),
	ai_daily_limit: String(DEFAULT_AI_DAILY_LIMIT),
	batch_title_translate: "true",
	interest_topics: "",
	avoid_topics: "",
	auto_decay_enabled: "true",
	auto_decay_hours: String(DEFAULT_AUTO_DECAY_HOURS),
	auto_decay_max_score: String(DEFAULT_AUTO_DECAY_MAX_SCORE),
	seen_decay_hours: String(DEFAULT_SEEN_DECAY_HOURS),
	seen_4star_decay_hours: String(DEFAULT_SEEN_4STAR_DECAY_HOURS),
	summary_style: DEFAULT_SUMMARY_STYLE,
	summary_focus: "",
	digest_timezone: DEFAULT_DIGEST_TIMEZONE,
	dedup_enabled: "true",
	dedup_sensitivity: DEFAULT_DEDUP_SENSITIVITY,
	dedup_window_hours: String(DEFAULT_DEDUP_WINDOW_HOURS),
	dedup_keep_aggregator_links: "true",
	dedup_semantic_enabled: "true",
	dedup_llm_tiebreaker_enabled: "false",
	reader_prefs: DEFAULT_READER_PREFS,
};

export const ALLOWED_SETTING_KEYS = new Set<string>(Object.keys(DEFAULT_SETTINGS));

const VALID_SUMMARY_STYLES = new Set<string>(["sharp", "deep", "plain"]);
const VALID_DEDUP_SENSITIVITIES = new Set<string>(["strict", "balanced", "aggressive"]);
const utf8Encoder = new TextEncoder();

export function isValidReaderPrefs(raw: string): boolean {
	const trimmed = raw.trim();
	if (!trimmed) return true;
	if (utf8Encoder.encode(trimmed).byteLength > MAX_READER_PREFS_BYTES) {
		return false;
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
	} catch {
		return false;
	}
}

export function normalizeReaderPrefs(raw: string | undefined): string {
	if (!raw) return DEFAULT_READER_PREFS;
	const trimmed = raw.trim();
	if (!trimmed) return DEFAULT_READER_PREFS;
	return isValidReaderPrefs(trimmed) ? trimmed : DEFAULT_READER_PREFS;
}

export function normalizeDedupSensitivity(raw: string | undefined): DedupSensitivity {
	const trimmed = raw?.trim().toLowerCase() ?? "";
	return VALID_DEDUP_SENSITIVITIES.has(trimmed) ? (trimmed as DedupSensitivity) : DEFAULT_DEDUP_SENSITIVITY;
}

export function normalizeSummaryStyle(raw: string | undefined): SummaryStyle {
	const trimmed = raw?.trim().toLowerCase() ?? "";
	return VALID_SUMMARY_STYLES.has(trimmed) ? (trimmed as SummaryStyle) : DEFAULT_SUMMARY_STYLE;
}

export function normalizeSummaryFocus(raw: string | undefined): string {
	return (raw ?? "").trim().slice(0, MAX_SUMMARY_FOCUS_LENGTH);
}

export function normalizeDigestTimezone(raw: string | undefined): string {
	const candidate = raw?.trim() ?? "";
	if (!candidate || candidate.length > 64) return DEFAULT_DIGEST_TIMEZONE;
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: candidate });
		return candidate;
	} catch {
		return DEFAULT_DIGEST_TIMEZONE;
	}
}

export function getDateKeyInTimeZone(timeZone: string, nowMs = Date.now()): string {
	const tz = normalizeDigestTimezone(timeZone);
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: tz,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(new Date(nowMs));
	const year = parts.find((p) => p.type === "year")?.value ?? "1970";
	const month = parts.find((p) => p.type === "month")?.value ?? "01";
	const day = parts.find((p) => p.type === "day")?.value ?? "01";
	return `${year}-${month}-${day}`;
}

export function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number.parseInt(raw.trim(), 10);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

export function parseOptionalDecayHours(
	raw: string | undefined,
	fallback: number,
	minNonZero: number,
	max: number,
): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number.parseInt(raw.trim(), 10);
	if (!Number.isFinite(n) || n < 0) return fallback;
	if (n === 0) return 0;
	return Math.min(max, Math.max(minNonZero, n));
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
		seen_decay_hours: String(parseOptionalDecayHours(map.get("seen_decay_hours"), DEFAULT_SEEN_DECAY_HOURS, 6, 720)),
		seen_4star_decay_hours: String(
			parseOptionalDecayHours(map.get("seen_4star_decay_hours"), DEFAULT_SEEN_4STAR_DECAY_HOURS, 12, 720),
		),
		summary_style: normalizeSummaryStyle(map.get("summary_style")),
		summary_focus: normalizeSummaryFocus(map.get("summary_focus")),
		digest_timezone: normalizeDigestTimezone(map.get("digest_timezone")),
		dedup_enabled: map.get("dedup_enabled") === "false" ? "false" : "true",
		dedup_sensitivity: normalizeDedupSensitivity(map.get("dedup_sensitivity")),
		dedup_window_hours: String(parseBoundedInt(map.get("dedup_window_hours"), DEFAULT_DEDUP_WINDOW_HOURS, 12, 720)),
		dedup_keep_aggregator_links: map.get("dedup_keep_aggregator_links") === "false" ? "false" : "true",
		dedup_semantic_enabled: map.get("dedup_semantic_enabled") === "false" ? "false" : "true",
		dedup_llm_tiebreaker_enabled: map.get("dedup_llm_tiebreaker_enabled") === "true" ? "true" : "false",
		reader_prefs: normalizeReaderPrefs(map.get("reader_prefs")),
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
	updates: SettingsUpdate,
): Promise<AppSettings> {
	const statements: D1PreparedStatement[] = [];
	const now = Math.floor(Date.now() / 1000);
	let clearProfileDraft = false;
	for (const [key, value] of Object.entries(updates)) {
		if (!ALLOWED_SETTING_KEYS.has(key) || typeof value !== "string") continue;
		let normalized = value.trim();
		if (key === "ai_min_words") {
			normalized = String(parseNonNegativeInt(normalized, DEFAULT_AI_MIN_WORDS, 20_000));
		} else if (key === "ai_daily_limit") {
			normalized = String(parseNonNegativeInt(normalized, DEFAULT_AI_DAILY_LIMIT, 10_000));
		} else if (
			key === "batch_title_translate" ||
			key === "ai_enabled" ||
			key === "auto_decay_enabled" ||
			key === "dedup_enabled" ||
			key === "dedup_keep_aggregator_links" ||
			key === "dedup_semantic_enabled"
		) {
			normalized = normalized === "false" ? "false" : "true";
		} else if (key === "dedup_llm_tiebreaker_enabled") {
			normalized = normalized === "true" ? "true" : "false";
		} else if (key === "dedup_sensitivity") {
			normalized = normalizeDedupSensitivity(normalized);
		} else if (key === "dedup_window_hours") {
			normalized = String(parseBoundedInt(normalized, DEFAULT_DEDUP_WINDOW_HOURS, 12, 720));
		} else if (key === "auto_decay_hours") {
			normalized = String(parseBoundedInt(normalized, DEFAULT_AUTO_DECAY_HOURS, 12, 720));
		} else if (key === "auto_decay_max_score") {
			normalized = String(parseBoundedInt(normalized, DEFAULT_AUTO_DECAY_MAX_SCORE, 1, 3));
		} else if (key === "seen_decay_hours") {
			normalized = String(parseOptionalDecayHours(normalized, DEFAULT_SEEN_DECAY_HOURS, 6, 720));
		} else if (key === "seen_4star_decay_hours") {
			normalized = String(parseOptionalDecayHours(normalized, DEFAULT_SEEN_4STAR_DECAY_HOURS, 12, 720));
		} else if (key === "interest_topics" || key === "avoid_topics") {
			normalized = normalized.slice(0, 2000);
			clearProfileDraft = true;
		} else if (key === "summary_style") {
			normalized = normalizeSummaryStyle(normalized);
		} else if (key === "summary_focus") {
			normalized = normalizeSummaryFocus(normalized);
		} else if (key === "digest_timezone") {
			normalized = normalizeDigestTimezone(normalized);
		} else if (key === "reader_prefs") {
			if (!isValidReaderPrefs(normalized)) {
				continue;
			}
		}
		statements.push(
			env.DB.prepare(
				"INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
			).bind(key, normalized, now),
		);
	}

	if (clearProfileDraft) {
		statements.push(
			env.DB.prepare(
				"INSERT INTO settings (key, value, updated_at) VALUES ('profile_evolution_draft_json', '', ?) ON CONFLICT(key) DO UPDATE SET value = '', updated_at = excluded.updated_at",
			).bind(now),
		);
	}

	if (statements.length > 0) {
		await env.DB.batch(statements);
	}

	return getAppSettings(env);
}
