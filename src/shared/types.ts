export type FeedType = "rss" | "newsletter";
export type FeedTier = "core" | "normal" | "filter";
export type FulltextMode = "auto" | "always" | "browser" | "off";
export type FulltextStatus = "rss" | "fetched" | "browser" | "failed" | "email";
export type AiStatus = "pending" | "processing" | "done" | "failed" | "skipped";
export type FilterRuleAction = "mute" | "boost";
export type FilterRuleScope = "global" | "folder" | "feed";
export type FilterRuleField = "title" | "content" | "author" | "url" | "any";
export type FilterRuleMatchType = "keyword" | "regex";
export type FeedHealthRecommendation = "healthy" | "suggest_filter" | "suggest_unsubscribe" | "quiet";

export interface Folder {
	id: string;
	name: string;
	sort_order: number;
	created_at: number;
	unread_count?: number;
}

export interface Feed {
	id: string;
	folder_id: string | null;
	type: FeedType;
	title: string;
	feed_url: string;
	site_url: string | null;
	description: string | null;
	icon_url: string | null;
	etag: string | null;
	last_modified: string | null;
	fetch_interval_min: number;
	next_fetch_at: number;
	last_fetched_at: number | null;
	error_count: number;
	last_error: string | null;
	is_paused: number;
	tier: FeedTier;
	fulltext_mode: FulltextMode;
	ai_summary_enabled: number;
	auto_translate: number;
	created_at: number;
	updated_at: number;
	unread_count?: number;
}

export interface ArticleSummary {
	id: string;
	feed_id: string;
	feed_title?: string;
	feed_type?: FeedType;
	feed_tier?: FeedTier;
	feed_icon_url?: string | null;
	guid: string;
	url: string | null;
	title: string;
	title_zh: string | null;
	author: string | null;
	published_at: number;
	fetched_at: number;
	excerpt: string;
	fulltext_status: FulltextStatus;
	ai_tldr: string | null;
	ai_points: string[];
	ai_tags: string[];
	ai_score: number | null;
	ai_status: AiStatus;
	ai_error: string | null;
	is_read: boolean;
	is_starred: boolean;
	is_muted: boolean;
	is_boosted: boolean;
	is_disliked: boolean;
	matched_rule_id: string | null;
	opened_at: number | null;
	read_at: number | null;
	has_translation: boolean;
}

export interface TranslationSegment {
	id?: string;
	tag?: string;
	original: string;
	translated: string;
}

export interface ArticleTranslation {
	version?: 2;
	target_language: string;
	model: string;
	translated_at: number;
	blocks?: Record<string, string>;
	segments: TranslationSegment[];
}

export interface ArticleDetail extends ArticleSummary {
	content_html: string;
	translation: ArticleTranslation | null;
}

export interface DigestRecord {
	id: string;
	digest_date: string;
	title: string;
	content_md: string;
	article_ids: string[];
	article_count: number;
	created_at: number;
}

export interface AppSettings {
	ai_enabled: string;
	ai_provider: "workers-ai" | "openai-compatible";
	ai_model: string;
	external_ai_base_url: string;
	external_ai_model: string;
	target_language: string;
	digest_min_score: string;
	default_fulltext_mode: FulltextMode;
	newsletter_address: string;
	ai_min_words: string;
	ai_daily_limit: string;
	batch_title_translate: string;
	interest_topics: string;
	avoid_topics: string;
	auto_decay_enabled: string;
	auto_decay_hours: string;
	auto_decay_max_score: string;
}

export interface FilterRule {
	id: string;
	name: string;
	action: FilterRuleAction;
	scope: FilterRuleScope;
	target_id: string | null;
	field: FilterRuleField;
	match_type: FilterRuleMatchType;
	pattern: string;
	is_enabled: number;
	match_count: number;
	created_at: number;
	updated_at: number;
}

export interface FeedHealthItem {
	feed_id: string;
	title: string;
	feed_url: string;
	icon_url: string | null;
	type: FeedType;
	folder_id: string | null;
	folder_name: string | null;
	tier: FeedTier;
	is_paused: number;
	error_count: number;
	last_error: string | null;
	ai_summary_enabled: number;
	article_count: number;
	scored_count: number;
	high_score_count: number;
	avg_score: number | null;
	opened_count: number;
	starred_count: number;
	disliked_count: number;
	muted_count: number;
	unread_count: number;
	high_score_rate: number | null;
	open_rate: number;
	signal_score: number;
	recommendation: FeedHealthRecommendation;
	recommendation_reason: string;
}

export interface FeedHealthResponse {
	days: number;
	summary: {
		total_feeds: number;
		core_feeds: number;
		normal_feeds: number;
		filter_feeds: number;
		suggest_filter_count: number;
		suggest_unsubscribe_count: number;
		starred_recent: number;
		disliked_recent: number;
	};
	feeds: FeedHealthItem[];
}

export interface ProfileEvolutionSuggestion {
	suggested_interest_topics: string;
	suggested_avoid_topics: string;
	reasoning: string;
	positive_count: number;
	negative_count: number;
}

export interface DailyAiUsage {
	date: string;
	used: number;
	limit: number;
}

export interface ArticlePipelinePayload {
	articleId: string;
	feedId: string;
	forceFulltext?: boolean;
	skipFulltext?: boolean;
	forceAi?: boolean;
	preferBrowser?: boolean;
}
