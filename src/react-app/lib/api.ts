import type {
	AiContentType,
	AiMeta,
	AppSettings,
	ArticleDetail,
	ArticleReadSource,
	ArticleSortMode,
	ArticleSummarizeMode,
	ArticleSummary,
	ArticleTranslation,
	DailyAiUsage,
	DedupBackfillResult,
	DedupMode,
	DigestDetail,
	DigestGenerateOptions,
	DigestRecord,
	Feed,
	FeedHealthResponse,
	FeedTier,
	FilterRule,
	FilterRuleAction,
	FilterRuleField,
	FilterRuleMatchType,
	FilterRuleScope,
	Folder,
	FulltextMode,
	ProfileEvolutionSuggestion,
	SettingsUpdate,
	SourceRole,
	TranslationSegment,
} from "../../shared/types";

export interface FeedCounts {
	total: number;
	unread: number;
	starred: number;
	high_score_unread: number;
	newsletter_unread: number;
	latest_fetched_at?: number;
	health_action_count?: number;
	auto_archived_recent_count?: number;
}

export interface Capabilities {
	hasExternalAiKey: boolean;
	hasAiGateway: boolean;
	hasBrowserBinding: boolean;
	hasImageProxySecret: boolean;
	hasVectorizeBinding?: boolean;
}

export interface DedupStatsResponse {
	total_duplicates: number;
	total_clusters: number;
	pending_semantic: number;
}

export interface UnmergeArticleResponse {
	ok: boolean;
	result: {
		unmerged: boolean;
		articleId: string;
		formerCanonicalId: string | null;
		exclusionRecorded: boolean;
	};
}

export interface PromoteArticleResponse {
	ok: boolean;
	result: {
		promoted: boolean;
		clusterId: string | null;
		oldCanonicalId: string | null;
		newCanonicalId: string;
		copiedAiSummary: boolean;
		reason?: string;
	};
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
	const res = await fetch(url, {
		...init,
		headers: {
			"Content-Type": "application/json",
			...(init?.headers || {}),
		},
	});
	const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
	if (!res.ok) {
		throw new Error(data.error || `请求失败 (${res.status})`);
	}
	return data;
}

export const api = {
	getFolders: () => requestJson<{ folders: Folder[] }>("/api/folders"),
	createFolder: (name: string) =>
		requestJson<{ folder: Folder }>("/api/folders", {
			method: "POST",
			body: JSON.stringify({ name }),
		}),
	deleteFolder: (id: string) => requestJson<{ ok: boolean }>(`/api/folders/${id}`, { method: "DELETE" }),
	updateFolderPolicy: (
		id: string,
		payload: Partial<{
			tier: FeedTier;
			fulltext_mode: FulltextMode;
			ai_summary_enabled: boolean;
			auto_translate: boolean;
			fetch_interval_min: number;
			dedup_mode: DedupMode;
			source_role: SourceRole;
		}>,
	) =>
		requestJson<{ ok: boolean; updatedFeeds: number }>(`/api/folders/${id}/policy`, {
			method: "PATCH",
			body: JSON.stringify(payload),
		}),

	getFeeds: () => requestJson<{ feeds: Feed[]; counts: FeedCounts }>("/api/feeds"),
	getFeedHealth: (days = 30) => requestJson<FeedHealthResponse>(`/api/feeds/health?days=${days}`),
	createFeed: (payload: {
		feed_url: string;
		title?: string;
		folder_id?: string | null;
		tier?: FeedTier;
		fulltext_mode?: FulltextMode;
		ai_summary_enabled?: boolean;
		auto_translate?: boolean;
		fetch_interval_min?: number;
		dedup_mode?: DedupMode;
		source_role?: SourceRole;
	}) =>
		requestJson<{ feed: Feed; refresh: { status: string; insertedCount: number; error?: string } }>("/api/feeds", {
			method: "POST",
			body: JSON.stringify(payload),
		}),
	updateFeed: (
		id: string,
		payload: Partial<{
			title: string;
			folder_id: string | null;
			tier: FeedTier;
			fulltext_mode: FulltextMode;
			ai_summary_enabled: boolean;
			auto_translate: boolean;
			is_paused: boolean;
			fetch_interval_min: number;
			dedup_mode: DedupMode;
			source_role: SourceRole;
		}>,
	) =>
		requestJson<{ feed: Feed }>(`/api/feeds/${id}`, {
			method: "PATCH",
			body: JSON.stringify(payload),
		}),
	deleteFeed: (id: string) => requestJson<{ ok: boolean }>(`/api/feeds/${id}`, { method: "DELETE" }),
	refreshFeed: (
		id: string,
		options?: { force?: boolean; overwriteExisting?: boolean; skipFulltext?: boolean },
	) =>
		requestJson<{ result: { status: string; insertedCount: number; updatedCount?: number; error?: string } }>(
			`/api/feeds/${id}/refresh`,
			{
				method: "POST",
				body: JSON.stringify(options || {}),
			},
		),
	refreshAllFeeds: (options: boolean | { force?: boolean; feedIds?: string[]; limit?: number } = false) => {
		const payload = typeof options === "boolean" ? { force: options } : options;
		return requestJson<{ results: Array<{ feedId: string; status: string; insertedCount: number; error?: string }> }>(
			"/api/feeds/refresh-all",
			{
				method: "POST",
				body: JSON.stringify(payload),
			},
		);
	},

	importOpml: (xml: string) =>
		requestJson<{ imported: number; skipped: number; total: number }>("/api/opml/import", {
			method: "POST",
			body: JSON.stringify({ xml }),
		}),

	getArticles: (params: {
		view?: string;
		feedId?: string | null;
		folderId?: string | null;
		q?: string;
		unreadOnly?: boolean;
		includeDuplicates?: boolean;
		readSource?: "auto_decay";
		windowDays?: 3 | 7;
		sort?: ArticleSortMode;
		limit?: number;
		offset?: number;
	}) => {
		const sp = new URLSearchParams();
		if (params.view) sp.set("view", params.view);
		if (params.feedId) sp.set("feedId", params.feedId);
		if (params.folderId) sp.set("folderId", params.folderId);
		if (params.q) sp.set("q", params.q);
		if (params.unreadOnly) sp.set("unreadOnly", "true");
		if (params.includeDuplicates) sp.set("includeDuplicates", "true");
		if (params.readSource) sp.set("readSource", params.readSource);
		if (params.windowDays) sp.set("windowDays", String(params.windowDays));
		if (params.sort) sp.set("sort", params.sort);
		if (params.limit) sp.set("limit", String(params.limit));
		if (params.offset) sp.set("offset", String(params.offset));
		return requestJson<{
			articles: ArticleSummary[];
			has_more: boolean;
			synced_at: number;
			hidden_duplicate_count?: number;
		}>(`/api/articles?${sp.toString()}`);
	},

	getArticleUpdates: (params: {
		since: number;
		view?: string;
		feedId?: string | null;
		folderId?: string | null;
		q?: string;
		unreadOnly?: boolean;
		includeDuplicates?: boolean;
	}) => {
		const sp = new URLSearchParams();
		sp.set("since", String(params.since));
		if (params.view) sp.set("view", params.view);
		if (params.feedId) sp.set("feedId", params.feedId);
		if (params.folderId) sp.set("folderId", params.folderId);
		if (params.q) sp.set("q", params.q);
		if (params.unreadOnly) sp.set("unreadOnly", "true");
		if (params.includeDuplicates) sp.set("includeDuplicates", "true");
		return requestJson<{ count: number }>(`/api/articles/updates?${sp.toString()}`);
	},

	getArticle: (id: string) => requestJson<{ article: ArticleDetail }>(`/api/articles/${id}`),
	updateArticle: (
		id: string,
		payload: { is_read?: boolean; is_starred?: boolean; is_disliked?: boolean; read_source?: ArticleReadSource },
	) =>
		requestJson<{ ok: boolean }>(`/api/articles/${id}`, {
			method: "PATCH",
			body: JSON.stringify(payload),
		}),
	unmergeArticle: (id: string, opts?: { restoreUnread?: boolean; triggerPipeline?: boolean }) =>
		requestJson<UnmergeArticleResponse>(`/api/articles/${encodeURIComponent(id)}/unmerge`, {
			method: "POST",
			body: JSON.stringify(opts || {}),
		}),
	promoteArticle: (id: string) =>
		requestJson<PromoteArticleResponse>(`/api/articles/${encodeURIComponent(id)}/promote`, {
			method: "POST",
			body: JSON.stringify({}),
		}),
	runDedupBackfill: (opts?: { days?: number; dryRun?: boolean; cursor?: string; limit?: number }) =>
		requestJson<DedupBackfillResult>("/api/dedup/backfill", {
			method: "POST",
			body: JSON.stringify(opts || {}),
		}),
	getDedupStats: () => requestJson<DedupStatsResponse>("/api/dedup/stats"),
	markAllRead: (payload: {
		feedId?: string;
		folderId?: string;
		view?: string;
		articleIds?: string[];
		readSource?: "catchup" | "mark_all";
	}) =>
		requestJson<{ ok: boolean; updated?: number }>("/api/articles/mark-all-read", {
			method: "POST",
			body: JSON.stringify(payload),
		}),

	refreshArticle: (id: string) =>
		requestJson<{
			result: { updated: boolean; source: "rss" | "fulltext" | "browser" | "none"; status: string; message?: string };
		}>(`/api/articles/${id}/refresh`, { method: "POST" }),
	fetchFulltext: (id: string, preferBrowser = false) =>
		requestJson<{ result: { status: string; updated: boolean } }>(
			`/api/articles/${id}/fulltext${preferBrowser ? "?browser=true" : ""}`,
			{ method: "POST" },
		),
	summarizeArticle: (id: string, mode?: ArticleSummarizeMode) =>
		requestJson<{
			summary: {
				title_zh: string | null;
				tldr: string;
				points: string[];
				tags: string[];
				score: number;
				score_100?: number | null;
				content_type?: AiContentType | null;
				meta?: AiMeta | null;
			};
		}>(
			`/api/articles/${encodeURIComponent(id)}/summarize${mode && mode !== "standard" ? `?mode=${encodeURIComponent(mode)}` : ""}`,
			{
				method: "POST",
				...(mode ? { body: JSON.stringify({ mode }) } : {}),
			},
		),

	/**
	 * Streams bilingual translation paragraphs via SSE from `/api/articles/:id/translate`.
	 */
	async streamTranslateArticle(
		id: string,
		options: {
			force?: boolean;
			onSegment: (segment: TranslationSegment, index: number, total: number) => void;
		},
	): Promise<ArticleTranslation> {
		const res = await fetch(`/api/articles/${id}/translate${options.force ? "?force=true" : ""}`, {
			method: "POST",
			headers: { Accept: "text/event-stream" },
		});
		if (!res.ok || !res.body) {
			const errText = await res.text().catch(() => "");
			throw new Error(errText || `翻译失败 (${res.status})`);
		}

		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		let finalTranslation: ArticleTranslation | null = null;

		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });

			const events = buffer.split("\n\n");
			buffer = events.pop() || "";

			for (const block of events) {
				let eventName = "message";
				let dataStr = "";
				for (const line of block.split("\n")) {
					if (line.startsWith("event:")) eventName = line.slice(6).trim();
					else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
				}
				if (!dataStr) continue;
				const parsed = JSON.parse(dataStr);
				if (eventName === "segment") {
					options.onSegment(parsed.segment, parsed.index, parsed.total);
				} else if (eventName === "done") {
					finalTranslation = parsed as ArticleTranslation;
				} else if (eventName === "error") {
					throw new Error(parsed.error || "翻译过程中发生错误");
				}
			}
		}

		if (!finalTranslation) {
			throw new Error("翻译流提前结束");
		}
		return finalTranslation;
	},

	getDigests: () => requestJson<{ digests: DigestRecord[] }>("/api/digests"),
	getDigestDetail: async (date: string): Promise<DigestDetail> => {
		const data = await requestJson<DigestDetail | { digest: DigestDetail }>(
			`/api/digests/${encodeURIComponent(date)}`,
		);
		return "digest" in data ? data.digest : data;
	},
	generateDigest: (options?: DigestGenerateOptions | string) => {
		const payload: DigestGenerateOptions = typeof options === "string" ? { date: options } : options || {};
		return requestJson<{ digest: DigestDetail }>("/api/digests/generate", {
			method: "POST",
			body: JSON.stringify(payload),
		});
	},
	markDigestRead: (date: string) =>
		requestJson<{ updated: number }>(`/api/digests/${encodeURIComponent(date)}/mark-read`, {
			method: "POST",
		}),

	getSettings: () =>
		requestJson<{ settings: AppSettings; dailyAiUsage: DailyAiUsage; capabilities: Capabilities }>("/api/settings"),
	updateSettings: (payload: SettingsUpdate) =>
		requestJson<{ settings: AppSettings }>("/api/settings", {
			method: "PATCH",
			body: JSON.stringify(payload),
		}),

	getRules: () => requestJson<{ rules: FilterRule[] }>("/api/rules"),
	createRule: (payload: {
		name: string;
		action: FilterRuleAction;
		scope: FilterRuleScope;
		target_id?: string | null;
		field: FilterRuleField;
		match_type: FilterRuleMatchType;
		pattern: string;
		is_enabled?: boolean;
	}) =>
		requestJson<{ rule: FilterRule }>("/api/rules", {
			method: "POST",
			body: JSON.stringify(payload),
		}),
	updateRule: (
		id: string,
		payload: Partial<{
			name: string;
			action: FilterRuleAction;
			scope: FilterRuleScope;
			target_id: string | null;
			field: FilterRuleField;
			match_type: FilterRuleMatchType;
			pattern: string;
			is_enabled: boolean;
		}>,
	) =>
		requestJson<{ rule: FilterRule }>(`/api/rules/${id}`, {
			method: "PATCH",
			body: JSON.stringify(payload),
		}),
	deleteRule: (id: string) => requestJson<{ ok: boolean }>(`/api/rules/${id}`, { method: "DELETE" }),
	applyRules: (days = 7) =>
		requestJson<{ result: { scanned: number; muted: number; boosted: number } }>("/api/rules/apply", {
			method: "POST",
			body: JSON.stringify({ days }),
		}),

	evolveProfile: () =>
		requestJson<{ suggestion: ProfileEvolutionSuggestion }>("/api/profile/evolve", {
			method: "POST",
		}),
	dismissProfileDraft: () =>
		requestJson<{ ok: boolean }>("/api/profile/draft/dismiss", {
			method: "POST",
		}),
	runAutoDecay: () =>
		requestJson<{
			result: {
				enabled: boolean;
				archivedCount: number;
				seenArchivedCount?: number;
				ttlArchivedCount?: number;
				cutoffHours: number;
				maxScore: number;
			};
		}>("/api/maintenance/decay", { method: "POST" }),

	simulateNewsletter: (payload?: { from?: string; subject?: string; html?: string }) =>
		requestJson<{ result: { feedId: string; articleId: string; title: string; sender: string } }>(
			"/api/newsletter/simulate",
			{
				method: "POST",
				body: JSON.stringify(payload || {}),
			},
		),
};

export function formatRelativeTime(unixSec: number): string {
	const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
	if (diff < 60) return "刚刚";
	if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
	if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
	if (diff < 86400 * 7) return `${Math.floor(diff / 86400)} 天前`;
	const d = new Date(unixSec * 1000);
	return `${d.getMonth() + 1}/${d.getDate()}`;
}
