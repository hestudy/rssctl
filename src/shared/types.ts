export type FeedType = "rss" | "newsletter";
export type FulltextMode = "auto" | "always" | "browser" | "off";
export type FulltextStatus = "rss" | "fetched" | "browser" | "failed" | "email";
export type AiStatus = "pending" | "processing" | "done" | "failed" | "skipped";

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
