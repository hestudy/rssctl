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
export type AiContentType =
	| "news"
	| "release"
	| "engineering"
	| "tutorial"
	| "opinion"
	| "research"
	| "roundup"
	| "other";
export type AiScoreFlag =
	| "rehashed_news"
	| "promotional"
	| "thin_evidence"
	| "clickbait"
	| "truncated_snippet"
	| "duplicate_coverage";
export type SummaryStyle = "sharp" | "deep" | "plain";
export type ArticleSummarizeMode = "standard" | "deep";
export type ArticleSortMode = "latest" | "score";
export type DigestEditionType = "daily" | "weekly";
export type DigestScope = "all" | "unread" | "folder";
export type DedupState = "none" | "canonical" | "duplicate" | "unmerged";
export type DedupMode = "inherit" | "enabled" | "disabled";
export type SourceRole = "auto" | "original" | "aggregator";
export type DedupSensitivity = "strict" | "balanced" | "aggressive";
export type ReaderFontFamily = "sans" | "serif";
export type ReaderFontSize = "xs" | "sm" | "md" | "lg" | "xl";
export type ReaderWidth = "narrow" | "normal" | "wide";
export type ReaderPaperTheme = "auto" | "light" | "sepia" | "dark" | "oled";
export type ReaderLineHeight = "compact" | "normal" | "relaxed";
export type ReaderDarkImageMode = "auto" | "soft" | "light-bg" | "invert";
export type ReaderDefaultTranslateMode = "original" | "bilingual" | "translated";
export type ReaderListDensity = "comfortable" | "compact";
export type ArticleReadSource =
	| "open"
	| "manual"
	| "catchup"
	| "mark_all"
	| "digest"
	| "auto_decay_seen"
	| "auto_decay_ttl"
	| "dislike"
	| "mute";

export interface ReaderPreferences {
	fontFamily: ReaderFontFamily;
	fontSize: ReaderFontSize;
	width: ReaderWidth;
	paperTheme: ReaderPaperTheme;
	lineHeight: ReaderLineHeight;
	codeWrap?: boolean;
	darkImageMode?: ReaderDarkImageMode;
	defaultAiExpanded?: boolean;
	defaultTranslateMode?: ReaderDefaultTranslateMode;
	listDensity?: ReaderListDensity;
	showSidebarToc?: boolean;
}

export interface DigestArticleContext {
	digestId?: string;
	digestDate?: string;
	whyItMatters?: string;
	readingAngle?: string;
}

export type DedupMatchReason =
	| "exact_url"
	| "canonical_link"
	| "content_hash"
	| "title_sim"
	| "simhash"
	| "semantic"
	| "cross_lang_semantic"
	| "manual";

export interface DedupSibling {
	id: string;
	feed_id: string;
	feed_title: string;
	feed_icon_url: string | null;
	source_role: SourceRole;
	url: string | null;
	comments_url: string | null;
	title: string;
	title_zh: string | null;
	published_at: number;
	fulltext_status: FulltextStatus;
	ai_score: number | null;
	dedup_match_reason: DedupMatchReason | null;
	dedup_score: number | null;
	is_canonical: boolean;
}

export interface DedupCanonicalRef {
	id: string;
	feed_id: string;
	feed_title: string;
	title: string;
	title_zh: string | null;
}

export interface DedupBackfillResult {
	scanned: number;
	fingerprinted: number;
	merged: number;
	clusters_created: number;
	dry_run: boolean;
	next_cursor: string | null;
	done: boolean;
}

export interface AiSubscores {
	depth: number;
	novelty: number;
	relevance?: number;
}

export interface AiMeta {
	subscores?: AiSubscores;
	flags?: AiScoreFlag[];
	verdict?: string;
	entities?: string[];
	summary_source?: "fulltext" | "rss";
	mode?: ArticleSummarizeMode;
	novelty_penalty?: number;
}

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
	dedup_mode?: DedupMode;
	source_role?: SourceRole;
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
	ai_score_100?: number | null;
	ai_content_type?: AiContentType | null;
	ai_meta?: AiMeta | null;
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
	first_impressed_at?: number | null;
	read_dwell_sec?: number;
	outbound_clicked?: boolean;
	read_source?: ArticleReadSource | null;
	has_translation: boolean;
	canonical_url?: string | null;
	comments_url?: string | null;
	dedup_cluster_id?: string | null;
	canonical_article_id?: string | null;
	dedup_state?: DedupState;
	dedup_sibling_count?: number;
	dedup_match_reason?: DedupMatchReason | null;
	dedup_score?: number | null;
	dedup_sibling_feeds?: string[];
	dedup_comments_url?: string | null;
	canonical_feed_title?: string | null;
	word_count?: number | null;
	reading_time_min?: number | null;
	cover_image_url?: string | null;
	enclosure_url?: string | null;
	enclosure_type?: string | null;
	enclosure_duration?: number | null;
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
	total_blocks?: number;
	truncated?: boolean;
}

export interface ArticleDetail extends ArticleSummary {
	content_html: string;
	translation: ArticleTranslation | null;
	cluster_siblings?: DedupSibling[];
	canonical_article?: DedupCanonicalRef | null;
	ai_reused_from_canonical?: boolean;
}

export interface DigestGenerateOptions {
	date?: string;
	window_hours?: 24 | 48 | 168;
	scope?: DigestScope;
	folder_id?: string;
	focus_topic?: string;
	min_score?: number;
	edition_type?: DigestEditionType;
}

export interface DigestOverviewItem {
	text: string;
	article_refs: string[];
	article_ids?: string[];
}

export interface DigestMustRead {
	article_ref: string;
	article_id?: string;
	why_it_matters: string;
	key_takeaways: string[];
	reading_angle?: string;
}

export interface DigestClusterItem {
	article_refs: string[];
	article_ids?: string[];
	one_liner: string;
}

export interface DigestCluster {
	theme: string;
	summary: string;
	items: DigestClusterItem[];
}

export interface DigestQuickHit {
	article_ref: string;
	article_id?: string;
	tag: string;
	one_liner: string;
}

export interface DigestContent {
	headline: string;
	overview: DigestOverviewItem[];
	must_reads: DigestMustRead[];
	clusters: DigestCluster[];
	quick_hits: DigestQuickHit[];
}

export interface DigestMeta {
	scanned_count: number;
	feed_count: number;
	curated_count: number;
	window_hours: number;
	edition_type?: DigestEditionType;
	scope?: DigestScope;
	folder_id?: string;
	focus_topic?: string;
	model?: string;
	used_fallback?: boolean;
	lead_headline?: string;
	top_tags?: string[];
	timezone?: string;
}

export interface DigestHydratedArticle {
	id: string;
	title: string;
	title_zh: string | null;
	url: string | null;
	feed_id: string;
	feed_title: string;
	feed_icon_url: string | null;
	ai_score: number | null;
	ai_score_100: number | null;
	ai_content_type: AiContentType | null;
	ai_tags: string[];
	ai_tldr: string | null;
	ai_meta: AiMeta | null;
	is_read: boolean;
	is_starred: boolean;
	is_boosted: boolean;
	published_at: number;
}

export interface DigestRecord {
	id: string;
	digest_date: string;
	title: string;
	content_md: string;
	content_json?: DigestContent | null;
	meta?: DigestMeta | null;
	article_ids: string[];
	article_count: number;
	unread_count?: number;
	created_at: number;
}

export interface DigestDetail extends DigestRecord {
	content_json: DigestContent | null;
	meta: DigestMeta | null;
	articles: DigestHydratedArticle[];
	unread_count?: number;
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
	seen_decay_hours: string;
	seen_4star_decay_hours: string;
	summary_style: SummaryStyle;
	summary_focus: string;
	digest_timezone: string;
	dedup_enabled: string;
	dedup_sensitivity: DedupSensitivity;
	dedup_window_hours: string;
	dedup_keep_aggregator_links: string;
	dedup_semantic_enabled: string;
	dedup_llm_tiebreaker_enabled: string;
	reader_prefs?: string;
}

export type SettingsUpdate = Partial<Record<keyof AppSettings, string>>;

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
	exposed_count?: number;
	engaged_count?: number;
	exposure_open_rate?: number | null;
	starred_count: number;
	disliked_count: number;
	muted_count: number;
	duplicate_count?: number;
	duplicate_rate?: number;
	unread_count: number;
	high_score_rate: number | null;
	open_rate: number;
	signal_score: number;
	recommendation: FeedHealthRecommendation;
	recommendation_reason: string;
}

export interface ScoreDistributionBucket {
	score: 1 | 2 | 3 | 4 | 5;
	count: number;
}

export interface ScoreDistribution {
	days7: ScoreDistributionBucket[];
	days30: ScoreDistributionBucket[];
	total7: number;
	total30: number;
	dominantBucket7: number | null;
	dominantShare7: number;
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
	score_distribution?: ScoreDistribution;
	profile_draft?: ProfileEvolutionDraft | null;
}

export type FeedHealthReport = FeedHealthResponse;

export interface ProfileEvolutionSuggestion {
	suggested_interest_topics: string;
	suggested_avoid_topics: string;
	reasoning: string;
	positive_count: number;
	negative_count: number;
	implicit_positive_count?: number;
	implicit_negative_count?: number;
}

export interface ProfileEvolutionDraft extends ProfileEvolutionSuggestion {
	generated_at: number;
}

export interface TelemetryBatchItem {
	articleId: string;
	impressedAt?: number;
	dwellSec?: number;
	outboundClicked?: boolean;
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
