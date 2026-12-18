import type {
	AppSettings,
	DedupBackfillResult,
	DedupMatchReason,
	DedupMode,
	DedupSensitivity,
	DedupState,
	FeedTier,
	FeedType,
	FulltextStatus,
	SourceRole,
} from "../../shared/types";
import { extractJsonObject, parseAiMeta, runLlmCompletion } from "./ai";
import { isSafeHttpUrl } from "./crypto";
import { countEffectiveWords, decodeHtmlEntities, htmlToPlainText } from "./sanitizer";
import { DEFAULT_DEDUP_WINDOW_HOURS, getAppSettings, normalizeDedupSensitivity, parseBoundedInt } from "./settings";

// ============================================================================
// Constants & Limits (calibrated for Cloudflare D1 & Workers Free/Paid plans)
// ============================================================================

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const DEDUP_HYSTERESIS_THRESHOLD = 15;
const MAX_D1_IN_PARAMS = 80;
const MAX_D1_BATCH_STATEMENTS = 90;
const L2_RECENT_WINDOW_LIMIT = 400;

const TRACKING_QUERY_PARAMS = new Set<string>([
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"utm_id",
	"utm_reader",
	"utm_name",
	"fbclid",
	"gclid",
	"dclid",
	"msclkid",
	"yclid",
	"mc_cid",
	"mc_eid",
	"spm",
	"spm_id_from",
	"vd_source",
	"from",
	"isappinstalled",
	"share_source",
	"share_medium",
	"share_id",
	"share_token",
	"ref",
	"ref_src",
	"ref_url",
	"source",
	"si",
	"igshid",
	"feature",
	"rss",
	"via",
	"nsukey",
	"chksm",
	"scene",
	"amp",
	"outputtype",
	"_hsenc",
	"_hsmi",
	"mkt_tok",
	"guccounter",
	"guce_referrer",
	"guce_referrer_sig",
	"ved",
	"usg",
	"ocid",
	"ncid",
	"cmpid",
	"taid",
	"s_cid",
	"wt.mc_id",
	"mpshare",
	"srcid",
	"sharer_sharetime",
	"sharer_shareid",
]);

const PRESERVE_MOBILE_HOSTS = new Set<string>(["m.weibo.cn", "m.okjike.com"]);

const KNOWN_BRIDGE_OR_PROXY_HOSTS = [
	"plink.anyfeeder.com",
	"rsshub.app",
	"rsshub.",
	"feeds.feedburner.com",
	"feeds2.feedburner.com",
	"feedproxy.google.com",
	"news.ycombinator.com",
	"v2ex.com",
	"lobste.rs",
	"reddit.com",
	"chouti.com",
	"solidot.org",
	"tophub.today",
];

const KNOWN_REDIRECTOR_HOSTS = [
	"feedproxy.google.com",
	"feeds.feedburner.com",
	"feeds2.feedburner.com",
	"plink.anyfeeder.com",
	"rsshub.app",
	"t.co",
	"bit.ly",
	"tinyurl.com",
	"ow.ly",
	"goo.gl",
	"news.google.com",
	"substack.com",
	"beehiiv.com",
	"list-manage.com",
	"mailchi.mp",
	"go.redirectingat.com",
	"r.jina.ai",
	"lnkd.in",
	"buff.ly",
	"dlvr.it",
	"ift.tt",
];

const UNSAFE_REDIRECT_PATH_RE =
	/(?:^|\/)(?:login|log-in|signin|sign-in|signup|sign-up|register|subscribe|subscription|paywall|checkout|404|not-found|error|captcha|challenge|verify|account|auth)(?:\/|$)/i;

const BOILERPLATE_TITLES = new Set<string>([
	"untitled",
	"无标题",
	"早报",
	"晚报",
	"日报",
	"周报",
	"月报",
	"dailydigest",
	"weeklydigest",
	"newsletter",
	"news",
	"update",
]);

const ROUNDUP_TITLE_RE =
	/(?:周刊|月刊|日报|早报|晚报|精选汇总|一周热点|每周精选|weekly\s*(?:digest|roundup|issue|newsletter|#\d+)|daily\s*(?:digest|brief|roundup)|digest\s*#?\d+|roundup)/i;

const LATIN_STOPWORDS = new Set<string>([
	"the",
	"and",
	"for",
	"with",
	"from",
	"that",
	"this",
	"into",
	"your",
	"our",
	"are",
	"was",
	"were",
	"have",
	"has",
	"had",
	"not",
	"but",
	"you",
	"all",
	"can",
	"how",
	"why",
	"what",
	"when",
	"where",
	"who",
	"new",
	"now",
	"about",
	"over",
	"more",
	"after",
	"before",
	"using",
	"via",
	"will",
	"just",
	"its",
	"out",
	"also",
	"their",
	"they",
	"them",
	"than",
]);

const NEWSLETTER_BOILERPLATE_LINE_RE =
	/(?:unsubscribe(?:\s+from|\s+here|\s+now|\s+at\s+any\s+time|\b)|manage\s+(?:your\s+)?(?:subscription|preferences|email)|update\s+(?:your\s+)?(?:preferences|subscription)|view\s+(?:this\s+(?:post|email)\s+)?(?:on\s+the\s+web|in\s+(?:your\s+)?browser)|you(?:'re|\s+are|\s+have)?\s+receiv(?:ed|ing)\s+this\s+email|no\s+longer\s+wish\s+to\s+receive|sent\s+via\s+(?:substack|beehiiv|convertkit|mailchimp)|(?:点击|点此)?(?:退订|取消订阅)|不想再收到(?:此|该)?邮件)/i;

const MULTI_PART_TLDS = new Set<string>([
	"co.uk",
	"org.uk",
	"ac.uk",
	"com.cn",
	"net.cn",
	"org.cn",
	"gov.cn",
	"edu.cn",
	"com.hk",
	"com.tw",
	"co.jp",
	"ne.jp",
	"or.jp",
	"com.au",
	"com.sg",
	"co.kr",
]);

// ============================================================================
// Exported Types
// ============================================================================

export type LanguageHint = "zh" | "en" | "other";

export interface ArticleFingerprint {
	canonicalUrl: string | null;
	canonicalUrlHash: string | null;
	normTitle: string;
	normTitleHash: string | null;
	contentHash: string | null;
	simhashHi: number | null;
	simhashLo: number | null;
	effectiveWords: number;
	plainLength: number;
	commentsUrl: string | null;
	isRoundup: boolean;
	langHint: LanguageHint;
}

export interface DedupFeedMeta {
	id: string;
	type: FeedType;
	tier: FeedTier;
	feed_url: string;
	site_url: string | null;
	dedup_mode?: DedupMode | null;
	source_role?: SourceRole | null;
	title?: string;
}

export interface DedupIncomingItem {
	id: string;
	feedId: string;
	guid: string;
	url: string | null;
	commentsUrl?: string | null;
	title: string;
	titleZh?: string | null;
	author?: string | null;
	publishedAt: number;
	fetchedAt: number;
	contentHtml: string;
	plainText?: string;
	fulltextStatus: FulltextStatus;
	isStarred?: number;
	isRead?: number;
	isBoosted?: number;
	contentR2Key?: string | null;
}

export interface DedupMatchDecision {
	matchedArticleId: string;
	matchedSource: "db" | "batch";
	clusterId: string;
	reason: DedupMatchReason;
	score: number;
	promoteNewcomer: boolean;
	skipR2Put: boolean;
}

export interface BatchDedupResult {
	fingerprints: Map<string, ArticleFingerprint>;
	qualityScores: Map<string, number>;
	/** Keyed by incoming item.id; present ONLY for items that matched an existing or intra-batch canonical */
	decisions: Map<string, DedupMatchDecision>;
	/** Existing DB canonicals that should be promoted after the newcomer row is inserted */
	pendingPromotions: Array<{ newcomerId: string; oldCanonicalId: string; clusterId: string; reason: DedupMatchReason; score: number }>;
	/** Incoming item IDs that survived dedup as standalone/canonical articles */
	canonicalIds: string[];
	/** Incoming item IDs folded as duplicates */
	duplicateIds: string[];
}

export interface CanonicalScoreInput {
	sourceRole?: SourceRole | null;
	feedType?: FeedType | null;
	feedTier?: FeedTier | null;
	feedUrl?: string | null;
	feedSiteUrl?: string | null;
	articleUrl?: string | null;
	fulltextStatus?: FulltextStatus | null;
	effectiveWords: number;
	author?: string | null;
	langHint?: LanguageHint;
	targetLanguage?: string;
	isEarlierBy1h?: boolean;
}

export interface LinkAsDuplicateParams {
	duplicateId: string;
	canonicalId: string;
	reason: DedupMatchReason;
	score: number;
	clusterId?: string | null;
	keepDuplicateReadState?: boolean;
}

export interface PromoteCanonicalOptions {
	force?: boolean;
	reason?: DedupMatchReason;
	score?: number;
	/** Optional existing canonical ID to replace when promoting a newly-inserted/standalone article */
	replaceCanonicalId?: string | null;
}

export interface PromoteCanonicalResult {
	promoted: boolean;
	clusterId: string | null;
	oldCanonicalId: string | null;
	newCanonicalId: string;
	copiedAiSummary: boolean;
	reason?: string;
}

export interface UnmergeArticleOptions {
	markUnread?: boolean;
}

export interface UnmergeArticleResult {
	unmerged: boolean;
	articleId: string;
	formerCanonicalId: string | null;
	exclusionRecorded: boolean;
}

export interface FeedDeleteRepairResult {
	affectedClusters: number;
	promotedCount: number;
	preservedR2Keys: Set<string>;
}

export interface SweepDuplicateCanonicalsResult {
	groupsFound: number;
	foldedCount: number;
}

export interface RecheckAfterFulltextResult {
	matched: boolean;
	action: "none" | "folded_self" | "promoted_self";
	canonicalArticleId: string | null;
	clusterId: string | null;
	reason: DedupMatchReason | null;
	score: number | null;
}

export interface SemanticDedupBatchOptions {
	candidateIds?: string[];
	maxCandidates?: number;
	maxVectorizeQueries?: number;
	settings?: AppSettings;
}

export interface SemanticDedupBatchResult {
	skippedReason?: string;
	embeddedCount: number;
	queriedCount: number;
	mergedCount: number;
	promotedCount: number;
	llmTieBreakerCalls: number;
	upsertedCount: number;
}

export interface PruneDedupVectorsResult {
	deletedCount: number;
	skippedReason?: string;
}

export interface DedupBackfillOptions {
	days?: number;
	dryRun?: boolean;
	cursor?: string | null;
	limit?: number;
	settings?: AppSettings;
}

export interface LlmTieBreakerVerdict {
	verdict: "same_article" | "same_event" | "distinct";
	confidence: number;
	reason: string;
}

// ============================================================================
// Internal D1 Batch & Chunk Helpers
// ============================================================================

function chunkArray<T>(items: T[], size: number): T[][] {
	const chunks: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		chunks.push(items.slice(i, i + size));
	}
	return chunks;
}

async function executeBatchChunked(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
	if (statements.length === 0) return;
	for (const chunk of chunkArray(statements, MAX_D1_BATCH_STATEMENTS)) {
		await db.batch(chunk);
	}
}

function orderedPair(idA: string, idB: string): [string, string] {
	return idA <= idB ? [idA, idB] : [idB, idA];
}

function orderedFeedPairKey(feedA: string, feedB: string): string {
	return feedA <= feedB ? `${feedA}:${feedB}` : `${feedB}:${feedA}`;
}

export function extractRegistrableDomain(rawUrl: string | null | undefined): string | null {
	if (!rawUrl) return null;
	try {
		const host = new URL(rawUrl).hostname.toLowerCase().replace(/\.$/, "");
		if (!host || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) return host || null;
		const parts = host.split(".").filter(Boolean);
		if (parts.length <= 2) return parts.join(".");
		const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
		if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
			return `${parts[parts.length - 3]}.${lastTwo}`;
		}
		return lastTwo;
	} catch {
		return null;
	}
}

// ============================================================================
// Layer 1: Deterministic URL, Title & Content Normalization
// ============================================================================

export function isAggregatorDiscussionUrl(rawUrl: string | null | undefined): boolean {
	if (!rawUrl) return false;
	try {
		const u = new URL(rawUrl.trim());
		const host = u.hostname.toLowerCase().replace(/^www\./, "");
		const path = u.pathname.toLowerCase();
		if (host === "news.ycombinator.com" && path === "/item" && u.searchParams.has("id")) return true;
		if (host === "v2ex.com" && /^\/t\/\d+/.test(path)) return true;
		if (host === "lobste.rs" && /^\/s\/[a-z0-9]+/.test(path)) return true;
		if ((host === "reddit.com" || host === "old.reddit.com") && /^\/r\/[^/]+\/comments\//.test(path)) return true;
		if (host === "solidot.org" && /^\/story/.test(path)) return true;
		if (host === "chouti.com" && /^\/link\//.test(path)) return true;
		return false;
	} catch {
		return false;
	}
}

export function extractCommentsUrl(item: {
	url?: string | null;
	commentsUrl?: string | null;
	contentHtml?: string | null;
}): string | null {
	if (item.commentsUrl && isSafeHttpUrl(item.commentsUrl.trim())) {
		return item.commentsUrl.trim();
	}
	if (item.url && isAggregatorDiscussionUrl(item.url) && isSafeHttpUrl(item.url.trim())) {
		return item.url.trim();
	}
	if (item.contentHtml) {
		const match = item.contentHtml.match(
			/href=["'](https?:\/\/(?:news\.ycombinator\.com\/item\?id=\d+|(?:www\.)?v2ex\.com\/t\/\d+|lobste\.rs\/s\/[a-z0-9]+|(?:www\.|old\.)?reddit\.com\/r\/[^"'/\s]+\/comments\/[^"'\s]+))["']/i,
		);
		if (match?.[1] && isSafeHttpUrl(match[1])) {
			return match[1];
		}
	}
	return null;
}

export function canonicalizeUrl(rawUrl: string | null | undefined): string | null {
	if (!rawUrl) return null;
	const trimmed = decodeHtmlEntities(rawUrl).trim();
	if (!trimmed) return null;

	let u: URL;
	try {
		u = new URL(trimmed);
	} catch {
		return null;
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") return null;

	// Normalize scheme & host
	u.protocol = "https:";
	let host = u.hostname.toLowerCase().replace(/\.$/, "");
	if (host.startsWith("www.")) {
		host = host.slice(4);
	} else if (!PRESERVE_MOBILE_HOSTS.has(host)) {
		const mobileMatch = host.match(/^(?:m|mobile|wap|amp)\.(.+\..+)$/);
		if (mobileMatch?.[1]) {
			host = mobileMatch[1];
		}
	}
	const port = u.port && u.port !== "80" && u.port !== "443" ? `:${u.port}` : "";

	// Platform-specific canonicalizers
	// 1. WeChat MP articles
	if (host === "mp.weixin.qq.com" && (u.pathname === "/s" || u.pathname.startsWith("/s/"))) {
		const biz = u.searchParams.get("__biz");
		const mid = u.searchParams.get("mid");
		const idx = u.searchParams.get("idx");
		if (biz && mid && idx) {
			return `https://mp.weixin.qq.com/s?__biz=${encodeURIComponent(biz)}&idx=${encodeURIComponent(idx)}&mid=${encodeURIComponent(mid)}`;
		}
		const slugMatch = u.pathname.match(/^\/s\/([A-Za-z0-9_-]+)/);
		if (slugMatch?.[1]) {
			return `https://mp.weixin.qq.com/s/${slugMatch[1]}`;
		}
	}

	// 2. arXiv papers
	if (host === "arxiv.org" || host === "export.arxiv.org") {
		const arxivMatch = u.pathname.match(
			/^\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?(?:\.pdf)?$/i,
		);
		if (arxivMatch?.[1]) {
			return `https://arxiv.org/abs/${arxivMatch[1].toLowerCase()}`;
		}
	}

	// 3. Zhihu columns & answers
	if (host === "zhuanlan.zhihu.com") {
		const pMatch = u.pathname.match(/^\/p\/(\d+)/);
		if (pMatch?.[1]) return `https://zhuanlan.zhihu.com/p/${pMatch[1]}`;
	}
	if (host === "zhihu.com") {
		const ansMatch = u.pathname.match(/^\/question\/(\d+)\/answer\/(\d+)/);
		if (ansMatch?.[1] && ansMatch?.[2]) {
			return `https://zhihu.com/question/${ansMatch[1]}/answer/${ansMatch[2]}`;
		}
	}

	// 4. Bilibili videos
	if (host === "bilibili.com") {
		const bvMatch = u.pathname.match(/^\/video\/(BV[0-9A-Za-z]+)/i);
		if (bvMatch?.[1]) {
			const page = u.searchParams.get("p");
			const suffix = page && page !== "1" ? `?p=${encodeURIComponent(page)}` : "";
			return `https://bilibili.com/video/${bvMatch[1]}${suffix}`;
		}
	}

	// 5. YouTube videos
	if (host === "youtube.com" || host === "youtu.be") {
		let vid: string | null = null;
		if (host === "youtu.be") {
			vid = u.pathname.replace(/^\/+/, "").split("/")[0] || null;
		} else if (u.pathname === "/watch") {
			vid = u.searchParams.get("v");
		} else {
			const ytMatch = u.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,})/);
			vid = ytMatch?.[1] || null;
		}
		if (vid) {
			return `https://youtube.com/watch?v=${encodeURIComponent(vid)}`;
		}
	}

	// Generic path cleanup
	let path = u.pathname.replace(/\/{2,}/g, "/");
	if (path.length > 5 && /\/amp\/?$/i.test(path)) {
		path = path.replace(/\/amp\/?$/i, "");
	}
	path = path.replace(/\/+$/, "") || "/";

	// Strip tracking query parameters & sort remaining deterministically
	const keptParams: Array<[string, string]> = [];
	for (const [key, val] of u.searchParams.entries()) {
		const lowerKey = key.toLowerCase();
		if (lowerKey.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lowerKey)) continue;
		keptParams.push([key, val]);
	}
	keptParams.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
	const queryStr = keptParams.length > 0 ? `?${new URLSearchParams(keptParams).toString()}` : "";

	// Preserve hashbang SPA routes only; drop standard #fragments
	const hash = u.hash && u.hash.startsWith("#!") ? u.hash : "";

	return `https://${host}${port}${path}${queryStr}${hash}`;
}

export function isSafeCanonicalRedirect(
	originalUrl: string | null | undefined,
	candidateUrl: string | null | undefined,
): boolean {
	if (!candidateUrl || !isSafeHttpUrl(candidateUrl.trim())) return false;

	let cand: URL;
	try {
		cand = new URL(candidateUrl.trim());
	} catch {
		return false;
	}

	const candPath = cand.pathname.replace(/\/+$/, "") || "/";
	if (UNSAFE_REDIRECT_PATH_RE.test(candPath)) return false;

	if (!originalUrl) {
		return candPath !== "/";
	}

	let orig: URL;
	try {
		orig = new URL(originalUrl.trim());
	} catch {
		return candPath !== "/";
	}

	const origPath = orig.pathname.replace(/\/+$/, "") || "/";
	// Reject collapsing a deep article URL into a generic homepage root
	if (origPath !== "/" && (candPath === "/" || /^\/(?:index\.(?:html?|php)|home)$/i.test(candPath))) {
		return false;
	}

	const origDomain = extractRegistrableDomain(orig.toString());
	const candDomain = extractRegistrableDomain(cand.toString());
	if (origDomain && candDomain && origDomain === candDomain) {
		return true;
	}

	// Cross-domain redirects are accepted ONLY when original host is a known redirector/proxy/newsletter tracker
	const origHost = orig.hostname.toLowerCase();
	if (
		KNOWN_REDIRECTOR_HOSTS.some((h) => origHost === h || origHost.endsWith(`.${h}`)) ||
		/^(?:click|link|links|email|trk|track|go|redirect|out)\./i.test(origHost)
	) {
		return true;
	}

	return false;
}

export async function sha256Hex16(input: string): Promise<string> {
	const bytes = new TextEncoder().encode(input);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	const view = new Uint8Array(digest, 0, 16);
	let hex = "";
	for (let i = 0; i < view.length; i++) {
		hex += view[i].toString(16).padStart(2, "0");
	}
	return hex;
}

export function normalizeTitleForDedup(rawTitle: string): string {
	if (!rawTitle) return "";
	let t = decodeHtmlEntities(rawTitle).normalize("NFKC").toLowerCase().trim();

	// Strip common email / repost / tag prefixes
	t = t.replace(/^(?:(?:re|fwd|fw)\s*[:：]\s*)+/i, "");
	t = t.replace(/^(?:【[^】]{1,14}】|\[[^\]]{1,14}\]|\((?:转|原创|首发|快讯|深度|编译|译文)\)\s*)+/g, "");

	// Strip trailing publisher suffix (e.g. "Title - IT之家", "Title | 36氪"),
	// while keeping issue/version/date suffixes like "- Part 2", "- #101", "- 2026-12-01"
	const suffixMatch = t.match(/^(.{8,}?)\s+(?:-|\||—|–|::|_)\s+([^\s-|—–]{1,24})$/);
	if (
		suffixMatch?.[1] &&
		!/^(?:第?\s*\d+\s*[期集话章]|#\d+|v\d|20\d{2}|(?:part|vol|issue|ep)\.?[- ]?\d)/i.test(suffixMatch[2]) &&
		!/^\d+(?:\.\d+)*$/.test(suffixMatch[2])
	) {
		t = suffixMatch[1].trim();
	}

	// Keep CJK / Kana / Hangul + ASCII letters & digits (preserving digits protects #101 vs #102!)
	return t.replace(/[^\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af0-9a-z]+/g, "");
}

function countTitleEntropy(rawOrNormTitle: string): { cjkCount: number; latinWordCount: number; totalLen: number } {
	const norm = rawOrNormTitle.normalize("NFKC").toLowerCase();
	const cjkCount = (norm.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
	const latinWords = norm.match(/[a-z0-9]{2,}/g) || [];
	const stripped = norm.replace(/[^\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af0-9a-z]+/g, "");
	return { cjkCount, latinWordCount: latinWords.length, totalLen: stripped.length };
}

export function isEligibleTitleForDedup(rawTitle: string, mode: "exact" | "fuzzy"): boolean {
	const norm = normalizeTitleForDedup(rawTitle);
	if (!norm || BOILERPLATE_TITLES.has(norm)) return false;
	const { cjkCount, latinWordCount, totalLen } = countTitleEntropy(rawTitle);
	if (mode === "exact") {
		return cjkCount >= 8 || (latinWordCount >= 4 && totalLen >= 20);
	}
	return cjkCount >= 12 || (latinWordCount >= 5 && totalLen >= 24);
}

function stripBoilerplateForHash(plainText: string): string {
	const lines = plainText.split("\n");
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const trimmed = lines[i].trim();
		if (!trimmed) continue;
		if (i >= Math.floor(lines.length * 0.75) && trimmed.length <= 260 && NEWSLETTER_BOILERPLATE_LINE_RE.test(trimmed)) {
			continue;
		}
		kept.push(trimmed);
	}
	return kept.join("\n");
}

export async function computeContentHash(
	htmlOrText: string,
): Promise<{ hash: string | null; plainText: string; effectiveWords: number }> {
	const rawPlain = htmlToPlainText(htmlOrText || "");
	const plainText = stripBoilerplateForHash(rawPlain);
	const effectiveWords = countEffectiveWords(plainText);
	const normalized = plainText
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af0-9a-z]+/g, "");

	const cjkCount = (normalized.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
	if ((normalized.length < 120 && cjkCount < 60) || effectiveWords < 30) {
		return { hash: null, plainText, effectiveWords };
	}

	const hash = await sha256Hex16(normalized);
	return { hash, plainText, effectiveWords };
}

export function detectIsRoundup(title: string, html: string, feedType?: FeedType): boolean {
	if (ROUNDUP_TITLE_RE.test(title)) return true;
	if (feedType === "newsletter") {
		// Detect multi-story newsletter digests (>= 5 distinct external hosts or >= 5 headings with links)
		const hosts = new Set<string>();
		const linkRe = /href=["'](https?:\/\/[^"']+)["']/gi;
		let m: RegExpExecArray | null;
		while ((m = linkRe.exec(html)) !== null) {
			const domain = extractRegistrableDomain(m[1]);
			if (domain) hosts.add(domain);
			if (hosts.size >= 6) return true;
		}
	}
	const headingCount = (html.match(/<h[2-4]\b/gi) || []).length;
	const linkCount = (html.match(/<a\b[^>]+href=["']https?:\/\//gi) || []).length;
	if (headingCount >= 5 && linkCount >= 8) return true;
	return false;
}

export function detectPrimaryLanguage(text: string): LanguageHint {
	if (!text) return "other";
	const sample = text.slice(0, 1000);
	const cjk = (sample.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
	const latin = (sample.match(/[A-Za-z]/g) || []).length;
	if (cjk >= 4 && cjk * 3 >= latin) return "zh";
	if (latin >= 10) return "en";
	if (cjk >= 2) return "zh";
	return "other";
}

// ============================================================================
// Layer 2: Lexical Fingerprints (SimHash64, CJK+EN Title Jaccard, Series Guard)
// ============================================================================

export function extractTitleBigrams(text: string): Set<string> {
	const result = new Set<string>();
	if (!text) return result;
	const normalized = decodeHtmlEntities(text).normalize("NFKC").toLowerCase();

	// CJK / Kana / Hangul character 2-grams
	const cjkRuns = normalized.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) || [];
	for (const run of cjkRuns) {
		if (run.length === 1) {
			result.add(`c:${run}`);
		} else {
			for (let i = 0; i < run.length - 1; i++) {
				result.add(`c:${run.slice(i, i + 2)}`);
			}
		}
	}

	// Latin + numeric tokens and word bigrams (collapse hyphenated product names like GPT-5 -> gpt5)
	const latinWords = (normalized.match(/[a-z0-9]+(?:[-.][a-z0-9]+)*/g) || [])
		.map((w) => w.replace(/[-.]/g, ""))
		.filter((w) => w.length >= 2 && !LATIN_STOPWORDS.has(w));

	for (let i = 0; i < latinWords.length; i++) {
		result.add(`w:${latinWords[i]}`);
		if (i + 1 < latinWords.length) {
			result.add(`wb:${latinWords[i]}_${latinWords[i + 1]}`);
		}
	}

	return result;
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let intersection = 0;
	const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
	for (const item of smaller) {
		if (larger.has(item)) intersection++;
	}
	const union = a.size + b.size - intersection;
	return union === 0 ? 0 : intersection / union;
}

/** Fast 32-bit FNV-1a + avalanche mix (pure Uint32, zero BigInt overhead) */
function hashToken32(str: string, seed: number): number {
	let h = seed >>> 0;
	for (let i = 0; i < str.length; i++) {
		h ^= str.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	// Murmur3 finalizer avalanche
	h ^= h >>> 16;
	h = Math.imul(h, 0x85ebca6b) >>> 0;
	h ^= h >>> 13;
	h = Math.imul(h, 0xc2b2ae35) >>> 0;
	h ^= h >>> 16;
	return h >>> 0;
}

function accumulateSimHashTokens(
	text: string,
	baseWeight: number,
	isTitle: boolean,
	weights: Float32Array,
): void {
	const normalized = text.normalize("NFKC").toLowerCase();
	const tf = new Map<string, number>();

	// CJK n-grams (2-grams for title, 3-grams for body)
	const gramSize = isTitle ? 2 : 3;
	const cjkRuns = normalized.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) || [];
	for (const run of cjkRuns) {
		if (run.length < gramSize) {
			if (run.length >= 2) tf.set(`c:${run}`, (tf.get(`c:${run}`) ?? 0) + 1);
			continue;
		}
		for (let i = 0; i <= run.length - gramSize; i++) {
			const g = `c:${run.slice(i, i + gramSize)}`;
			tf.set(g, (tf.get(g) ?? 0) + 1);
		}
	}

	// Latin words + word 2-grams
	const words = (normalized.match(/[a-z0-9]+(?:[-.][a-z0-9]+)*/g) || [])
		.map((w) => w.replace(/[-.]/g, ""))
		.filter((w) => w.length >= 2 && !LATIN_STOPWORDS.has(w));
	for (let i = 0; i < words.length; i++) {
		const tok = `w:${words[i]}`;
		tf.set(tok, (tf.get(tok) ?? 0) + 1);
		if (i + 1 < words.length) {
			const bi = `b:${words[i]}_${words[i + 1]}`;
			tf.set(bi, (tf.get(bi) ?? 0) + 1);
		}
	}

	for (const [tok, count] of tf.entries()) {
		const hasDigit = /\d/.test(tok);
		const w = baseWeight * (hasDigit ? 1.5 : 1) * Math.min(3, 1 + Math.log2(count));
		const hi = hashToken32(tok, 0x811c9dc5);
		const lo = hashToken32(tok, 0x9e3779b1);
		for (let bit = 0; bit < 32; bit++) {
			weights[bit] += (lo & (1 << bit)) !== 0 ? w : -w;
			weights[32 + bit] += (hi & (1 << bit)) !== 0 ? w : -w;
		}
	}
}

/**
 * Computes a 64-bit SimHash represented as two signed 32-bit integers (`hi`, `lo`)
 * suitable for SQLite INTEGER storage and <0.1ms in-memory Hamming comparisons.
 * Returns `null` when plainText is below the entropy gate (<120 chars and <60 CJK chars).
 */
export function computeSimHash64(title: string, plainText: string): { hi: number; lo: number } | null {
	const cleaned = plainText.trim();
	const cjkCount = (cleaned.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
	if (cleaned.length < 120 && cjkCount < 60) return null;

	const weights = new Float32Array(64);
	if (title.trim()) {
		accumulateSimHashTokens(title, 2.0, true, weights);
	}
	// Cap body scan at 12,000 chars to stay <0.6ms CPU on long essays
	accumulateSimHashTokens(cleaned.slice(0, 12_000), 1.0, false, weights);

	let lo = 0;
	let hi = 0;
	for (let bit = 0; bit < 32; bit++) {
		if (weights[bit] > 0) lo |= 1 << bit;
		if (weights[32 + bit] > 0) hi |= 1 << bit;
	}
	return { hi: hi | 0, lo: lo | 0 };
}

function popcount32(x: number): number {
	let v = x >>> 0;
	v = v - ((v >>> 1) & 0x55555555);
	v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
	return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0xff;
}

export function hammingDistance64(hiA: number, loA: number, hiB: number, loB: number): number {
	return popcount32((hiA ^ hiB) >>> 0) + popcount32((loA ^ loB) >>> 0);
}

export interface NumericSeriesTokens {
	issues: Set<string>;
	dates: Set<string>;
	versions: Map<string, Set<string>>;
	quantities: Set<string>;
}

export function extractNumericSeriesTokens(title: string): NumericSeriesTokens {
	const norm = decodeHtmlEntities(title || "").normalize("NFKC").toLowerCase();
	const issues = new Set<string>();
	const dates = new Set<string>();
	const versions = new Map<string, Set<string>>();
	const quantities = new Set<string>();

	const addVersion = (key: string, num: string) => {
		let set = versions.get(key);
		if (!set) {
			set = new Set<string>();
			versions.set(key, set);
		}
		set.add(num);
	};

	// Issue numbers: 第 345 期, #101, Vol. 2, Issue 42, Ep. 8
	for (const m of norm.matchAll(/第\s*(\d{1,5})\s*[期集话章回篇]/g)) {
		issues.add(String(Number(m[1])));
	}
	for (const m of norm.matchAll(/(?:^|[\s([【（])#(\d{1,5})\b/g)) {
		issues.add(String(Number(m[1])));
	}
	for (const m of norm.matchAll(/\b(?:vol|issue|ep|episode|no|part|ch)\.?\s*(\d{1,5})\b/g)) {
		issues.add(String(Number(m[1])));
	}

	// Dates: 2026-12-01, 2026/12/1, 2026年12月1日, 12月1日
	for (const m of norm.matchAll(/(20\d{2})[-/.年](\d{1,2})(?:[-/.月](\d{1,2}))?/g)) {
		const d = `${m[1]}-${String(Number(m[2])).padStart(2, "0")}${m[3] ? `-${String(Number(m[3])).padStart(2, "0")}` : ""}`;
		dates.add(d);
	}
	for (const m of norm.matchAll(/(?<!\d)(\d{1,2})月(\d{1,2})[日号]/g)) {
		dates.add(`m${String(Number(m[1])).padStart(2, "0")}-${String(Number(m[2])).padStart(2, "0")}`);
	}

	// Explicit versions: v3.1, v2.0.1
	for (const m of norm.matchAll(/\bv(\d+(?:\.\d+){0,2})\b/g)) {
		addVersion("v", m[1]);
	}
	// Named product/model versions: gpt-5, claude 3.5, ios 19, llama 4, m5, python 3.13, react 19
	for (const m of norm.matchAll(
		/\b(gpt|claude|gemini|llama|qwen|deepseek|glm|ios|macos|android|windows|python|node|react|vue|vite|rust|go|swift|cuda|m|a|rtx|iphone|ipad|pixel|galaxy|xiaomi|huawei)[-\s]?(\d+(?:\.\d+)?)\b/g,
	)) {
		addVersion(m[1], m[2]);
	}

	// Headline financial / percentage figures
	for (const m of norm.matchAll(/(?:\$|€|£|¥|￥)\s*(\d+(?:\.\d+)?)\s*(k|m|b|t|万|亿|百万|十亿)?/g)) {
		quantities.add(`$${m[1]}${m[2] || ""}`);
	}
	for (const m of norm.matchAll(/(\d+(?:\.\d+)?)\s*(%|％)/g)) {
		quantities.add(`${m[1]}%`);
	}

	return { issues, dates, versions, quantities };
}

function setsDisjoint(a: Set<string>, b: Set<string>): boolean {
	if (a.size === 0 || b.size === 0) return false;
	for (const item of a) {
		if (b.has(item)) return false;
	}
	return true;
}

/**
 * Hard guardrail against classic RSS false positives:
 * rejects fuzzy/semantic merges when issue numbers, dates, product versions,
 * or headline quantities explicitly conflict.
 */
export function hasNumericOrSeriesConflict(titleA: string, titleB: string): boolean {
	const a = extractNumericSeriesTokens(titleA);
	const b = extractNumericSeriesTokens(titleB);

	if (setsDisjoint(a.issues, b.issues)) return true;
	if (setsDisjoint(a.dates, b.dates)) return true;
	for (const [prefix, numsA] of a.versions.entries()) {
		const numsB = b.versions.get(prefix);
		if (numsB && setsDisjoint(numsA, numsB)) return true;
	}
	if (setsDisjoint(a.quantities, b.quantities)) return true;
	return false;
}

export async function computeArticleFingerprint(input: {
	url?: string | null;
	commentsUrl?: string | null;
	title: string;
	contentHtml: string;
	feedType?: FeedType;
}): Promise<ArticleFingerprint> {
	const canonicalUrl = canonicalizeUrl(input.url);
	const canonicalUrlHash = canonicalUrl ? await sha256Hex16(canonicalUrl) : null;

	const normTitle = normalizeTitleForDedup(input.title);
	const normTitleHash = isEligibleTitleForDedup(input.title, "exact") ? await sha256Hex16(normTitle) : null;

	const contentRes = await computeContentHash(input.contentHtml);
	const simhash = computeSimHash64(input.title, contentRes.plainText);
	const commentsUrl = extractCommentsUrl({
		url: input.url,
		commentsUrl: input.commentsUrl,
		contentHtml: input.contentHtml,
	});
	const isRoundup = detectIsRoundup(input.title, input.contentHtml, input.feedType);
	const langHint = detectPrimaryLanguage(`${input.title}\n${contentRes.plainText.slice(0, 600)}`);

	return {
		canonicalUrl,
		canonicalUrlHash,
		normTitle,
		normTitleHash,
		contentHash: contentRes.hash,
		simhashHi: simhash?.hi ?? null,
		simhashLo: simhash?.lo ?? null,
		effectiveWords: contentRes.effectiveWords,
		plainLength: contentRes.plainText.length,
		commentsUrl,
		isRoundup,
		langHint,
	};
}

// ============================================================================
// Canonical Quality Scoring
// ============================================================================

function isBridgeOrProxyUrl(rawUrl: string | null | undefined): boolean {
	if (!rawUrl) return false;
	try {
		const host = new URL(rawUrl).hostname.toLowerCase();
		return KNOWN_BRIDGE_OR_PROXY_HOSTS.some((h) => host === h || host.endsWith(`.${h}`) || host.includes(h));
	} catch {
		return false;
	}
}

export function computeCanonicalQualityScore(input: CanonicalScoreInput): number {
	let score = 0;

	const role: SourceRole = input.sourceRole || "auto";
	if (role === "original") {
		score += 30;
	} else if (role === "aggregator") {
		score -= 25;
	} else {
		score += 10;
		const articleDomain = extractRegistrableDomain(input.articleUrl);
		const siteDomain = extractRegistrableDomain(input.feedSiteUrl || input.feedUrl);
		if (articleDomain && siteDomain && articleDomain === siteDomain && !isBridgeOrProxyUrl(input.feedUrl)) {
			score += 25;
		}
		if (isBridgeOrProxyUrl(input.feedUrl) || isBridgeOrProxyUrl(input.articleUrl)) {
			score -= 15;
		} else if (
			input.articleUrl &&
			/mp\.weixin\.qq\.com/i.test(input.articleUrl) &&
			input.feedSiteUrl &&
			!/mp\.weixin\.qq\.com/i.test(input.feedSiteUrl)
		) {
			score -= 15;
		}
	}

	const tier: FeedTier = input.feedTier || "normal";
	if (tier === "core") score += 20;
	else if (tier === "normal") score += 10;

	const ft: FulltextStatus = input.fulltextStatus || "rss";
	if (ft === "fetched" || ft === "browser" || ft === "email") score += 12;
	else if (ft === "failed") score -= 5;

	if (input.effectiveWords >= 800) score += 15;
	else if (input.effectiveWords >= 300) score += 8;
	else if (input.effectiveWords < 100) score -= 10;

	if (input.author && input.author.trim().length > 0) score += 2;

	const targetLang = (input.targetLanguage || "zh-CN").toLowerCase();
	if (
		(targetLang.startsWith("zh") && input.langHint === "zh") ||
		(targetLang.startsWith("en") && input.langHint === "en")
	) {
		score += 4;
	}

	if (input.isEarlierBy1h) score += 5;

	return score;
}

// ============================================================================
// Stage B: Batched In-Isolate + D1 Matching (Layer 1 + Layer 2)
// ============================================================================

interface CandidatePoolRow {
	id: string;
	feed_id: string;
	title: string;
	title_zh: string | null;
	url: string | null;
	author: string | null;
	published_at: number;
	fetched_at: number;
	excerpt: string;
	fulltext_status: FulltextStatus;
	canonical_url: string | null;
	canonical_url_hash: string | null;
	norm_title_hash: string | null;
	content_hash: string | null;
	simhash_hi: number | null;
	simhash_lo: number | null;
	dedup_cluster_id: string | null;
	canonical_article_id: string | null;
	dedup_state: DedupState;
	is_starred: number;
	is_read: number;
	feed_type?: FeedType;
	feed_tier?: FeedTier;
	feed_url?: string;
	feed_site_url?: string | null;
	feed_dedup_mode?: DedupMode;
	feed_source_role?: SourceRole;
	source: "db" | "batch";
	qualityScore: number;
	plainLength: number;
	isRoundup: boolean;
	titleBigrams?: Set<string>;
}

function getEffectiveDedupEnabled(globalEnabled: boolean, feedMode?: DedupMode | null): boolean {
	if (feedMode === "disabled") return false;
	if (feedMode === "enabled") return true;
	return globalEnabled;
}

function getLayer2Thresholds(sensitivity: DedupSensitivity): {
	allowFuzzy: boolean;
	maxSimHashHamming: number;
	minTitleJaccard: number;
} {
	if (sensitivity === "strict") {
		return { allowFuzzy: false, maxSimHashHamming: -1, minTitleJaccard: 1.1 };
	}
	if (sensitivity === "aggressive") {
		return { allowFuzzy: true, maxSimHashHamming: 5, minTitleJaccard: 0.55 };
	}
	return { allowFuzzy: true, maxSimHashHamming: 3, minTitleJaccard: 0.65 };
}

function compareCandidateMatch(params: {
	incoming: DedupIncomingItem;
	incomingFp: ArticleFingerprint;
	incomingBigrams: Set<string>;
	candidate: CandidatePoolRow;
	sensitivity: DedupSensitivity;
	windowSec: number;
	exclusions: Set<string>;
}): { reason: DedupMatchReason; score: number } | null {
	const { incoming, incomingFp, incomingBigrams, candidate, sensitivity, windowSec, exclusions } = params;
	if (candidate.id === incoming.id) return null;
	if (candidate.dedup_state === "unmerged") return null;

	const [pA, pB] = orderedPair(incoming.id, candidate.id);
	if (exclusions.has(`${pA}:${pB}`)) return null;

	const timeDiff = Math.abs((incoming.publishedAt || incoming.fetchedAt) - (candidate.published_at || candidate.fetched_at));
	const sameFeed = incoming.feedId === candidate.feed_id;

	// Layer 1A: Exact Canonical URL hash (up to 30 days)
	if (
		incomingFp.canonicalUrlHash &&
		candidate.canonical_url_hash &&
		incomingFp.canonicalUrlHash === candidate.canonical_url_hash &&
		timeDiff <= Math.max(windowSec, 30 * 86400)
	) {
		return { reason: "exact_url", score: 1.0 };
	}

	// Layer 1B: Exact Content hash (up to 30 days, >=120 chars already gated)
	if (
		incomingFp.contentHash &&
		candidate.content_hash &&
		incomingFp.contentHash === candidate.content_hash &&
		timeDiff <= Math.max(windowSec, 30 * 86400)
	) {
		return { reason: "content_hash", score: 0.99 };
	}

	// Guardrail: Same-feed allows ONLY exact canonical_url or exact content_hash (never fuzzy/title)
	if (sameFeed) return null;

	// Never fuzzy-merge roundups/newsletters into single articles
	if (incomingFp.isRoundup || candidate.isRoundup) return null;

	// Layer 1C: Exact Normalized Title hash (within ±7 days, entropy gated, preserving digits)
	if (
		incomingFp.normTitleHash &&
		candidate.norm_title_hash &&
		incomingFp.normTitleHash === candidate.norm_title_hash &&
		timeDiff <= Math.max(windowSec, 7 * 86400)
	) {
		return { reason: "title_sim", score: 0.96 };
	}

	// Layer 2: Lexical near-duplicates (strict mode skips fuzzy matching)
	const thresholds = getLayer2Thresholds(sensitivity);
	if (!thresholds.allowFuzzy) return null;
	if (timeDiff > windowSec) return null;

	// Hard numeric/series/date/version guardrail before any fuzzy match
	if (hasNumericOrSeriesConflict(incoming.title, candidate.title)) return null;

	// Layer 2A: 64-bit SimHash body similarity
	if (
		incomingFp.simhashHi !== null &&
		incomingFp.simhashLo !== null &&
		candidate.simhash_hi !== null &&
		candidate.simhash_lo !== null
	) {
		const dist = hammingDistance64(
			incomingFp.simhashHi,
			incomingFp.simhashLo,
			candidate.simhash_hi,
			candidate.simhash_lo,
		);
		if (dist <= thresholds.maxSimHashHamming) {
			const simScore = Number(Math.max(0.8, 1 - dist / 64).toFixed(3));
			return { reason: "simhash", score: simScore };
		}
	}

	// Layer 2B: Title Bigram Jaccard (requires fuzzy entropy gate on both titles)
	if (
		isEligibleTitleForDedup(incoming.title, "fuzzy") &&
		isEligibleTitleForDedup(candidate.title, "fuzzy")
	) {
		if (!candidate.titleBigrams) {
			candidate.titleBigrams = extractTitleBigrams(candidate.title);
		}
		const titleSim = jaccardSimilarity(incomingBigrams, candidate.titleBigrams);
		if (titleSim >= thresholds.minTitleJaccard) {
			return { reason: "title_sim", score: Number(titleSim.toFixed(3)) };
		}
	}

	return null;
}

/**
 * Runs deterministic Layer 1 + Layer 2 deduplication across an incoming batch of items
 * (from 1..12 feeds fetched in parallel) against BOTH existing D1 canonicals AND earlier
 * items within the same batch. Eliminates intra-tick race conditions with batched D1 queries.
 */
export async function matchAndClusterBatch(
	env: Env,
	items: DedupIncomingItem[],
	feedsById: Map<string, DedupFeedMeta>,
	settings?: AppSettings,
): Promise<BatchDedupResult> {
	const resolvedSettings = settings || (await getAppSettings(env));
	const globalEnabled = resolvedSettings.dedup_enabled !== "false";
	const sensitivity = normalizeDedupSensitivity(resolvedSettings.dedup_sensitivity);
	const windowHours = parseBoundedInt(resolvedSettings.dedup_window_hours, DEFAULT_DEDUP_WINDOW_HOURS, 12, 720);
	const windowSec = windowHours * 3600;
	const now = Math.floor(Date.now() / 1000);

	const fingerprints = new Map<string, ArticleFingerprint>();
	const qualityScores = new Map<string, number>();
	const decisions = new Map<string, DedupMatchDecision>();
	const pendingPromotions: BatchDedupResult["pendingPromotions"] = [];

	// 1. Fingerprint and score every incoming item
	for (const item of items) {
		const feed = feedsById.get(item.feedId);
		const fp = await computeArticleFingerprint({
			url: item.url,
			commentsUrl: item.commentsUrl,
			title: item.title,
			contentHtml: item.contentHtml,
			feedType: feed?.type,
		});
		fingerprints.set(item.id, fp);

		const score = computeCanonicalQualityScore({
			sourceRole: feed?.source_role,
			feedType: feed?.type,
			feedTier: feed?.tier,
			feedUrl: feed?.feed_url,
			feedSiteUrl: feed?.site_url,
			articleUrl: fp.canonicalUrl || item.url,
			fulltextStatus: item.fulltextStatus,
			effectiveWords: fp.effectiveWords,
			author: item.author,
			langHint: fp.langHint,
			targetLanguage: resolvedSettings.target_language,
		});
		qualityScores.set(item.id, score);
	}

	const eligibleItems = items.filter((item) => {
		const feed = feedsById.get(item.feedId);
		return getEffectiveDedupEnabled(globalEnabled, feed?.dedup_mode);
	});

	if (eligibleItems.length === 0) {
		return {
			fingerprints,
			qualityScores,
			decisions,
			pendingPromotions,
			canonicalIds: items.map((i) => i.id),
			duplicateIds: [],
		};
	}

	// 2. Collect unique L1 hashes for batched D1 lookup
	const urlHashes = Array.from(
		new Set(
			eligibleItems
				.map((i) => fingerprints.get(i.id)?.canonicalUrlHash)
				.filter((h): h is string => Boolean(h)),
		),
	);
	const titleHashes = Array.from(
		new Set(
			eligibleItems
				.map((i) => fingerprints.get(i.id)?.normTitleHash)
				.filter((h): h is string => Boolean(h)),
		),
	);
	const contentHashes = Array.from(
		new Set(
			eligibleItems
				.map((i) => fingerprints.get(i.id)?.contentHash)
				.filter((h): h is string => Boolean(h)),
		),
	);

	const incomingIdSet = new Set(eligibleItems.map((i) => i.id));
	const dbRowsById = new Map<string, CandidatePoolRow>();
	const baseSelect = `SELECT
		a.id, a.feed_id, a.title, a.title_zh, a.url, a.author, a.published_at, a.fetched_at,
		a.excerpt, a.fulltext_status, a.canonical_url, a.canonical_url_hash, a.norm_title_hash,
		a.content_hash, a.simhash_hi, a.simhash_lo, a.dedup_cluster_id, a.canonical_article_id,
		a.dedup_state, a.is_starred, a.is_read,
		f.type AS feed_type, f.tier AS feed_tier, f.feed_url, f.site_url AS feed_site_url,
		f.dedup_mode AS feed_dedup_mode, f.source_role AS feed_source_role
		FROM articles a
		JOIN feeds f ON f.id = a.feed_id`;

	const ingestDbRow = (raw: Omit<CandidatePoolRow, "source" | "qualityScore" | "plainLength" | "isRoundup">) => {
		if (dbRowsById.has(raw.id) || incomingIdSet.has(raw.id)) return;
		if (!getEffectiveDedupEnabled(globalEnabled, raw.feed_dedup_mode)) return;
		const effWords = countEffectiveWords(raw.excerpt || "");
		const langHint = detectPrimaryLanguage(`${raw.title}\n${raw.excerpt || ""}`);
		const qScore = computeCanonicalQualityScore({
			sourceRole: raw.feed_source_role,
			feedType: raw.feed_type,
			feedTier: raw.feed_tier,
			feedUrl: raw.feed_url,
			feedSiteUrl: raw.feed_site_url,
			articleUrl: raw.canonical_url || raw.url,
			fulltextStatus: raw.fulltext_status,
			effectiveWords: raw.fulltext_status === "fetched" || raw.fulltext_status === "browser" ? Math.max(effWords, 500) : effWords,
			author: raw.author,
			langHint,
			targetLanguage: resolvedSettings.target_language,
		});
		dbRowsById.set(raw.id, {
			...raw,
			source: "db",
			qualityScore: qScore,
			plainLength: (raw.excerpt || "").length,
			isRoundup: ROUNDUP_TITLE_RE.test(raw.title || ""),
		});
	};

	type RawDbCandidate = Omit<CandidatePoolRow, "source" | "qualityScore" | "plainLength" | "isRoundup">;

	const l1Cutoff = now - Math.max(windowSec, 30 * 86400);
	const queryPromises: Array<Promise<void>> = [];

	for (const chunk of chunkArray(urlHashes, MAX_D1_IN_PARAMS)) {
		const placeholders = chunk.map(() => "?").join(",");
		queryPromises.push(
			env.DB.prepare(
				`${baseSelect}
				 WHERE a.canonical_url_hash IS NOT NULL
				   AND a.canonical_url_hash IN (${placeholders})
				   AND a.published_at >= ?
				   AND a.canonical_article_id IS NULL
				   AND a.is_muted = 0`,
			)
				.bind(...chunk, l1Cutoff)
				.all<RawDbCandidate>()
				.then((res) => res.results.forEach(ingestDbRow)),
		);
	}

	const titleCutoff = now - Math.max(windowSec, 7 * 86400);
	for (const chunk of chunkArray(titleHashes, MAX_D1_IN_PARAMS)) {
		const placeholders = chunk.map(() => "?").join(",");
		queryPromises.push(
			env.DB.prepare(
				`${baseSelect}
				 WHERE a.norm_title_hash IS NOT NULL
				   AND a.norm_title_hash IN (${placeholders})
				   AND a.published_at >= ?
				   AND a.canonical_article_id IS NULL
				   AND a.is_muted = 0`,
			)
				.bind(...chunk, titleCutoff)
				.all<RawDbCandidate>()
				.then((res) => res.results.forEach(ingestDbRow)),
		);
	}

	for (const chunk of chunkArray(contentHashes, MAX_D1_IN_PARAMS)) {
		const placeholders = chunk.map(() => "?").join(",");
		queryPromises.push(
			env.DB.prepare(
				`${baseSelect}
				 WHERE a.content_hash IS NOT NULL
				   AND a.content_hash IN (${placeholders})
				   AND a.published_at >= ?
				   AND a.canonical_article_id IS NULL
				   AND a.is_muted = 0`,
			)
				.bind(...chunk, l1Cutoff)
				.all<RawDbCandidate>()
				.then((res) => res.results.forEach(ingestDbRow)),
		);
	}

	// Single bounded recent-window query for Layer 2 SimHash + Title Jaccard
	if (sensitivity !== "strict") {
		const l2Cutoff = now - windowSec;
		queryPromises.push(
			env.DB.prepare(
				`${baseSelect}
				 WHERE a.fetched_at >= ?
				   AND a.canonical_article_id IS NULL
				   AND a.is_muted = 0
				   AND a.dedup_state != 'unmerged'
				 ORDER BY a.fetched_at DESC
				 LIMIT ?`,
			)
				.bind(l2Cutoff, L2_RECENT_WINDOW_LIMIT)
				.all<RawDbCandidate>()
				.then((res) => res.results.forEach(ingestDbRow)),
		);
	}

	await Promise.all(queryPromises);

	// 3. Load exclusions for candidate IDs (chunked at <=40 IDs -> <=80 bound params, strictly under D1's 100-param limit)
	const exclusions = new Set<string>();
	const allCandidateIds = Array.from(new Set([...eligibleItems.map((i) => i.id), ...dbRowsById.keys()]));
	const maxDualInParams = Math.floor(MAX_D1_IN_PARAMS / 2);
	if (allCandidateIds.length > 0 && dbRowsById.size > 0) {
		for (const chunk of chunkArray(allCandidateIds, maxDualInParams)) {
			const ph = chunk.map(() => "?").join(",");
			const exRes = await env.DB.prepare(
				`SELECT article_id_a, article_id_b FROM dedup_exclusions WHERE article_id_a IN (${ph}) OR article_id_b IN (${ph})`,
			)
				.bind(...chunk, ...chunk)
				.all<{ article_id_a: string; article_id_b: string }>();
			for (const row of exRes.results) {
				exclusions.add(`${row.article_id_a}:${row.article_id_b}`);
			}
		}
	}

	// 4. Sort incoming items by Canonical Quality Score DESC, publishedAt ASC, id ASC
	//    so within the same tick, the strongest source naturally becomes canonical first!
	const sortedIncoming = [...eligibleItems].sort((a, b) => {
		const qDiff = (qualityScores.get(b.id) ?? 0) - (qualityScores.get(a.id) ?? 0);
		if (qDiff !== 0) return qDiff;
		if (a.publishedAt !== b.publishedAt) return a.publishedAt - b.publishedAt;
		return a.id.localeCompare(b.id);
	});

	// Build fast index maps over the candidate pool (DB + surviving intra-batch canonicals)
	const pool: CandidatePoolRow[] = Array.from(dbRowsById.values());
	const byUrlHash = new Map<string, CandidatePoolRow[]>();
	const byContentHash = new Map<string, CandidatePoolRow[]>();
	const byTitleHash = new Map<string, CandidatePoolRow[]>();

	const indexCandidate = (row: CandidatePoolRow) => {
		if (row.canonical_url_hash) {
			const list = byUrlHash.get(row.canonical_url_hash) || [];
			list.push(row);
			byUrlHash.set(row.canonical_url_hash, list);
		}
		if (row.content_hash) {
			const list = byContentHash.get(row.content_hash) || [];
			list.push(row);
			byContentHash.set(row.content_hash, list);
		}
		if (row.norm_title_hash) {
			const list = byTitleHash.get(row.norm_title_hash) || [];
			list.push(row);
			byTitleHash.set(row.norm_title_hash, list);
		}
	};
	for (const row of pool) indexCandidate(row);

	// 5. Match each incoming item deterministically
	for (const item of sortedIncoming) {
		const fp = fingerprints.get(item.id)!;
		const incomingBigrams = extractTitleBigrams(item.title);
		const incomingScore = qualityScores.get(item.id) ?? 0;

		let best: { candidate: CandidatePoolRow; reason: DedupMatchReason; score: number } | null = null;

		const evaluateCandidates = (candidates: CandidatePoolRow[]) => {
			for (const cand of candidates) {
				const match = compareCandidateMatch({
					incoming: item,
					incomingFp: fp,
					incomingBigrams,
					candidate: cand,
					sensitivity,
					windowSec,
					exclusions,
				});
				if (!match) continue;
				if (!best || match.score > best.score || (match.score === best.score && cand.qualityScore > best.candidate.qualityScore)) {
					best = { candidate: cand, reason: match.reason, score: match.score };
				}
			}
		};

		// Fast path: L1 exact hash maps first
		if (fp.canonicalUrlHash) evaluateCandidates(byUrlHash.get(fp.canonicalUrlHash) || []);
		if (!best && fp.contentHash) evaluateCandidates(byContentHash.get(fp.contentHash) || []);
		if (!best && fp.normTitleHash) evaluateCandidates(byTitleHash.get(fp.normTitleHash) || []);
		// Fallback: L2 window scan (in-memory, <= 400 + batch items, <1ms)
		if (!best && sensitivity !== "strict") {
			evaluateCandidates(pool);
		}

		if (best) {
			const winner = best as { candidate: CandidatePoolRow; reason: DedupMatchReason; score: number };
			const clusterId = winner.candidate.dedup_cluster_id || crypto.randomUUID();
			winner.candidate.dedup_cluster_id = clusterId;

			const earlierBonus =
				item.publishedAt + 3600 < winner.candidate.published_at ? 5 : winner.candidate.published_at + 3600 < item.publishedAt ? -5 : 0;
			const promoteNewcomer =
				winner.candidate.source === "db" &&
				incomingScore + earlierBonus >= winner.candidate.qualityScore + DEDUP_HYSTERESIS_THRESHOLD &&
				(winner.candidate.is_starred === 0 ||
					(winner.candidate.fulltext_status === "rss" &&
						(item.fulltextStatus === "fetched" || item.fulltextStatus === "browser")));

			const skipR2Put =
				!promoteNewcomer &&
				(winner.reason === "exact_url" || winner.reason === "content_hash") &&
				fp.plainLength < Math.max(300, winner.candidate.plainLength * 1.3);

			decisions.set(item.id, {
				matchedArticleId: winner.candidate.id,
				matchedSource: winner.candidate.source,
				clusterId,
				reason: winner.reason,
				score: winner.score,
				promoteNewcomer,
				skipR2Put,
			});

			if (promoteNewcomer) {
				pendingPromotions.push({
					newcomerId: item.id,
					oldCanonicalId: winner.candidate.id,
					clusterId,
					reason: winner.reason,
					score: winner.score,
				});
			}
		} else {
			// Survives as a canonical in this batch -> add to in-memory pool so subsequent items in this tick match it!
			const feed = feedsById.get(item.feedId);
			const newPoolRow: CandidatePoolRow = {
				id: item.id,
				feed_id: item.feedId,
				title: item.title,
				title_zh: item.titleZh ?? null,
				url: item.url,
				author: item.author ?? null,
				published_at: item.publishedAt,
				fetched_at: item.fetchedAt,
				excerpt: "",
				fulltext_status: item.fulltextStatus,
				canonical_url: fp.canonicalUrl,
				canonical_url_hash: fp.canonicalUrlHash,
				norm_title_hash: fp.normTitleHash,
				content_hash: fp.contentHash,
				simhash_hi: fp.simhashHi,
				simhash_lo: fp.simhashLo,
				dedup_cluster_id: null,
				canonical_article_id: null,
				dedup_state: "none",
				is_starred: item.isStarred ?? 0,
				is_read: item.isRead ?? 0,
				feed_type: feed?.type,
				feed_tier: feed?.tier,
				feed_url: feed?.feed_url,
				feed_site_url: feed?.site_url,
				feed_dedup_mode: feed?.dedup_mode ?? "inherit",
				feed_source_role: feed?.source_role ?? "auto",
				source: "batch",
				qualityScore: incomingScore,
				plainLength: fp.plainLength,
				isRoundup: fp.isRoundup,
				titleBigrams: incomingBigrams,
			};
			pool.push(newPoolRow);
			indexCandidate(newPoolRow);
		}
	}

	const canonicalIds: string[] = [];
	const duplicateIds: string[] = [];
	for (const item of items) {
		const dec = decisions.get(item.id);
		if (dec && !dec.promoteNewcomer) {
			duplicateIds.push(item.id);
		} else {
			canonicalIds.push(item.id);
		}
	}

	return {
		fingerprints,
		qualityScores,
		decisions,
		pendingPromotions,
		canonicalIds,
		duplicateIds,
	};
}

// ============================================================================
// Atomic Cluster Mutation Helpers (D1 DB.batch)
// ============================================================================

export async function linkAsDuplicate(env: Env, params: LinkAsDuplicateParams): Promise<{ clusterId: string }> {
	const { duplicateId, reason, score } = params;
	let canonicalId = params.canonicalId;
	if (duplicateId === canonicalId) {
		throw new Error("Cannot link an article to itself as a duplicate");
	}

	const [initialCanonRow, dupRow] = await Promise.all([
		env.DB.prepare(
			"SELECT id, canonical_article_id, dedup_cluster_id, is_read, is_boosted, read_at FROM articles WHERE id = ?",
		)
			.bind(canonicalId)
			.first<{
				id: string;
				canonical_article_id: string | null;
				dedup_cluster_id: string | null;
				is_read: number;
				is_boosted: number;
				read_at: number | null;
			}>(),
		env.DB.prepare(
			"SELECT id, dedup_cluster_id, dedup_state, dedup_sibling_count, is_read, is_boosted, read_at FROM articles WHERE id = ?",
		)
			.bind(duplicateId)
			.first<{
				id: string;
				dedup_cluster_id: string | null;
				dedup_state: DedupState;
				dedup_sibling_count: number;
				is_read: number;
				is_boosted: number;
				read_at: number | null;
			}>(),
	]);

	if (!initialCanonRow) throw new Error(`Canonical article ${canonicalId} not found`);
	if (!dupRow) throw new Error(`Duplicate article ${duplicateId} not found`);

	// Prevent 2-hop chains if the target canonical was itself folded concurrently
	let canonRow = initialCanonRow;
	if (initialCanonRow.canonical_article_id && initialCanonRow.canonical_article_id !== duplicateId) {
		const rootCanon = await env.DB.prepare(
			"SELECT id, canonical_article_id, dedup_cluster_id, is_read, is_boosted, read_at FROM articles WHERE id = ?",
		)
			.bind(initialCanonRow.canonical_article_id)
			.first<typeof initialCanonRow>();
		if (rootCanon) {
			canonRow = rootCanon;
			canonicalId = rootCanon.id;
		}
	}

	const clusterId = params.clusterId || canonRow.dedup_cluster_id || crypto.randomUUID();
	const mergedRead = Math.max(canonRow.is_read, dupRow.is_read);
	const mergedBoosted = Math.max(canonRow.is_boosted, dupRow.is_boosted);
	const mergedReadAt = mergedRead === 1 ? canonRow.read_at || dupRow.read_at || Math.floor(Date.now() / 1000) : null;

	const statements: D1PreparedStatement[] = [];
	if (dupRow.dedup_sibling_count > 0 || dupRow.dedup_state === "canonical") {
		// Re-point any children that previously pointed to duplicateId (flatten cluster)
		statements.push(
			env.DB.prepare(
				`UPDATE articles
				 SET canonical_article_id = ?, dedup_cluster_id = ?, dedup_state = 'duplicate',
				     is_read = ?, read_at = COALESCE(read_at, ?)
				 WHERE canonical_article_id = ?`,
			).bind(canonicalId, clusterId, mergedRead, mergedReadAt, duplicateId),
		);
	}
	statements.push(
		// Mark duplicateId as folded duplicate
		env.DB.prepare(
			`UPDATE articles
			 SET dedup_cluster_id = ?,
			     canonical_article_id = ?,
			     dedup_state = 'duplicate',
			     dedup_sibling_count = 0,
			     dedup_match_reason = ?,
			     dedup_score = ?,
			     ai_status = CASE WHEN ai_status IN ('pending', 'processing') THEN 'skipped' ELSE ai_status END,
			     semantic_state = 2,
			     is_read = ?,
			     read_at = COALESCE(read_at, ?)
			 WHERE id = ? AND id != ?`,
		).bind(clusterId, canonicalId, reason, score, mergedRead, mergedReadAt, duplicateId, canonicalId),
		// Update canonical state & exact sibling count
		env.DB.prepare(
			`UPDATE articles
			 SET dedup_cluster_id = ?,
			     canonical_article_id = NULL,
			     dedup_state = 'canonical',
			     dedup_sibling_count = (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?),
			     is_read = ?,
			     read_at = COALESCE(read_at, ?),
			     is_boosted = ?
			 WHERE id = ?`,
		).bind(clusterId, canonicalId, mergedRead, mergedReadAt, mergedBoosted, canonicalId),
	);

	await executeBatchChunked(env.DB, statements);
	return { clusterId };
}

/**
 * Promotes `newCanonicalId` to be the canonical primary of its cluster (or swaps it with an
 * existing canonical). Carries over `is_read`, `is_starred`, `is_boosted`, and reuses
 * fulltext AI summaries without re-running LLM unless the new version is >=2x richer than an RSS-snippet summary.
 */
export async function promoteClusterCanonical(
	env: Env,
	newCanonicalId: string,
	options: PromoteCanonicalOptions = {},
): Promise<PromoteCanonicalResult> {
	const target = await env.DB.prepare(
		`SELECT id, feed_id, dedup_cluster_id, canonical_article_id, dedup_state, excerpt, fulltext_status,
		        is_read, is_starred, is_boosted, read_at, ai_status, content_r2_key
		 FROM articles WHERE id = ?`,
	)
		.bind(newCanonicalId)
		.first<{
			id: string;
			feed_id: string;
			dedup_cluster_id: string | null;
			canonical_article_id: string | null;
			dedup_state: DedupState;
			excerpt: string;
			fulltext_status: FulltextStatus;
			is_read: number;
			is_starred: number;
			is_boosted: number;
			read_at: number | null;
			ai_status: string;
			content_r2_key: string | null;
		}>();

	if (!target) {
		return { promoted: false, clusterId: null, oldCanonicalId: null, newCanonicalId, copiedAiSummary: false, reason: "not_found" };
	}

	// Find current canonical in cluster (or explicitly replaced canonical for newcomer promotions)
	const oldCanonicalId = target.canonical_article_id || options.replaceCanonicalId || null;
	if (!oldCanonicalId && target.dedup_state === "canonical") {
		return {
			promoted: false,
			clusterId: target.dedup_cluster_id,
			oldCanonicalId: null,
			newCanonicalId,
			copiedAiSummary: false,
			reason: "already_canonical",
		};
	}
	if (oldCanonicalId === newCanonicalId) {
		return {
			promoted: false,
			clusterId: target.dedup_cluster_id,
			oldCanonicalId: null,
			newCanonicalId,
			copiedAiSummary: false,
			reason: "already_canonical",
		};
	}

	const oldCanon = oldCanonicalId
		? await env.DB.prepare(
				`SELECT id, dedup_cluster_id, excerpt, fulltext_status, is_read, is_starred, is_boosted, read_at,
				        title_zh, ai_tldr, ai_points_json, ai_tags_json, ai_score, ai_score_100, ai_content_type,
				        ai_meta_json, ai_status, content_r2_key
				 FROM articles WHERE id = ?`,
			)
				.bind(oldCanonicalId)
				.first<{
					id: string;
					dedup_cluster_id: string | null;
					excerpt: string;
					fulltext_status: FulltextStatus;
					is_read: number;
					is_starred: number;
					is_boosted: number;
					read_at: number | null;
					title_zh: string | null;
					ai_tldr: string | null;
					ai_points_json: string | null;
					ai_tags_json: string | null;
					ai_score: number | null;
					ai_score_100: number | null;
					ai_content_type: string | null;
					ai_meta_json: string | null;
					ai_status: string;
					content_r2_key: string | null;
				}>()
		: null;

	if (!oldCanon) {
		return { promoted: false, clusterId: target.dedup_cluster_id, oldCanonicalId: null, newCanonicalId, copiedAiSummary: false, reason: "no_cluster" };
	}

	// Safety check for non-forced auto-promotion of a starred canonical
	if (
		!options.force &&
		oldCanon.is_starred === 1 &&
		!(oldCanon.fulltext_status === "rss" && (target.fulltext_status === "fetched" || target.fulltext_status === "browser"))
	) {
		return {
			promoted: false,
			clusterId: oldCanon.dedup_cluster_id,
			oldCanonicalId: oldCanon.id,
			newCanonicalId,
			copiedAiSummary: false,
			reason: "old_canonical_starred",
		};
	}

	const clusterId = target.dedup_cluster_id || oldCanon.dedup_cluster_id || crypto.randomUUID();
	const mergedRead = Math.max(oldCanon.is_read, target.is_read);
	const mergedStarred = Math.max(oldCanon.is_starred, target.is_starred);
	const mergedBoosted = Math.max(oldCanon.is_boosted, target.is_boosted);
	const mergedReadAt = mergedRead === 1 ? oldCanon.read_at || target.read_at || Math.floor(Date.now() / 1000) : null;

	// Decide whether to copy AI summary from oldCanon -> target
	let copiedAiSummary = false;
	const oldMeta = parseAiMeta(oldCanon.ai_meta_json);
	const oldSummaryFromRss = oldMeta?.summary_source === "rss" || oldCanon.fulltext_status === "rss";
	const targetIsMuchRicher =
		(target.fulltext_status === "fetched" || target.fulltext_status === "browser") &&
		oldSummaryFromRss &&
		(target.excerpt || "").length >= Math.max(180, (oldCanon.excerpt || "").length * 2);

	const shouldCopyAi = oldCanon.ai_status === "done" && target.ai_status !== "done" && !targetIsMuchRicher;

	const demoteReason = options.reason ?? null;
	const demoteScore = options.reason ? (options.score ?? 1.0) : null;
	const statements: D1PreparedStatement[] = [
		// 1. Re-point all siblings in this cluster (except newCanonicalId) to newCanonicalId,
		//    recording demotion reason on oldCanon.id in the same statement (avoiding a 2nd UPDATE).
		env.DB.prepare(
			`UPDATE articles
			 SET canonical_article_id = ?,
			     dedup_cluster_id = ?,
			     dedup_state = 'duplicate',
			     dedup_sibling_count = 0,
			     dedup_match_reason = CASE WHEN id = ? AND ? IS NOT NULL THEN COALESCE(dedup_match_reason, ?) ELSE dedup_match_reason END,
			     dedup_score = CASE WHEN id = ? AND ? IS NOT NULL THEN COALESCE(dedup_score, ?) ELSE dedup_score END,
			     ai_status = CASE WHEN ai_status IN ('pending', 'processing') THEN 'skipped' ELSE ai_status END,
			     semantic_state = 2,
			     is_read = ?,
			     read_at = COALESCE(read_at, ?)
			 WHERE (dedup_cluster_id = ? OR canonical_article_id = ? OR id = ?)
			   AND id != ?
			   AND (
			     canonical_article_id IS NOT ?
			     OR dedup_cluster_id IS NOT ?
			     OR dedup_state != 'duplicate'
			     OR semantic_state != 2
			     OR is_read != ?
			     OR ai_status IN ('pending', 'processing')
			     OR (id = ? AND ? IS NOT NULL AND dedup_match_reason IS NULL)
			   )`,
		).bind(
			newCanonicalId,
			clusterId,
			oldCanon.id,
			demoteReason,
			demoteReason,
			oldCanon.id,
			demoteReason,
			demoteScore,
			mergedRead,
			mergedReadAt,
			clusterId,
			oldCanon.id,
			oldCanon.id,
			newCanonicalId,
			newCanonicalId,
			clusterId,
			mergedRead,
			oldCanon.id,
			demoteReason,
		),
	];

	// 2. Promote target row (preserving R2 key fallback if target skipped R2 put)
	if (shouldCopyAi) {
		copiedAiSummary = true;
		statements.push(
			env.DB.prepare(
				`UPDATE articles
				 SET dedup_cluster_id = ?,
				     canonical_article_id = NULL,
				     dedup_state = 'canonical',
				     dedup_sibling_count = (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?),
				     dedup_match_reason = NULL,
				     dedup_score = NULL,
				     content_r2_key = COALESCE(content_r2_key, ?),
				     is_read = ?,
				     read_at = COALESCE(read_at, ?),
				     is_starred = ?,
				     is_boosted = ?,
				     title_zh = COALESCE(title_zh, ?),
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
			).bind(
				clusterId,
				newCanonicalId,
				oldCanon.content_r2_key,
				mergedRead,
				mergedReadAt,
				mergedStarred,
				mergedBoosted,
				oldCanon.title_zh,
				oldCanon.ai_tldr,
				oldCanon.ai_points_json,
				oldCanon.ai_tags_json,
				oldCanon.ai_score,
				oldCanon.ai_score_100,
				oldCanon.ai_content_type,
				oldCanon.ai_meta_json,
				newCanonicalId,
			),
		);
	} else {
		statements.push(
			env.DB.prepare(
				`UPDATE articles
				 SET dedup_cluster_id = ?,
				     canonical_article_id = NULL,
				     dedup_state = 'canonical',
				     dedup_sibling_count = (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?),
				     dedup_match_reason = NULL,
				     dedup_score = NULL,
				     content_r2_key = COALESCE(content_r2_key, ?),
				     is_read = ?,
				     read_at = COALESCE(read_at, ?),
				     is_starred = ?,
				     is_boosted = ?
				 WHERE id = ?`,
			).bind(
				clusterId,
				newCanonicalId,
				oldCanon.content_r2_key,
				mergedRead,
				mergedReadAt,
				mergedStarred,
				mergedBoosted,
				newCanonicalId,
			),
		);
	}

	await executeBatchChunked(env.DB, statements);

	return {
		promoted: true,
		clusterId,
		oldCanonicalId: oldCanon.id,
		newCanonicalId,
		copiedAiSummary,
	};
}

/**
 * Splits a duplicate out of its cluster, records negative feedback in `dedup_exclusions`
 * so it will never be auto-merged with that canonical again, and updates canonical's count.
 */
export async function unmergeArticle(
	env: Env,
	articleId: string,
	options: UnmergeArticleOptions = {},
): Promise<UnmergeArticleResult> {
	const row = await env.DB.prepare(
		"SELECT id, feed_id, canonical_article_id, dedup_cluster_id, dedup_state, content_r2_key FROM articles WHERE id = ?",
	)
		.bind(articleId)
		.first<{
			id: string;
			feed_id: string;
			canonical_article_id: string | null;
			dedup_cluster_id: string | null;
			dedup_state: DedupState;
			content_r2_key: string | null;
		}>();

	if (!row || !row.canonical_article_id) {
		return { unmerged: false, articleId, formerCanonicalId: null, exclusionRecorded: false };
	}

	const formerCanonicalId = row.canonical_article_id;
	const canonRow = await env.DB.prepare("SELECT id, feed_id, content_r2_key FROM articles WHERE id = ?")
		.bind(formerCanonicalId)
		.first<{ id: string; feed_id: string; content_r2_key: string | null }>();

	const [idA, idB] = orderedPair(articleId, formerCanonicalId);
	const feedPairKey = canonRow ? orderedFeedPairKey(row.feed_id, canonRow.feed_id) : null;
	const now = Math.floor(Date.now() / 1000);

	// If duplicate had skipped R2 put, copy canonical's R2 key reference so it remains readable independently
	const fallbackR2Key = row.content_r2_key || canonRow?.content_r2_key || null;

	const statements: D1PreparedStatement[] = [
		env.DB.prepare(
			`INSERT OR IGNORE INTO dedup_exclusions (id, article_id_a, article_id_b, feed_pair_key, created_at)
			 VALUES (?, ?, ?, ?, ?)`,
		).bind(crypto.randomUUID(), idA, idB, feedPairKey, now),
		env.DB.prepare(
			`UPDATE articles
			 SET canonical_article_id = NULL,
			     dedup_cluster_id = NULL,
			     dedup_state = 'unmerged',
			     dedup_sibling_count = 0,
			     dedup_match_reason = NULL,
			     dedup_score = NULL,
			     content_r2_key = COALESCE(content_r2_key, ?),
			     is_read = CASE WHEN ? = 1 THEN 0 ELSE is_read END,
			     read_at = CASE WHEN ? = 1 THEN NULL ELSE read_at END
			 WHERE id = ?`,
		).bind(fallbackR2Key, options.markUnread ? 1 : 0, options.markUnread ? 1 : 0, articleId),
		env.DB.prepare(
			`UPDATE articles
			 SET dedup_sibling_count = (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?),
			     dedup_state = CASE
			       WHEN (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?) = 0 THEN 'none'
			       ELSE dedup_state
			     END,
			     dedup_cluster_id = CASE
			       WHEN (SELECT COUNT(*) FROM articles WHERE canonical_article_id = ?) = 0 THEN NULL
			       ELSE dedup_cluster_id
			     END
			 WHERE id = ?`,
		).bind(formerCanonicalId, formerCanonicalId, formerCanonicalId, formerCanonicalId),
	];

	await executeBatchChunked(env.DB, statements);

	return {
		unmerged: true,
		articleId,
		formerCanonicalId,
		exclusionRecorded: true,
	};
}

/**
 * Must be called BEFORE `DELETE FROM feeds WHERE id = ?` in `routes/feeds.ts`.
 * 1. Promotes the best surviving sibling (in another feed) for any cluster whose canonical
 *    belongs to `feedId`, preventing orphaned `dedup_state = 'duplicate'` rows.
 * 2. Returns `preservedR2Keys`: any R2 object keys belonging to `feedId` that are still
 *    referenced by surviving articles in OTHER feeds (e.g., via R2-skip fallback or promotion)
 *    so `BUCKET.delete` does not destroy readable content of surviving siblings!
 */
export async function repairClustersBeforeFeedDelete(
	env: Env,
	feedId: string,
): Promise<FeedDeleteRepairResult> {
	const { results: affectedCanonicals } = await env.DB.prepare(
		`SELECT id, dedup_cluster_id, content_r2_key
		 FROM articles
		 WHERE feed_id = ? AND dedup_sibling_count > 0`,
	)
		.bind(feedId)
		.all<{ id: string; dedup_cluster_id: string | null; content_r2_key: string | null }>();

	let promotedCount = 0;
	const preservedR2Keys = new Set<string>();

	for (const canon of affectedCanonicals) {
		const { results: survivors } = await env.DB.prepare(
			`SELECT a.id, a.feed_id, a.url, a.canonical_url, a.author, a.excerpt, a.fulltext_status,
			        a.published_at, a.content_r2_key,
			        f.type AS feed_type, f.tier AS feed_tier, f.feed_url, f.site_url AS feed_site_url,
			        f.source_role AS feed_source_role
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.canonical_article_id = ? AND a.feed_id != ?`,
		)
			.bind(canon.id, feedId)
			.all<{
				id: string;
				feed_id: string;
				url: string | null;
				canonical_url: string | null;
				author: string | null;
				excerpt: string;
				fulltext_status: FulltextStatus;
				published_at: number;
				content_r2_key: string | null;
				feed_type: FeedType;
				feed_tier: FeedTier;
				feed_url: string;
				feed_site_url: string | null;
				feed_source_role: SourceRole;
			}>();

		if (survivors.length === 0) continue;

		// Pick highest Canonical Quality Score among surviving siblings
		let best = survivors[0];
		let bestScore = -Infinity;
		for (const s of survivors) {
			const sc = computeCanonicalQualityScore({
				sourceRole: s.feed_source_role,
				feedType: s.feed_type,
				feedTier: s.feed_tier,
				feedUrl: s.feed_url,
				feedSiteUrl: s.feed_site_url,
				articleUrl: s.canonical_url || s.url,
				fulltextStatus: s.fulltext_status,
				effectiveWords: countEffectiveWords(s.excerpt || ""),
				author: s.author,
			});
			if (sc > bestScore || (sc === bestScore && s.published_at < best.published_at)) {
				bestScore = sc;
				best = s;
			}
		}

		const res = await promoteClusterCanonical(env, best.id, { force: true });
		if (res.promoted) {
			promotedCount++;
			if (canon.content_r2_key && !best.content_r2_key) {
				preservedR2Keys.add(canon.content_r2_key);
			}
		}
	}

	// Also check if ANY other surviving article outside feedId references a content_r2_key under `articles/<feedId>/`
	const { results: sharedRefs } = await env.DB.prepare(
		`SELECT DISTINCT content_r2_key
		 FROM articles
		 WHERE feed_id != ? AND content_r2_key LIKE ?`,
	)
		.bind(feedId, `articles/${feedId}/%`)
		.all<{ content_r2_key: string }>();

	for (const r of sharedRefs) {
		if (r.content_r2_key) preservedR2Keys.add(r.content_r2_key);
	}

	return {
		affectedClusters: affectedCanonicals.length,
		promotedCount,
		preservedR2Keys,
	};
}

/**
 * Idempotent cross-isolate safety net: detects any `canonical_url_hash` within the window
 * that ended up with >1 active `canonical_article_id IS NULL` row (e.g., concurrent Cron +
 * manual refresh or email ingest) and folds losers into the deterministic winner.
 */
export async function sweepDuplicateCanonicals(
	env: Env,
	windowHours?: number,
	preloadedSettings?: AppSettings,
): Promise<SweepDuplicateCanonicalsResult> {
	const settings = preloadedSettings || (await getAppSettings(env));
	if (settings.dedup_enabled === "false") {
		return { groupsFound: 0, foldedCount: 0 };
	}
	const resolvedHours =
		windowHours ?? parseBoundedInt(settings.dedup_window_hours, DEFAULT_DEDUP_WINDOW_HOURS, 12, 720);
	const cutoff = Math.floor(Date.now() / 1000) - Math.max(resolvedHours, 72) * 3600;

	// Materialize the bounded recent window first via idx_articles_pub so SQLite never scans
	// the entire canonical_url_hash index across historical articles just to satisfy GROUP BY.
	const { results: dupHashes } = await env.DB.prepare(
		`WITH recent AS MATERIALIZED (
			SELECT a.canonical_url_hash, a.feed_id
			FROM articles a
			WHERE a.published_at >= ?
			  AND +a.canonical_url_hash IS NOT NULL
			  AND a.canonical_article_id IS NULL
			  AND a.is_muted = 0
			  AND a.dedup_state != 'unmerged'
			ORDER BY a.published_at DESC
		 )
		 SELECT r.canonical_url_hash
		 FROM recent r
		 JOIN feeds f ON f.id = r.feed_id
		 WHERE f.dedup_mode != 'disabled'
		 GROUP BY r.canonical_url_hash
		 HAVING COUNT(*) > 1
		 LIMIT 50`,
	)
		.bind(cutoff)
		.all<{ canonical_url_hash: string }>();

	if (dupHashes.length === 0) {
		return { groupsFound: 0, foldedCount: 0 };
	}

	let foldedCount = 0;
	for (const group of dupHashes) {
		const { results: rows } = await env.DB.prepare(
			`SELECT a.id, a.feed_id, a.url, a.canonical_url, a.author, a.excerpt, a.fulltext_status,
			        a.published_at, a.dedup_cluster_id, a.is_starred,
			        f.type AS feed_type, f.tier AS feed_tier, f.feed_url, f.site_url AS feed_site_url,
			        f.source_role AS feed_source_role
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.canonical_url_hash = ?
			   AND a.published_at >= ?
			   AND a.canonical_article_id IS NULL
			   AND a.is_muted = 0
			   AND a.dedup_state != 'unmerged'
			   AND f.dedup_mode != 'disabled'`,
		)
			.bind(group.canonical_url_hash, cutoff)
			.all<{
				id: string;
				feed_id: string;
				url: string | null;
				canonical_url: string | null;
				author: string | null;
				excerpt: string;
				fulltext_status: FulltextStatus;
				published_at: number;
				dedup_cluster_id: string | null;
				is_starred: number;
				feed_type: FeedType;
				feed_tier: FeedTier;
				feed_url: string;
				feed_site_url: string | null;
				feed_source_role: SourceRole;
			}>();

		if (rows.length < 2) continue;

		// Check exclusions among group members (chunked <=40 IDs -> <=80 bound params under D1's 100-param limit)
		const ids = rows.map((r) => r.id);
		const exSet = new Set<string>();
		const maxDualInParams = Math.floor(MAX_D1_IN_PARAMS / 2);
		for (const chunk of chunkArray(ids, maxDualInParams)) {
			const ph = chunk.map(() => "?").join(",");
			const { results: exRows } = await env.DB.prepare(
				`SELECT article_id_a, article_id_b FROM dedup_exclusions WHERE article_id_a IN (${ph}) OR article_id_b IN (${ph})`,
			)
				.bind(...chunk, ...chunk)
				.all<{ article_id_a: string; article_id_b: string }>();
			for (const e of exRows) {
				exSet.add(`${e.article_id_a}:${e.article_id_b}`);
			}
		}

		const scored = rows.map((r) => ({
			row: r,
			score:
				computeCanonicalQualityScore({
					sourceRole: r.feed_source_role,
					feedType: r.feed_type,
					feedTier: r.feed_tier,
					feedUrl: r.feed_url,
					feedSiteUrl: r.feed_site_url,
					articleUrl: r.canonical_url || r.url,
					fulltextStatus: r.fulltext_status,
					effectiveWords: countEffectiveWords(r.excerpt || ""),
					author: r.author,
				}) + (r.is_starred === 1 ? 50 : 0),
		}));

		scored.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			if (a.row.published_at !== b.row.published_at) return a.row.published_at - b.row.published_at;
			return a.row.id.localeCompare(b.row.id);
		});

		const winner = scored[0].row;
		for (let i = 1; i < scored.length; i++) {
			const loser = scored[i].row;
			const [aId, bId] = orderedPair(winner.id, loser.id);
			if (exSet.has(`${aId}:${bId}`)) continue;
			await linkAsDuplicate(env, {
				duplicateId: loser.id,
				canonicalId: winner.id,
				reason: "exact_url",
				score: 1.0,
				clusterId: winner.dedup_cluster_id,
			});
			foldedCount++;
		}
	}

	return { groupsFound: dupHashes.length, foldedCount };
}

/**
 * Post-fulltext re-check hook (designed to run at the tail of `extract-fulltext` at 0 extra
 * Workflow steps). Updates `canonical_url` (after validating redirect / `<link rel="canonical">`),
 * `content_hash`, and `simhash_hi`/`simhash_lo`, then checks if this article now matches an
 * existing canonical — folding itself (skipping LLM summary) OR promoting itself if >=15pts richer!
 */
export async function recheckCanonicalAfterFulltext(
	env: Env,
	articleId: string,
	extracted: {
		finalUrl?: string | null;
		canonicalLink?: string | null;
		extractedHtml: string;
	},
): Promise<RecheckAfterFulltextResult> {
	const row = await env.DB.prepare(
		`SELECT a.id, a.feed_id, a.title, a.url, a.author, a.published_at, a.fetched_at, a.fulltext_status,
		        a.canonical_url, a.canonical_article_id, a.dedup_state, a.dedup_cluster_id,
		        f.type AS feed_type, f.tier AS feed_tier, f.feed_url, f.site_url AS feed_site_url,
		        f.dedup_mode AS feed_dedup_mode, f.source_role AS feed_source_role
		 FROM articles a
		 JOIN feeds f ON f.id = a.feed_id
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
			fulltext_status: FulltextStatus;
			canonical_url: string | null;
			canonical_article_id: string | null;
			dedup_state: DedupState;
			dedup_cluster_id: string | null;
			feed_type: FeedType;
			feed_tier: FeedTier;
			feed_url: string;
			feed_site_url: string | null;
			feed_dedup_mode: DedupMode;
			feed_source_role: SourceRole;
		}>();

	if (!row) {
		return { matched: false, action: "none", canonicalArticleId: null, clusterId: null, reason: null, score: null };
	}

	// Pick safest resolved URL: prefer validated <link rel="canonical">, then validated redirect finalUrl, else keep existing
	let chosenUrl = row.canonical_url || row.url;
	let usedCanonicalLink = false;
	if (extracted.canonicalLink && isSafeCanonicalRedirect(row.url, extracted.canonicalLink)) {
		chosenUrl = extracted.canonicalLink;
		usedCanonicalLink = true;
	} else if (extracted.finalUrl && isSafeCanonicalRedirect(row.url, extracted.finalUrl)) {
		chosenUrl = extracted.finalUrl;
		usedCanonicalLink = true;
	}

	const fp = await computeArticleFingerprint({
		url: chosenUrl,
		title: row.title,
		contentHtml: extracted.extractedHtml,
		feedType: row.feed_type,
	});

	// Always persist refreshed fulltext fingerprints
	await env.DB.prepare(
		`UPDATE articles
		 SET canonical_url = COALESCE(?, canonical_url),
		     canonical_url_hash = COALESCE(?, canonical_url_hash),
		     content_hash = COALESCE(?, content_hash),
		     simhash_hi = COALESCE(?, simhash_hi),
		     simhash_lo = COALESCE(?, simhash_lo)
		 WHERE id = ?`,
	)
		.bind(fp.canonicalUrl, fp.canonicalUrlHash, fp.contentHash, fp.simhashHi, fp.simhashLo, articleId)
		.run();

	// Skip re-matching if already folded, explicitly unmerged, or dedup disabled
	if (row.canonical_article_id || row.dedup_state === "unmerged") {
		return {
			matched: Boolean(row.canonical_article_id),
			action: "none",
			canonicalArticleId: row.canonical_article_id,
			clusterId: row.dedup_cluster_id,
			reason: null,
			score: null,
		};
	}

	const settings = await getAppSettings(env);
	if (!getEffectiveDedupEnabled(settings.dedup_enabled !== "false", row.feed_dedup_mode)) {
		return { matched: false, action: "none", canonicalArticleId: null, clusterId: null, reason: null, score: null };
	}

	const windowHours = parseBoundedInt(settings.dedup_window_hours, DEFAULT_DEDUP_WINDOW_HOURS, 12, 720);
	const cutoff = Math.floor(Date.now() / 1000) - Math.max(windowHours, 30 * 24) * 3600;

	// Search by resolved canonical_url_hash or fulltext content_hash
	const conditions: string[] = [];
	const binds: unknown[] = [];
	if (fp.canonicalUrlHash) {
		conditions.push("a.canonical_url_hash = ?");
		binds.push(fp.canonicalUrlHash);
	}
	if (fp.contentHash) {
		conditions.push("a.content_hash = ?");
		binds.push(fp.contentHash);
	}
	if (conditions.length === 0) {
		return { matched: false, action: "none", canonicalArticleId: null, clusterId: null, reason: null, score: null };
	}

	const { results: matches } = await env.DB.prepare(
		`SELECT a.id, a.feed_id, a.url, a.canonical_url, a.canonical_url_hash, a.content_hash,
		        a.author, a.excerpt, a.fulltext_status, a.published_at, a.dedup_cluster_id, a.is_starred,
		        f.type AS feed_type, f.tier AS feed_tier, f.feed_url, f.site_url AS feed_site_url,
		        f.dedup_mode AS feed_dedup_mode, f.source_role AS feed_source_role
		 FROM articles a
		 JOIN feeds f ON f.id = a.feed_id
		 WHERE (${conditions.join(" OR ")})
		   AND a.id != ?
		   AND a.published_at >= ?
		   AND a.canonical_article_id IS NULL
		   AND a.is_muted = 0
		   AND a.dedup_state != 'unmerged'
		   AND f.dedup_mode != 'disabled'
		 LIMIT 10`,
	)
		.bind(...binds, articleId, cutoff)
		.all<{
			id: string;
			feed_id: string;
			url: string | null;
			canonical_url: string | null;
			canonical_url_hash: string | null;
			content_hash: string | null;
			author: string | null;
			excerpt: string;
			fulltext_status: FulltextStatus;
			published_at: number;
			dedup_cluster_id: string | null;
			is_starred: number;
			feed_type: FeedType;
			feed_tier: FeedTier;
			feed_url: string;
			feed_site_url: string | null;
			feed_dedup_mode: DedupMode;
			feed_source_role: SourceRole;
		}>();

	if (matches.length === 0) {
		return { matched: false, action: "none", canonicalArticleId: null, clusterId: null, reason: null, score: null };
	}

	// Pick best non-excluded match
	let chosenMatch: (typeof matches)[number] | null = null;
	for (const m of matches) {
		const [aId, bId] = orderedPair(articleId, m.id);
		const ex = await env.DB.prepare(
			"SELECT 1 FROM dedup_exclusions WHERE article_id_a = ? AND article_id_b = ? LIMIT 1",
		)
			.bind(aId, bId)
			.first();
		if (!ex) {
			chosenMatch = m;
			break;
		}
	}

	if (!chosenMatch) {
		return { matched: false, action: "none", canonicalArticleId: null, clusterId: null, reason: null, score: null };
	}

	const isUrlMatch = Boolean(fp.canonicalUrlHash && chosenMatch.canonical_url_hash === fp.canonicalUrlHash);
	const reason: DedupMatchReason = isUrlMatch ? (usedCanonicalLink ? "canonical_link" : "exact_url") : "content_hash";
	const score = isUrlMatch ? 1.0 : 0.99;

	const selfScore = computeCanonicalQualityScore({
		sourceRole: row.feed_source_role,
		feedType: row.feed_type,
		feedTier: row.feed_tier,
		feedUrl: row.feed_url,
		feedSiteUrl: row.feed_site_url,
		articleUrl: fp.canonicalUrl || row.url,
		fulltextStatus: row.fulltext_status,
		effectiveWords: fp.effectiveWords,
		author: row.author,
		langHint: fp.langHint,
		targetLanguage: settings.target_language,
		isEarlierBy1h: row.published_at + 3600 < chosenMatch.published_at,
	});
	const existingScore = computeCanonicalQualityScore({
		sourceRole: chosenMatch.feed_source_role,
		feedType: chosenMatch.feed_type,
		feedTier: chosenMatch.feed_tier,
		feedUrl: chosenMatch.feed_url,
		feedSiteUrl: chosenMatch.feed_site_url,
		articleUrl: chosenMatch.canonical_url || chosenMatch.url,
		fulltextStatus: chosenMatch.fulltext_status,
		effectiveWords: countEffectiveWords(chosenMatch.excerpt || ""),
		author: chosenMatch.author,
		targetLanguage: settings.target_language,
		isEarlierBy1h: chosenMatch.published_at + 3600 < row.published_at,
	});

	if (selfScore >= existingScore + DEDUP_HYSTERESIS_THRESHOLD) {
		const prom = await promoteClusterCanonical(env, articleId, {
			replaceCanonicalId: chosenMatch.id,
			reason,
			score,
		});
		if (prom.promoted) {
			return {
				matched: true,
				action: "promoted_self",
				canonicalArticleId: articleId,
				clusterId: prom.clusterId,
				reason,
				score,
			};
		}
	}

	const linked = await linkAsDuplicate(env, {
		duplicateId: articleId,
		canonicalId: chosenMatch.id,
		reason,
		score,
		clusterId: chosenMatch.dedup_cluster_id,
	});
	return {
		matched: true,
		action: "folded_self",
		canonicalArticleId: chosenMatch.id,
		clusterId: linked.clusterId,
		reason,
		score,
	};
}

// ============================================================================
// Layer 3: Semantic & Cross-Lingual Dedup (Workers AI bge-m3 + Vectorize + LLM)
// ============================================================================

export function buildSemanticCard(
	title: string,
	titleZh: string | null | undefined,
	plainOrExcerpt: string,
): string {
	const parts: string[] = [title.trim()];
	if (titleZh && titleZh.trim() && titleZh.trim() !== title.trim()) {
		parts.push(titleZh.trim());
	}
	const lead = htmlToPlainText(plainOrExcerpt || "").replace(/\s+/g, " ").trim().slice(0, 420);
	if (lead) parts.push(lead);
	return parts.join("\n").slice(0, 900);
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
	const len = Math.min(a.length, b.length);
	if (len === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < len; i++) {
		const va = a[i];
		const vb = b[i];
		dot += va * vb;
		normA += va * va;
		normB += vb * vb;
	}
	if (normA === 0 || normB === 0) return 0;
	return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export async function runLlmDedupTieBreaker(
	env: Env,
	settings: AppSettings,
	articleA: { title: string; excerpt: string },
	articleB: { title: string; excerpt: string },
): Promise<LlmTieBreakerVerdict | null> {
	try {
		const systemPrompt = `You are a strict RSS news deduplication classifier.
Compare Article A and Article B and return ONLY a valid JSON object:
{"verdict":"same_article|same_event|distinct","confidence":0.0,"reason":"<brief 10-word reason>"}
Definitions:
- "same_article": Exact repost, syndication, mirror, or direct translation of the same source article.
- "same_event": Different media outlets reporting the exact same breaking news event/announcement with no major new development.
- "distinct": Different topics, different issue/version numbers, follow-up updates with new facts, or broad roundup vs single story.`;

		const userPrompt = `Article A:
Title: ${articleA.title.slice(0, 160)}
Excerpt: ${articleA.excerpt.slice(0, 220)}

Article B:
Title: ${articleB.title.slice(0, 160)}
Excerpt: ${articleB.excerpt.slice(0, 220)}`;

		const { text } = await runLlmCompletion(
			env,
			settings,
			[
				{ role: "system", content: systemPrompt },
				{ role: "user", content: userPrompt },
			],
			{ maxTokens: 80, temperature: 0.05, jsonMode: true, enableThinking: false, timeoutMs: 15_000 },
		);

		const parsed = extractJsonObject(text);
		if (!parsed) return null;
		const verdictRaw = String(parsed.verdict || "").toLowerCase().trim();
		if (verdictRaw !== "same_article" && verdictRaw !== "same_event" && verdictRaw !== "distinct") {
			return null;
		}
		const conf = Number(parsed.confidence);
		return {
			verdict: verdictRaw,
			confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0.75,
			reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 120) : "",
		};
	} catch {
		return null;
	}
}

interface SemanticCandidateRow {
	id: string;
	feed_id: string;
	title: string;
	title_zh: string | null;
	url: string | null;
	canonical_url: string | null;
	author: string | null;
	excerpt: string;
	published_at: number;
	fulltext_status: FulltextStatus;
	dedup_cluster_id: string | null;
	is_starred: number;
	feed_type: FeedType;
	feed_tier: FeedTier;
	feed_url: string;
	feed_site_url: string | null;
	feed_source_role: SourceRole;
}

/**
 * Batched Layer 3 semantic deduplication (Workers AI `@cf/baai/bge-m3` + Cloudflare Vectorize
 * + optional Phase 3 gray-zone LLM tie-breaker).
 *
 * Gracefully no-ops if disabled, `strict` sensitivity, or `!env.VECTORIZE` / `!env.AI`
 * (or when Vectorize is unsimulated in local dev).
 * Solves Vectorize's <30s WAL eventual-consistency lag via in-batch pairwise cosine comparison.
 */
export async function runSemanticDedupBatch(
	env: Env,
	options: SemanticDedupBatchOptions = {},
): Promise<SemanticDedupBatchResult> {
	const settings = options.settings || (await getAppSettings(env));
	const sensitivity = normalizeDedupSensitivity(settings.dedup_sensitivity);

	if (settings.dedup_enabled === "false") {
		return { skippedReason: "dedup_disabled", embeddedCount: 0, queriedCount: 0, mergedCount: 0, promotedCount: 0, llmTieBreakerCalls: 0, upsertedCount: 0 };
	}
	if (settings.dedup_semantic_enabled === "false") {
		return { skippedReason: "semantic_disabled", embeddedCount: 0, queriedCount: 0, mergedCount: 0, promotedCount: 0, llmTieBreakerCalls: 0, upsertedCount: 0 };
	}
	if (sensitivity === "strict") {
		return { skippedReason: "strict_mode", embeddedCount: 0, queriedCount: 0, mergedCount: 0, promotedCount: 0, llmTieBreakerCalls: 0, upsertedCount: 0 };
	}
	if (!env.AI || !env.VECTORIZE) {
		return { skippedReason: "missing_bindings", embeddedCount: 0, queriedCount: 0, mergedCount: 0, promotedCount: 0, llmTieBreakerCalls: 0, upsertedCount: 0 };
	}

	const maxQueries = Math.max(0, Math.min(30, options.maxVectorizeQueries ?? 15));
	const maxCandidates = Math.max(0, Math.min(30, options.maxCandidates ?? maxQueries));
	if (maxCandidates === 0 || maxQueries === 0) {
		return { skippedReason: "budget_zero", embeddedCount: 0, queriedCount: 0, mergedCount: 0, promotedCount: 0, llmTieBreakerCalls: 0, upsertedCount: 0 };
	}

	const windowHours = parseBoundedInt(settings.dedup_window_hours, DEFAULT_DEDUP_WINDOW_HOURS, 12, 720);
	const now = Math.floor(Date.now() / 1000);
	const windowCutoff = now - windowHours * 3600;

	let rows: SemanticCandidateRow[] = [];
	if (options.candidateIds && options.candidateIds.length > 0) {
		const slice = options.candidateIds.slice(0, maxCandidates);
		const ph = slice.map(() => "?").join(",");
		const res = await env.DB.prepare(
			`SELECT a.id, a.feed_id, a.title, a.title_zh, a.url, a.canonical_url, a.author, a.excerpt,
			        a.published_at, a.fulltext_status, a.dedup_cluster_id, a.is_starred,
			        f.type AS feed_type, f.tier AS feed_tier, f.feed_url, f.site_url AS feed_site_url,
			        f.source_role AS feed_source_role
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.id IN (${ph})
			   AND a.semantic_state = 0
			   AND a.canonical_article_id IS NULL
			   AND a.is_muted = 0
			   AND a.is_disliked = 0
			   AND a.dedup_state != 'unmerged'
			   AND f.dedup_mode != 'disabled'
			 ORDER BY a.published_at DESC`,
		)
			.bind(...slice)
			.all<SemanticCandidateRow>();
		rows = res.results;
	} else {
		const res = await env.DB.prepare(
			`SELECT a.id, a.feed_id, a.title, a.title_zh, a.url, a.canonical_url, a.author, a.excerpt,
			        a.published_at, a.fulltext_status, a.dedup_cluster_id, a.is_starred,
			        f.type AS feed_type, f.tier AS feed_tier, f.feed_url, f.site_url AS feed_site_url,
			        f.source_role AS feed_source_role
			 FROM articles a
			 JOIN feeds f ON f.id = a.feed_id
			 WHERE a.semantic_state = 0
			   AND a.canonical_article_id IS NULL
			   AND a.is_muted = 0
			   AND a.is_disliked = 0
			   AND a.dedup_state != 'unmerged'
			   AND f.dedup_mode != 'disabled'
			   AND a.published_at >= ?
			 ORDER BY a.published_at DESC
			 LIMIT ?`,
		)
			.bind(windowCutoff, maxCandidates)
			.all<SemanticCandidateRow>();
		rows = res.results;
	}

	if (rows.length === 0) {
		return { embeddedCount: 0, queriedCount: 0, mergedCount: 0, promotedCount: 0, llmTieBreakerCalls: 0, upsertedCount: 0 };
	}

	// Separate roundup/short-stub items (mark semantic_state=2 so we don't waste embeddings on them)
	const eligible: SemanticCandidateRow[] = [];
	const skippedIds: string[] = [];
	for (const r of rows) {
		const cardText = `${r.title} ${r.excerpt || ""}`.trim();
		if (ROUNDUP_TITLE_RE.test(r.title) || r.feed_type === "newsletter" || countEffectiveWords(cardText) < 10) {
			skippedIds.push(r.id);
		} else {
			eligible.push(r);
		}
	}

	if (skippedIds.length > 0) {
		const stmts = chunkArray(skippedIds, 80).map((chunk) => {
			const ph = chunk.map(() => "?").join(",");
			return env.DB.prepare(`UPDATE articles SET semantic_state = 2 WHERE id IN (${ph}) AND semantic_state != 2`).bind(
				...chunk,
			);
		});
		await executeBatchChunked(env.DB, stmts);
	}

	if (eligible.length === 0) {
		return { embeddedCount: 0, queriedCount: 0, mergedCount: 0, promotedCount: 0, llmTieBreakerCalls: 0, upsertedCount: 0 };
	}

	// Build semantic cards & run 1 batched @cf/baai/bge-m3 call
	const cards = eligible.map((r) => buildSemanticCard(r.title, r.title_zh, r.excerpt));
	const langs = cards.map((card) => detectPrimaryLanguage(card));
	const qualityScores = eligible.map((r, idx) =>
		computeCanonicalQualityScore({
			sourceRole: r.feed_source_role,
			feedType: r.feed_type,
			feedTier: r.feed_tier,
			feedUrl: r.feed_url,
			feedSiteUrl: r.feed_site_url,
			articleUrl: r.canonical_url || r.url,
			fulltextStatus: r.fulltext_status,
			effectiveWords: countEffectiveWords(r.excerpt || ""),
			author: r.author,
			langHint: langs[idx],
			targetLanguage: settings.target_language,
		}),
	);

	let embeddings: number[][] = [];
	try {
		const aiRes = (await env.AI.run(EMBEDDING_MODEL, {
			text: cards,
			truncate_inputs: true,
		})) as { data?: number[][]; response?: number[][] };
		embeddings = aiRes?.data || aiRes?.response || [];
	} catch {
		return { skippedReason: "ai_unavailable", embeddedCount: 0, queriedCount: 0, mergedCount: 0, promotedCount: 0, llmTieBreakerCalls: 0, upsertedCount: 0 };
	}

	if (embeddings.length !== eligible.length) {
		return { skippedReason: "embedding_mismatch", embeddedCount: embeddings.length, queriedCount: 0, mergedCount: 0, promotedCount: 0, llmTieBreakerCalls: 0, upsertedCount: 0 };
	}

	const allowCrossLang = sensitivity === "aggressive";
	const llmTieBreakerEnabled = settings.dedup_llm_tiebreaker_enabled === "true";

	const evaluateSimilarity = async (
		sim: number,
		rowA: SemanticCandidateRow,
		langA: LanguageHint,
		rowB: { id: string; feed_id: string; title: string; excerpt: string },
		langB: LanguageHint,
	): Promise<{ matched: boolean; reason: DedupMatchReason; llmCalled: boolean }> => {
		if (rowA.feed_id === rowB.feed_id) return { matched: false, reason: "semantic", llmCalled: false };
		if (hasNumericOrSeriesConflict(rowA.title, rowB.title)) return { matched: false, reason: "semantic", llmCalled: false };

		const isCrossLang = langA !== "other" && langB !== "other" && langA !== langB;
		if (isCrossLang && !allowCrossLang) {
			return { matched: false, reason: "cross_lang_semantic", llmCalled: false };
		}

		const autoThreshold = isCrossLang ? 0.84 : 0.9;
		const grayThreshold = isCrossLang ? 0.76 : 0.82;
		const reason: DedupMatchReason = isCrossLang ? "cross_lang_semantic" : "semantic";

		if (sim >= autoThreshold) {
			return { matched: true, reason, llmCalled: false };
		}

		if (sim >= grayThreshold && llmTieBreakerEnabled) {
			const verdict = await runLlmDedupTieBreaker(
				env,
				settings,
				{ title: rowA.title, excerpt: rowA.excerpt },
				{ title: rowB.title, excerpt: rowB.excerpt },
			);
			const accept = verdict !== null && (verdict.verdict === "same_article" || verdict.verdict === "same_event");
			return { matched: accept, reason, llmCalled: true };
		}

		return { matched: false, reason, llmCalled: false };
	};

	const foldedInBatch = new Set<string>();
	let mergedCount = 0;
	let promotedCount = 0;
	let queriedCount = 0;
	let llmTieBreakerCalls = 0;

	// Step A: In-batch pairwise cosine comparison (defeats Vectorize WAL lag for same-tick bursts!)
	// Process in descending quality score order so strongest item stays canonical
	const indicesByQuality = eligible
		.map((_, i) => i)
		.sort((a, b) => qualityScores[b] - qualityScores[a] || eligible[a].published_at - eligible[b].published_at);

	const acceptedBatchIndices: number[] = [];
	for (const i of indicesByQuality) {
		const rowI = eligible[i];
		let matchedParentIdx: number | null = null;
		let matchedReason: DedupMatchReason = "semantic";
		let matchedScore = 0;

		for (const j of acceptedBatchIndices) {
			const rowJ = eligible[j];
			const sim = cosineSimilarity(embeddings[i], embeddings[j]);
			const evalRes = await evaluateSimilarity(sim, rowI, langs[i], rowJ, langs[j]);
			if (evalRes.llmCalled) llmTieBreakerCalls++;
			if (evalRes.matched && sim > matchedScore) {
				matchedParentIdx = j;
				matchedReason = evalRes.reason;
				matchedScore = sim;
			}
		}

		if (matchedParentIdx !== null) {
			const parent = eligible[matchedParentIdx];
			await linkAsDuplicate(env, {
				duplicateId: rowI.id,
				canonicalId: parent.id,
				reason: matchedReason,
				score: Number(matchedScore.toFixed(3)),
				clusterId: parent.dedup_cluster_id,
			});
			foldedInBatch.add(rowI.id);
			mergedCount++;
		} else {
			acceptedBatchIndices.push(i);
		}
	}

	// Step B: Query Vectorize for surviving batch items (bounded by maxQueries)
	const vectorsToUpsert: VectorizeVector[] = [];
	const markedIndexedIds: string[] = [];
	let vectorizeFailed = false;

	for (const i of acceptedBatchIndices) {
		if (queriedCount >= maxQueries) break;
		const row = eligible[i];
		const vec = embeddings[i];
		let queryRes: VectorizeMatches;
		try {
			queriedCount++;
			queryRes = await env.VECTORIZE.query(vec, {
				topK: 8,
				filter: { published_at: { $gte: windowCutoff } },
				returnMetadata: "indexed",
			});
		} catch {
			vectorizeFailed = true;
			break;
		}

		const candidateMatchIds = (queryRes.matches || [])
			.filter((m) => m.id !== row.id && m.score >= 0.76)
			.map((m) => ({ id: m.id, score: m.score }));

		let mergedAgainstHistory = false;
		if (candidateMatchIds.length > 0) {
			const ids = candidateMatchIds.map((m) => m.id);
			const ph = ids.map(() => "?").join(",");
			const [histRes, exRes] = await Promise.all([
				env.DB.prepare(
					`SELECT a.id, a.feed_id, a.title, a.title_zh, a.url, a.canonical_url, a.author, a.excerpt,
					        a.published_at, a.fulltext_status, a.dedup_cluster_id, a.is_starred,
					        f.type AS feed_type, f.tier AS feed_tier, f.feed_url, f.site_url AS feed_site_url,
					        f.source_role AS feed_source_role
					 FROM articles a
					 JOIN feeds f ON f.id = a.feed_id
					 WHERE a.id IN (${ph})
					   AND a.canonical_article_id IS NULL
					   AND a.is_muted = 0
					   AND a.dedup_state != 'unmerged'
					   AND f.dedup_mode != 'disabled'`,
				)
					.bind(...ids)
					.all<SemanticCandidateRow>(),
				env.DB.prepare(
					`SELECT article_id_a, article_id_b FROM dedup_exclusions
					 WHERE (article_id_a = ? AND article_id_b IN (${ph}))
					    OR (article_id_b = ? AND article_id_a IN (${ph}))`,
				)
					.bind(row.id, ...ids, row.id, ...ids)
					.all<{ article_id_a: string; article_id_b: string }>(),
			]);

			const exSet = new Set(exRes.results.map((e) => `${e.article_id_a}:${e.article_id_b}`));
			const histById = new Map(histRes.results.map((h) => [h.id, h]));

			for (const cand of candidateMatchIds) {
				const hist = histById.get(cand.id);
				if (!hist) continue;
				const [aId, bId] = orderedPair(row.id, hist.id);
				if (exSet.has(`${aId}:${bId}`)) continue;

				const histLang = detectPrimaryLanguage(`${hist.title}\n${hist.excerpt || ""}`);
				const evalRes = await evaluateSimilarity(cand.score, row, langs[i], hist, histLang);
				if (evalRes.llmCalled) llmTieBreakerCalls++;
				if (!evalRes.matched) continue;

				const histQuality = computeCanonicalQualityScore({
					sourceRole: hist.feed_source_role,
					feedType: hist.feed_type,
					feedTier: hist.feed_tier,
					feedUrl: hist.feed_url,
					feedSiteUrl: hist.feed_site_url,
					articleUrl: hist.canonical_url || hist.url,
					fulltextStatus: hist.fulltext_status,
					effectiveWords: countEffectiveWords(hist.excerpt || ""),
					author: hist.author,
					langHint: histLang,
					targetLanguage: settings.target_language,
				});

				const semanticScore = Number(cand.score.toFixed(3));
				let promotedOverHist = false;
				if (qualityScores[i] >= histQuality + DEDUP_HYSTERESIS_THRESHOLD && hist.is_starred === 0) {
					const prom = await promoteClusterCanonical(env, row.id, {
						replaceCanonicalId: hist.id,
						reason: evalRes.reason,
						score: semanticScore,
					});
					if (prom.promoted) {
						promotedOverHist = true;
						promotedCount++;
						mergedCount++;
						// New canonical gets indexed in Vectorize
						vectorsToUpsert.push({
							id: row.id,
							values: vec,
							metadata: { published_at: row.published_at, feed_id: row.feed_id, lang: langs[i] },
						});
						markedIndexedIds.push(row.id);
					}
				}
				if (!promotedOverHist) {
					await linkAsDuplicate(env, {
						duplicateId: row.id,
						canonicalId: hist.id,
						reason: evalRes.reason,
						score: semanticScore,
						clusterId: hist.dedup_cluster_id,
					});
					mergedCount++;
				}

				mergedAgainstHistory = true;
				break;
			}
		}

		if (!mergedAgainstHistory) {
			vectorsToUpsert.push({
				id: row.id,
				values: vec,
				metadata: { published_at: row.published_at, feed_id: row.feed_id, lang: langs[i] },
			});
			markedIndexedIds.push(row.id);
		}
	}

	let upsertedCount = 0;
	if (!vectorizeFailed && vectorsToUpsert.length > 0) {
		try {
			await env.VECTORIZE.upsert(vectorsToUpsert);
			upsertedCount = vectorsToUpsert.length;
		} catch {
			vectorizeFailed = true;
		}
	}

	if (!vectorizeFailed && markedIndexedIds.length > 0) {
		const stmts = chunkArray(markedIndexedIds, 80).map((chunk) => {
			const ph = chunk.map(() => "?").join(",");
			return env.DB.prepare(`UPDATE articles SET semantic_state = 1 WHERE id IN (${ph}) AND semantic_state != 1`).bind(
				...chunk,
			);
		});
		await executeBatchChunked(env.DB, stmts);
	}

	return {
		...(vectorizeFailed ? { skippedReason: "vectorize_unavailable" } : {}),
		embeddedCount: eligible.length,
		queriedCount,
		mergedCount,
		promotedCount,
		llmTieBreakerCalls,
		upsertedCount,
	};
}

/**
 * Daily TTL pruning for Vectorize (default 7 days) to keep stored & queried dimensions
 * cleanly inside Workers Free (5M stored / 30M queried) and Paid (10M / 50M) allowances.
 */
export async function pruneExpiredDedupVectors(
	env: Env,
	retentionDays = 7,
): Promise<PruneDedupVectorsResult> {
	if (!env.VECTORIZE) {
		return { deletedCount: 0, skippedReason: "missing_binding" };
	}

	const cutoff = Math.floor(Date.now() / 1000) - Math.max(1, retentionDays) * 86400;
	const { results } = await env.DB.prepare(
		`SELECT id FROM articles
		 WHERE semantic_state = 1 AND published_at < ?
		 ORDER BY published_at ASC
		 LIMIT 500`,
	)
		.bind(cutoff)
		.all<{ id: string }>();

	if (results.length === 0) {
		return { deletedCount: 0 };
	}

	const ids = results.map((r) => r.id);
	let deletedCount = 0;
	for (const chunk of chunkArray(ids, 100)) {
		try {
			await env.VECTORIZE.deleteByIds(chunk);
			const stmts = chunkArray(chunk, 80).map((sub) => {
				const ph = sub.map(() => "?").join(",");
				return env.DB.prepare(`UPDATE articles SET semantic_state = 2 WHERE id IN (${ph}) AND semantic_state != 2`).bind(
					...sub,
				);
			});
			await executeBatchChunked(env.DB, stmts);
			deletedCount += chunk.length;
		} catch {
			return { deletedCount, skippedReason: "vectorize_unavailable" };
		}
	}

	return { deletedCount };
}

// ============================================================================
// Backfill: Chunked, Cursor-Paginated Deduplication for Existing Articles
// ============================================================================

export async function runDedupBackfill(
	env: Env,
	options: DedupBackfillOptions = {},
): Promise<DedupBackfillResult> {
	const settings = options.settings || (await getAppSettings(env));
	const days = Math.min(90, Math.max(1, Math.round(options.days ?? 7)));
	const dryRun = Boolean(options.dryRun);
	const limit = Math.min(200, Math.max(10, Math.round(options.limit ?? 150)));
	const cutoff = Math.floor(Date.now() / 1000) - days * 86400;

	// Cursor format: "<published_at>:<id>" (descending pagination)
	let cursorTs: number | null = null;
	let cursorId: string | null = null;
	if (options.cursor && options.cursor.includes(":")) {
		const sep = options.cursor.indexOf(":");
		const parsedTs = Number.parseInt(options.cursor.slice(0, sep), 10);
		const parsedId = options.cursor.slice(sep + 1);
		if (Number.isFinite(parsedTs) && parsedId) {
			cursorTs = parsedTs;
			cursorId = parsedId;
		}
	}

	const querySql =
		cursorTs !== null && cursorId !== null
			? `SELECT a.id, a.feed_id, a.guid, a.url, a.title, a.title_zh, a.author, a.published_at, a.fetched_at,
			          a.excerpt, a.fulltext_status, a.canonical_url, a.canonical_url_hash, a.norm_title_hash,
			          a.content_hash, a.simhash_hi, a.simhash_lo, a.comments_url, a.canonical_article_id,
			          a.dedup_state, a.is_starred, a.is_read, a.is_boosted,
			          f.type AS feed_type, f.tier AS feed_tier, f.feed_url, f.site_url AS feed_site_url,
			          f.dedup_mode AS feed_dedup_mode, f.source_role AS feed_source_role
			   FROM articles a
			   JOIN feeds f ON f.id = a.feed_id
			   WHERE a.published_at >= ?
			     AND a.is_muted = 0
			     AND a.canonical_article_id IS NULL
			     AND a.dedup_state != 'unmerged'
			     AND (a.published_at < ? OR (a.published_at = ? AND a.id < ?))
			   ORDER BY a.published_at DESC, a.id DESC
			   LIMIT ?`
			: `SELECT a.id, a.feed_id, a.guid, a.url, a.title, a.title_zh, a.author, a.published_at, a.fetched_at,
			          a.excerpt, a.fulltext_status, a.canonical_url, a.canonical_url_hash, a.norm_title_hash,
			          a.content_hash, a.simhash_hi, a.simhash_lo, a.comments_url, a.canonical_article_id,
			          a.dedup_state, a.is_starred, a.is_read, a.is_boosted,
			          f.type AS feed_type, f.tier AS feed_tier, f.feed_url, f.site_url AS feed_site_url,
			          f.dedup_mode AS feed_dedup_mode, f.source_role AS feed_source_role
			   FROM articles a
			   JOIN feeds f ON f.id = a.feed_id
			   WHERE a.published_at >= ?
			     AND a.is_muted = 0
			     AND a.canonical_article_id IS NULL
			     AND a.dedup_state != 'unmerged'
			   ORDER BY a.published_at DESC, a.id DESC
			   LIMIT ?`;

	const binds =
		cursorTs !== null && cursorId !== null ? [cutoff, cursorTs, cursorTs, cursorId, limit] : [cutoff, limit];

	const { results: rows } = await env.DB.prepare(querySql)
		.bind(...binds)
		.all<{
			id: string;
			feed_id: string;
			guid: string;
			url: string | null;
			title: string;
			title_zh: string | null;
			author: string | null;
			published_at: number;
			fetched_at: number;
			excerpt: string;
			fulltext_status: FulltextStatus;
			canonical_url: string | null;
			canonical_url_hash: string | null;
			norm_title_hash: string | null;
			content_hash: string | null;
			simhash_hi: number | null;
			simhash_lo: number | null;
			comments_url: string | null;
			canonical_article_id: string | null;
			dedup_state: DedupState;
			is_starred: number;
			is_read: number;
			is_boosted: number;
			feed_type: FeedType;
			feed_tier: FeedTier;
			feed_url: string;
			feed_site_url: string | null;
			feed_dedup_mode: DedupMode;
			feed_source_role: SourceRole;
		}>();

	if (rows.length === 0) {
		return { scanned: 0, fingerprinted: 0, merged: 0, clusters_created: 0, dry_run: dryRun, next_cursor: null, done: true };
	}

	const feedsById = new Map<string, DedupFeedMeta>();
	const incoming: DedupIncomingItem[] = [];
	const fpUpdateStatements: D1PreparedStatement[] = [];
	let fingerprinted = 0;

	for (const r of rows) {
		if (!feedsById.has(r.feed_id)) {
			feedsById.set(r.feed_id, {
				id: r.feed_id,
				type: r.feed_type,
				tier: r.feed_tier,
				feed_url: r.feed_url,
				site_url: r.feed_site_url,
				dedup_mode: r.feed_dedup_mode,
				source_role: r.feed_source_role,
			});
		}
		incoming.push({
			id: r.id,
			feedId: r.feed_id,
			guid: r.guid,
			url: r.url,
			commentsUrl: r.comments_url,
			title: r.title,
			titleZh: r.title_zh,
			author: r.author,
			publishedAt: r.published_at,
			fetchedAt: r.fetched_at,
			contentHtml: `<p>${r.excerpt || ""}</p>`,
			fulltextStatus: r.fulltext_status,
			isStarred: r.is_starred,
			isRead: r.is_read,
			isBoosted: r.is_boosted,
		});
	}

	const batchResult = await matchAndClusterBatch(env, incoming, feedsById, settings);

	// Persist missing fingerprints
	for (const r of rows) {
		const fp = batchResult.fingerprints.get(r.id);
		if (!fp) continue;
		const needsFp =
			(fp.canonicalUrlHash && !r.canonical_url_hash) ||
			(fp.normTitleHash && !r.norm_title_hash) ||
			(fp.contentHash && !r.content_hash) ||
			(fp.simhashHi !== null && r.simhash_hi === null) ||
			(fp.commentsUrl && !r.comments_url);
		if (needsFp) {
			fingerprinted++;
			if (!dryRun) {
				fpUpdateStatements.push(
					env.DB.prepare(
						`UPDATE articles
						 SET canonical_url = COALESCE(canonical_url, ?),
						     canonical_url_hash = COALESCE(canonical_url_hash, ?),
						     norm_title_hash = COALESCE(norm_title_hash, ?),
						     content_hash = COALESCE(content_hash, ?),
						     simhash_hi = COALESCE(simhash_hi, ?),
						     simhash_lo = COALESCE(simhash_lo, ?),
						     comments_url = COALESCE(comments_url, ?)
						 WHERE id = ?`,
					).bind(
						fp.canonicalUrl,
						fp.canonicalUrlHash,
						fp.normTitleHash,
						fp.contentHash,
						fp.simhashHi,
						fp.simhashLo,
						fp.commentsUrl,
						r.id,
					),
				);
			}
		}
	}

	if (!dryRun && fpUpdateStatements.length > 0) {
		await executeBatchChunked(env.DB, fpUpdateStatements);
	}

	const createdClusters = new Set<string>();
	const canonicalRedirect = new Map<string, string>();
	let merged = 0;

	const resolveCanonical = (id: string): string => {
		let cur = id;
		const seen = new Set<string>();
		while (canonicalRedirect.has(cur) && !seen.has(cur)) {
			seen.add(cur);
			cur = canonicalRedirect.get(cur)!;
		}
		return cur;
	};

	for (const [dupId, decision] of batchResult.decisions.entries()) {
		// Invariant: never fold a starred item during backfill without preserving it
		const dupRow = rows.find((r) => r.id === dupId);
		if (dupRow?.is_starred === 1 && !decision.promoteNewcomer) continue;

		const targetCanonicalId = resolveCanonical(decision.matchedArticleId);
		if (targetCanonicalId === dupId) continue;

		createdClusters.add(decision.clusterId);
		merged++;

		if (!dryRun) {
			if (decision.promoteNewcomer) {
				const prom = await promoteClusterCanonical(env, dupId, {
					replaceCanonicalId: targetCanonicalId,
					reason: decision.reason,
					score: decision.score,
				});
				if (prom.promoted) {
					canonicalRedirect.set(targetCanonicalId, dupId);
				} else if (dupRow?.is_starred !== 1) {
					await linkAsDuplicate(env, {
						duplicateId: dupId,
						canonicalId: targetCanonicalId,
						reason: decision.reason,
						score: decision.score,
						clusterId: decision.clusterId,
					});
				}
			} else {
				await linkAsDuplicate(env, {
					duplicateId: dupId,
					canonicalId: targetCanonicalId,
					reason: decision.reason,
					score: decision.score,
					clusterId: decision.clusterId,
				});
			}
		}
	}

	const last = rows[rows.length - 1];
	const done = rows.length < limit;
	const nextCursor = done ? null : `${last.published_at}:${last.id}`;

	return {
		scanned: rows.length,
		fingerprinted,
		merged,
		clusters_created: createdClusters.size,
		dry_run: dryRun,
		next_cursor: nextCursor,
		done,
	};
}
