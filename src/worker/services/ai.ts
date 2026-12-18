import { parseHTML } from "linkedom";
import {
	type DomDocumentLike,
	escapeHtmlText,
	hydrateTranslatedInline,
	indexTranslatableBlocks,
	needsBlockTranslation,
	normalizeArticleDocument,
	type TranslatableBlock,
} from "../../shared/article-dom";
import type {
	AiContentType,
	AiMeta,
	AiScoreFlag,
	AiSubscores,
	AppSettings,
	ArticleSummarizeMode,
	ArticleTranslation,
	DigestCluster,
	DigestClusterItem,
	DigestContent,
	DigestEditionType,
	DigestGenerateOptions,
	DigestMeta,
	DigestMustRead,
	DigestOverviewItem,
	DigestQuickHit,
	DigestRecord,
	DigestScope,
	FeedTier,
	FeedType,
	FulltextStatus,
	ProfileEvolutionSuggestion,
	SummaryStyle,
	TranslationSegment,
} from "../../shared/types";
import { canonicalizeUrl, extractTitleBigrams, jaccardSimilarity } from "./dedup";
import { countEffectiveWords, htmlToLlmContext, needsTitleTranslation } from "./sanitizer";
import {
	DEFAULT_AI_MIN_WORDS,
	DEFAULT_SUMMARY_STYLE,
	getAppSettings,
	getDailyAutoAiUsage,
	getDateKeyInTimeZone,
	incrementDailyAutoAiUsage,
	normalizeDigestTimezone,
	normalizeSummaryFocus,
	normalizeSummaryStyle,
	parseNonNegativeInt,
} from "./settings";

export const MAX_TRANSLATABLE_BLOCKS = 240;

function looksLikeJsonPayload(input: string): boolean {
	const trimmed = input.trim();
	if (!trimmed) return false;
	if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith("```")) {
		return true;
	}
	if (/"(?:tldr|points|tags|score|title_zh|subscores|verdict|entities|content_type)"\s*:/i.test(trimmed)) {
		return true;
	}
	return false;
}

export function normalizeAiTldr(rawTldr: unknown, rawCompletionText?: string): string {
	if (typeof rawTldr === "string") {
		const trimmed = rawTldr.trim();
		if (trimmed && !looksLikeJsonPayload(trimmed)) {
			return trimmed;
		}
	}
	if (typeof rawCompletionText === "string") {
		const trimmedText = rawCompletionText.trim();
		if (trimmedText && !looksLikeJsonPayload(trimmedText)) {
			return trimmedText.slice(0, 300);
		}
	}
	return "";
}

export function cleanAiPoint(raw: string): string {
	let s = raw.trim();
	if (!s) return "";
	for (let i = 0; i < 3; i++) {
		const next = s.replace(/^(?:[-*•·▪▸–—]\s+|\d+[.)、]\s+)/u, "").trim();
		if (next === s) break;
		s = next;
	}
	// Collapse accidental empty ****
	s = s.replace(/\*{4,}/g, "").trim();
	const boldMatches = s.match(/\*\*/g);
	if (boldMatches && boldMatches.length % 2 === 1) {
		if (/\*\*\s*$/.test(s)) {
			s = s.replace(/\*\*\s*$/, "").trim();
		} else if (/^\s*\*\*/.test(s)) {
			s = s.replace(/^\s*\*\*/, "").trim();
		} else {
			const lastIdx = s.lastIndexOf("**");
			if (lastIdx !== -1) {
				s = `${s.slice(0, lastIdx)}${s.slice(lastIdx + 2)}`.trim();
			}
		}
	}
	return s;
}

export function normalizeAiPoints(rawPoints: unknown, maxPoints = 4): string[] {
	if (!Array.isArray(rawPoints)) return [];
	const cleaned = rawPoints.map((p) => cleanAiPoint(String(p))).filter(Boolean);
	return Array.from(new Set(cleaned)).slice(0, maxPoints);
}

interface ChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

export interface ArticleSummaryOutput {
	title_zh: string | null;
	tldr: string;
	points: string[];
	tags: string[];
	score: number;
	score_100: number;
	content_type: AiContentType;
	meta: AiMeta;
}

export interface SummaryPromptOptions {
	summaryStyle?: SummaryStyle;
	summaryFocus?: string;
	mode?: ArticleSummarizeMode;
	starredExamples?: string[];
	dislikedExamples?: string[];
}

export interface CalibratedScoreInput {
	subscores?: Partial<AiSubscores> | null;
	flags?: Array<AiScoreFlag | string> | null;
	hasProfile?: boolean;
	avoidTopicHit?: boolean;
	interestTopicHit?: boolean;
	noveltyPenalty?: number;
	fallbackRawScore?: number;
}

export interface CalibratedScoreResult {
	score: number;
	score_100: number;
	subscores: AiSubscores;
	flags: AiScoreFlag[];
	novelty_penalty: number;
}

export interface DuplicateCoverageCandidate {
	id: string;
	title: string;
	title_zh?: string | null;
	url?: string | null;
	entities?: string[];
	fetched_at?: number;
	published_at?: number;
	baseScore100?: number;
	noveltySubscore?: number;
}

export interface RecentCoverageArticle {
	id: string;
	title: string;
	title_zh?: string | null;
	url?: string | null;
	entities?: string[];
	ai_meta_json?: string | null;
	ai_score?: number | null;
	ai_score_100?: number | null;
	fetched_at?: number;
	published_at?: number;
}

export interface DuplicateCoverageResult {
	isDuplicate: boolean;
	penalty: number;
	matchedArticleId: string | null;
	matchedTitle: string | null;
	similarity: number;
}

export interface DigestCandidateRow {
	id: string;
	feed_id: string;
	title: string;
	title_zh: string | null;
	url: string | null;
	author?: string | null;
	published_at: number;
	fetched_at?: number;
	excerpt: string;
	ai_tldr: string | null;
	ai_points_json?: string | null;
	ai_tags_json?: string | null;
	ai_score: number | null;
	ai_score_100?: number | null;
	ai_content_type?: AiContentType | string | null;
	ai_meta_json?: string | null;
	is_boosted?: number;
	is_starred?: number;
	is_read?: number;
	feed_title: string;
	feed_tier?: FeedTier | string | null;
	feed_type?: FeedType | string | null;
	feed_icon_url?: string | null;
	folder_name?: string | null;
	dedup_cluster_id?: string | null;
}

export interface CuratedDigestSibling {
	id: string;
	title: string;
	feed_title: string;
	url: string | null;
}

export interface CuratedDigestItem {
	ref: string;
	id: string;
	feed_id: string;
	title: string;
	title_zh: string | null;
	url: string | null;
	feed_title: string;
	feed_tier: FeedTier;
	feed_type: FeedType;
	folder_name: string | null;
	published_at: number;
	excerpt: string;
	ai_tldr: string | null;
	ai_points: string[];
	ai_tags: string[];
	ai_score: number | null;
	ai_score_100: number | null;
	ai_content_type: AiContentType;
	ai_meta: AiMeta | null;
	is_boosted: boolean;
	is_starred: boolean;
	is_read: boolean;
	rank_score: number;
	dedup_cluster_id?: string | null;
	merged_siblings: CuratedDigestSibling[];
}

export interface CurateDigestOptions {
	editionType?: DigestEditionType;
	perFeedCap?: number;
	maxItems?: number;
	focusTopic?: string;
	interestTopics?: string;
}

export interface CuratedDigestSelection {
	items: CuratedDigestItem[];
	topTags: string[];
	droppedByFeedCap: number;
	mergedDuplicates: number;
}

export interface DigestArticleMetaForRender {
	ref: string;
	id: string;
	title: string;
	title_zh?: string | null;
	url?: string | null;
	feed_title: string;
	folder_name?: string | null;
	ai_score?: number | null;
	ai_score_100?: number | null;
	ai_content_type?: AiContentType | null;
	ai_tldr?: string | null;
	ai_points?: string[];
	ai_tags?: string[];
	ai_meta?: AiMeta | null;
	excerpt?: string;
	merged_siblings?: CuratedDigestSibling[];
}

const VALID_CONTENT_TYPES = new Set<AiContentType>([
	"news",
	"release",
	"engineering",
	"tutorial",
	"opinion",
	"research",
	"roundup",
	"other",
]);

const CONTENT_TYPE_SYNONYMS: Record<string, AiContentType> = {
	changelog: "release",
	launch: "release",
	announcement: "release",
	essay: "opinion",
	editorial: "opinion",
	commentary: "opinion",
	analysis: "engineering",
	postmortem: "engineering",
	architecture: "engineering",
	guide: "tutorial",
	howto: "tutorial",
	"how-to": "tutorial",
	paper: "research",
	study: "research",
	benchmark: "research",
	newsletter: "roundup",
	digest: "roundup",
	weekly: "roundup",
};

const VALID_SCORE_FLAGS = new Set<AiScoreFlag>([
	"rehashed_news",
	"promotional",
	"thin_evidence",
	"clickbait",
	"truncated_snippet",
	"duplicate_coverage",
]);

const CONTENT_TYPE_LABELS_ZH: Record<AiContentType, string> = {
	news: "快讯",
	release: "版本发布",
	engineering: "工程实践",
	tutorial: "教程指南",
	opinion: "观点评论",
	research: "研究论文",
	roundup: "资讯汇总",
	other: "综合",
};

function normalizeContentType(raw: unknown): AiContentType {
	if (typeof raw !== "string") return "other";
	const cleaned = raw.trim().toLowerCase();
	if (VALID_CONTENT_TYPES.has(cleaned as AiContentType)) {
		return cleaned as AiContentType;
	}
	return CONTENT_TYPE_SYNONYMS[cleaned] ?? "other";
}

function normalizeScoreFlags(raw: unknown): AiScoreFlag[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<AiScoreFlag>();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const cleaned = item.trim().toLowerCase() as AiScoreFlag;
		if (VALID_SCORE_FLAGS.has(cleaned)) {
			seen.add(cleaned);
		}
	}
	return Array.from(seen);
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.map((v) => String(v).trim()).filter(Boolean);
	} catch {
		return [];
	}
}

export function parseAiMeta(raw: string | null | undefined): AiMeta | null {
	if (!raw || !raw.trim()) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const obj = parsed as Record<string, unknown>;
		const meta: AiMeta = {};

		if (obj.subscores && typeof obj.subscores === "object" && !Array.isArray(obj.subscores)) {
			const sub = obj.subscores as Record<string, unknown>;
			const depth = Number(sub.depth);
			const novelty = Number(sub.novelty);
			if (Number.isFinite(depth) && Number.isFinite(novelty)) {
				const subscores: AiSubscores = {
					depth: Math.min(3, Math.max(0, Math.round(depth))),
					novelty: Math.min(2, Math.max(0, Math.round(novelty))),
				};
				if (sub.relevance !== undefined && sub.relevance !== null && Number.isFinite(Number(sub.relevance))) {
					subscores.relevance = Math.min(3, Math.max(0, Math.round(Number(sub.relevance))));
				}
				meta.subscores = subscores;
			}
		}

		const flags = normalizeScoreFlags(obj.flags);
		if (flags.length > 0) meta.flags = flags;

		if (typeof obj.verdict === "string" && obj.verdict.trim()) {
			meta.verdict = obj.verdict.trim().slice(0, 240);
		}

		if (Array.isArray(obj.entities)) {
			const entities = Array.from(
				new Set(obj.entities.map((e) => String(e).trim()).filter(Boolean)),
			).slice(0, 6);
			if (entities.length > 0) meta.entities = entities;
		}

		if (obj.summary_source === "fulltext" || obj.summary_source === "rss") {
			meta.summary_source = obj.summary_source;
		}

		if (obj.mode === "standard" || obj.mode === "deep") {
			meta.mode = obj.mode;
		}

		if (typeof obj.novelty_penalty === "number" && Number.isFinite(obj.novelty_penalty) && obj.novelty_penalty > 0) {
			meta.novelty_penalty = Math.round(obj.novelty_penalty);
		}

		return Object.keys(meta).length > 0 ? meta : null;
	} catch {
		return null;
	}
}

export function parseDigestContent(raw: string | null | undefined): DigestContent | null {
	if (!raw || !raw.trim()) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const obj = parsed as Record<string, unknown>;
		const headline = typeof obj.headline === "string" ? obj.headline.trim() : "";
		if (!headline) return null;

		const overview: DigestOverviewItem[] = Array.isArray(obj.overview)
			? obj.overview
					.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
					.map((item) => ({
						text: typeof item.text === "string" ? item.text.trim() : "",
						article_refs: Array.isArray(item.article_refs)
							? item.article_refs.map((r) => String(r).trim()).filter(Boolean)
							: [],
						...(Array.isArray(item.article_ids)
							? { article_ids: item.article_ids.map((id) => String(id).trim()).filter(Boolean) }
							: {}),
					}))
					.filter((item) => Boolean(item.text))
			: [];

		const must_reads: DigestMustRead[] = Array.isArray(obj.must_reads)
			? obj.must_reads
					.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
					.map((item) => ({
						article_ref: typeof item.article_ref === "string" ? item.article_ref.trim() : "",
						...(typeof item.article_id === "string" && item.article_id.trim()
							? { article_id: item.article_id.trim() }
							: {}),
						why_it_matters: typeof item.why_it_matters === "string" ? item.why_it_matters.trim() : "",
						key_takeaways: Array.isArray(item.key_takeaways)
							? item.key_takeaways.map((t) => String(t).trim()).filter(Boolean)
							: [],
						...(typeof item.reading_angle === "string" && item.reading_angle.trim()
							? { reading_angle: item.reading_angle.trim() }
							: {}),
					}))
					.filter((item) => Boolean(item.article_ref && item.why_it_matters))
			: [];

		const clusters: DigestCluster[] = Array.isArray(obj.clusters)
			? obj.clusters
					.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
					.map((c) => {
						const items: DigestClusterItem[] = Array.isArray(c.items)
							? c.items
									.filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
									.map((it) => ({
										article_refs: Array.isArray(it.article_refs)
											? it.article_refs.map((r) => String(r).trim()).filter(Boolean)
											: [],
										...(Array.isArray(it.article_ids)
											? { article_ids: it.article_ids.map((id) => String(id).trim()).filter(Boolean) }
											: {}),
										one_liner: typeof it.one_liner === "string" ? it.one_liner.trim() : "",
									}))
									.filter((it) => Boolean(it.one_liner && it.article_refs.length > 0))
							: [];
						return {
							theme: typeof c.theme === "string" ? c.theme.trim() : "",
							summary: typeof c.summary === "string" ? c.summary.trim() : "",
							items,
						};
					})
					.filter((c) => Boolean(c.theme && c.items.length > 0))
			: [];

		const quick_hits: DigestQuickHit[] = Array.isArray(obj.quick_hits)
			? obj.quick_hits
					.filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object"))
					.map((q) => ({
						article_ref: typeof q.article_ref === "string" ? q.article_ref.trim() : "",
						...(typeof q.article_id === "string" && q.article_id.trim()
							? { article_id: q.article_id.trim() }
							: {}),
						tag: typeof q.tag === "string" && q.tag.trim() ? q.tag.trim() : "动态",
						one_liner: typeof q.one_liner === "string" ? q.one_liner.trim() : "",
					}))
					.filter((q) => Boolean(q.article_ref && q.one_liner))
			: [];

		return { headline, overview, must_reads, clusters, quick_hits };
	} catch {
		return null;
	}
}

export function parseDigestMeta(raw: string | null | undefined): DigestMeta | null {
	if (!raw || !raw.trim()) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const obj = parsed as Record<string, unknown>;
		const scanned_count = Number(obj.scanned_count);
		const feed_count = Number(obj.feed_count);
		const curated_count = Number(obj.curated_count);
		const window_hours = Number(obj.window_hours);

		const meta: DigestMeta = {
			scanned_count: Number.isFinite(scanned_count) && scanned_count >= 0 ? Math.round(scanned_count) : 0,
			feed_count: Number.isFinite(feed_count) && feed_count >= 0 ? Math.round(feed_count) : 0,
			curated_count: Number.isFinite(curated_count) && curated_count >= 0 ? Math.round(curated_count) : 0,
			window_hours: Number.isFinite(window_hours) && window_hours > 0 ? Math.round(window_hours) : 24,
		};

		if (obj.edition_type === "daily" || obj.edition_type === "weekly") {
			meta.edition_type = obj.edition_type;
		}
		if (obj.scope === "all" || obj.scope === "unread" || obj.scope === "folder") {
			meta.scope = obj.scope;
		}
		if (typeof obj.folder_id === "string" && obj.folder_id.trim()) {
			meta.folder_id = obj.folder_id.trim();
		}
		if (typeof obj.focus_topic === "string" && obj.focus_topic.trim()) {
			meta.focus_topic = obj.focus_topic.trim();
		}
		if (typeof obj.model === "string" && obj.model.trim()) {
			meta.model = obj.model.trim();
		}
		if (typeof obj.used_fallback === "boolean") {
			meta.used_fallback = obj.used_fallback;
		}
		if (typeof obj.lead_headline === "string" && obj.lead_headline.trim()) {
			meta.lead_headline = obj.lead_headline.trim();
		}
		if (Array.isArray(obj.top_tags)) {
			meta.top_tags = obj.top_tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 6);
		}
		if (typeof obj.timezone === "string" && obj.timezone.trim()) {
			meta.timezone = obj.timezone.trim();
		}

		return meta;
	} catch {
		return null;
	}
}

export async function runLlmCompletion(
	env: Env,
	settings: AppSettings,
	messages: ChatMessage[],
	options: {
		maxTokens?: number;
		temperature?: number;
		jsonMode?: boolean;
		enableThinking?: boolean;
		timeoutMs?: number;
	} = {},
): Promise<{ text: string; model: string; finishReason: string | null }> {
	const maxTokens = options.maxTokens ?? 1000;
	const temperature = options.temperature ?? 0.28;

	// Provider 1: External OpenAI-compatible API (DeepSeek / Gemini / OpenAI / Cloudflare AI Gateway)
	if (settings.ai_provider === "openai-compatible" && settings.external_ai_base_url && env.EXTERNAL_AI_API_KEY) {
		const model = settings.external_ai_model || "deepseek-chat";
		const endpoint = `${settings.external_ai_base_url.replace(/\/+$/, "")}/chat/completions`;
		const body: Record<string, unknown> = {
			model,
			messages,
			max_tokens: maxTokens,
			temperature,
		};
		if (options.jsonMode) {
			body.response_format = { type: "json_object" };
		}
		const res = await fetch(endpoint, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${env.EXTERNAL_AI_API_KEY}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(options.timeoutMs ?? 45_000),
		});

		if (!res.ok) {
			const errText = await res.text().catch(() => "");
			throw new Error(`External AI HTTP ${res.status}: ${errText.slice(0, 200)}`);
		}

		const data = (await res.json()) as {
			choices?: Array<{ message?: { content?: string }; finish_reason?: string | null }>;
		};
		const content = data.choices?.[0]?.message?.content?.trim() || "";
		if (!content) throw new Error("Empty completion from external AI provider");
		const finishReason = data.choices?.[0]?.finish_reason ?? null;
		return { text: content, model, finishReason };
	}

	// Provider 2 (Default / Free Tier): Cloudflare Workers AI binding (optionally routed via AI Gateway)
	const model = settings.ai_model || env.DEFAULT_AI_MODEL || "@cf/zai-org/glm-4.7-flash";
	const aiOptions = env.AI_GATEWAY_ID ? { gateway: { id: env.AI_GATEWAY_ID } } : undefined;
	const enableThinking = Boolean(options.enableThinking);

	const payload: Record<string, unknown> = {
		messages,
		max_tokens: maxTokens,
		temperature,
	};

	// Configure reasoning parameters per Workers AI model schema so reasoning tokens never silently starve output
	let thinkingActive = false;
	if (/glm-5\.3/i.test(model)) {
		// GLM-5.3 reasoning is always enabled and cannot be disabled
		payload.reasoning_effort = enableThinking ? "high" : "low";
		thinkingActive = true;
	} else if (/glm-4\.7|glm-5/i.test(model)) {
		payload.chat_template_kwargs = { enable_thinking: enableThinking };
		thinkingActive = enableThinking;
	} else if (/deepseek-v4/i.test(model)) {
		payload.reasoning_effort = enableThinking ? "low" : "none";
		payload.chat_template_kwargs = { enable_thinking: enableThinking };
		thinkingActive = enableThinking;
	} else if (/qwen3/i.test(model)) {
		payload.chat_template_kwargs = { enable_thinking: enableThinking };
		if (enableThinking) {
			payload.reasoning_effort = "low";
		}
		thinkingActive = enableThinking;
	}
	if (thinkingActive) {
		payload.max_tokens = Math.max(maxTokens, 4096);
	}
	if (options.jsonMode) {
		payload.response_format = { type: "json_object" };
	}

	const rawResult = (await env.AI.run(model as keyof AiModels, payload, aiOptions)) as {
		response?: unknown;
		choices?: Array<{ message?: { content?: string }; finish_reason?: string | null }>;
	};

	const rawText =
		typeof rawResult?.response === "string"
			? rawResult.response
			: rawResult?.response && typeof rawResult.response === "object"
				? JSON.stringify(rawResult.response)
				: rawResult?.choices?.[0]?.message?.content || "";
	const text = rawText.trim();
	const finishReason = rawResult?.choices?.[0]?.finish_reason ?? null;
	if (!text) {
		throw new Error("Empty response from Workers AI");
	}
	return { text, model, finishReason };
}

function tryParseJsonObject(candidate: string): Record<string, unknown> | null {
	if (!candidate) return null;
	const parseObj = (text: string): Record<string, unknown> | null => {
		const parsed = JSON.parse(text) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return null;
	};
	try {
		return parseObj(candidate);
	} catch {
		try {
			return parseObj(candidate.replace(/,\s*([}\]])/g, "$1"));
		} catch {
			return null;
		}
	}
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
	let withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
	const lastCloseThink = withoutThink.toLowerCase().lastIndexOf("</think>");
	if (lastCloseThink !== -1) {
		withoutThink = withoutThink.slice(lastCloseThink + "</think>".length).trim();
	}

	const cleaned = withoutThink
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```\s*$/i, "")
		.trim();
	const direct = tryParseJsonObject(cleaned);
	if (direct) return direct;

	const fenceRegex = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
	let fenceMatch: RegExpExecArray | null;
	while ((fenceMatch = fenceRegex.exec(withoutThink)) !== null) {
		const inner = tryParseJsonObject(fenceMatch[1].trim());
		if (inner) return inner;
	}

	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	if (start === -1 || end === -1 || end <= start) return null;
	return tryParseJsonObject(cleaned.slice(start, end + 1));
}

function splitTopicKeywords(raw: string): string[] {
	return raw
		.split(/[,，、;；\n|]+/)
		.map((s) => s.trim().toLowerCase())
		.filter((s) => s.length >= 2);
}

function matchesTopicKeywords(haystack: string, rawTopics: string): boolean {
	const keywords = splitTopicKeywords(rawTopics);
	if (keywords.length === 0) return false;
	const lower = haystack.toLowerCase();
	return keywords.some((kw) => lower.includes(kw));
}

function canonicalizeUrlForDedup(rawUrl: string | null | undefined): string {
	return canonicalizeUrl(rawUrl) ?? "";
}

function normalizeEntityTokens(entities: string[] | undefined): Set<string> {
	const out = new Set<string>();
	if (!entities || entities.length === 0) return out;
	for (const raw of entities) {
		const cleaned = raw
			.normalize("NFKC")
			.toLowerCase()
			.replace(/[\s\-_.·]+/g, "")
			.trim();
		if (cleaned.length >= 2) {
			out.add(cleaned);
		}
	}
	return out;
}

function computePairStorySimilarity(
	a: { title: string; title_zh?: string | null; url?: string | null; entities?: string[] },
	b: { title: string; title_zh?: string | null; url?: string | null; entities?: string[] },
): { similarity: number; titleSim: number; entityOverlap: number; exactUrl: boolean } {
	const urlA = canonicalizeUrlForDedup(a.url);
	const urlB = canonicalizeUrlForDedup(b.url);
	if (urlA && urlB && urlA === urlB) {
		return { similarity: 1, titleSim: 1, entityOverlap: 0, exactUrl: true };
	}

	const aTitles = [a.title, a.title_zh].filter((t): t is string => Boolean(t && t.trim()));
	const bTitles = [b.title, b.title_zh].filter((t): t is string => Boolean(t && t.trim()));
	const aSets = aTitles.map(extractTitleBigrams);
	const bSets = bTitles.map(extractTitleBigrams);

	let titleSim = 0;
	for (const sA of aSets) {
		for (const sB of bSets) {
			const sim = jaccardSimilarity(sA, sB);
			if (sim > titleSim) titleSim = sim;
		}
	}

	const entA = normalizeEntityTokens(a.entities);
	const entB = normalizeEntityTokens(b.entities);
	let entityOverlap = 0;
	for (const e of entA) {
		if (entB.has(e)) entityOverlap++;
	}
	const entitySim = jaccardSimilarity(entA, entB);
	const combined = Math.min(1, titleSim * 0.72 + entitySim * 0.28 + (entityOverlap >= 2 ? 0.12 : 0));

	return { similarity: combined, titleSim, entityOverlap, exactUrl: false };
}

export function detectRecentDuplicateCoverage(
	candidate: DuplicateCoverageCandidate,
	recentArticles: RecentCoverageArticle[],
): DuplicateCoverageResult {
	let bestMatch: {
		id: string;
		title: string;
		similarity: number;
		penalty: number;
	} | null = null;

	const candidateBase = candidate.baseScore100 ?? 55;
	const candidateFetched = candidate.fetched_at ?? Math.floor(Date.now() / 1000);

	for (const recent of recentArticles) {
		if (!recent || recent.id === candidate.id) continue;

		const recentEntities = recent.entities ?? parseAiMeta(recent.ai_meta_json)?.entities ?? [];
		const pair = computePairStorySimilarity(
			{
				title: candidate.title,
				title_zh: candidate.title_zh,
				url: candidate.url,
				entities: candidate.entities,
			},
			{
				title: recent.title,
				title_zh: recent.title_zh,
				url: recent.url,
				entities: recentEntities,
			},
		);

		const isStrongOverlap =
			pair.exactUrl ||
			pair.titleSim >= 0.42 ||
			(pair.entityOverlap >= 2 && pair.titleSim >= 0.2) ||
			(pair.entityOverlap >= 1 && pair.titleSim >= 0.28) ||
			(pair.entityOverlap >= 2 && pair.similarity >= 0.5);

		if (!isStrongOverlap) continue;

		const recentScore100 =
			recent.ai_score_100 ?? (recent.ai_score !== null && recent.ai_score !== undefined ? recent.ai_score * 18 : 54);
		const recentIsEarlier =
			recent.fetched_at !== undefined
				? recent.fetched_at <= candidateFetched
				: recent.published_at !== undefined && candidate.published_at !== undefined
					? recent.published_at <= candidate.published_at
					: true;
		const recentIsHigherOrComparable = recentScore100 >= candidateBase - 8;

		// Do not heavily penalize a strictly deeper primary-source piece over an earlier shallow news blurb
		if (
			!pair.exactUrl &&
			candidate.noveltySubscore === 2 &&
			candidateBase >= recentScore100 + 12
		) {
			continue;
		}
		if (!recentIsEarlier && !recentIsHigherOrComparable) {
			continue;
		}

		let penalty = 12;
		if (pair.exactUrl || pair.titleSim >= 0.65) {
			penalty = 22;
		} else if (pair.titleSim >= 0.42 || (pair.entityOverlap >= 2 && pair.titleSim >= 0.25)) {
			penalty = 16;
		}

		if (!bestMatch || penalty > bestMatch.penalty || (penalty === bestMatch.penalty && pair.similarity > bestMatch.similarity)) {
			bestMatch = {
				id: recent.id,
				title: recent.title_zh || recent.title,
				similarity: Number(pair.similarity.toFixed(3)),
				penalty,
			};
		}
	}

	if (!bestMatch) {
		return {
			isDuplicate: false,
			penalty: 0,
			matchedArticleId: null,
			matchedTitle: null,
			similarity: 0,
		};
	}

	return {
		isDuplicate: true,
		penalty: bestMatch.penalty,
		matchedArticleId: bestMatch.id,
		matchedTitle: bestMatch.title,
		similarity: bestMatch.similarity,
	};
}

export function computeCalibratedScore(input: CalibratedScoreInput): CalibratedScoreResult {
	const hasProfile = Boolean(input.hasProfile);
	const rawSub = input.subscores ?? null;
	const hasDepth = rawSub !== null && rawSub.depth !== undefined && Number.isFinite(Number(rawSub.depth));
	const hasNovelty = rawSub !== null && rawSub.novelty !== undefined && Number.isFinite(Number(rawSub.novelty));

	// Fallback estimation if a weaker model omitted subscores entirely
	const fallbackStar = Number.isFinite(Number(input.fallbackRawScore))
		? Math.min(5, Math.max(1, Math.round(Number(input.fallbackRawScore))))
		: 3;
	const defaultDepth = fallbackStar >= 5 ? 3 : fallbackStar === 4 ? 2 : fallbackStar <= 1 ? 0 : 1;
	const defaultNovelty = fallbackStar >= 4 ? 1 : fallbackStar <= 2 ? 0 : 1;

	const depth = hasDepth ? Math.min(3, Math.max(0, Math.round(Number(rawSub!.depth)))) : defaultDepth;
	const novelty = hasNovelty ? Math.min(2, Math.max(0, Math.round(Number(rawSub!.novelty)))) : defaultNovelty;

	let relevance: number | undefined;
	if (hasProfile) {
		if (rawSub && rawSub.relevance !== undefined && rawSub.relevance !== null && Number.isFinite(Number(rawSub.relevance))) {
			relevance = Math.min(3, Math.max(0, Math.round(Number(rawSub.relevance))));
		} else {
			relevance = input.avoidTopicHit ? 0 : input.interestTopicHit ? 2 : 1;
		}
	}

	const flags = normalizeScoreFlags(input.flags);
	const flagSet = new Set<AiScoreFlag>(flags);

	let noveltyPenalty = Math.max(0, Math.min(35, Math.round(input.noveltyPenalty ?? 0)));
	if (noveltyPenalty > 0) {
		flagSet.add("duplicate_coverage");
	} else if (flagSet.has("duplicate_coverage")) {
		noveltyPenalty = 15;
	}

	let score100 = hasProfile
		? 14 + depth * 17 + novelty * 10 + (relevance ?? 1) * 9
		: 20 + depth * 20 + novelty * 11;

	if (flagSet.has("promotional")) score100 -= 28;
	if (flagSet.has("clickbait")) score100 -= 16;
	if (flagSet.has("rehashed_news")) score100 -= 14;
	if (flagSet.has("thin_evidence")) score100 -= 10;
	if (flagSet.has("truncated_snippet")) score100 -= 8;
	if (noveltyPenalty > 0) score100 -= noveltyPenalty;
	if (input.avoidTopicHit) score100 -= 25;

	// Hard cap <= 2★ (<50) whenever promotional or avoid_topics is triggered
	if (flagSet.has("promotional") || input.avoidTopicHit) {
		score100 = Math.min(score100, 45);
	}

	score100 = Math.min(100, Math.max(0, Math.round(score100)));

	let score: number;
	if (score100 >= 85) score = 5;
	else if (score100 >= 70) score = 4;
	else if (score100 >= 50) score = 3;
	else if (score100 >= 30) score = 2;
	else score = 1;

	if (flagSet.has("promotional") || input.avoidTopicHit) {
		score = Math.min(score, 2);
	}

	const subscores: AiSubscores = { depth, novelty };
	if (relevance !== undefined) {
		subscores.relevance = relevance;
	}

	return {
		score,
		score_100: score100,
		subscores,
		flags: Array.from(flagSet),
		novelty_penalty: noveltyPenalty,
	};
}

function describeSummaryStyle(style: SummaryStyle): string {
	switch (style) {
		case "deep":
			return "Style = deep (深度拆解): Unpack underlying mechanisms, architecture decisions, quantitative evidence, assumptions, and concrete trade-offs.";
		case "plain":
			return "Style = plain (通俗直白): Write clearly with minimal jargon, explain technical concepts intuitively, while preserving exact numbers and key facts.";
		case "sharp":
		default:
			return "Style = sharp (犀利精炼): High information density, direct conclusions, zero filler, and candidly call out hype, fluff, or missing evidence.";
	}
}

export function buildSummarySystemPrompt(
	targetLang: string,
	interestTopics = "",
	avoidTopics = "",
	options: SummaryPromptOptions = {},
): string {
	const interest = interestTopics.trim();
	const avoid = avoidTopics.trim();
	const style = normalizeSummaryStyle(options.summaryStyle ?? DEFAULT_SUMMARY_STYLE);
	const focus = normalizeSummaryFocus(options.summaryFocus);
	const mode: ArticleSummarizeMode = options.mode === "deep" ? "deep" : "standard";

	let profileBlock = "";
	if (interest || avoid) {
		profileBlock = `\n\nPersonal Reader Profile (guides "subscores.relevance" and lightly prioritizes relevant angles in the summary without inventing facts):`;
		if (interest) {
			profileBlock += `\n- High-interest topics (foreground relevant details; score relevance=2-3 when directly aligned): ${interest}`;
		}
		if (avoid) {
			profileBlock += `\n- Avoid / low-interest topics (set relevance=0 and add "promotional" if ad-like; these will be capped low): ${avoid}`;
		}
		profileBlock += `\n- Off-interest articles should receive relevance=1 (general) unless they hit avoid topics (relevance=0).`;
	}

	const starred = (options.starredExamples || []).map((t) => t.replace(/\s+/g, " ").trim().slice(0, 64)).filter(Boolean).slice(0, 3);
	const disliked = (options.dislikedExamples || []).map((t) => t.replace(/\s+/g, " ").trim().slice(0, 64)).filter(Boolean).slice(0, 3);
	let anchorBlock = "";
	if (starred.length > 0 || disliked.length > 0) {
		anchorBlock = `\n\nReader Calibration Anchors (concrete examples of taste):`;
		if (starred.length > 0) {
			anchorBlock += `\n- Reader considers 5★ (starred): ${starred.map((t) => `"${t}"`).join(" | ")}`;
		}
		if (disliked.length > 0) {
			anchorBlock += `\n- Reader considers 1★ (disliked): ${disliked.map((t) => `"${t}"`).join(" | ")}`;
		}
	}

	const focusBlock = focus ? `\n- Reader Summary Focus: ${focus}` : "";

	const deepModeBlock =
		mode === "deep"
			? `\n\nDeep Critique Lens (mode=deep):
- Go beyond surface summary: dissect the core argument structure, hidden assumptions, measured vs unverified claims, concrete engineering/product trade-offs, and key limitations.
- Provide 3 to 5 dense "points" covering: mechanism/thesis, hard evidence or numbers, trade-offs/limitations, and practical applicability.
- Make "verdict" an explicit critical judgment on whether the evidence holds up and who should act on it.`
			: "";

	const pointsLimitHint = mode === "deep" ? "3 to 5" : "0 to 4";
	const relevanceHint = interest || avoid ? "<integer 0-3>" : "<null>";

	return `You are a high-signal technical & editorial reading analyst.
Analyze the article and return ONLY a valid JSON object (no markdown fences, no extra prose) with this exact schema:
{
  "title_zh": "<translate title into ${targetLang} if original is not already in ${targetLang}, otherwise null>",
  "content_type": "<news|release|engineering|tutorial|opinion|research|roundup|other>",
  "tldr": "<1-2 sentence conclusion-first summary in ${targetLang}: actor + concrete fact, delta, numbers, or claim>",
  "points": ["**<短标签>**：<concrete detail with ZERO overlap with tldr> (${pointsLimitHint} items)"],
  "tags": ["<1 to 3 concise normalized tags>"],
  "entities": ["<0 to 4 specific projects, products, models, or organizations>"],
  "subscores": {
    "depth": "<integer 0-3>",
    "novelty": "<integer 0-2>",
    "relevance": ${relevanceHint}
  },
  "flags": ["<0+ from: rehashed_news, promotional, thin_evidence, clickbait, truncated_snippet>"],
  "verdict": "<concise 1-line reading triage rationale in ${targetLang}: why read or why skip>"
}

Summary Craft Rules:
- ${describeSummaryStyle(style)}${focusBlock}
- STRICTLY BAN meta-talk openers and filler: never start with "本文介绍了", "文章探讨了", "作者指出", "这篇文章", "综上所述", "具有重要意义", "值得关注", "This article discusses", "The author explains", or "In conclusion". Start directly with the subject/actor and the concrete fact, version, metric, or thesis.
- Preserve concrete anchors: exact version numbers, latency/cost/benchmark figures, named trade-offs, and root causes.
- Content-type adaptive extraction:
  * release -> version numbers, concrete delta/features, breaking changes, migration impact.
  * engineering -> problem/bottleneck -> mechanism/architecture -> measured result or trade-off.
  * tutorial -> goal, core steps/prerequisites, key pitfalls.
  * opinion -> core thesis, strongest evidence, main counter-argument or blind spot.
  * research -> question, method/dataset, headline quantitative finding & limitation.
  * roundup -> top 3-4 distinct stories/links instead of a vague umbrella summary.
  * news -> who did what, key numbers/timeline, direct impact.
- Dynamic "points" (${pointsLimitHint} items): use "**短标签**：具体内容" format (or "**Label**: detail" if not Chinese). Never repeat "tldr". If the piece is thin press copy or lacks evidence, output 0-1 points, add "thin_evidence" to "flags", and state it honestly in "verdict" instead of padding.

Calibration & Sub-Score Rubric (CRITICAL):
- Prior: Articles reaching you ALREADY passed spam filters and minimum word-count gates. Treat an ordinary, readable, competent tech blog or news post as BASELINE (depth=1, novelty=1). Writing a clean summary does NOT mean the article deserves high sub-scores.
- Reserve depth=3 and novelty=2 for the top ~10% genuinely original, primary-source, or deeply measured pieces.
- depth (0-3): 0 = fluff, PR press release, thin recap, or clickbait; 1 = routine news, standard overview, or basic tutorial; 2 = solid original engineering/analysis with concrete architecture, benchmarks, or trade-offs; 3 = rare landmark deep-dive, primary research, or rigorous postmortem.
- novelty (0-2): 0 = second-hand rewrite, news rehash, or generic listicle; 1 = informed synthesis, notable product update, or fresh perspective; 2 = first-hand primary source (author built/measured/shipped it) or major ecosystem shift.
- flags (optional array, include only when genuinely applicable): "rehashed_news", "promotional", "thin_evidence", "clickbait", "truncated_snippet" (when source is an incomplete RSS snippet).${profileBlock}${anchorBlock}${deepModeBlock}`;
}

export interface SummarizeArticleInput {
	id: string;
	title: string;
	contentHtml: string;
	url?: string | null;
	author?: string | null;
	publishedAt?: number | null;
	fulltextStatus?: FulltextStatus;
	feedTitle?: string | null;
	feedType?: FeedType | null;
	folderName?: string | null;
	wordCount?: number;
	mode?: ArticleSummarizeMode;
	starredExamples?: string[];
	dislikedExamples?: string[];
	recentArticles?: RecentCoverageArticle[];
	fetchedAt?: number;
}

export async function summarizeArticleContent(
	env: Env,
	article: SummarizeArticleInput,
): Promise<ArticleSummaryOutput> {
	const settings = await getAppSettings(env);
	const mode: ArticleSummarizeMode = article.mode === "deep" ? "deep" : "standard";
	const wordCount = article.wordCount ?? countEffectiveWords(article.contentHtml);
	const llmContext = htmlToLlmContext(article.contentHtml, 9000);
	const targetLang = settings.target_language || "zh-CN";
	const fulltextStatus: FulltextStatus = article.fulltextStatus ?? "rss";
	const summarySource: "fulltext" | "rss" =
		fulltextStatus === "fetched" || fulltextStatus === "browser" || fulltextStatus === "email"
			? "fulltext"
			: "rss";

	const hasProfile = Boolean(settings.interest_topics.trim() || settings.avoid_topics.trim());
	const systemPrompt = buildSummarySystemPrompt(targetLang, settings.interest_topics, settings.avoid_topics, {
		summaryStyle: settings.summary_style,
		summaryFocus: settings.summary_focus,
		mode,
		starredExamples: article.starredExamples,
		dislikedExamples: article.dislikedExamples,
	});

	const publishedIso = article.publishedAt
		? new Date(article.publishedAt * 1000).toISOString().slice(0, 10)
		: "Unknown";
	const metadataLines = [
		`Title: ${article.title}`,
		`Source: ${article.feedTitle || "Unknown"}${article.feedType ? ` (${article.feedType})` : ""}`,
		`Folder: ${article.folderName || "Uncategorized"}`,
		`Author: ${article.author || "Unknown"}`,
		`Published: ${publishedIso}`,
		`Completeness: ${summarySource === "fulltext" ? "fulltext" : "rss_snippet"} (~${wordCount} words, status=${fulltextStatus})`,
		`URL: ${article.url || "N/A"}`,
	];

	const userPrompt = `${metadataLines.join("\n")}\n\nContent:\n${llmContext || article.title}`;

	const baseMessages: ChatMessage[] = [
		{ role: "system", content: systemPrompt },
		{ role: "user", content: userPrompt },
	];

	let text = "";
	let model = "";
	let finishReason: string | null = null;
	let parsed: Record<string, unknown> | null = null;

	try {
		const first = await runLlmCompletion(env, settings, baseMessages, {
			maxTokens: mode === "deep" ? 2200 : 1200,
			temperature: mode === "deep" ? 0.32 : 0.28,
			jsonMode: true,
			enableThinking: false,
		});
		text = first.text;
		model = first.model;
		finishReason = first.finishReason;
		parsed = extractJsonObject(text);
	} catch (err) {
		if (!(err instanceof Error && /empty (completion|response)/i.test(err.message))) {
			throw err;
		}
		console.warn(
			JSON.stringify({
				message: "Summary LLM returned empty completion; retrying once",
				articleId: article.id,
				mode,
				error: err.message,
			}),
		);
	}

	if (!parsed) {
		if (text) {
			console.warn(
				JSON.stringify({
					message: "Summary LLM returned malformed or truncated JSON; retrying once",
					articleId: article.id,
					mode,
					model,
					finishReason,
					textLength: text.length,
					preview: text.slice(0, 200),
				}),
			);
		}
		const retry = await runLlmCompletion(
			env,
			settings,
			[
				...baseMessages,
				{
					role: "user",
					content:
						"Output ONLY one complete, valid JSON object matching the required schema with no markdown fences or extra text.",
				},
			],
			{
				maxTokens: mode === "deep" ? 3200 : 2000,
				temperature: 0.15,
				jsonMode: true,
				enableThinking: false,
			},
		);
		text = retry.text;
		model = retry.model;
		finishReason = retry.finishReason;
		parsed = extractJsonObject(text);
	}

	if (!parsed) {
		console.error(
			JSON.stringify({
				message: "Summary LLM failed to return valid JSON after retry",
				articleId: article.id,
				mode,
				model,
				finishReason,
				textLength: text.length,
			}),
		);
		throw new Error(
			finishReason === "length" ? "Model returned truncated JSON summary" : "Model returned malformed JSON summary",
		);
	}

	const maxPoints = mode === "deep" ? 5 : 4;
	const points = normalizeAiPoints(parsed.points, maxPoints);
	const tags = Array.isArray(parsed.tags)
		? Array.from(new Set(parsed.tags.map((t) => String(t).trim()).filter(Boolean))).slice(0, 4)
		: [];
	const entities = Array.isArray(parsed.entities)
		? Array.from(new Set(parsed.entities.map((e) => String(e).trim()).filter(Boolean))).slice(0, 4)
		: [];
	const titleZh =
		typeof parsed.title_zh === "string" && parsed.title_zh.trim() && parsed.title_zh.trim() !== article.title.trim()
			? parsed.title_zh.trim()
			: null;
	const tldr = normalizeAiTldr(parsed.tldr, text);
	const contentType = normalizeContentType(parsed.content_type);
	const verdict =
		typeof parsed.verdict === "string" && parsed.verdict.trim() ? parsed.verdict.trim().slice(0, 240) : undefined;

	const rawSubscores =
		parsed.subscores && typeof parsed.subscores === "object" && !Array.isArray(parsed.subscores)
			? (parsed.subscores as Partial<AiSubscores>)
			: null;
	const rawFlags = normalizeScoreFlags(parsed.flags);

	const matchHaystack = [article.title, titleZh || "", tldr, ...tags, ...entities].join(" ");
	const avoidTopicHit = matchesTopicKeywords(matchHaystack, settings.avoid_topics);
	const interestTopicHit = matchesTopicKeywords(matchHaystack, settings.interest_topics);

	// First pass base score for novelty comparison
	const preliminary = computeCalibratedScore({
		subscores: rawSubscores,
		flags: rawFlags,
		hasProfile,
		avoidTopicHit,
		interestTopicHit,
		fallbackRawScore: Number(parsed.score),
	});

	// P2: 48h cross-article novelty dedup check
	const duplicateCheck =
		article.recentArticles && article.recentArticles.length > 0
			? detectRecentDuplicateCoverage(
					{
						id: article.id,
						title: article.title,
						title_zh: titleZh,
						url: article.url,
						entities,
						fetched_at: article.fetchedAt,
						published_at: article.publishedAt ?? undefined,
						baseScore100: preliminary.score_100,
						noveltySubscore: preliminary.subscores.novelty,
					},
					article.recentArticles,
				)
			: { isDuplicate: false, penalty: 0, matchedArticleId: null, matchedTitle: null, similarity: 0 };

	const finalCalibration = computeCalibratedScore({
		subscores: rawSubscores,
		flags: duplicateCheck.isDuplicate ? [...rawFlags, "duplicate_coverage"] : rawFlags,
		hasProfile,
		avoidTopicHit,
		interestTopicHit,
		noveltyPenalty: duplicateCheck.penalty,
		fallbackRawScore: Number(parsed.score),
	});

	const meta: AiMeta = {
		subscores: finalCalibration.subscores,
		...(finalCalibration.flags.length > 0 ? { flags: finalCalibration.flags } : {}),
		...(verdict ? { verdict } : {}),
		...(entities.length > 0 ? { entities } : {}),
		summary_source: summarySource,
		mode,
		...(finalCalibration.novelty_penalty > 0 ? { novelty_penalty: finalCalibration.novelty_penalty } : {}),
	};

	return {
		title_zh: titleZh,
		tldr,
		points,
		tags,
		score: finalCalibration.score,
		score_100: finalCalibration.score_100,
		content_type: contentType,
		meta,
	};
}

export function isNonRetryableAiQuotaError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err ?? "");
	return /\b4006\b|daily free allocation|neurons.*upgrade|quota exceeded/i.test(msg);
}

export async function enrichArticleWithAi(
	env: Env,
	articleId: string,
	options: { preloadedHtml?: string; mode?: ArticleSummarizeMode; skipProcessingWrite?: boolean } = {},
): Promise<ArticleSummaryOutput> {
	const article = await env.DB.prepare(
		`SELECT a.id, a.feed_id, a.title, a.url, a.author, a.published_at, a.fetched_at,
		        a.content_r2_key, a.excerpt, a.fulltext_status, a.ai_status, a.ai_error, a.ai_tldr,
		        f.title AS feed_title, f.type AS feed_type,
		        fl.name AS folder_name
		 FROM articles a
		 JOIN feeds f ON f.id = a.feed_id
		 LEFT JOIN folders fl ON fl.id = f.folder_id
		 WHERE a.id = ?`,
	)
		.bind(articleId)
		.first<{
			id: string;
			feed_id: string;
			title: string;
			url: string | null;
			author: string | null;
			published_at: number;
			fetched_at: number;
			content_r2_key: string | null;
			excerpt: string;
			fulltext_status: FulltextStatus;
			ai_status: string;
			ai_error: string | null;
			ai_tldr: string | null;
			feed_title: string;
			feed_type: FeedType;
			folder_name: string | null;
		}>();

	if (!article) throw new Error(`Article ${articleId} not found`);

	const hasExistingSummary = article.ai_status === "done" && Boolean(article.ai_tldr && article.ai_tldr.trim());
	if (!hasExistingSummary && !options.skipProcessingWrite && article.ai_status !== "processing") {
		await env.DB.prepare("UPDATE articles SET ai_status = 'processing', ai_error = NULL WHERE id = ?")
			.bind(articleId)
			.run();
	}

	try {
		const contentHtml =
			options.preloadedHtml !== undefined
				? options.preloadedHtml
				: article.content_r2_key
					? (await (await env.BUCKET.get(article.content_r2_key))?.text()) || `<p>${escapeHtmlText(article.excerpt)}</p>`
					: `<p>${escapeHtmlText(article.excerpt)}</p>`;

		const wordCount = countEffectiveWords(contentHtml);
		const nowSec = Math.floor(Date.now() / 1000);
		const cutoff48h = Math.max(0, (article.fetched_at || nowSec) - 48 * 3600);

		// Parallel lightweight D1 reads: P2 few-shot user anchors + 48h novelty dedup window (uses idx_articles_fetched_at)
		const [starredRes, dislikedRes, recentRes] = await Promise.all([
			env.DB.prepare(
				`SELECT title, title_zh FROM articles
				 WHERE is_starred = 1 AND id != ?
				 ORDER BY COALESCE(read_at, published_at) DESC
				 LIMIT 3`,
			)
				.bind(articleId)
				.all<{ title: string; title_zh: string | null }>()
				.catch(() => ({ results: [] as Array<{ title: string; title_zh: string | null }> })),
			env.DB.prepare(
				`SELECT title, title_zh FROM articles
				 WHERE is_disliked = 1 AND id != ?
				 ORDER BY COALESCE(read_at, published_at) DESC
				 LIMIT 3`,
			)
				.bind(articleId)
				.all<{ title: string; title_zh: string | null }>()
				.catch(() => ({ results: [] as Array<{ title: string; title_zh: string | null }> })),
			env.DB.prepare(
				`SELECT id, title, title_zh, url, ai_score, ai_score_100, ai_meta_json, published_at, fetched_at
				 FROM articles
				 WHERE fetched_at >= ?
				   AND id != ?
				   AND canonical_article_id IS NULL
				   AND is_muted = 0
				   AND ai_status = 'done'
				 ORDER BY fetched_at DESC
				 LIMIT 80`,
			)
				.bind(cutoff48h, articleId)
				.all<RecentCoverageArticle>()
				.catch(() => ({ results: [] as RecentCoverageArticle[] })),
		]);

		const starredExamples = starredRes.results.map((r) => r.title_zh || r.title);
		const dislikedExamples = dislikedRes.results.map((r) => r.title_zh || r.title);
		if (dislikedExamples.length < 3) {
			const needed = 3 - dislikedExamples.length;
			const cutoff30d = nowSec - 30 * 86400;
			const cutoff24h = nowSec - 86400;
			// Split into two partial-indexed queries (idx_articles_implicit_bounce & idx_articles_implicit_skip)
			// so D1 never full-scans articles when explicit dislikes < 3.
			const [bounceRes, skipRes] = await Promise.all([
				env.DB.prepare(
					`SELECT title, title_zh, COALESCE(opened_at, published_at) AS sort_ts FROM articles
					 WHERE id != ?
					   AND is_disliked = 0
					   AND is_starred = 0
					   AND is_muted = 0
					   AND outbound_clicked = 0
					   AND opened_at IS NOT NULL
					   AND opened_at >= ?
					   AND read_dwell_sec > 0
					   AND read_dwell_sec < 6
					   AND COALESCE(word_count, 400) >= 150
					 ORDER BY opened_at DESC
					 LIMIT ?`,
				)
					.bind(articleId, cutoff30d, needed)
					.all<{ title: string; title_zh: string | null; sort_ts: number }>()
					.catch(() => ({ results: [] as Array<{ title: string; title_zh: string | null; sort_ts: number }> })),
				env.DB.prepare(
					`SELECT title, title_zh, COALESCE(first_impressed_at, published_at) AS sort_ts FROM articles
					 WHERE id != ?
					   AND is_disliked = 0
					   AND is_starred = 0
					   AND is_muted = 0
					   AND outbound_clicked = 0
					   AND ai_score >= 4
					   AND first_impressed_at IS NOT NULL
					   AND first_impressed_at <= ?
					   AND first_impressed_at >= ?
					   AND opened_at IS NULL
					   AND COALESCE(ai_content_type, '') NOT IN ('news', 'release', 'roundup')
					   AND COALESCE(word_count, 400) >= 300
					 ORDER BY first_impressed_at DESC
					 LIMIT ?`,
				)
					.bind(articleId, cutoff24h, cutoff30d, needed)
					.all<{ title: string; title_zh: string | null; sort_ts: number }>()
					.catch(() => ({ results: [] as Array<{ title: string; title_zh: string | null; sort_ts: number }> })),
			]);
			const combinedImplicit = [...bounceRes.results, ...skipRes.results]
				.sort((a, b) => Number(b.sort_ts ?? 0) - Number(a.sort_ts ?? 0))
				.slice(0, needed);
			for (const r of combinedImplicit) {
				dislikedExamples.push(`(隐式跳过，仅用于校准相关度) ${r.title_zh || r.title}`);
			}
		}

		const result = await summarizeArticleContent(env, {
			id: article.id,
			title: article.title,
			url: article.url,
			author: article.author,
			publishedAt: article.published_at,
			fetchedAt: article.fetched_at,
			fulltextStatus: article.fulltext_status,
			feedTitle: article.feed_title,
			feedType: article.feed_type,
			folderName: article.folder_name,
			wordCount,
			contentHtml,
			mode: options.mode ?? "standard",
			starredExamples,
			dislikedExamples,
			recentArticles: recentRes.results,
		});

		await env.DB.prepare(
			`UPDATE articles SET
				title_zh = ?,
				ai_tldr = ?,
				ai_points_json = ?,
				ai_tags_json = ?,
				ai_score = ?,
				ai_score_100 = ?,
				ai_content_type = ?,
				ai_meta_json = ?,
				ai_status = 'done',
				ai_error = NULL
			WHERE id = ?`,
		)
			.bind(
				result.title_zh,
				result.tldr,
				JSON.stringify(result.points),
				JSON.stringify(result.tags),
				result.score,
				result.score_100,
				result.content_type,
				JSON.stringify(result.meta),
				articleId,
			)
			.run();

		return result;
	} catch (err) {
		if (!hasExistingSummary) {
			const msg = (err instanceof Error ? err.message : String(err)).slice(0, 400);
			if (article.ai_status !== "failed" || article.ai_error !== msg) {
				await env.DB.prepare("UPDATE articles SET ai_status = 'failed', ai_error = ? WHERE id = ?")
					.bind(msg, articleId)
					.run();
			}
		}
		throw err;
	}
}

export type AutoAiEnrichResult =
	| { skipped: false; summary: ArticleSummaryOutput; wordCount: number }
	| { skipped: true; reason: "disabled" | "daily_limit" | "too_short" | "duplicate"; wordCount?: number };

export async function enrichArticleIfEligible(
	env: Env,
	articleId: string,
	options: { force?: boolean; mode?: ArticleSummarizeMode } = {},
): Promise<AutoAiEnrichResult> {
	if (options.force) {
		const summary = await enrichArticleWithAi(env, articleId, { mode: options.mode });
		return { skipped: false, summary, wordCount: 0 };
	}

	const article = await env.DB.prepare(
		"SELECT id, content_r2_key, excerpt, canonical_article_id, ai_status FROM articles WHERE id = ?",
	)
		.bind(articleId)
		.first<{
			id: string;
			content_r2_key: string | null;
			excerpt: string;
			canonical_article_id: string | null;
			ai_status: string;
		}>();
	if (!article) throw new Error(`Article ${articleId} not found`);

	// Folded cross-feed duplicates reuse the canonical article's AI summary; never spend LLM tokens on them
	if (article.canonical_article_id !== null) {
		if (article.ai_status === "pending" || article.ai_status === "processing") {
			await env.DB.prepare("UPDATE articles SET ai_status = 'skipped', ai_error = NULL WHERE id = ?")
				.bind(articleId)
				.run();
		}
		return { skipped: true, reason: "duplicate" };
	}

	const settings = await getAppSettings(env);
	if (settings.ai_enabled !== "true") {
		if (article.ai_status !== "skipped") {
			await env.DB.prepare("UPDATE articles SET ai_status = 'skipped', ai_error = NULL WHERE id = ?")
				.bind(articleId)
				.run();
		}
		return { skipped: true, reason: "disabled" };
	}

	const usage = await getDailyAutoAiUsage(env, settings);
	if (usage.limit > 0 && usage.used >= usage.limit) {
		if (article.ai_status !== "skipped") {
			await env.DB.prepare("UPDATE articles SET ai_status = 'skipped', ai_error = NULL WHERE id = ?")
				.bind(articleId)
				.run();
		}
		return { skipped: true, reason: "daily_limit" };
	}

	const obj = article.content_r2_key ? await env.BUCKET.get(article.content_r2_key) : null;
	const contentHtml = obj ? await obj.text() : `<p>${escapeHtmlText(article.excerpt)}</p>`;
	const wordCount = countEffectiveWords(contentHtml);
	const minWords = parseNonNegativeInt(settings.ai_min_words, DEFAULT_AI_MIN_WORDS, 20_000);

	if (minWords > 0 && wordCount < minWords) {
		if (article.ai_status !== "skipped") {
			await env.DB.prepare("UPDATE articles SET ai_status = 'skipped', ai_error = NULL WHERE id = ?")
				.bind(articleId)
				.run();
		}
		return { skipped: true, reason: "too_short", wordCount };
	}

	// Pass preloadedHtml to eliminate duplicate R2 read, and skip intermediate `processing` D1 write
	// during background auto-enrichment so articles transition directly to `done`/`failed` in one write.
	try {
		const summary = await enrichArticleWithAi(env, articleId, {
			preloadedHtml: contentHtml,
			mode: options.mode,
			skipProcessingWrite: true,
		});
		await incrementDailyAutoAiUsage(env, 1).catch(() => {});
		return { skipped: false, summary, wordCount };
	} catch (err) {
		// Short-circuit Workers AI daily free allocation (4006) errors so Workflows do not
		// burn 3x exponential retries & repeated D1 writes against an already-exhausted daily quota.
		if (isNonRetryableAiQuotaError(err)) {
			return { skipped: true, reason: "daily_limit", wordCount };
		}
		throw err;
	}
}

/**
 * Translates up to 20 short/fast-news article titles in a single LLM call
 * (~15x cheaper than per-article summaries) and writes back `articles.title_zh`.
 */
export async function batchTranslateArticleTitles(
	env: Env,
	items: Array<{ id: string; title: string }>,
	options: { force?: boolean } = {},
): Promise<{ translatedCount: number; skippedReason?: string }> {
	if (items.length === 0) return { translatedCount: 0 };

	const settings = await getAppSettings(env);
	if (!options.force) {
		if (settings.ai_enabled !== "true" || settings.batch_title_translate !== "true") {
			return { translatedCount: 0, skippedReason: "disabled" };
		}
		const usage = await getDailyAutoAiUsage(env, settings);
		if (usage.limit > 0 && usage.used >= usage.limit) {
			return { translatedCount: 0, skippedReason: "daily_limit" };
		}
	}

	const targetLang = settings.target_language || "zh-CN";
	const candidates = items
		.filter((item) => needsTitleTranslation(item.title, targetLang))
		.slice(0, 20);
	if (candidates.length === 0) return { translatedCount: 0 };

	const numberedInput = candidates.map((c, idx) => `${idx + 1}. ${c.title.replace(/\s+/g, " ").trim()}`).join("\n");
	const systemPrompt = `You are a concise tech & news headline translator.
Translate each numbered headline into natural, accurate ${targetLang}.
Return ONLY a valid JSON object (no markdown fences, no extra prose) mapping each item number string to its translated headline:
{"translations":{"1":"...","2":"..."}}
Keep proper nouns, product names, and acronyms (AI, LLM, API, React, Cloudflare, etc.) intact where natural.`;

	const { text } = await runLlmCompletion(
		env,
		settings,
		[
			{ role: "system", content: systemPrompt },
			{ role: "user", content: numberedInput },
		],
		{ maxTokens: Math.min(1200, 120 + candidates.length * 45), temperature: 0.1, jsonMode: true },
	);

	const parsed = extractJsonObject(text);
	if (!parsed) {
		return { translatedCount: 0, skippedReason: "malformed_json" };
	}

	const rawMap =
		parsed.translations && typeof parsed.translations === "object" && !Array.isArray(parsed.translations)
			? (parsed.translations as Record<string, unknown>)
			: parsed;

	const statements: D1PreparedStatement[] = [];
	for (let i = 0; i < candidates.length; i++) {
		const candidate = candidates[i];
		const translated = rawMap[String(i + 1)];
		if (typeof translated !== "string") continue;
		const clean = translated.trim();
		if (!clean || clean === candidate.title.trim()) continue;
		statements.push(
			env.DB.prepare("UPDATE articles SET title_zh = ? WHERE id = ? AND (title_zh IS NULL OR title_zh = '')").bind(
				clean.slice(0, 280),
				candidate.id,
			),
		);
	}

	if (statements.length > 0) {
		await env.DB.batch(statements);
	}
	if (!options.force) {
		await incrementDailyAutoAiUsage(env, 1).catch(() => {});
	}

	return { translatedCount: statements.length };
}

/**
 * Finds recent skipped articles (fast-news feeds or short articles below word threshold)
 * that still lack `title_zh` and translates them in one batched LLM call.
 */
export async function drainPendingBatchTitleTranslations(
	env: Env,
	limit = 20,
	preloadedSettings?: AppSettings,
): Promise<{ translatedCount: number; skippedReason?: string }> {
	const settings = preloadedSettings || (await getAppSettings(env));
	if (settings.ai_enabled !== "true" || settings.batch_title_translate !== "true") {
		return { translatedCount: 0, skippedReason: "disabled" };
	}

	const usage = await getDailyAutoAiUsage(env, settings);
	if (usage.limit > 0 && usage.used >= usage.limit) {
		return { translatedCount: 0, skippedReason: "daily_limit" };
	}

	const targetLang = settings.target_language || "zh-CN";
	const cutoff = Math.floor(Date.now() / 1000) - 72 * 3600;
	const { results } = await env.DB.prepare(
		`SELECT id, title FROM articles
		 WHERE ai_status = 'skipped'
		   AND canonical_article_id IS NULL
		   AND is_muted = 0
		   AND is_disliked = 0
		   AND (title_zh IS NULL OR title_zh = '')
		   AND fetched_at >= ?
		 ORDER BY fetched_at DESC
		 LIMIT 60`,
	)
		.bind(cutoff)
		.all<{ id: string; title: string }>();

	const eligible = results.filter((row) => needsTitleTranslation(row.title, targetLang)).slice(0, limit);
	if (eligible.length === 0) return { translatedCount: 0 };

	return batchTranslateArticleTitles(env, eligible);
}

function buildTranslationBatches(
	blocks: TranslatableBlock[],
	maxBatchChars = 2000,
	maxBatchItems = 8,
): TranslatableBlock[][] {
	const batches: TranslatableBlock[][] = [];
	let current: TranslatableBlock[] = [];
	let currentChars = 0;

	for (const block of blocks) {
		const len = (block.hasInlineMarkup ? block.taggedText : block.plainText).length;
		if (current.length > 0 && (current.length >= maxBatchItems || currentChars + len > maxBatchChars)) {
			batches.push(current);
			current = [];
			currentChars = 0;
		}
		current.push(block);
		currentChars += len;
	}
	if (current.length > 0) {
		batches.push(current);
	}
	return batches;
}

export async function translateArticleBilingual(
	env: Env,
	articleId: string,
	options: { force?: boolean; onSegment?: (segment: TranslationSegment, index: number, total: number) => Promise<void> } = {},
): Promise<ArticleTranslation> {
	const settings = await getAppSettings(env);
	const targetLanguage = settings.target_language || "zh-CN";

	const article = await env.DB.prepare(
		"SELECT id, feed_id, title, content_r2_key, translation_r2_key, excerpt, canonical_article_id FROM articles WHERE id = ?",
	)
		.bind(articleId)
		.first<{
			id: string;
			feed_id: string;
			title: string;
			content_r2_key: string | null;
			translation_r2_key: string | null;
			excerpt: string;
			canonical_article_id: string | null;
		}>();

	if (!article) throw new Error(`Article ${articleId} not found`);

	// Return cached translation from R2 when available
	if (!options.force && article.translation_r2_key) {
		const cachedObj = await env.BUCKET.get(article.translation_r2_key);
		if (cachedObj) {
			const cached = (await cachedObj.json()) as ArticleTranslation;
			if (options.onSegment) {
				for (let i = 0; i < cached.segments.length; i++) {
					await options.onSegment(cached.segments[i], i, cached.segments.length);
				}
			}
			return cached;
		}
	}

	let effectiveContentR2Key = article.content_r2_key;
	if (!effectiveContentR2Key && article.canonical_article_id) {
		const canonical = await env.DB.prepare("SELECT content_r2_key FROM articles WHERE id = ?")
			.bind(article.canonical_article_id)
			.first<{ content_r2_key: string | null }>();
		effectiveContentR2Key = canonical?.content_r2_key ?? null;
	}

	const contentObj = effectiveContentR2Key ? await env.BUCKET.get(effectiveContentR2Key) : null;
	const html = contentObj ? await contentObj.text() : `<p>${escapeHtmlText(article.excerpt)}</p>`;

	const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
	const doc = document as unknown as DomDocumentLike;
	normalizeArticleDocument(doc, { articleTitle: article.title });
	const allBlocks = indexTranslatableBlocks(doc);
	const translatableBlocks = allBlocks.filter((block) => needsBlockTranslation(block.plainText, targetLanguage));
	const totalBlocks = translatableBlocks.length;
	const truncated = totalBlocks > MAX_TRANSLATABLE_BLOCKS;
	const translatable = translatableBlocks.slice(0, MAX_TRANSLATABLE_BLOCKS);

	if (translatable.length === 0) {
		const emptyTranslation: ArticleTranslation = {
			version: 2,
			target_language: targetLanguage,
			model: settings.ai_model,
			translated_at: Math.floor(Date.now() / 1000),
			blocks: {},
			segments: [],
			total_blocks: 0,
			truncated: false,
		};
		return emptyTranslation;
	}

	const blocksMap: Record<string, string> = {};
	const segments: TranslationSegment[] = [];
	let usedModel = settings.ai_model;
	let completed = 0;

	const batches = buildTranslationBatches(translatable);
	const cleanTitle = article.title.replace(/\s+/g, " ").trim();

	for (const batch of batches) {
		const batchHasInline = batch.some((b) => b.hasInlineMarkup);
		const batchLines = batch.map((b) => `[${b.id}] ${b.hasInlineMarkup ? b.taggedText : b.plainText}`);
		const userInput = `Article title: ${cleanTitle}\n\n${batchLines.join("\n\n")}`;
		const batchChars = batchLines.reduce((sum, l) => sum + l.length, 0);

		const inlineRule = batchHasInline
			? `\n- Preserve inline markers exactly: keep <c0/>, <c1/>... verbatim in the natural position (they are protected code tokens), and keep <a0>...</a0>, <b>...</b>, <i>...</i> wrapping the matching translated words. Do not add any other HTML tags.`
			: "";

		const systemPrompt = `You are a professional technical & editorial translator.
Translate each block labeled [bN] into natural, accurate ${targetLangSafe(targetLanguage)}.
Return ONLY a valid JSON object mapping each block ID to its translated text (no markdown fences, no extra prose):
{"translations":{"${batch[0].id}":"..."}}
Rules:
- Keep headings concise and natural as headings.
- Keep technical terms, product names, and acronyms natural where appropriate.${inlineRule}`;

		const { text, model } = await runLlmCompletion(
			env,
			settings,
			[
				{ role: "system", content: systemPrompt },
				{ role: "user", content: userInput },
			],
			{
				maxTokens: Math.min(2800, Math.max(900, Math.round(batchChars * 1.65))),
				temperature: 0.15,
				jsonMode: true,
			},
		);
		usedModel = model;

		const parsed = extractJsonObject(text);
		const rawTranslations = parsed?.translations;
		const mapLookup: Record<string, string> = {};
		let arrayFallback: string[] = [];

		if (rawTranslations && typeof rawTranslations === "object" && !Array.isArray(rawTranslations)) {
			for (const [k, v] of Object.entries(rawTranslations as Record<string, unknown>)) {
				if (typeof v === "string") mapLookup[k.replace(/^\[|\]$/g, "")] = v.trim();
			}
		} else if (Array.isArray(rawTranslations)) {
			arrayFallback = rawTranslations.map((item) => String(item).trim());
		} else if (parsed) {
			for (const [k, v] of Object.entries(parsed)) {
				if (typeof v === "string") mapLookup[k.replace(/^\[|\]$/g, "")] = v.trim();
			}
		}

		if (!parsed && Object.keys(mapLookup).length === 0 && arrayFallback.length === 0) {
			arrayFallback = text
				.split(/\n{2,}/)
				.map((s) => s.replace(/^\[?b\d+\]?\s*[:：]?\s*/i, "").trim())
				.filter(Boolean);
		}

		for (let i = 0; i < batch.length; i++) {
			const block = batch[i];
			const rawTranslated = (mapLookup[block.id] || arrayFallback[i] || "").trim();
			completed++;
			if (!rawTranslated) {
				continue;
			}
			const hydrated = hydrateTranslatedInline(rawTranslated, block.inlineMap);

			blocksMap[block.id] = hydrated;
			const segment: TranslationSegment = {
				id: block.id,
				tag: block.tag,
				original: block.plainText,
				translated: hydrated,
			};
			segments.push(segment);
			if (options.onSegment) {
				await options.onSegment(segment, completed - 1, translatable.length);
			}
		}
	}

	const result: ArticleTranslation = {
		version: 2,
		target_language: targetLanguage,
		model: usedModel,
		translated_at: Math.floor(Date.now() / 1000),
		blocks: blocksMap,
		segments,
		total_blocks: totalBlocks,
		truncated,
	};

	const translationKey = `articles/${article.feed_id}/${article.id}/translation-${targetLanguage}.json`;
	await env.BUCKET.put(translationKey, JSON.stringify(result), {
		httpMetadata: { contentType: "application/json; charset=utf-8" },
	});

	await env.DB.prepare("UPDATE articles SET translation_r2_key = ? WHERE id = ?")
		.bind(translationKey, articleId)
		.run();

	return result;
}

function targetLangSafe(targetLanguage: string): string {
	return targetLanguage.trim() || "zh-CN";
}

// ============================================================================
// Two-Stage Structured Daily & Weekly Digest Engine
// ============================================================================

function getTimeZoneOffsetMs(timeZone: string, utcMs: number): number {
	const dtf = new Intl.DateTimeFormat("en-US", {
		timeZone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
	const parts = dtf.formatToParts(new Date(utcMs));
	const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
	const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
	return asUtc - utcMs;
}

function zonedLocalToUtcSec(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	second: number,
	timeZone: string,
): number {
	const guess = Date.UTC(year, month - 1, day, hour, minute, second);
	const offset1 = getTimeZoneOffsetMs(timeZone, guess);
	const adjusted = guess - offset1;
	const offset2 = getTimeZoneOffsetMs(timeZone, adjusted);
	return Math.floor((guess - offset2) / 1000);
}

function getIsoWeekKeyFromYmd(year: number, month: number, day: number): string {
	const d = new Date(Date.UTC(year, month - 1, day));
	const dayNum = d.getUTCDay() || 7;
	d.setUTCDate(d.getUTCDate() + 4 - dayNum);
	const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
	const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
	return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function getMondayYmdOfIsoWeek(isoYear: number, isoWeek: number): { year: number; month: number; day: number } {
	const jan4 = new Date(Date.UTC(isoYear, 0, 4));
	const jan4Day = jan4.getUTCDay() || 7;
	const week1Monday = new Date(Date.UTC(isoYear, 0, 4 - (jan4Day - 1)));
	week1Monday.setUTCDate(week1Monday.getUTCDate() + (isoWeek - 1) * 7);
	return {
		year: week1Monday.getUTCFullYear(),
		month: week1Monday.getUTCMonth() + 1,
		day: week1Monday.getUTCDate(),
	};
}

function getIsoWeekKeyInTimeZone(timeZone: string, nowMs = Date.now()): string {
	const ymd = getDateKeyInTimeZone(timeZone, nowMs);
	const [y, m, d] = ymd.split("-").map((n) => Number.parseInt(n, 10));
	return getIsoWeekKeyFromYmd(y, m, d);
}

export function resolveDigestWindow(
	options: {
		date?: string;
		windowHours?: number;
		editionType?: DigestEditionType;
		timeZone?: string;
	},
	nowMs = Date.now(),
): {
	digestDate: string;
	editionType: DigestEditionType;
	windowHours: 24 | 48 | 168;
	windowStartSec: number;
	windowEndSec: number;
	timeZone: string;
} {
	const timeZone = normalizeDigestTimezone(options.timeZone);
	const nowSec = Math.floor(nowMs / 1000);
	const rawDate = options.date?.trim() || "";
	const isIsoWeekInput = /^\d{4}-W\d{2}$/.test(rawDate);
	const isYmdInput = /^\d{4}-\d{2}-\d{2}$/.test(rawDate);

	const editionType: DigestEditionType =
		options.editionType === "weekly" || isIsoWeekInput || options.windowHours === 168 ? "weekly" : "daily";

	const windowHours: 24 | 48 | 168 =
		options.windowHours === 168
			? 168
			: options.windowHours === 48
				? 48
				: options.windowHours === 24
					? 24
					: editionType === "weekly"
						? 168
						: 24;

	const todayKey = getDateKeyInTimeZone(timeZone, nowMs);
	const currentWeekKey = getIsoWeekKeyInTimeZone(timeZone, nowMs);

	if (editionType === "weekly") {
		let weekKey = currentWeekKey;
		if (isIsoWeekInput) {
			weekKey = rawDate;
		} else if (isYmdInput) {
			const [y, m, d] = rawDate.split("-").map((n) => Number.parseInt(n, 10));
			weekKey = getIsoWeekKeyFromYmd(y, m, d);
		}
		const match = /^(\d{4})-W(\d{2})$/.exec(weekKey);
		const isoYear = match ? Number.parseInt(match[1], 10) : Number.parseInt(todayKey.slice(0, 4), 10);
		const isoWeek = match ? Number.parseInt(match[2], 10) : 1;
		const monday = getMondayYmdOfIsoWeek(isoYear, isoWeek);
		const nextMondayDate = new Date(Date.UTC(monday.year, monday.month - 1, monday.day + 7));
		const weekEndSec =
			zonedLocalToUtcSec(
				nextMondayDate.getUTCFullYear(),
				nextMondayDate.getUTCMonth() + 1,
				nextMondayDate.getUTCDate(),
				0,
				0,
				0,
				timeZone,
			) - 1;
		const windowEndSec = weekKey === currentWeekKey ? Math.max(nowSec, weekEndSec) : weekEndSec;
		const windowStartSec =
			weekKey === currentWeekKey ? nowSec - windowHours * 3600 : weekEndSec + 1 - windowHours * 3600;

		return {
			digestDate: weekKey,
			editionType: "weekly",
			windowHours,
			windowStartSec,
			windowEndSec,
			timeZone,
		};
	}

	const digestDate = isYmdInput ? rawDate : todayKey;
	const [year, month, day] = digestDate.split("-").map((n) => Number.parseInt(n, 10));
	const nextDayUtc = new Date(Date.UTC(year, month - 1, day + 1));
	const nextDayStartSec = zonedLocalToUtcSec(
		nextDayUtc.getUTCFullYear(),
		nextDayUtc.getUTCMonth() + 1,
		nextDayUtc.getUTCDate(),
		0,
		0,
		0,
		timeZone,
	);
	const endOfDaySec = nextDayStartSec - 1;

	// For today's daily digest, use rolling [now - windowHours, endOfDay] so 08:00 local cron captures the full past 24h.
	// For any past date, pin strictly to that date's [nextDayStart - windowHours, endOfDay] window.
	const windowEndSec = digestDate === todayKey ? Math.max(nowSec, endOfDaySec) : endOfDaySec;
	const windowStartSec =
		digestDate === todayKey ? nowSec - windowHours * 3600 : nextDayStartSec - windowHours * 3600;

	return {
		digestDate,
		editionType: "daily",
		windowHours,
		windowStartSec,
		windowEndSec,
		timeZone,
	};
}

export function curateDigestCandidates(
	candidates: DigestCandidateRow[],
	options: CurateDigestOptions = {},
): CuratedDigestSelection {
	const editionType: DigestEditionType = options.editionType === "weekly" ? "weekly" : "daily";
	const perFeedCap = Math.max(1, options.perFeedCap ?? (editionType === "weekly" ? 5 : 3));
	const maxItems = Math.max(1, options.maxItems ?? (editionType === "weekly" ? 22 : 16));
	const focusTopic = (options.focusTopic ?? "").trim();
	const interestTopics = (options.interestTopics ?? "").trim();

	if (candidates.length === 0) {
		return { items: [], topTags: [], droppedByFeedCap: 0, mergedDuplicates: 0 };
	}

	let minPub = Infinity;
	let maxPub = -Infinity;
	for (const c of candidates) {
		if (c.published_at < minPub) minPub = c.published_at;
		if (c.published_at > maxPub) maxPub = c.published_at;
	}
	const pubSpan = Math.max(1, maxPub - minPub);

	const scored = candidates.map((row) => {
		const aiPoints = parseJsonStringArray(row.ai_points_json);
		const aiTags = parseJsonStringArray(row.ai_tags_json);
		const aiMeta = parseAiMeta(row.ai_meta_json);
		const contentType = normalizeContentType(row.ai_content_type);
		const feedTier: FeedTier =
			row.feed_tier === "core" || row.feed_tier === "filter" ? row.feed_tier : "normal";
		const feedType: FeedType = row.feed_type === "newsletter" ? "newsletter" : "rss";

		const baseScore =
			row.ai_score_100 !== null && row.ai_score_100 !== undefined && Number.isFinite(row.ai_score_100)
				? row.ai_score_100
				: row.ai_score !== null && row.ai_score !== undefined
					? row.ai_score * 18
					: 50;

		const tierBonus = feedTier === "core" ? 6 : feedTier === "filter" ? -4 : 0;
		const boostedBonus = row.is_boosted ? 18 : 0;
		const starredBonus = row.is_starred ? 8 : 0;

		const haystack = [
			row.title,
			row.title_zh || "",
			row.ai_tldr || "",
			row.folder_name || "",
			...aiTags,
			...(aiMeta?.entities || []),
		].join(" ");
		const focusBonus = focusTopic && matchesTopicKeywords(haystack, focusTopic) ? 16 : 0;
		const interestBonus = interestTopics && matchesTopicKeywords(haystack, interestTopics) ? 4 : 0;
		const recencyBonus = ((row.published_at - minPub) / pubSpan) * 3;

		const rankScore = Number(
			(baseScore + tierBonus + boostedBonus + starredBonus + focusBonus + interestBonus + recencyBonus).toFixed(2),
		);

		return {
			row,
			aiPoints,
			aiTags,
			aiMeta,
			contentType,
			feedTier,
			feedType,
			rankScore,
		};
	});

	scored.sort((a, b) => b.rankScore - a.rankScore || b.row.published_at - a.row.published_at);

	const kept: CuratedDigestItem[] = [];
	const feedCounts = new Map<string, number>();
	let droppedByFeedCap = 0;
	let mergedDuplicates = 0;

	for (const entry of scored) {
		// Near-duplicate story check against already-selected primary items
		let duplicateTarget: CuratedDigestItem | null = null;
		for (const existing of kept) {
			const pair = computePairStorySimilarity(
				{
					title: entry.row.title,
					title_zh: entry.row.title_zh,
					url: entry.row.url,
					entities: entry.aiMeta?.entities,
				},
				{
					title: existing.title,
					title_zh: existing.title_zh,
					url: existing.url,
					entities: existing.ai_meta?.entities,
				},
			);
			const isSameStory =
				pair.exactUrl ||
				pair.titleSim >= 0.42 ||
				(pair.entityOverlap >= 2 && pair.titleSim >= 0.2) ||
				(pair.entityOverlap >= 1 && pair.titleSim >= 0.28);

			if (isSameStory) {
				duplicateTarget = existing;
				break;
			}
		}

		if (duplicateTarget) {
			mergedDuplicates++;
			if (
				duplicateTarget.merged_siblings.length < 3 &&
				!duplicateTarget.merged_siblings.some((s) => s.id === entry.row.id)
			) {
				duplicateTarget.merged_siblings.push({
					id: entry.row.id,
					title: entry.row.title_zh || entry.row.title,
					feed_title: entry.row.feed_title,
					url: entry.row.url,
				});
			}
			continue;
		}

		if (kept.length >= maxItems) continue;

		const feedCount = feedCounts.get(entry.row.feed_id) ?? 0;
		if (feedCount >= perFeedCap) {
			droppedByFeedCap++;
			continue;
		}

		feedCounts.set(entry.row.feed_id, feedCount + 1);
		kept.push({
			ref: `A${kept.length + 1}`,
			id: entry.row.id,
			feed_id: entry.row.feed_id,
			title: entry.row.title,
			title_zh: entry.row.title_zh,
			url: entry.row.url,
			feed_title: entry.row.feed_title,
			feed_tier: entry.feedTier,
			feed_type: entry.feedType,
			folder_name: entry.row.folder_name ?? null,
			published_at: entry.row.published_at,
			excerpt: entry.row.excerpt,
			ai_tldr: entry.row.ai_tldr,
			ai_points: entry.aiPoints,
			ai_tags: entry.aiTags,
			ai_score: entry.row.ai_score,
			ai_score_100: entry.row.ai_score_100 ?? null,
			ai_content_type: entry.contentType,
			ai_meta: entry.aiMeta,
			is_boosted: Boolean(entry.row.is_boosted),
			is_starred: Boolean(entry.row.is_starred),
			is_read: Boolean(entry.row.is_read),
			rank_score: entry.rankScore,
			dedup_cluster_id: entry.row.dedup_cluster_id ?? null,
			merged_siblings: [],
		});
	}

	// Compute top tags across curated items
	const tagFreq = new Map<string, { label: string; count: number }>();
	for (const item of kept) {
		for (const tag of item.ai_tags) {
			const key = tag.toLowerCase();
			const existing = tagFreq.get(key);
			if (existing) {
				existing.count++;
			} else {
				tagFreq.set(key, { label: tag, count: 1 });
			}
		}
	}
	const topTags = Array.from(tagFreq.values())
		.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
		.slice(0, 4)
		.map((t) => t.label);

	return {
		items: kept,
		topTags,
		droppedByFeedCap,
		mergedDuplicates,
	};
}

function normalizeArticleRef(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const match = /a(\d+)/i.exec(raw.trim());
	return match ? `A${Number.parseInt(match[1], 10)}` : "";
}

function validateAndHydrateDigestContent(
	raw: Record<string, unknown>,
	refMap: Map<string, CuratedDigestItem>,
): DigestContent | null {
	const headline = typeof raw.headline === "string" ? raw.headline.trim().slice(0, 120) : "";
	if (!headline) return null;

	const resolveRefs = (input: unknown): { refs: string[]; ids: string[] } => {
		if (!Array.isArray(input)) return { refs: [], ids: [] };
		const refs: string[] = [];
		const ids: string[] = [];
		const seenRefs = new Set<string>();
		const seenIds = new Set<string>();
		for (const rawRef of input) {
			const norm = normalizeArticleRef(rawRef);
			if (!norm || seenRefs.has(norm)) continue;
			const article = refMap.get(norm);
			if (!article) continue;
			seenRefs.add(norm);
			refs.push(norm);
			if (!seenIds.has(article.id)) {
				seenIds.add(article.id);
				ids.push(article.id);
			}
		}
		return { refs, ids };
	};

	const overview: DigestOverviewItem[] = [];
	if (Array.isArray(raw.overview)) {
		for (const item of raw.overview) {
			if (!item || typeof item !== "object") continue;
			const obj = item as Record<string, unknown>;
			const text = typeof obj.text === "string" ? obj.text.trim() : "";
			if (!text) continue;
			const { refs, ids } = resolveRefs(obj.article_refs);
			overview.push({ text, article_refs: refs, article_ids: ids });
			if (overview.length >= 4) break;
		}
	}

	const must_reads: DigestMustRead[] = [];
	const seenMustReadRefs = new Set<string>();
	if (Array.isArray(raw.must_reads)) {
		for (const item of raw.must_reads) {
			if (!item || typeof item !== "object") continue;
			const obj = item as Record<string, unknown>;
			const ref = normalizeArticleRef(obj.article_ref);
			if (!ref || seenMustReadRefs.has(ref)) continue;
			const article = refMap.get(ref);
			if (!article) continue;
			const why = typeof obj.why_it_matters === "string" ? obj.why_it_matters.trim() : "";
			if (!why) continue;
			const takeaways = Array.isArray(obj.key_takeaways)
				? obj.key_takeaways.map((t) => String(t).trim()).filter(Boolean).slice(0, 4)
				: [];
			const readingAngle =
				typeof obj.reading_angle === "string" && obj.reading_angle.trim()
					? obj.reading_angle.trim()
					: undefined;
			seenMustReadRefs.add(ref);
			must_reads.push({
				article_ref: ref,
				article_id: article.id,
				why_it_matters: why,
				key_takeaways: takeaways.length > 0 ? takeaways : article.ai_points.slice(0, 3),
				...(readingAngle ? { reading_angle: readingAngle } : {}),
			});
			if (must_reads.length >= 5) break;
		}
	}

	const clusters: DigestCluster[] = [];
	if (Array.isArray(raw.clusters)) {
		for (const c of raw.clusters) {
			if (!c || typeof c !== "object") continue;
			const obj = c as Record<string, unknown>;
			const theme = typeof obj.theme === "string" ? obj.theme.trim() : "";
			const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
			if (!theme || !Array.isArray(obj.items)) continue;
			const items: DigestClusterItem[] = [];
			for (const it of obj.items) {
				if (!it || typeof it !== "object") continue;
				const itObj = it as Record<string, unknown>;
				const oneLiner = typeof itObj.one_liner === "string" ? itObj.one_liner.trim() : "";
				if (!oneLiner) continue;
				const { refs, ids } = resolveRefs(itObj.article_refs);
				if (refs.length === 0) continue;
				// Also include merged sibling IDs for multi-source stories
				const expandedIds = [...ids];
				for (const ref of refs) {
					const matched = refMap.get(ref);
					if (matched) {
						for (const sib of matched.merged_siblings) {
							if (!expandedIds.includes(sib.id)) expandedIds.push(sib.id);
						}
					}
				}
				items.push({
					article_refs: refs,
					article_ids: expandedIds,
					one_liner: oneLiner,
				});
			}
			if (items.length > 0) {
				clusters.push({ theme, summary, items });
			}
			if (clusters.length >= 6) break;
		}
	}

	const quick_hits: DigestQuickHit[] = [];
	const seenQuickRefs = new Set<string>();
	if (Array.isArray(raw.quick_hits)) {
		for (const q of raw.quick_hits) {
			if (!q || typeof q !== "object") continue;
			const obj = q as Record<string, unknown>;
			const ref = normalizeArticleRef(obj.article_ref);
			if (!ref || seenQuickRefs.has(ref)) continue;
			const article = refMap.get(ref);
			if (!article) continue;
			const oneLiner = typeof obj.one_liner === "string" ? obj.one_liner.trim() : "";
			if (!oneLiner) continue;
			const tag =
				typeof obj.tag === "string" && obj.tag.trim()
					? obj.tag.trim().slice(0, 24)
					: article.ai_tags[0] || CONTENT_TYPE_LABELS_ZH[article.ai_content_type] || "动态";
			seenQuickRefs.add(ref);
			quick_hits.push({
				article_ref: ref,
				article_id: article.id,
				tag,
				one_liner: oneLiner,
			});
			if (quick_hits.length >= 12) break;
		}
	}

	if (must_reads.length === 0 && clusters.length === 0 && quick_hits.length === 0) {
		return null;
	}

	return {
		headline,
		overview,
		must_reads,
		clusters,
		quick_hits,
	};
}

export function buildDigestFallbackContent(
	articles: DigestArticleMetaForRender[],
	options: { editionType?: DigestEditionType; digestDate?: string; focusTopic?: string } = {},
): DigestContent {
	const editionLabel = options.editionType === "weekly" ? "本周" : "今日";
	if (articles.length === 0) {
		return {
			headline: `${options.digestDate || ""}${options.digestDate ? " " : ""}${editionLabel}暂无精选内容`,
			overview: [],
			must_reads: [],
			clusters: [],
			quick_hits: [],
		};
	}

	const sorted = [...articles].sort((a, b) => {
		const scoreA = a.ai_score_100 ?? (a.ai_score ?? 0) * 18;
		const scoreB = b.ai_score_100 ?? (b.ai_score ?? 0) * 18;
		return scoreB - scoreA;
	});

	// Gather top tags for headline
	const tagCounts = new Map<string, number>();
	for (const a of sorted) {
		for (const tag of a.ai_tags || []) {
			tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
		}
	}
	const topTags = Array.from(tagCounts.entries())
		.sort((a, b) => b[1] - a[1])
		.slice(0, 2)
		.map(([tag]) => tag);

	const leadTitle = (sorted[0].title_zh || sorted[0].title).slice(0, 32);
	const headline = options.focusTopic
		? `聚焦「${options.focusTopic}」：${leadTitle}`
		: topTags.length > 0
			? `${topTags.join(" · ")}：${leadTitle}`
			: `${editionLabel}焦点：${leadTitle}`;

	const mustReadCount = Math.min(3, sorted.length);
	const mustReadItems = sorted.slice(0, mustReadCount);
	const remaining = sorted.slice(mustReadCount);

	const overview: DigestOverviewItem[] = mustReadItems.map((item) => ({
		text: `${item.title_zh || item.title}：${(item.ai_tldr || item.excerpt || "").slice(0, 120)}`,
		article_refs: [item.ref],
		article_ids: [item.id],
	}));

	const must_reads: DigestMustRead[] = mustReadItems.map((item) => {
		const takeaways =
			item.ai_points && item.ai_points.length > 0
				? item.ai_points.slice(0, 3)
				: [item.ai_tldr || item.excerpt || item.title];
		const typeLabel = item.ai_content_type ? CONTENT_TYPE_LABELS_ZH[item.ai_content_type] : "";
		return {
			article_ref: item.ref,
			article_id: item.id,
			why_it_matters: item.ai_meta?.verdict || item.ai_tldr || item.excerpt || item.title,
			key_takeaways: takeaways,
			...(typeLabel ? { reading_angle: `${typeLabel} · 来自 ${item.feed_title}` } : {}),
		};
	});

	// Group remaining into clusters (by top tag or folder) and quick hits
	const clusterGroups = new Map<string, DigestArticleMetaForRender[]>();
	const quick_hits: DigestQuickHit[] = [];

	for (const item of remaining) {
		const groupKey = item.ai_tags?.[0] || item.folder_name || "";
		if (groupKey) {
			const list = clusterGroups.get(groupKey) || [];
			list.push(item);
			clusterGroups.set(groupKey, list);
		} else {
			quick_hits.push({
				article_ref: item.ref,
				article_id: item.id,
				tag: item.ai_content_type ? CONTENT_TYPE_LABELS_ZH[item.ai_content_type] : "速览",
				one_liner: item.ai_tldr || item.excerpt || item.title_zh || item.title,
			});
		}
	}

	const clusters: DigestCluster[] = [];
	for (const [theme, items] of clusterGroups.entries()) {
		if (items.length === 1 && remaining.length > 4) {
			const single = items[0];
			quick_hits.push({
				article_ref: single.ref,
				article_id: single.id,
				tag: theme,
				one_liner: single.ai_tldr || single.excerpt || single.title_zh || single.title,
			});
			continue;
		}
		clusters.push({
			theme,
			summary: `共收录 ${items.length} 篇关于「${theme}」的精选更新。`,
			items: items.map((item) => {
				const siblingIds = (item.merged_siblings || []).map((s) => s.id);
				return {
					article_refs: [item.ref],
					article_ids: [item.id, ...siblingIds],
					one_liner: `${item.title_zh || item.title} — ${item.ai_tldr || item.excerpt || ""}`.trim(),
				};
			}),
		});
	}

	return {
		headline,
		overview,
		must_reads,
		clusters,
		quick_hits,
	};
}

function buildDigestArticleLink(article: DigestArticleMetaForRender, digestDate?: string): string {
	const displayTitle = (article.title_zh || article.title).replace(/\[|\]/g, "");
	const href = digestDate ? `/digest/${digestDate}/articles/${article.id}` : `/articles/${article.id}`;
	return `[${displayTitle}](${href})`;
}

/**
 * Deterministically renders clean, H1-free Markdown from structured `DigestContent`
 * so `DigestView` never renders a duplicate H1 while Copy Markdown / legacy readers remain crisp.
 */
export function renderDigestMarkdownFromContent(
	content: DigestContent,
	articleMap: Map<string, DigestArticleMetaForRender>,
	options: { digestDate?: string; editionType?: DigestEditionType } = {},
): string {
	const sections: string[] = [];
	const editionLabel = options.editionType === "weekly" ? "本周" : "今日";

	if (content.overview.length > 0) {
		const lines = content.overview.map((item) => {
			const refLinks = item.article_refs
				.map((ref) => articleMap.get(ref))
				.filter((a): a is DigestArticleMetaForRender => Boolean(a))
				.map((a) => buildDigestArticleLink(a, options.digestDate));
			const suffix = refLinks.length > 0 ? `（${refLinks.join(" / ")}）` : "";
			return `- ${item.text}${suffix}`;
		});
		sections.push(`## ${editionLabel}概览\n\n${lines.join("\n")}`);
	}

	if (content.must_reads.length > 0) {
		const blocks = content.must_reads.map((mr) => {
			const article = articleMap.get(mr.article_ref);
			const titleLink = article ? buildDigestArticleLink(article, options.digestDate) : mr.article_ref;
			const metaParts: string[] = [];
			if (article?.feed_title) metaParts.push(article.feed_title);
			if (article?.ai_score) metaParts.push(`${article.ai_score}/5`);
			const metaStr = metaParts.length > 0 ? `（${metaParts.join(" · ")}）` : "";
			const extLink = article?.url ? ` · [原文](${article.url})` : "";
			const lines: string[] = [`### ${titleLink}${metaStr}${extLink}`, "", `> ${mr.why_it_matters}`];
			if (mr.key_takeaways.length > 0) {
				lines.push("", ...mr.key_takeaways.map((t) => `- ${t}`));
			}
			if (mr.reading_angle) {
				lines.push("", `*阅读视角：${mr.reading_angle}*`);
			}
			return lines.join("\n");
		});
		sections.push(`## ${editionLabel}必读\n\n${blocks.join("\n\n")}`);
	}

	if (content.clusters.length > 0) {
		const clusterBlocks = content.clusters.map((cluster) => {
			const itemLines = cluster.items.map((item) => {
				const matchedArticles = item.article_refs
					.map((ref) => articleMap.get(ref))
					.filter((a): a is DigestArticleMetaForRender => Boolean(a));
				const links = matchedArticles
					.map((a) => `${buildDigestArticleLink(a, options.digestDate)}（${a.feed_title}）`)
					.join("、");
				return links ? `- **${links}**：${item.one_liner}` : `- ${item.one_liner}`;
			});
			const summaryLine = cluster.summary ? `${cluster.summary}\n\n` : "";
			return `### ${cluster.theme}\n\n${summaryLine}${itemLines.join("\n")}`;
		});
		sections.push(`## 主题脉络\n\n${clusterBlocks.join("\n\n")}`);
	}

	if (content.quick_hits.length > 0) {
		const hitLines = content.quick_hits.map((hit) => {
			const article = articleMap.get(hit.article_ref);
			const titleLink = article ? buildDigestArticleLink(article, options.digestDate) : hit.article_ref;
			const source = article?.feed_title ? `（${article.feed_title}）` : "";
			return `- **[${hit.tag}]** ${titleLink}${source}：${hit.one_liner}`;
		});
		sections.push(`## 速览清单\n\n${hitLines.join("\n")}`);
	}

	return sections.join("\n\n").trim() || `${editionLabel}暂无精选内容。`;
}

export async function generateDailyDigest(
	env: Env,
	optionsOrDate?: string | DigestGenerateOptions,
): Promise<DigestRecord & { content_json: DigestContent | null; meta: DigestMeta | null }> {
	const settings = await getAppSettings(env);
	const nowMs = Date.now();
	const now = Math.floor(nowMs / 1000);

	const options: DigestGenerateOptions =
		typeof optionsOrDate === "string" ? { date: optionsOrDate } : optionsOrDate ?? {};

	const scope: DigestScope =
		options.scope === "unread" || options.scope === "folder" ? options.scope : "all";
	const folderId = scope === "folder" && options.folder_id?.trim() ? options.folder_id.trim() : undefined;
	const focusTopic = options.focus_topic?.trim().slice(0, 120) || undefined;
	const defaultMinScore = Math.max(1, Math.min(5, Number(settings.digest_min_score) || 4));
	const requestedMinScore =
		options.min_score !== undefined && Number.isFinite(options.min_score)
			? Math.max(1, Math.min(5, Math.round(options.min_score)))
			: defaultMinScore;

	const windowInfo = resolveDigestWindow(
		{
			date: options.date,
			windowHours: options.window_hours,
			editionType: options.edition_type,
			timeZone: settings.digest_timezone,
		},
		nowMs,
	);

	const buildScopedQuery = (startSec: number, endSec: number, minScore: number) => {
		const whereParts = [
			"a.fetched_at >= ?",
			"a.fetched_at <= ?",
			"a.canonical_article_id IS NULL",
			"a.is_muted = 0",
			"a.is_disliked = 0",
			"(a.is_boosted = 1 OR (a.ai_score IS NOT NULL AND a.ai_score >= ?))",
		];
		const binds: unknown[] = [startSec, endSec, minScore];
		if (scope === "unread") {
			whereParts.push("a.is_read = 0");
		}
		if (scope === "folder" && folderId) {
			whereParts.push("f.folder_id = ?");
			binds.push(folderId);
		}
		const sql = `SELECT a.id, a.feed_id, a.title, a.title_zh, a.url, a.author, a.published_at, a.fetched_at,
		        a.excerpt, a.ai_tldr, a.ai_points_json, a.ai_tags_json, a.ai_score, a.ai_score_100,
		        a.ai_content_type, a.ai_meta_json, a.is_boosted, a.is_starred, a.is_read, a.dedup_cluster_id,
		        f.title AS feed_title, f.tier AS feed_tier, f.type AS feed_type, f.icon_url AS feed_icon_url,
		        fl.name AS folder_name
		 FROM articles a
		 JOIN feeds f ON f.id = a.feed_id
		 LEFT JOIN folders fl ON fl.id = f.folder_id
		 WHERE ${whereParts.join(" AND ")}
		 ORDER BY a.is_boosted DESC,
		          COALESCE(a.ai_score_100, COALESCE(a.ai_score, 0) * 18) DESC,
		          a.published_at DESC
		 LIMIT 120`;
		return env.DB.prepare(sql).bind(...binds).all<DigestCandidateRow>();
	};

	const queryCoverageStats = async (startSec: number, endSec: number) => {
		const whereParts = [
			"a.fetched_at >= ?",
			"a.fetched_at <= ?",
			"a.is_muted = 0",
			"a.is_disliked = 0",
		];
		const binds: unknown[] = [startSec, endSec];
		if (scope === "unread") {
			whereParts.push("a.is_read = 0");
		}
		if (scope === "folder" && folderId) {
			whereParts.push("f.folder_id = ?");
			binds.push(folderId);
		}
		const row = await env.DB.prepare(
			`SELECT COUNT(*) AS scanned_count, COUNT(DISTINCT a.feed_id) AS feed_count
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE ${whereParts.join(" AND ")}`,
		)
			.bind(...binds)
			.first<{ scanned_count: number; feed_count: number }>();
		return {
			scannedCount: Number(row?.scanned_count ?? 0),
			feedCount: Number(row?.feed_count ?? 0),
		};
	};

	let effectiveWindowStart = windowInfo.windowStartSec;
	let effectiveWindowHours: number = windowInfo.windowHours;
	let effectiveMinScore = requestedMinScore;

	let rawCandidates = (await buildScopedQuery(effectiveWindowStart, windowInfo.windowEndSec, effectiveMinScore)).results;

	// Graceful quiet-day relaxation (only for default daily digest when < 3 items; NEVER unbounded all-time recycle!)
	if (windowInfo.editionType === "daily" && rawCandidates.length < 3) {
		if (options.min_score === undefined && effectiveMinScore > 3) {
			effectiveMinScore = 3;
			rawCandidates = (await buildScopedQuery(effectiveWindowStart, windowInfo.windowEndSec, effectiveMinScore)).results;
		}
		if (rawCandidates.length < 3 && options.window_hours === undefined && effectiveWindowHours === 24) {
			effectiveWindowHours = 48;
			effectiveWindowStart = windowInfo.windowStartSec - 24 * 3600;
			rawCandidates = (
				await buildScopedQuery(
					effectiveWindowStart,
					windowInfo.windowEndSec,
					Math.min(effectiveMinScore, 3),
				)
			).results;
		}
	}

	const stats = await queryCoverageStats(effectiveWindowStart, windowInfo.windowEndSec);
	const curated = curateDigestCandidates(rawCandidates, {
		editionType: windowInfo.editionType,
		focusTopic,
		interestTopics: settings.interest_topics,
	});

	// Seed merged_siblings directly from persisted dedup_cluster_id members so digests reflect
	// multi-source coverage & mark-digest-read covers folded duplicates seamlessly.
	const clusterIds = Array.from(
		new Set(curated.items.map((item) => item.dedup_cluster_id).filter((id): id is string => Boolean(id))),
	);
	if (clusterIds.length > 0) {
		const placeholders = clusterIds.map(() => "?").join(",");
		const { results: clusterSiblings } = await env.DB.prepare(
			`SELECT a.id, a.dedup_cluster_id, a.title, a.title_zh, a.url, f.title AS feed_title
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.dedup_cluster_id IN (${placeholders})
			   AND a.canonical_article_id IS NOT NULL
			   AND a.is_muted = 0`,
		)
			.bind(...clusterIds)
			.all<{
				id: string;
				dedup_cluster_id: string;
				title: string;
				title_zh: string | null;
				url: string | null;
				feed_title: string;
			}>()
			.catch(() => ({
				results: [] as Array<{
					id: string;
					dedup_cluster_id: string;
					title: string;
					title_zh: string | null;
					url: string | null;
					feed_title: string;
				}>,
			}));

		const siblingsByCluster = new Map<string, CuratedDigestSibling[]>();
		for (const sib of clusterSiblings) {
			const list = siblingsByCluster.get(sib.dedup_cluster_id) || [];
			list.push({
				id: sib.id,
				title: sib.title_zh || sib.title,
				feed_title: sib.feed_title,
				url: sib.url,
			});
			siblingsByCluster.set(sib.dedup_cluster_id, list);
		}
		for (const item of curated.items) {
			if (!item.dedup_cluster_id) continue;
			const dbSibs = siblingsByCluster.get(item.dedup_cluster_id);
			if (!dbSibs) continue;
			for (const sib of dbSibs) {
				if (item.merged_siblings.length >= 5) break;
				if (sib.id !== item.id && !item.merged_siblings.some((existing) => existing.id === sib.id)) {
					item.merged_siblings.push(sib);
				}
			}
		}
	}

	const editionTitleSuffix = windowInfo.editionType === "weekly" ? "每周信息简报" : "每日信息简报";
	const defaultTitle = `${windowInfo.digestDate} ${editionTitleSuffix}`;

	if (curated.items.length === 0) {
		const emptyMd = `过去 ${effectiveWindowHours} 小时暂无符合条件的精选订阅内容。`;
		const emptyMeta: DigestMeta = {
			scanned_count: stats.scannedCount,
			feed_count: stats.feedCount,
			curated_count: 0,
			window_hours: effectiveWindowHours,
			edition_type: windowInfo.editionType,
			scope,
			...(folderId ? { folder_id: folderId } : {}),
			...(focusTopic ? { focus_topic: focusTopic } : {}),
			used_fallback: false,
			lead_headline: defaultTitle,
			top_tags: [],
			timezone: windowInfo.timeZone,
		};
		const id = crypto.randomUUID();
		await env.DB.prepare(
			`INSERT INTO digests (id, digest_date, title, content_md, content_json, meta_json, article_ids_json, article_count, created_at)
			 VALUES (?, ?, ?, ?, NULL, ?, '[]', 0, ?)
			 ON CONFLICT(digest_date) DO UPDATE SET
				title = excluded.title,
				content_md = excluded.content_md,
				content_json = excluded.content_json,
				meta_json = excluded.meta_json,
				article_ids_json = excluded.article_ids_json,
				article_count = excluded.article_count,
				created_at = excluded.created_at`,
		)
			.bind(id, windowInfo.digestDate, defaultTitle, emptyMd, JSON.stringify(emptyMeta), now)
			.run();

		return {
			id,
			digest_date: windowInfo.digestDate,
			title: defaultTitle,
			content_md: emptyMd,
			content_json: null,
			meta: emptyMeta,
			article_ids: [],
			article_count: 0,
			created_at: now,
		};
	}

	const refMap = new Map<string, CuratedDigestItem>();
	const renderMap = new Map<string, DigestArticleMetaForRender>();
	for (const item of curated.items) {
		refMap.set(item.ref, item);
		renderMap.set(item.ref, item);
	}

	const inputList = curated.items
		.map((item) => {
			const scorePart = item.ai_score
				? `${item.ai_score}/5${item.ai_score_100 !== null ? ` (${item.ai_score_100}/100)` : ""}`
				: "未评分";
			const lines = [
				`[${item.ref}] ${item.title_zh || item.title}`,
				`  Source: ${item.feed_title} (${item.feed_type}${item.folder_name ? `, folder=${item.folder_name}` : ""}) | Type: ${item.ai_content_type} | Score: ${scorePart}`,
				`  TLDR: ${item.ai_tldr || item.excerpt}`,
			];
			if (item.ai_points.length > 0) {
				lines.push(`  Points: ${item.ai_points.slice(0, 3).join(" ; ")}`);
			}
			if (item.ai_tags.length > 0 || (item.ai_meta?.entities && item.ai_meta.entities.length > 0)) {
				const tagStr = item.ai_tags.length > 0 ? `Tags: ${item.ai_tags.join(", ")}` : "";
				const entStr =
					item.ai_meta?.entities && item.ai_meta.entities.length > 0
						? `Entities: ${item.ai_meta.entities.join(", ")}`
						: "";
				lines.push(`  ${[tagStr, entStr].filter(Boolean).join(" | ")}`);
			}
			if (item.ai_meta?.verdict) {
				lines.push(`  Verdict: ${item.ai_meta.verdict}`);
			}
			if (item.merged_siblings.length > 0) {
				lines.push(
					`  Also covered by: ${item.merged_siblings.map((s) => `${s.feed_title}: ${s.title}`).join(" | ")}`,
				);
			}
			return lines.join("\n");
		})
		.join("\n\n");

	const targetLang = settings.target_language || "zh-CN";
	const editionLabel = windowInfo.editionType === "weekly" ? "每周简报" : "每日简报";
	const profileHint = settings.interest_topics.trim()
		? `\n- 读者关注领域：${settings.interest_topics.trim()}`
		: "";
	const focusHint = focusTopic ? `\n- 本期特别聚焦主题：${focusTopic}` : "";

	const systemPrompt = `你是一位资深科技与行业主编，正在撰写 ${windowInfo.digestDate} 的结构化${editionLabel}（语言：${targetLang}）。
请严格基于输入中标注为 [A1]..[A${curated.items.length}] 的精选文章进行综合提炼，只返回合法 JSON 对象（不要 Markdown 代码块，不要额外解释），严格遵循以下 schema：
{
  "headline": "<10-28字动态主标题，提炼本期最核心事件或趋势，禁止写成“YYYY-MM-DD 每日简报”>",
  "overview": [
    { "text": "<1句凝练的宏观趋势或核心动态>", "article_refs": ["A1", "A2"] }
  ],
  "must_reads": [
    {
      "article_ref": "A1",
      "why_it_matters": "<1-2句说明为何值得优先精读>",
      "key_takeaways": ["<具体要点1>", "<具体要点2>"],
      "reading_angle": "<可选：推荐阅读视角或适合人群>"
    }
  ],
  "clusters": [
    {
      "theme": "<主题分组名>",
      "summary": "<1-2句综合该主题下的脉络与共性>",
      "items": [
        { "article_refs": ["A3"], "one_liner": "<一句话核心增量/结论，禁止空话>" }
      ]
    }
  ],
  "quick_hits": [
    { "article_ref": "A8", "tag": "<2-6字短标签>", "one_liner": "<一句话速览>" }
  ]
}

编辑规范：
- 所有 article_ref / article_refs 必须严格使用输入中存在的编号（A1..A${curated.items.length}），严禁编造编号或链接。
- overview 输出 2-3 条宏观趋势；must_reads 精选 2-3 篇最高价值文章；其余文章合理分配到 clusters（按主题合并相关报道）和 quick_hits（短讯与补充动态），尽量覆盖全部重要条目且避免无意义重复。
- 风格精炼、信息密度高，保留具体数字、版本号、公司与模型名，禁止套话。${profileHint}${focusHint}`;

	let digestContent: DigestContent | null = null;
	let usedFallback = false;
	let usedModel = settings.ai_provider === "openai-compatible" ? settings.external_ai_model || "deepseek-chat" : settings.ai_model;

	try {
		const { text, model } = await runLlmCompletion(
			env,
			settings,
			[
				{ role: "system", content: systemPrompt },
				{ role: "user", content: inputList },
			],
			{ maxTokens: 2800, temperature: 0.3, jsonMode: true, timeoutMs: 55_000 },
		);
		usedModel = model;
		const parsed = extractJsonObject(text);
		if (parsed) {
			digestContent = validateAndHydrateDigestContent(parsed, refMap);
		}
		if (!digestContent) {
			throw new Error("Digest LLM returned invalid or empty structured JSON");
		}
	} catch (err) {
		usedFallback = true;
		console.error(
			JSON.stringify({
				message: "Digest LLM synthesis failed; using deterministic structured fallback",
				digestDate: windowInfo.digestDate,
				editionType: windowInfo.editionType,
				error: err instanceof Error ? err.message : String(err),
			}),
		);
		digestContent = buildDigestFallbackContent(curated.items, {
			editionType: windowInfo.editionType,
			digestDate: windowInfo.digestDate,
			focusTopic,
		});
	}

	const contentMd = renderDigestMarkdownFromContent(digestContent, renderMap, {
		digestDate: windowInfo.digestDate,
		editionType: windowInfo.editionType,
	});

	// Collect all unique article IDs (primary curated items + any merged siblings referenced in clusters)
	const articleIdSet = new Set<string>();
	for (const item of curated.items) {
		articleIdSet.add(item.id);
	}
	for (const cluster of digestContent.clusters) {
		for (const item of cluster.items) {
			for (const id of item.article_ids || []) {
				articleIdSet.add(id);
			}
		}
	}
	const articleIds = Array.from(articleIdSet);

	const digestMeta: DigestMeta = {
		scanned_count: stats.scannedCount,
		feed_count: stats.feedCount,
		curated_count: curated.items.length,
		window_hours: effectiveWindowHours,
		edition_type: windowInfo.editionType,
		scope,
		...(folderId ? { folder_id: folderId } : {}),
		...(focusTopic ? { focus_topic: focusTopic } : {}),
		model: usedModel,
		used_fallback: usedFallback,
		lead_headline: digestContent.headline,
		top_tags: curated.topTags,
		timezone: windowInfo.timeZone,
	};

	const title = digestContent.headline || defaultTitle;
	const id = crypto.randomUUID();
	await env.DB.prepare(
		`INSERT INTO digests (id, digest_date, title, content_md, content_json, meta_json, article_ids_json, article_count, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(digest_date) DO UPDATE SET
			title = excluded.title,
			content_md = excluded.content_md,
			content_json = excluded.content_json,
			meta_json = excluded.meta_json,
			article_ids_json = excluded.article_ids_json,
			article_count = excluded.article_count,
			created_at = excluded.created_at`,
	)
		.bind(
			id,
			windowInfo.digestDate,
			title,
			contentMd,
			JSON.stringify(digestContent),
			JSON.stringify(digestMeta),
			JSON.stringify(articleIds),
			articleIds.length,
			now,
		)
		.run();

	return {
		id,
		digest_date: windowInfo.digestDate,
		title,
		content_md: contentMd,
		content_json: digestContent,
		meta: digestMeta,
		article_ids: articleIds,
		article_count: articleIds.length,
		created_at: now,
	};
}

interface ProfileSampleRow {
	id: string;
	title: string;
	title_zh: string | null;
	ai_tags_json: string | null;
	feed_title: string;
	signal_kind: "starred" | "deep_read" | "opened" | "disliked" | "quick_bounce" | "seen_skipped";
}

const SIGNAL_KIND_LABELS: Record<ProfileSampleRow["signal_kind"], string> = {
	starred: "星标",
	deep_read: "精读",
	opened: "打开",
	disliked: "无感",
	quick_bounce: "秒退",
	seen_skipped: "曝光跳过4★长文",
};

/**
 * Analyzes recent starred/deep-read/outbound articles (positive) and disliked/quick-bounce/seen-skipped articles (negative)
 * to propose an updated personal interest profile for user review & one-click adoption.
 */
export async function evolveInterestProfile(env: Env): Promise<ProfileEvolutionSuggestion> {
	const settings = await getAppSettings(env);
	const targetLang = settings.target_language || "zh-CN";
	const nowSec = Math.floor(Date.now() / 1000);
	const cutoff30d = nowSec - 30 * 86400;
	const cutoff24h = nowSec - 86400;

	const [starredRes, dislikedRes] = await Promise.all([
		env.DB.prepare(
			`SELECT a.id, a.title, a.title_zh, a.ai_tags_json, f.title AS feed_title
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.is_starred = 1
			 ORDER BY a.published_at DESC
			 LIMIT 25`,
		).all<Omit<ProfileSampleRow, "signal_kind">>(),
		env.DB.prepare(
			`SELECT a.id, a.title, a.title_zh, a.ai_tags_json, f.title AS feed_title
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.is_disliked = 1
			 ORDER BY COALESCE(a.read_at, a.published_at) DESC
			 LIMIT 25`,
		).all<Omit<ProfileSampleRow, "signal_kind">>(),
	]);

	const positives: ProfileSampleRow[] = starredRes.results.map((r) => ({ ...r, signal_kind: "starred" }));
	const positiveSeenIds = new Set(positives.map((r) => r.id));

	if (positives.length < 25) {
		const deepReadRes = await env.DB.prepare(
			`SELECT a.id, a.title, a.title_zh, a.ai_tags_json, f.title AS feed_title
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.is_starred = 0
			   AND a.is_disliked = 0
			   AND a.is_muted = 0
			   AND (a.is_boosted = 1 OR a.read_dwell_sec >= 25 OR a.outbound_clicked = 1)
			 ORDER BY a.is_boosted DESC,
			          a.read_dwell_sec DESC,
			          a.outbound_clicked DESC,
			          COALESCE(a.opened_at, a.published_at) DESC
			 LIMIT ?`,
		)
			.bind(25 - positives.length)
			.all<Omit<ProfileSampleRow, "signal_kind">>();
		for (const row of deepReadRes.results) {
			if (positiveSeenIds.has(row.id)) continue;
			positiveSeenIds.add(row.id);
			positives.push({ ...row, signal_kind: "deep_read" });
		}
	}

	if (positives.length < 5) {
		const openedFallbackRes = await env.DB.prepare(
			`SELECT a.id, a.title, a.title_zh, a.ai_tags_json, f.title AS feed_title
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.is_starred = 0
			   AND a.is_disliked = 0
			   AND a.is_muted = 0
			   AND a.opened_at IS NOT NULL
			 ORDER BY a.opened_at DESC
			 LIMIT ?`,
		)
			.bind(15 - positives.length)
			.all<Omit<ProfileSampleRow, "signal_kind">>();
		for (const row of openedFallbackRes.results) {
			if (positiveSeenIds.has(row.id)) continue;
			positiveSeenIds.add(row.id);
			positives.push({ ...row, signal_kind: "opened" });
		}
	}

	const negatives: ProfileSampleRow[] = dislikedRes.results.map((r) => ({ ...r, signal_kind: "disliked" }));
	const negativeSeenIds = new Set(negatives.map((r) => r.id));

	if (negatives.length < 25) {
		const bounceRes = await env.DB.prepare(
			`SELECT a.id, a.title, a.title_zh, a.ai_tags_json, f.title AS feed_title
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.is_disliked = 0
			   AND a.is_starred = 0
			   AND a.is_muted = 0
			   AND a.outbound_clicked = 0
			   AND a.opened_at IS NOT NULL
			   AND a.opened_at >= ?
			   AND a.read_dwell_sec > 0
			   AND a.read_dwell_sec < 6
			   AND COALESCE(a.word_count, 400) >= 150
			 ORDER BY a.opened_at DESC
			 LIMIT ?`,
		)
			.bind(cutoff30d, 25 - negatives.length)
			.all<Omit<ProfileSampleRow, "signal_kind">>();
		for (const row of bounceRes.results) {
			if (negativeSeenIds.has(row.id)) continue;
			negativeSeenIds.add(row.id);
			negatives.push({ ...row, signal_kind: "quick_bounce" });
		}
	}

	if (negatives.length < 25) {
		const skippedRes = await env.DB.prepare(
			`SELECT a.id, a.title, a.title_zh, a.ai_tags_json, f.title AS feed_title
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.is_disliked = 0
			   AND a.is_starred = 0
			   AND a.is_muted = 0
			   AND a.outbound_clicked = 0
			   AND a.opened_at IS NULL
			   AND a.ai_score >= 4
			   AND a.first_impressed_at IS NOT NULL
			   AND a.first_impressed_at <= ?
			   AND a.first_impressed_at >= ?
			   AND COALESCE(a.ai_content_type, '') NOT IN ('news', 'release', 'roundup')
			   AND COALESCE(a.word_count, 400) >= 300
			 ORDER BY a.first_impressed_at DESC
			 LIMIT ?`,
		)
			.bind(cutoff24h, cutoff30d, 25 - negatives.length)
			.all<Omit<ProfileSampleRow, "signal_kind">>();
		for (const row of skippedRes.results) {
			if (negativeSeenIds.has(row.id)) continue;
			negativeSeenIds.add(row.id);
			negatives.push({ ...row, signal_kind: "seen_skipped" });
		}
	}

	if (positives.length === 0 && negatives.length === 0) {
		throw new Error("暂时没有足够的反馈样本（请先阅读文章、点 ⭐ 或积累更多浏览曝光数据）");
	}

	const implicitPositiveCount = positives.filter((r) => r.signal_kind !== "starred").length;
	const implicitNegativeCount = negatives.filter((r) => r.signal_kind !== "disliked").length;

	const formatSample = (rows: ProfileSampleRow[]) =>
		rows
			.map((r, i) => {
				let tags = "";
				if (r.ai_tags_json) {
					try {
						const parsed = JSON.parse(r.ai_tags_json);
						if (Array.isArray(parsed) && parsed.length > 0) {
							tags = ` [标签: ${parsed.join(", ")}]`;
						}
					} catch {
						// ignore
					}
				}
				return `${i + 1}. [${SIGNAL_KIND_LABELS[r.signal_kind]}] [${r.feed_title}] ${r.title_zh || r.title}${tags}`;
			})
			.join("\n");

	const systemPrompt = `You are a personal RSS reading curator.
Based on the reader's existing profile and their recent positive (starred / deep-read / outbound-clicked) and negative (disliked / quick-bounce / seen-and-skipped high-score long-form) articles, synthesize a clean, concise updated reading profile in ${targetLang}.
Weight explicit signals ([星标], [无感]) highest. Treat implicit signals ([秒退], [曝光跳过4★长文]) conservatively: only add a topic to avoid_topics when a recurring pattern appears across multiple skipped items, and never over-block broad domains from 1-2 skips.
Return ONLY a valid JSON object (no markdown fences):
{
  "suggested_interest_topics": "concise comma/顿号-separated list of topics, themes, and article styles the reader enjoys (<= 200 chars)",
  "suggested_avoid_topics": "concise comma/顿号-separated list of topics, clickbait patterns, or domains to suppress (<= 200 chars)",
  "reasoning": "2-3 concise sentences explaining what preferences and anti-preferences were inferred"
}
Preserve still-valid parts of the reader's existing profile while refining and deduplicating.`;

	const userPrompt = [
		`Existing interest_topics: ${settings.interest_topics || "(空)"}`,
		`Existing avoid_topics: ${settings.avoid_topics || "(空)"}`,
		"",
		`Positive signals (${positives.length}):`,
		positives.length > 0 ? formatSample(positives) : "(无)",
		"",
		`Negative signals (${negatives.length}):`,
		negatives.length > 0 ? formatSample(negatives) : "(无)",
	].join("\n");

	const { text } = await runLlmCompletion(
		env,
		settings,
		[
			{ role: "system", content: systemPrompt },
			{ role: "user", content: userPrompt },
		],
		{ maxTokens: 700, temperature: 0.25, jsonMode: true },
	);

	const parsed = extractJsonObject(text);
	if (!parsed) {
		throw new Error("AI 返回的画像建议格式异常，请稍后重试");
	}

	return {
		suggested_interest_topics:
			typeof parsed.suggested_interest_topics === "string"
				? parsed.suggested_interest_topics.trim().slice(0, 2000)
				: settings.interest_topics,
		suggested_avoid_topics:
			typeof parsed.suggested_avoid_topics === "string"
				? parsed.suggested_avoid_topics.trim().slice(0, 2000)
				: settings.avoid_topics,
		reasoning:
			typeof parsed.reasoning === "string" && parsed.reasoning.trim()
				? parsed.reasoning.trim()
				: "已结合近期阅读行为与显式反馈提炼偏好建议。",
		positive_count: positives.length,
		negative_count: negatives.length,
		implicit_positive_count: implicitPositiveCount,
		implicit_negative_count: implicitNegativeCount,
	};
}

export async function maybeRunWeeklyProfileDraft(
	env: Env,
): Promise<{ ran: boolean; skippedReason?: string }> {
	const settings = await getAppSettings(env);
	if (settings.ai_enabled !== "true") {
		return { ran: false, skippedReason: "ai_disabled" };
	}

	const now = Math.floor(Date.now() / 1000);
	const lastRunRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'profile_evolution_last_run_at'")
		.first<{ value: string }>()
		.catch(() => null);
	const lastRun = Number.parseInt(lastRunRow?.value ?? "0", 10) || 0;
	if (lastRun > 0 && now - lastRun < 7 * 86400) {
		return { ran: false, skippedReason: "cooldown" };
	}

	const cutoff30d = now - 30 * 86400;
	const cutoff24h = now - 86400;
	const countsRow = await env.DB.prepare(
		`SELECT
			SUM(CASE WHEN is_muted = 0 AND is_disliked = 0 AND (is_starred = 1 OR is_boosted = 1 OR read_dwell_sec >= 25 OR outbound_clicked = 1) THEN 1 ELSE 0 END) AS pos_cnt,
			SUM(CASE WHEN is_muted = 0 AND is_starred = 0 AND (
				is_disliked = 1
				OR (outbound_clicked = 0 AND opened_at IS NOT NULL AND opened_at >= ? AND read_dwell_sec > 0 AND read_dwell_sec < 6 AND COALESCE(word_count, 400) >= 150)
				OR (outbound_clicked = 0 AND opened_at IS NULL AND ai_score >= 4 AND first_impressed_at IS NOT NULL AND first_impressed_at <= ? AND first_impressed_at >= ? AND COALESCE(ai_content_type, '') NOT IN ('news', 'release', 'roundup') AND COALESCE(word_count, 400) >= 300)
			) THEN 1 ELSE 0 END) AS neg_cnt
		 FROM articles
		 WHERE published_at >= ? OR read_at >= ?`,
	)
		.bind(cutoff30d, cutoff24h, cutoff30d, cutoff30d, cutoff30d)
		.first<{ pos_cnt: number | null; neg_cnt: number | null }>();

	const posCnt = Number(countsRow?.pos_cnt ?? 0);
	const negCnt = Number(countsRow?.neg_cnt ?? 0);
	if (posCnt < 5 || negCnt < 5) {
		return { ran: false, skippedReason: "insufficient_signals" };
	}

	const suggestion = await evolveInterestProfile(env);
	const draftJson = JSON.stringify({ ...suggestion, generated_at: now });

	await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES ('profile_evolution_draft_json', ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		).bind(draftJson, now),
		env.DB.prepare(
			`INSERT INTO settings (key, value, updated_at) VALUES ('profile_evolution_last_run_at', ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		).bind(String(now), now),
	]);

	return { ran: true };
}
