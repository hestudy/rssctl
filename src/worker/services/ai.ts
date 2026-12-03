import { parseHTML } from "linkedom";
import {
	type DomDocumentLike,
	hydrateTranslatedInline,
	indexTranslatableBlocks,
	needsBlockTranslation,
	normalizeArticleDocument,
	type TranslatableBlock,
} from "../../shared/article-dom";
import type {
	AppSettings,
	ArticleTranslation,
	DigestRecord,
	ProfileEvolutionSuggestion,
	TranslationSegment,
} from "../../shared/types";
import { countEffectiveWords, htmlToPlainText, needsTitleTranslation } from "./sanitizer";
import {
	DEFAULT_AI_MIN_WORDS,
	getAppSettings,
	getDailyAutoAiUsage,
	incrementDailyAutoAiUsage,
	parseNonNegativeInt,
} from "./settings";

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
}

async function runLlmCompletion(
	env: Env,
	settings: AppSettings,
	messages: ChatMessage[],
	options: { maxTokens?: number; temperature?: number; jsonMode?: boolean } = {},
): Promise<{ text: string; model: string }> {
	const maxTokens = options.maxTokens ?? 700;
	const temperature = options.temperature ?? 0.2;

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
			signal: AbortSignal.timeout(45_000),
		});

		if (!res.ok) {
			const errText = await res.text().catch(() => "");
			throw new Error(`External AI HTTP ${res.status}: ${errText.slice(0, 200)}`);
		}

		const data = (await res.json()) as {
			choices?: Array<{ message?: { content?: string } }>;
		};
		const content = data.choices?.[0]?.message?.content?.trim() || "";
		if (!content) throw new Error("Empty completion from external AI provider");
		return { text: content, model };
	}

	// Provider 2 (Default / Free Tier): Cloudflare Workers AI binding (optionally routed via AI Gateway)
	const model = settings.ai_model || env.DEFAULT_AI_MODEL || "@cf/zai-org/glm-4.7-flash";
	const aiOptions = env.AI_GATEWAY_ID ? { gateway: { id: env.AI_GATEWAY_ID } } : undefined;

	const payload: Record<string, unknown> = {
		messages,
		max_tokens: maxTokens,
		temperature,
	};

	// Disable reasoning chain-of-thought on thinking-capable flash models to keep latency & token cost minimal
	if (/glm-4\.7|glm-5/i.test(model)) {
		payload.chat_template_kwargs = { enable_thinking: false };
	} else if (/deepseek-v4|qwen3/i.test(model)) {
		payload.reasoning_effort = "none";
	}
	if (options.jsonMode) {
		payload.response_format = { type: "json_object" };
	}

	const rawResult = (await env.AI.run(model as keyof AiModels, payload, aiOptions)) as {
		response?: string;
		choices?: Array<{ message?: { content?: string } }>;
	};

	const text = (rawResult?.response || rawResult?.choices?.[0]?.message?.content || "").trim();
	if (!text) {
		throw new Error("Empty response from Workers AI");
	}
	return { text, model };
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
	const cleaned = raw
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```\s*$/i, "")
		.trim();
	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	if (start === -1 || end === -1 || end <= start) return null;
	try {
		return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
	} catch {
		return null;
	}
}

export function buildSummarySystemPrompt(
	targetLang: string,
	interestTopics = "",
	avoidTopics = "",
): string {
	const interest = interestTopics.trim();
	const avoid = avoidTopics.trim();

	let profileBlock = "";
	if (interest || avoid) {
		profileBlock = `\n\nPersonal Reader Profile (MUST heavily influence "score"):`;
		if (interest) {
			profileBlock += `\n- High-interest topics (boost to 4-5 if substantive): ${interest}`;
		}
		if (avoid) {
			profileBlock += `\n- Avoid / low-interest topics (cap score at 1-2 even if well-written): ${avoid}`;
		}
		profileBlock += `\n- Topics outside the reader's high-interest list should only receive 4-5 if they are truly landmark or universally insightful; otherwise score 2-3.`;
	}

	return `You are a concise, high-signal tech & news reading assistant.
Analyze the article and return ONLY a valid JSON object (no markdown fences, no extra prose) with this exact schema:
{
  "title_zh": "Translate title into ${targetLang} if original is not already in ${targetLang}, otherwise null",
  "tldr": "1-2 sentence sharp summary in ${targetLang}",
  "points": ["key takeaway 1 in ${targetLang}", "key takeaway 2", "key takeaway 3"],
  "tags": ["1 to 3 concise tags"],
  "score": 4
}
Scoring rubric (integer 1-5):
5 = Must-read deep insight, original research, or major release strongly matching the reader's interests
4 = High-value practical engineering, thoughtful analysis, or strong interest match
3 = Standard news or useful update
2 = Brief link post, routine announcement, off-topic piece, or thin commentary
1 = Promotional, clickbait, avoided topic, or subscription confirmation${profileBlock}`;
}

export async function summarizeArticleContent(
	env: Env,
	article: { id: string; title: string; contentHtml: string; url?: string | null },
): Promise<ArticleSummaryOutput> {
	const settings = await getAppSettings(env);
	const plain = htmlToPlainText(article.contentHtml).slice(0, 8000);
	const targetLang = settings.target_language || "zh-CN";

	const systemPrompt = buildSummarySystemPrompt(targetLang, settings.interest_topics, settings.avoid_topics);

	const userPrompt = `Title: ${article.title}\nURL: ${article.url || "N/A"}\n\nContent:\n${plain || article.title}`;

	const { text } = await runLlmCompletion(
		env,
		settings,
		[
			{ role: "system", content: systemPrompt },
			{ role: "user", content: userPrompt },
		],
		{ maxTokens: 700, temperature: 0.2, jsonMode: true },
	);

	const parsed = extractJsonObject(text);
	if (!parsed) {
		throw new Error("Model returned malformed JSON summary");
	}

	const rawScore = Number(parsed.score);
	const score = Number.isFinite(rawScore) ? Math.min(5, Math.max(1, Math.round(rawScore))) : 3;
	const points = Array.isArray(parsed.points)
		? parsed.points.map((p) => String(p).trim()).filter(Boolean).slice(0, 5)
		: [];
	const tags = Array.isArray(parsed.tags)
		? parsed.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 4)
		: [];
	const titleZh =
		typeof parsed.title_zh === "string" && parsed.title_zh.trim() && parsed.title_zh.trim() !== article.title.trim()
			? parsed.title_zh.trim()
			: null;

	return {
		title_zh: titleZh,
		tldr: typeof parsed.tldr === "string" && parsed.tldr.trim() ? parsed.tldr.trim() : text.slice(0, 300),
		points,
		tags,
		score,
	};
}

export async function enrichArticleWithAi(env: Env, articleId: string): Promise<ArticleSummaryOutput> {
	const article = await env.DB.prepare(
		"SELECT id, title, url, content_r2_key, excerpt FROM articles WHERE id = ?",
	)
		.bind(articleId)
		.first<{
			id: string;
			title: string;
			url: string | null;
			content_r2_key: string | null;
			excerpt: string;
		}>();

	if (!article) throw new Error(`Article ${articleId} not found`);

	await env.DB.prepare("UPDATE articles SET ai_status = 'processing', ai_error = NULL WHERE id = ?")
		.bind(articleId)
		.run();

	try {
		const obj = article.content_r2_key ? await env.BUCKET.get(article.content_r2_key) : null;
		const contentHtml = obj ? await obj.text() : `<p>${article.excerpt}</p>`;

		const result = await summarizeArticleContent(env, {
			id: article.id,
			title: article.title,
			url: article.url,
			contentHtml,
		});

		await env.DB.prepare(
			`UPDATE articles SET
				title_zh = ?,
				ai_tldr = ?,
				ai_points_json = ?,
				ai_tags_json = ?,
				ai_score = ?,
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
				articleId,
			)
			.run();

		return result;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		await env.DB.prepare("UPDATE articles SET ai_status = 'failed', ai_error = ? WHERE id = ?")
			.bind(msg.slice(0, 400), articleId)
			.run();
		throw err;
	}
}

export type AutoAiEnrichResult =
	| { skipped: false; summary: ArticleSummaryOutput; wordCount: number }
	| { skipped: true; reason: "disabled" | "daily_limit" | "too_short"; wordCount?: number };

export async function enrichArticleIfEligible(
	env: Env,
	articleId: string,
	options: { force?: boolean } = {},
): Promise<AutoAiEnrichResult> {
	if (options.force) {
		const summary = await enrichArticleWithAi(env, articleId);
		return { skipped: false, summary, wordCount: 0 };
	}

	const settings = await getAppSettings(env);
	if (settings.ai_enabled !== "true") {
		await env.DB.prepare("UPDATE articles SET ai_status = 'skipped', ai_error = NULL WHERE id = ?")
			.bind(articleId)
			.run();
		return { skipped: true, reason: "disabled" };
	}

	const usage = await getDailyAutoAiUsage(env, settings);
	if (usage.limit > 0 && usage.used >= usage.limit) {
		await env.DB.prepare("UPDATE articles SET ai_status = 'skipped', ai_error = NULL WHERE id = ?")
			.bind(articleId)
			.run();
		return { skipped: true, reason: "daily_limit" };
	}

	const article = await env.DB.prepare("SELECT id, content_r2_key, excerpt FROM articles WHERE id = ?")
		.bind(articleId)
		.first<{ id: string; content_r2_key: string | null; excerpt: string }>();
	if (!article) throw new Error(`Article ${articleId} not found`);

	const obj = article.content_r2_key ? await env.BUCKET.get(article.content_r2_key) : null;
	const contentHtml = obj ? await obj.text() : `<p>${article.excerpt}</p>`;
	const wordCount = countEffectiveWords(contentHtml);
	const minWords = parseNonNegativeInt(settings.ai_min_words, DEFAULT_AI_MIN_WORDS, 20_000);

	if (minWords > 0 && wordCount < minWords) {
		await env.DB.prepare("UPDATE articles SET ai_status = 'skipped', ai_error = NULL WHERE id = ?")
			.bind(articleId)
			.run();
		return { skipped: true, reason: "too_short", wordCount };
	}

	const summary = await enrichArticleWithAi(env, articleId);
	await incrementDailyAutoAiUsage(env, 1).catch(() => {});
	return { skipped: false, summary, wordCount };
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
): Promise<{ translatedCount: number; skippedReason?: string }> {
	const settings = await getAppSettings(env);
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
		   AND is_muted = 0
		   AND is_disliked = 0
		   AND (title_zh IS NULL OR title_zh = '')
		   AND fetched_at >= ?
		 ORDER BY published_at DESC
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
		"SELECT id, feed_id, title, content_r2_key, translation_r2_key, excerpt FROM articles WHERE id = ?",
	)
		.bind(articleId)
		.first<{
			id: string;
			feed_id: string;
			title: string;
			content_r2_key: string | null;
			translation_r2_key: string | null;
			excerpt: string;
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

	const contentObj = article.content_r2_key ? await env.BUCKET.get(article.content_r2_key) : null;
	const html = contentObj ? await contentObj.text() : `<p>${article.excerpt}</p>`;

	const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
	const doc = document as unknown as DomDocumentLike;
	normalizeArticleDocument(doc, { articleTitle: article.title });
	const allBlocks = indexTranslatableBlocks(doc);
	const translatable = allBlocks
		.filter((block) => needsBlockTranslation(block.plainText, targetLanguage))
		.slice(0, 160);

	if (translatable.length === 0) {
		const emptyTranslation: ArticleTranslation = {
			version: 2,
			target_language: targetLanguage,
			model: settings.ai_model,
			translated_at: Math.floor(Date.now() / 1000),
			blocks: {},
			segments: [],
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
Translate each block labeled [bN] into natural, accurate ${targetLanguage}.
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

		if (Object.keys(mapLookup).length === 0 && arrayFallback.length === 0) {
			arrayFallback = text
				.split(/\n{2,}/)
				.map((s) => s.replace(/^\[?b\d+\]?\s*[:：]?\s*/i, "").trim())
				.filter(Boolean);
		}

		for (let i = 0; i < batch.length; i++) {
			const block = batch[i];
			const rawTranslated = mapLookup[block.id] || arrayFallback[i] || "";
			const hydrated = rawTranslated
				? hydrateTranslatedInline(rawTranslated, block.inlineMap)
				: hydrateTranslatedInline(block.hasInlineMarkup ? block.taggedText : block.plainText, block.inlineMap);

			blocksMap[block.id] = hydrated;
			const segment: TranslationSegment = {
				id: block.id,
				tag: block.tag,
				original: block.plainText,
				translated: hydrated,
			};
			segments.push(segment);
			completed++;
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

export async function generateDailyDigest(env: Env, dateStr?: string): Promise<DigestRecord> {
	const settings = await getAppSettings(env);
	const now = Math.floor(Date.now() / 1000);
	const digestDate = dateStr || new Date(now * 1000).toISOString().slice(0, 10);
	const since = now - 24 * 60 * 60;
	const minScore = Math.max(1, Math.min(5, Number(settings.digest_min_score) || 4));

	let { results: articles } = await env.DB.prepare(
		`SELECT a.id, a.title, a.title_zh, a.url, a.ai_tldr, a.ai_score, a.excerpt, f.title AS feed_title
		 FROM articles a
		 JOIN feeds f ON f.id = a.feed_id
		 WHERE a.fetched_at >= ?
		   AND a.is_muted = 0
		   AND a.is_disliked = 0
		   AND (a.is_boosted = 1 OR COALESCE(a.ai_score, 3) >= ?)
		 ORDER BY a.is_boosted DESC, COALESCE(a.ai_score, 3) DESC, a.published_at DESC
		 LIMIT 25`,
	)
		.bind(since, minScore)
		.all<{
			id: string;
			title: string;
			title_zh: string | null;
			url: string | null;
			ai_tldr: string | null;
			ai_score: number | null;
			excerpt: string;
			feed_title: string;
		}>();

	// If no high-score articles yet, fall back to latest 15 articles so digest is still useful
	if (articles.length === 0) {
		const fallback = await env.DB.prepare(
			`SELECT a.id, a.title, a.title_zh, a.url, a.ai_tldr, a.ai_score, a.excerpt, f.title AS feed_title
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.is_muted = 0 AND a.is_disliked = 0
			 ORDER BY a.published_at DESC
			 LIMIT 15`,
		).all<{
			id: string;
			title: string;
			title_zh: string | null;
			url: string | null;
			ai_tldr: string | null;
			ai_score: number | null;
			excerpt: string;
			feed_title: string;
		}>();
		articles = fallback.results;
	}

	const articleIds = articles.map((a) => a.id);
	const title = `${digestDate} 每日信息简报`;

	if (articles.length === 0) {
		const emptyMd = `# ${title}\n\n过去 24 小时暂无新增订阅内容。`;
		const id = crypto.randomUUID();
		await env.DB.prepare(
			`INSERT INTO digests (id, digest_date, title, content_md, article_ids_json, article_count, created_at)
			 VALUES (?, ?, ?, ?, '[]', 0, ?)
			 ON CONFLICT(digest_date) DO UPDATE SET content_md = excluded.content_md, created_at = excluded.created_at`,
		)
			.bind(id, digestDate, title, emptyMd, now)
			.run();
		return {
			id,
			digest_date: digestDate,
			title,
			content_md: emptyMd,
			article_ids: [],
			article_count: 0,
			created_at: now,
		};
	}

	const inputList = articles
		.map(
			(a, idx) =>
				`${idx + 1}. [${a.feed_title}] ${a.title_zh || a.title}${a.ai_score ? ` (评分 ${a.ai_score}/5)` : ""}\n   摘要: ${a.ai_tldr || a.excerpt}\n   链接: ${a.url || "N/A"}`,
		)
		.join("\n\n");

	let contentMd: string;
	try {
		const { text } = await runLlmCompletion(
			env,
			settings,
			[
				{
					role: "system",
					content: `你是一位资深科技与行业晨报编辑。请根据下面过去 24 小时的精选文章，用 ${settings.target_language || "zh-CN"} 撰写一份结构清晰的 Markdown 每日简报：
- 开头用 2~3 句话概括今天最值得关注的趋势
- 按主题分组（如「AI 与模型」「工程与架构」「行业动态」「精选深度」等）
- 每条精选包含可点击的 Markdown 标题链接、来源和一句话核心价值
- 风格精炼、信息密度高，避免空话。`,
				},
				{ role: "user", content: inputList },
			],
			{ maxTokens: 1400, temperature: 0.3 },
		);
		contentMd = text;
	} catch {
		// Graceful non-AI fallback when running offline without Workers AI
		contentMd = `# ${title}\n\n> AI 简报生成暂不可用，以下为精选文章汇总：\n\n` +
			articles
				.map(
					(a) =>
						`- **${a.url ? `[${a.title_zh || a.title}](${a.url})` : a.title_zh || a.title}**（${a.feed_title}）\n  ${a.ai_tldr || a.excerpt}`,
				)
				.join("\n\n");
	}

	const id = crypto.randomUUID();
	await env.DB.prepare(
		`INSERT INTO digests (id, digest_date, title, content_md, article_ids_json, article_count, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(digest_date) DO UPDATE SET
			title = excluded.title,
			content_md = excluded.content_md,
			article_ids_json = excluded.article_ids_json,
			article_count = excluded.article_count,
			created_at = excluded.created_at`,
	)
		.bind(id, digestDate, title, contentMd, JSON.stringify(articleIds), articleIds.length, now)
		.run();

	return {
		id,
		digest_date: digestDate,
		title,
		content_md: contentMd,
		article_ids: articleIds,
		article_count: articleIds.length,
		created_at: now,
	};
}

/**
 * Analyzes recent starred/opened high-score articles (positive) and disliked articles (negative)
 * to propose an updated personal interest profile for user review & one-click adoption.
 */
export async function evolveInterestProfile(env: Env): Promise<ProfileEvolutionSuggestion> {
	const settings = await getAppSettings(env);
	const targetLang = settings.target_language || "zh-CN";

	const [starredRes, dislikedRes] = await Promise.all([
		env.DB.prepare(
			`SELECT a.title, a.title_zh, a.ai_tags_json, f.title AS feed_title
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.is_starred = 1
			 ORDER BY a.published_at DESC
			 LIMIT 25`,
		).all<{ title: string; title_zh: string | null; ai_tags_json: string | null; feed_title: string }>(),
		env.DB.prepare(
			`SELECT a.title, a.title_zh, a.ai_tags_json, f.title AS feed_title
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.is_disliked = 1
			 ORDER BY COALESCE(a.read_at, a.published_at) DESC
			 LIMIT 25`,
		).all<{ title: string; title_zh: string | null; ai_tags_json: string | null; feed_title: string }>(),
	]);

	let positives = starredRes.results;
	// Supplement with genuinely opened high-score articles if user hasn't starred many yet
	if (positives.length < 5) {
		const extra = await env.DB.prepare(
			`SELECT a.title, a.title_zh, a.ai_tags_json, f.title AS feed_title
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.is_starred = 0 AND a.is_disliked = 0 AND a.opened_at IS NOT NULL AND COALESCE(a.ai_score, 0) >= 4
			 ORDER BY a.opened_at DESC
			 LIMIT ?`,
		)
			.bind(15 - positives.length)
			.all<{ title: string; title_zh: string | null; ai_tags_json: string | null; feed_title: string }>();
		positives = [...positives, ...extra.results];
	}

	const negatives = dislikedRes.results;
	if (positives.length === 0 && negatives.length === 0) {
		throw new Error("暂时没有足够的反馈样本（请先对喜欢的文章点 ⭐ 或对不感兴趣的文章点 👎）");
	}

	const formatSample = (rows: typeof positives) =>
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
				return `${i + 1}. [${r.feed_title}] ${r.title_zh || r.title}${tags}`;
			})
			.join("\n");

	const systemPrompt = `You are a personal RSS reading curator.
Based on the reader's existing profile and their recent positive (starred / engaged) and negative (disliked) articles, synthesize a clean, concise updated reading profile in ${targetLang}.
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
				: "已结合近期星标与不感兴趣反馈提炼偏好建议。",
		positive_count: positives.length,
		negative_count: negatives.length,
	};
}
