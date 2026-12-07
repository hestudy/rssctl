import {
	AlertTriangle,
	ArrowLeft,
	ArrowRight,
	ArrowUpRight,
	BookOpen,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	Circle,
	CircleCheck,
	Contrast,
	ExternalLink,
	FileText,
	Globe,
	Headphones,
	ImageOff,
	Languages,
	Layers,
	List,
	Loader2,
	Mail,
	Maximize2,
	MessageSquare,
	Minimize2,
	PanelLeftClose,
	PanelLeftOpen,
	PanelRightClose,
	PanelRightOpen,
	Pause,
	Play,
	RefreshCw,
	RotateCcw,
	RotateCw,
	Rss,
	Sparkles,
	Star,
	Sun,
	ThumbsDown,
	Type,
	Unlink,
	X,
	ZoomIn,
	ZoomOut,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	AiContentType,
	AiScoreFlag,
	ArticleDetail,
	ArticleSummarizeMode,
	DedupMatchReason,
	DigestArticleContext,
	FulltextStatus,
	TranslationSegment,
} from "../../shared/types";
import { api, formatRelativeTime } from "../lib/api";
import { highlightCodeBlocks, normalizeCodeLanguage } from "../lib/highlight";
import { articleTelemetry } from "../lib/telemetry";
import { renderInline } from "../lib/markdown";
import { scrollSmooth, usePresence } from "../lib/motion";
import {
	applySingleBlockTranslation,
	buildNormalizedArticleHtml,
	buildRetryImageUrl,
	extractCleanOriginalImageUrl,
	extractImageHost,
	getReaderProseClasses,
	getReaderSurfaceClass,
	hashString,
	isLikelyTrackerOrTinyImage,
	isProxyImageUrl,
	isSvgImageUrl,
	loadReaderPreferences,
	type ReaderDarkImageMode,
	type ReaderFontFamily,
	type ReaderFontSize,
	type ReaderLineHeight,
	type ReaderPaperTheme,
	type ReaderPreferences,
	type ReaderWidth,
	sanitizeReaderPreferences,
	saveReaderPreferences,
	syncInPlaceTranslations,
} from "../lib/reader-dom";

type ReadingMode = "original" | "bilingual" | "translated";
type ActiveMenu = "typo" | "toc" | "fetch" | null;
type LightboxImageEffect = "none" | "light-bg" | "invert";

interface TocItem {
	id: string;
	text: string;
	level: 0 | 1 | 2;
	tagLevel: 1 | 2 | 3 | 4;
}

interface GalleryImage {
	src: string;
	originalSrc: string | null;
	alt: string;
	caption: string;
	isAlreadyLoaded: boolean;
}

export interface ArticleReaderProps {
	article: ArticleDetail | null;
	isLoading: boolean;
	error?: string | null;
	onBack?: () => void;
	hasPrev?: boolean;
	hasNext?: boolean;
	onPrev?: () => void;
	onNext?: () => void;
	onToggleRead: (article: ArticleDetail) => void;
	onToggleStar: (article: ArticleDetail) => void;
	onToggleDislike: (article: ArticleDetail) => void;
	onArticleUpdated: () => void;
	onSummarize?: (mode?: ArticleSummarizeMode) => void | Promise<void>;
	onNotify: (msg: string, tone?: "info" | "error") => void;
	instantSwitch?: boolean;
	nextArticle?: { id: string; title: string; feed_title?: string | null } | null;
	prevArticle?: { id: string; title: string } | null;
	onSelectArticle?: (articleId: string) => void;
	onMarkReadAndNext?: () => void;
	onSearchTag?: (tag: string) => void;
	onUnmergeArticle?: (articleId: string) => Promise<void> | void;
	onPromoteArticle?: (articleId: string) => Promise<void> | void;
	isMutatingCluster?: boolean;
	sidebarCollapsed?: boolean;
	onToggleSidebar?: () => void;
	focusMode?: boolean;
	onToggleFocusMode?: () => void;
	digestContext?: DigestArticleContext | null;
	readerPrefs?: ReaderPreferences;
	onReaderPrefsChange?: (prefs: ReaderPreferences) => void;
}

// Session-level scroll memory (capped at 50 most recent articles)
const ARTICLE_SCROLL_MEMORY = new Map<string, number>();
const MAX_SCROLL_MEMORY_ENTRIES = 50;

function saveArticleScrollTop(articleId: string, scrollTop: number): void {
	if (!articleId) return;
	if (ARTICLE_SCROLL_MEMORY.has(articleId)) {
		ARTICLE_SCROLL_MEMORY.delete(articleId);
	}
	ARTICLE_SCROLL_MEMORY.set(articleId, Math.max(0, Math.round(scrollTop)));
	if (ARTICLE_SCROLL_MEMORY.size > MAX_SCROLL_MEMORY_ENTRIES) {
		const oldestKey = ARTICLE_SCROLL_MEMORY.keys().next().value;
		if (oldestKey !== undefined) {
			ARTICLE_SCROLL_MEMORY.delete(oldestKey);
		}
	}
}

const CODE_COLLAPSE_LINE_THRESHOLD = 35;
const PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;

const CONTENT_TYPE_LABELS: Record<AiContentType, string> = {
	news: "快讯",
	release: "发布",
	engineering: "工程",
	tutorial: "教程",
	opinion: "观点",
	research: "研究",
	roundup: "汇总",
	other: "综合",
};

const SCORE_FLAG_LABELS: Record<AiScoreFlag, string> = {
	rehashed_news: "二手转述",
	promotional: "推广倾向",
	thin_evidence: "论据薄弱",
	clickbait: "标题党",
	truncated_snippet: "仅摘要片段",
	duplicate_coverage: "重复报道",
};

const DEDUP_MATCH_REASON_LABELS: Record<DedupMatchReason, string> = {
	exact_url: "同链接",
	canonical_link: "规范链接",
	content_hash: "正文指纹",
	title_sim: "标题相似",
	simhash: "文本指纹",
	semantic: "语义聚合",
	cross_lang_semantic: "跨语言聚合",
	manual: "手动合并",
};

const SIBLING_FULLTEXT_LABELS: Record<FulltextStatus, string> = {
	fetched: "已抓全文",
	browser: "Browser 全文",
	email: "邮件原文",
	rss: "RSS 摘要",
	failed: "抓取失败",
};

const LANGUAGE_LABELS: Record<string, string> = {
	js: "JavaScript",
	javascript: "JavaScript",
	jsx: "JSX",
	ts: "TypeScript",
	typescript: "TypeScript",
	tsx: "TSX",
	py: "Python",
	python: "Python",
	rb: "Ruby",
	ruby: "Ruby",
	rs: "Rust",
	rust: "Rust",
	go: "Go",
	sh: "Shell",
	bash: "Bash",
	zsh: "Zsh",
	shell: "Shell",
	yml: "YAML",
	yaml: "YAML",
	json: "JSON",
	jsonc: "JSONC",
	html: "HTML",
	xml: "XML",
	css: "CSS",
	scss: "SCSS",
	sql: "SQL",
	md: "Markdown",
	markdown: "Markdown",
	cpp: "C++",
	c: "C",
	cs: "C#",
	csharp: "C#",
	java: "Java",
	kt: "Kotlin",
	kotlin: "Kotlin",
	swift: "Swift",
	php: "PHP",
	dockerfile: "Dockerfile",
	docker: "Docker",
	toml: "TOML",
	ini: "INI",
	diff: "Diff",
	graphql: "GraphQL",
	plaintext: "TEXT",
};

const PAPER_THEME_OPTIONS: Array<{
	value: ReaderPaperTheme;
	label: string;
	swatchClass: string;
}> = [
	{ value: "auto", label: "跟随", swatchClass: "bg-gradient-to-br from-white via-stone-100 to-stone-800" },
	{ value: "light", label: "纯白", swatchClass: "bg-white" },
	{ value: "sepia", label: "暖纸", swatchClass: "bg-[#f6f1e6]" },
	{ value: "dark", label: "暗灰", swatchClass: "bg-stone-900" },
	{ value: "oled", label: "纯黑", swatchClass: "bg-black" },
];

const FONT_SIZE_ORDER: ReaderFontSize[] = ["xs", "sm", "md", "lg", "xl"];

const TRUNCATED_TAIL_PATTERN =
	/(?:阅读全文|查看原文|继续阅读|展开全文|点击阅读原文|read\s+more|continue\s+reading|view\s+full\s+article|read\s+the\s+full(?:\s+(?:article|post|story))?)[\s.…→↗»>]*$/i;

function getScoreTierLabel(score: number): string {
	if (score >= 5) return "5/5 必读";
	if (score === 4) return "4/5 推荐";
	if (score === 3) return "3/5 常规";
	return `${score}/5 略读`;
}

function getScorePillClass(score: number, paperTheme: ReaderPaperTheme): string {
	const mode = resolvePaperTone(paperTheme);
	const isLightPaper = mode === "light" || mode === "sepia";
	const isDarkPaper = mode === "dark";

	if (score >= 5) {
		return "bg-gradient-to-r from-amber-500 to-yellow-500 text-white shadow-2xs ring-1 ring-amber-400/50 hover:from-amber-600 hover:to-yellow-600";
	}
	if (score === 4) {
		return "bg-orange-500 text-white hover:bg-orange-600";
	}
	if (score === 3) {
		if (mode === "sepia") return "bg-[#e3d3b6] text-[#4e4033] hover:bg-[#dac6a3]";
		if (isLightPaper) return "bg-stone-200/85 text-stone-700 hover:bg-stone-300/80";
		if (isDarkPaper) return "bg-stone-800 text-stone-200 ring-1 ring-stone-700 hover:bg-stone-700";
		return "bg-stone-200/85 text-stone-700 hover:bg-stone-300/80 dark:bg-stone-800 dark:text-stone-200 dark:ring-1 dark:ring-stone-700 dark:hover:bg-stone-700";
	}
	if (mode === "sepia") return "bg-[#e8dcc6]/80 text-[#736354] hover:bg-[#dfd0b5]";
	if (isLightPaper) return "bg-slate-200/75 text-slate-600 hover:bg-slate-200";
	if (isDarkPaper) return "bg-slate-800/80 text-slate-400 hover:bg-slate-800";
	return "bg-slate-200/75 text-slate-600 hover:bg-slate-200 dark:bg-slate-800/80 dark:text-slate-400 dark:hover:bg-slate-800";
}

function formatCodeLanguageLabel(rawToken: string | null | undefined): string {
	if (!rawToken) return "CODE";
	const lower = rawToken.trim().toLowerCase();
	if (!lower) return "CODE";
	return LANGUAGE_LABELS[lower] || LANGUAGE_LABELS[normalizeCodeLanguage(lower) || ""] || lower.toUpperCase();
}

function detectCodeLanguage(pre: HTMLPreElement): string {
	const code = pre.querySelector("code");
	const hljsLang = code?.dataset.hljsLang;
	if (hljsLang) return formatCodeLanguageLabel(hljsLang);

	const combined = `${code?.getAttribute("data-lang") || ""} ${code?.className || ""} ${pre.getAttribute("data-lang") || ""} ${pre.className || ""}`;
	const match = combined.match(/(?:language|lang)-([a-z0-9_+#.-]+)/i);
	if (match?.[1]) {
		return formatCodeLanguageLabel(match[1]);
	}
	const normalized = normalizeCodeLanguage(combined);
	if (normalized) return formatCodeLanguageLabel(normalized);
	return "CODE";
}

function stripHtmlForStats(html: string, stripPre = true): string {
	let out = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ");
	if (stripPre) {
		out = out.replace(/<pre[\s\S]*?<\/pre>/gi, " ");
	}
	return out
		.replace(/<[^>]+>/g, " ")
		.replace(/&[a-z#0-9]+;/gi, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function estimateReadingStats(html: string): { wordCount: number; minutes: number; plainTail: string } {
	if (!html) return { wordCount: 0, minutes: 1, plainTail: "" };
	const plain = stripHtmlForStats(html, true);
	if (!plain) return { wordCount: 0, minutes: 1, plainTail: "" };
	const cjkCount = (plain.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
	const withoutCjk = plain.replace(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, " ");
	const latinCount = (withoutCjk.match(/[A-Za-z0-9]+(?:['’.-][A-Za-z0-9]+)*/g) || []).length;
	const wordCount = cjkCount + latinCount;
	const minutes = Math.max(1, Math.round(cjkCount / 360 + latinCount / 220));
	const plainTail = plain.slice(-140);
	return { wordCount, minutes, plainTail };
}

function extractDisplayHostname(rawUrl?: string | null): string {
	if (!rawUrl || !rawUrl.trim()) return "";
	try {
		const parsed = new URL(rawUrl.trim());
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
		return parsed.hostname.replace(/^www\./i, "");
	} catch {
		return "";
	}
}

function isAudioEnclosure(url?: string | null, type?: string | null): boolean {
	if (!url || !url.trim()) return false;
	const trimmedUrl = url.trim();
	if (!/^https?:\/\//i.test(trimmedUrl)) return false;
	if (type && /^audio\//i.test(type.trim())) return true;
	return /\.(?:mp3|m4a|aac|ogg|opus|wav|flac)(?:[?#]|$)/i.test(trimmedUrl);
}

function formatAudioDuration(totalSeconds: number): string {
	if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return "00:00";
	const rounded = Math.floor(totalSeconds);
	const hours = Math.floor(rounded / 3600);
	const mins = Math.floor((rounded % 3600) / 60);
	const secs = rounded % 60;
	const mm = String(mins).padStart(2, "0");
	const ss = String(secs).padStart(2, "0");
	return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
	if (!container) return [];
	return Array.from(
		container.querySelectorAll<HTMLElement>(
			'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
		),
	).filter((el) => !el.hasAttribute("inert") && el.offsetParent !== null);
}

type EffectivePaperTone = "light" | "sepia" | "dark" | "auto";

interface PaperPalette {
	newsletterBadge: string;
	aiCard: string;
	aiHeaderBtn: string;
	aiContentTypeBadge: string;
	aiDeepBadge: string;
	aiActionBtn: string;
	aiDeepActionBtn: string;
	aiBreakdownBox: string;
	aiSubscoreTrack: string;
	aiFlagBadge: string;
	aiStaleBanner: string;
	aiInlineCode: string;
	aiTagBtn: string;
	aiTagStatic: string;
	aiEntityChip: string;
	aiPointsBorder: string;
	aiSkeletonBar: string;
	aiErrorText: string;
	aiRetryBtn: string;
	trBar: string;
	trBarText: string;
	trRetranslateBtn: string;
	trProgressTrack: string;
	starredEndBtn: string;
	dedupCard: string;
	dedupDivider: string;
	dedupBadge: string;
	dedupBanner: string;
	dedupActionBtn: string;
	dedupDangerBtn: string;
	digestCard: string;
	digestTitle: string;
}

function resolvePaperTone(paperTheme: ReaderPaperTheme): EffectivePaperTone {
	if (paperTheme === "sepia") return "sepia";
	if (paperTheme === "light") return "light";
	if (paperTheme === "dark" || paperTheme === "oled") return "dark";
	return "auto";
}

function getPaperPalette(paperTheme: ReaderPaperTheme): PaperPalette {
	const tone = resolvePaperTone(paperTheme);
	if (tone === "sepia") {
		return {
			newsletterBadge: "bg-amber-600/15 text-amber-900",
			aiCard: "border-[#dfc9a4] bg-[#efe5d2]/85",
			aiHeaderBtn: "text-orange-800 hover:text-orange-950",
			aiContentTypeBadge: "border border-[#d8c199] bg-[#f8f3e8] text-[#665442]",
			aiDeepBadge: "bg-indigo-600/14 text-indigo-900 ring-1 ring-indigo-600/20",
			aiActionBtn:
				"border border-[#dcc59e] bg-[#f8f3e8]/90 text-[#5e4c3b] hover:border-orange-400 hover:text-orange-900",
			aiDeepActionBtn: "border border-indigo-600/25 bg-indigo-600/10 text-indigo-900 hover:bg-indigo-600/18",
			aiBreakdownBox: "border-[#dfc9a4] bg-[#f7f0e2]/90 text-[#57493c]",
			aiSubscoreTrack: "bg-[#dfd0b5]",
			aiFlagBadge: "border border-amber-700/25 bg-amber-600/12 text-amber-900",
			aiStaleBanner:
				"border-[#d9be8e] bg-[#f8f2e4] text-amber-900 hover:border-orange-500/50 hover:bg-[#f4ebd6]",
			aiInlineCode: "[&_code]:bg-[#e2d2b5]/75 [&_code]:text-[#4a3929]",
			aiTagBtn:
				"border border-[#e0cda9] bg-[#f8f3e8] text-[#57493c] hover:bg-orange-600/15 hover:text-orange-900",
			aiTagStatic: "border border-[#e0cda9] bg-[#f8f3e8] text-[#57493c]",
			aiEntityChip: "border border-[#d6c29d] bg-[#f4ebd9] text-[#5d4c3b] hover:border-orange-400 hover:text-orange-900",
			aiPointsBorder: "border-[#dfc9a4]",
			aiSkeletonBar: "bg-[#dcc7a2]/75",
			aiErrorText: "text-rose-800",
			aiRetryBtn: "bg-rose-600/14 text-rose-800 hover:bg-rose-600/22",
			trBar: "border-sky-700/20 bg-[#e7f1f5]/95",
			trBarText: "text-sky-900",
			trRetranslateBtn: "hover:text-sky-700",
			trProgressTrack: "bg-sky-700/15",
			starredEndBtn: "border-amber-600/45 bg-amber-600/12 text-amber-900",
			dedupCard: "border-[#dfd0b5] bg-[#f4ecdd]/85 text-[#4e4033]",
			dedupDivider: "border-[#e0cfa9]",
			dedupBadge: "bg-[#e7d8bc]/80 text-[#5c4b3b]",
			dedupBanner: "border-[#d8bc8a] bg-[#f6ebd7] text-[#634824]",
			dedupActionBtn: "border-[#d8c199] bg-[#fbf7ef] text-[#57493c] hover:border-orange-400 hover:text-orange-900",
			dedupDangerBtn: "border-[#dfc9a4] bg-[#fbf7ef] text-rose-800 hover:border-rose-400 hover:bg-rose-50/70",
			digestCard: "border-[#d8c199] bg-[#f4ebd9]/90 text-[#4e4033]",
			digestTitle: "text-orange-900",
		};
	}
	if (tone === "light") {
		return {
			newsletterBadge: "bg-amber-100 text-amber-900",
			aiCard: "border-orange-200/80 bg-orange-50/70",
			aiHeaderBtn: "text-orange-800 hover:text-orange-900",
			aiContentTypeBadge: "border border-stone-200/90 bg-white/95 text-stone-600",
			aiDeepBadge: "bg-indigo-100 text-indigo-800 ring-1 ring-indigo-200",
			aiActionBtn:
				"border border-orange-200/80 bg-white/95 text-stone-600 hover:border-orange-300 hover:text-orange-800",
			aiDeepActionBtn: "border border-indigo-200/90 bg-indigo-50/90 text-indigo-700 hover:bg-indigo-100/90",
			aiBreakdownBox: "border-orange-200/70 bg-white/85 text-stone-700",
			aiSubscoreTrack: "bg-stone-200/80",
			aiFlagBadge: "border border-amber-300/80 bg-amber-50 text-amber-800",
			aiStaleBanner:
				"border-amber-300/80 bg-amber-50/90 text-amber-900 hover:border-orange-400 hover:bg-amber-100/75",
			aiInlineCode: "[&_code]:bg-stone-200/70 [&_code]:text-stone-800",
			aiTagBtn: "border border-orange-200/60 bg-white/95 text-stone-700 hover:bg-orange-500/15 hover:text-orange-800",
			aiTagStatic: "border border-orange-200/60 bg-white/95 text-stone-700",
			aiEntityChip: "border border-stone-200/90 bg-stone-100/80 text-stone-600 hover:border-orange-300 hover:text-orange-700",
			aiPointsBorder: "border-orange-200/70",
			aiSkeletonBar: "bg-orange-200/70",
			aiErrorText: "text-rose-700",
			aiRetryBtn: "bg-rose-500/12 text-rose-700 hover:bg-rose-500/20",
			trBar: "border-sky-200/90 bg-sky-50/95",
			trBarText: "text-sky-900",
			trRetranslateBtn: "hover:text-sky-700",
			trProgressTrack: "bg-sky-200/70",
			starredEndBtn: "border-amber-400/70 bg-amber-500/12 text-amber-800",
			dedupCard: "border-stone-200/90 bg-stone-50/85 text-stone-700",
			dedupDivider: "border-stone-200/80",
			dedupBadge: "bg-stone-200/75 text-stone-600",
			dedupBanner: "border-amber-300/80 bg-amber-50/85 text-amber-900",
			dedupActionBtn: "border-stone-200/90 bg-white text-stone-600 hover:border-orange-300 hover:text-orange-700",
			dedupDangerBtn: "border-stone-200/90 bg-white text-rose-700 hover:border-rose-300 hover:bg-rose-50",
			digestCard: "border-amber-200/90 bg-amber-50/65 text-stone-700",
			digestTitle: "text-amber-900",
		};
	}
	if (tone === "dark") {
		return {
			newsletterBadge: "bg-amber-500/20 text-amber-300",
			aiCard: "border-orange-500/25 bg-orange-950/30",
			aiHeaderBtn: "text-orange-300 hover:text-orange-200",
			aiContentTypeBadge: "border border-stone-700/80 bg-stone-800/90 text-stone-300",
			aiDeepBadge: "bg-indigo-500/20 text-indigo-300 ring-1 ring-indigo-400/30",
			aiActionBtn:
				"border border-stone-700/80 bg-stone-900/70 text-stone-300 hover:border-orange-500/40 hover:text-orange-300",
			aiDeepActionBtn: "border border-indigo-400/30 bg-indigo-500/15 text-indigo-300 hover:bg-indigo-500/25",
			aiBreakdownBox: "border-orange-500/20 bg-stone-900/65 text-stone-300",
			aiSubscoreTrack: "bg-stone-800",
			aiFlagBadge: "border border-amber-500/30 bg-amber-500/15 text-amber-300",
			aiStaleBanner:
				"border-amber-500/30 bg-amber-500/12 text-amber-200 hover:border-amber-400/50 hover:bg-amber-500/20",
			aiInlineCode: "[&_code]:bg-white/10 [&_code]:text-orange-200",
			aiTagBtn: "bg-stone-800/90 text-stone-200 hover:bg-orange-500/20 hover:text-orange-300",
			aiTagStatic: "bg-stone-800/90 text-stone-200",
			aiEntityChip: "border border-stone-700/70 bg-stone-900/70 text-stone-300 hover:border-orange-500/40 hover:text-orange-300",
			aiPointsBorder: "border-orange-500/20",
			aiSkeletonBar: "bg-orange-900/45",
			aiErrorText: "text-rose-300",
			aiRetryBtn: "bg-rose-500/20 text-rose-200 hover:bg-rose-500/30",
			trBar: "border-sky-500/30 bg-sky-950/90",
			trBarText: "text-sky-200",
			trRetranslateBtn: "hover:text-sky-100",
			trProgressTrack: "bg-sky-900/60",
			starredEndBtn: "border-amber-500/40 bg-amber-500/15 text-amber-300",
			dedupCard: "border-stone-800 bg-stone-900/70 text-stone-300",
			dedupDivider: "border-stone-800/90",
			dedupBadge: "bg-stone-800 text-stone-300",
			dedupBanner: "border-amber-500/35 bg-amber-950/35 text-amber-200",
			dedupActionBtn: "border-stone-700/80 bg-stone-900 text-stone-300 hover:border-orange-500/45 hover:text-orange-300",
			dedupDangerBtn: "border-stone-700/80 bg-stone-900 text-rose-300 hover:border-rose-500/45 hover:bg-rose-950/40",
			digestCard: "border-amber-500/25 bg-amber-950/25 text-stone-200",
			digestTitle: "text-amber-300",
		};
	}
	return {
		newsletterBadge: "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300",
		aiCard: "border-orange-200/70 bg-orange-50/55 dark:border-orange-500/20 dark:bg-orange-950/20",
		aiHeaderBtn: "text-orange-700 hover:text-orange-800 dark:text-orange-300 dark:hover:text-orange-200",
		aiContentTypeBadge:
			"border border-stone-200/80 bg-white/90 text-stone-600 dark:border-stone-700/80 dark:bg-stone-800/90 dark:text-stone-300",
		aiDeepBadge:
			"bg-indigo-100 text-indigo-700 ring-1 ring-indigo-200/80 dark:bg-indigo-500/20 dark:text-indigo-300 dark:ring-indigo-400/30",
		aiActionBtn:
			"border border-orange-200/75 bg-white/85 text-stone-600 hover:border-orange-300 hover:text-orange-700 dark:border-stone-700/80 dark:bg-stone-900/70 dark:text-stone-300 dark:hover:border-orange-500/40 dark:hover:text-orange-300",
		aiDeepActionBtn:
			"border border-indigo-200/85 bg-indigo-50/85 text-indigo-700 hover:bg-indigo-100/85 dark:border-indigo-400/30 dark:bg-indigo-500/15 dark:text-indigo-300 dark:hover:bg-indigo-500/25",
		aiBreakdownBox:
			"border-orange-200/65 bg-white/80 text-stone-700 dark:border-orange-500/20 dark:bg-stone-900/65 dark:text-stone-300",
		aiSubscoreTrack: "bg-stone-200/80 dark:bg-stone-800",
		aiFlagBadge:
			"border border-amber-300/80 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300",
		aiStaleBanner:
			"border-amber-300/80 bg-amber-50/90 text-amber-900 hover:border-orange-400 hover:bg-amber-100/75 dark:border-amber-500/30 dark:bg-amber-500/12 dark:text-amber-200 dark:hover:border-amber-400/50 dark:hover:bg-amber-500/20",
		aiInlineCode:
			"[&_code]:bg-stone-200/70 [&_code]:text-stone-800 dark:[&_code]:bg-white/10 dark:[&_code]:text-orange-200",
		aiTagBtn:
			"bg-white/85 text-stone-600 hover:bg-orange-500/15 hover:text-orange-700 dark:bg-stone-800/90 dark:text-stone-300 dark:hover:bg-orange-500/20 dark:hover:text-orange-300",
		aiTagStatic: "bg-white/85 text-stone-600 dark:bg-stone-800/90 dark:text-stone-300",
		aiEntityChip:
			"border border-stone-200/85 bg-stone-100/70 text-stone-600 hover:border-orange-300 hover:text-orange-700 dark:border-stone-700/70 dark:bg-stone-900/70 dark:text-stone-300 dark:hover:border-orange-500/40 dark:hover:text-orange-300",
		aiPointsBorder: "border-orange-200/60 dark:border-orange-500/20",
		aiSkeletonBar: "bg-orange-200/60 dark:bg-orange-900/40",
		aiErrorText: "text-rose-600 dark:text-rose-400",
		aiRetryBtn: "bg-rose-500/12 text-rose-700 hover:bg-rose-500/20 dark:bg-rose-500/20 dark:text-rose-300",
		trBar: "border-sky-200/80 bg-sky-50/90 dark:border-sky-500/25 dark:bg-sky-950/85",
		trBarText: "text-sky-800 dark:text-sky-200",
		trRetranslateBtn: "hover:text-sky-600 dark:hover:text-sky-100",
		trProgressTrack: "bg-sky-200/60 dark:bg-sky-900/60",
		starredEndBtn: "border-amber-400/60 bg-amber-500/12 text-amber-700 dark:text-amber-300",
		dedupCard:
			"border-stone-200/85 bg-stone-50/80 text-stone-700 dark:border-stone-800 dark:bg-stone-900/65 dark:text-stone-300",
		dedupDivider: "border-stone-200/80 dark:border-stone-800/90",
		dedupBadge: "bg-stone-200/70 text-stone-600 dark:bg-stone-800 dark:text-stone-300",
		dedupBanner:
			"border-amber-300/80 bg-amber-50/85 text-amber-900 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-200",
		dedupActionBtn:
			"border-stone-200/90 bg-white text-stone-600 hover:border-orange-300 hover:text-orange-700 dark:border-stone-700/80 dark:bg-stone-900 dark:text-stone-300 dark:hover:border-orange-500/45 dark:hover:text-orange-300",
		dedupDangerBtn:
			"border-stone-200/90 bg-white text-rose-700 hover:border-rose-300 hover:bg-rose-50 dark:border-stone-700/80 dark:bg-stone-900 dark:text-rose-300 dark:hover:border-rose-500/45 dark:hover:bg-rose-950/40",
		digestCard:
			"border-amber-200/80 bg-amber-50/60 text-stone-700 dark:border-amber-500/25 dark:bg-amber-950/20 dark:text-stone-200",
		digestTitle: "text-amber-800 dark:text-amber-300",
	};
}

function formatFulltextBadge(
	status: FulltextStatus,
	paperTheme: ReaderPaperTheme,
): { label: string; tone: string } | null {
	const mode = resolvePaperTone(paperTheme);
	const isLightPaper = mode === "light" || mode === "sepia";
	const isDarkPaper = mode === "dark";

	switch (status) {
		case "fetched":
			return {
				label: "已抓全文",
				tone: isLightPaper
					? "bg-emerald-600/12 text-emerald-800"
					: isDarkPaper
						? "bg-emerald-500/18 text-emerald-300"
						: "bg-emerald-500/12 text-emerald-800 dark:bg-emerald-500/18 dark:text-emerald-300",
			};
		case "browser":
			return {
				label: "Browser 渲染",
				tone: isLightPaper
					? "bg-sky-600/12 text-sky-800"
					: isDarkPaper
						? "bg-sky-500/18 text-sky-300"
						: "bg-sky-500/12 text-sky-800 dark:bg-sky-500/18 dark:text-sky-300",
			};
		case "failed":
			return {
				label: "抓取失败",
				tone: isLightPaper
					? "bg-rose-600/12 text-rose-800 hover:bg-rose-600/20"
					: isDarkPaper
						? "bg-rose-500/18 text-rose-300 hover:bg-rose-500/28"
						: "bg-rose-500/12 text-rose-800 hover:bg-rose-500/20 dark:bg-rose-500/18 dark:text-rose-300",
			};
		case "email":
			return {
				label: "邮件原文",
				tone: isLightPaper
					? "bg-amber-600/15 text-amber-900"
					: isDarkPaper
						? "bg-amber-500/18 text-amber-300"
						: "bg-amber-500/14 text-amber-900 dark:bg-amber-500/18 dark:text-amber-300",
			};
		default:
			return null;
	}
}

function formatPublishedDate(tsSec: number): string {
	try {
		return new Date(tsSec * 1000).toLocaleString("zh-CN", {
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
		});
	} catch {
		return "";
	}
}

/**
 * Paper-theme-harmonized segmented control (adapts cleanly to Light, Sepia, Dark, and OLED independent of global app theme).
 */
function PaperSegmentedControl<T extends string>({
	options,
	value,
	onChange,
	size = "sm",
	className = "",
	ariaLabel,
}: {
	options: ReadonlyArray<{ value: T; label: React.ReactNode; title?: string; disabled?: boolean }>;
	value: T;
	onChange: (value: T) => void;
	size?: "xs" | "sm";
	className?: string;
	ariaLabel?: string;
}) {
	const count = options.length;
	const activeIndex = options.findIndex((opt) => opt.value === value);
	const itemHeight = size === "xs" ? "h-6 px-1.5 text-[11px]" : "h-7 px-2 text-xs font-medium";

	return (
		<div
			role="radiogroup"
			aria-label={ariaLabel}
			style={{ gridTemplateColumns: `repeat(${Math.max(1, count)}, minmax(0, 1fr))` }}
			className={`relative grid rounded-lg border border-[var(--reader-border)] bg-[var(--reader-surface)] p-0.5 select-none ${className}`}
		>
			{count > 0 && activeIndex >= 0 && (
				<div aria-hidden="true" className="pointer-events-none absolute inset-0.5">
					<div
						className="h-full rounded-md border border-[var(--reader-border)] bg-[var(--reader-bg)] shadow-2xs transition-transform duration-180 ease-[var(--ease-in-out-standard)]"
						style={{
							width: `${100 / count}%`,
							transform: `translateX(${activeIndex * 100}%)`,
						}}
					/>
				</div>
			)}

			{options.map((opt) => {
				const active = opt.value === value;
				return (
					<button
						key={opt.value}
						type="button"
						role="radio"
						aria-checked={active}
						title={opt.title}
						disabled={opt.disabled}
						onClick={() => {
							if (!opt.disabled && opt.value !== value) {
								onChange(opt.value);
							}
						}}
						className={`relative z-10 flex min-w-0 items-center justify-center gap-1 truncate rounded-md transition-colors duration-150 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 ${itemHeight} ${
							active ? "font-semibold text-[var(--reader-heading)]" : "text-[var(--reader-muted)] hover:text-[var(--reader-heading)]"
						}`}
					>
						{opt.label}
					</button>
				);
			})}
		</div>
	);
}

/**
 * Native-backed inline podcast / audio player harmonized with reader paper themes.
 */
function AudioEnclosurePlayer({
	src,
	title,
	initialDuration,
}: {
	src: string;
	title: string;
	initialDuration?: number | null;
}) {
	const audioRef = useRef<HTMLAudioElement | null>(null);
	const [isPlaying, setIsPlaying] = useState(false);
	const [currentTime, setCurrentTime] = useState(0);
	const [duration, setDuration] = useState<number>(
		typeof initialDuration === "number" && Number.isFinite(initialDuration) && initialDuration > 0 ? initialDuration : 0,
	);
	const [rateIndex, setRateIndex] = useState(0);
	const [hasError, setHasError] = useState(false);

	useEffect(() => {
		setIsPlaying(false);
		setCurrentTime(0);
		setDuration(
			typeof initialDuration === "number" && Number.isFinite(initialDuration) && initialDuration > 0
				? initialDuration
				: 0,
		);
		setHasError(false);
		if (audioRef.current) {
			audioRef.current.playbackRate = PLAYBACK_RATES[rateIndex];
		}
	}, [src, initialDuration]);

	const togglePlay = () => {
		const el = audioRef.current;
		if (!el) return;
		if (el.paused) {
			setHasError(false);
			void el.play().catch(() => {
				setHasError(true);
				setIsPlaying(false);
			});
		} else {
			el.pause();
		}
	};

	const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
		const nextTime = Number(e.target.value);
		setCurrentTime(nextTime);
		if (audioRef.current && Number.isFinite(nextTime)) {
			audioRef.current.currentTime = nextTime;
		}
	};

	const cyclePlaybackRate = () => {
		const nextIdx = (rateIndex + 1) % PLAYBACK_RATES.length;
		setRateIndex(nextIdx);
		if (audioRef.current) {
			audioRef.current.playbackRate = PLAYBACK_RATES[nextIdx];
		}
	};

	const playbackRate = PLAYBACK_RATES[rateIndex];
	const maxVal = duration > 0 ? duration : Math.max(100, currentTime);

	return (
		<div className="cf-audio-player" role="region" aria-label="播客音频播放器">
			<audio
				ref={audioRef}
				src={src}
				preload="metadata"
				className="sr-only"
				onPlay={() => setIsPlaying(true)}
				onPause={() => setIsPlaying(false)}
				onEnded={() => setIsPlaying(false)}
				onError={() => {
					setHasError(true);
					setIsPlaying(false);
				}}
				onLoadedMetadata={(e) => {
					const d = e.currentTarget.duration;
					if (Number.isFinite(d) && d > 0) setDuration(d);
				}}
				onDurationChange={(e) => {
					const d = e.currentTarget.duration;
					if (Number.isFinite(d) && d > 0) setDuration(d);
				}}
				onTimeUpdate={(e) => {
					setCurrentTime(e.currentTarget.currentTime);
				}}
			/>

			<div className="cf-audio-player-header">
				<div className="flex min-w-0 items-center gap-2">
					<Headphones className="h-4 w-4 shrink-0 text-[var(--reader-accent)]" />
					<span className="cf-audio-player-title">{title}</span>
				</div>
				<a
					href={src}
					target="_blank"
					rel="noopener noreferrer"
					className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-[var(--reader-muted)] transition hover:text-[var(--reader-accent)]"
					title="在新标签页打开音频"
				>
					<span>原音频</span>
					<ExternalLink className="h-3 w-3" />
				</a>
			</div>

			<div className="flex items-center gap-3">
				<button
					type="button"
					onClick={togglePlay}
					aria-label={isPlaying ? "暂停播放" : "开始播放"}
					className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--reader-accent)] text-white shadow-2xs transition hover:opacity-90 active:scale-[0.95]"
				>
					{isPlaying ? <Pause className="h-4 w-4 fill-current" /> : <Play className="ml-0.5 h-4 w-4 fill-current" />}
				</button>

				<div className="flex min-w-0 flex-1 flex-col gap-1">
					<input
						type="range"
						min={0}
						max={maxVal}
						step={0.5}
						value={Math.min(currentTime, maxVal)}
						onChange={handleSeek}
						aria-label="音频播放进度"
						className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-[var(--reader-border)] accent-[var(--reader-accent)]"
					/>
					<div className="flex items-center justify-between text-[11px] text-[var(--reader-muted)] tabular-nums">
						<span>{formatAudioDuration(currentTime)}</span>
						<span>{duration > 0 ? formatAudioDuration(duration) : "--:--"}</span>
					</div>
				</div>

				<button
					type="button"
					onClick={cyclePlaybackRate}
					title="切换播放倍速"
					aria-label={`当前倍速 ${playbackRate}x，点击切换`}
					className="flex h-7 min-w-[2.75rem] shrink-0 items-center justify-center rounded-lg border border-[var(--reader-border)] bg-[var(--reader-bg)] px-2 text-[11px] font-semibold text-[var(--reader-heading)] tabular-nums transition hover:border-[var(--reader-accent)] hover:text-[var(--reader-accent)] active:scale-[0.96]"
				>
					{playbackRate}×
				</button>
			</div>

			{hasError && (
				<p className="text-[11px] text-rose-500">
					浏览器无法直接加载该音频流，可点击右上角「原音频」在新标签页收听。
				</p>
			)}
		</div>
	);
}

export function ArticleReader({
	article,
	isLoading,
	error,
	onBack,
	hasPrev,
	hasNext,
	onPrev,
	onNext,
	onToggleRead,
	onToggleStar,
	onToggleDislike,
	onArticleUpdated,
	onSummarize,
	onNotify,
	instantSwitch = false,
	nextArticle,
	prevArticle,
	onSelectArticle,
	onMarkReadAndNext,
	onSearchTag,
	onUnmergeArticle,
	onPromoteArticle,
	isMutatingCluster = false,
	sidebarCollapsed = false,
	onToggleSidebar,
	focusMode = false,
	onToggleFocusMode,
	digestContext = null,
	readerPrefs: controlledReaderPrefs,
	onReaderPrefsChange,
}: ArticleReaderProps) {
	const scrollContainerRef = useRef<HTMLDivElement | null>(null);
	const titleRef = useRef<HTMLHeadingElement | null>(null);
	const proseRef = useRef<HTMLDivElement | null>(null);
	const progressFillMobileRef = useRef<HTMLDivElement | null>(null);
	const progressFillDesktopRef = useRef<HTMLDivElement | null>(null);
	const lightboxDialogRef = useRef<HTMLDivElement | null>(null);
	const previousFocusRef = useRef<HTMLElement | null>(null);

	const mobileTypoMenuRef = useRef<HTMLDivElement | null>(null);
	const desktopTypoMenuRef = useRef<HTMLDivElement | null>(null);
	const mobileTocMenuRef = useRef<HTMLDivElement | null>(null);
	const desktopTocMenuRef = useRef<HTMLDivElement | null>(null);
	const mobileFetchMenuRef = useRef<HTMLDivElement | null>(null);
	const desktopFetchMenuRef = useRef<HTMLDivElement | null>(null);

	// Controlled or local readerPrefs
	const [localReaderPrefs, setLocalReaderPrefs] = useState<ReaderPreferences>(() => loadReaderPreferences());
	const readerPrefs = useMemo(
		() => sanitizeReaderPreferences(controlledReaderPrefs ?? localReaderPrefs),
		[controlledReaderPrefs, localReaderPrefs],
	);

	// Live same-tab sync when uncontrolled
	useEffect(() => {
		if (controlledReaderPrefs) return;
		const onPrefsChanged = (e: Event) => {
			const detail = (e as CustomEvent<Partial<ReaderPreferences>>).detail;
			if (detail) {
				setLocalReaderPrefs(sanitizeReaderPreferences(detail));
			} else {
				setLocalReaderPrefs(loadReaderPreferences());
			}
		};
		const onStorage = (e: StorageEvent) => {
			if (!e.key || e.key === "cf-rss-reader-prefs") {
				setLocalReaderPrefs(loadReaderPreferences());
			}
		};
		window.addEventListener("cf-rss-reader-prefs-changed", onPrefsChanged);
		window.addEventListener("storage", onStorage);
		return () => {
			window.removeEventListener("cf-rss-reader-prefs-changed", onPrefsChanged);
			window.removeEventListener("storage", onStorage);
		};
	}, [controlledReaderPrefs]);

	const codeWrapRef = useRef<boolean>(Boolean(readerPrefs.codeWrap));
	codeWrapRef.current = Boolean(readerPrefs.codeWrap);

	// Track genuine active reading dwell time (pauses when tab is hidden or user idle >= 60s)
	const activeDwellSecRef = useRef(0);
	const lastDwellActivityRef = useRef(Date.now());
	useEffect(() => {
		const targetId = article?.id;
		if (!targetId) return;
		activeDwellSecRef.current = 0;
		lastDwellActivityRef.current = Date.now();

		const markActivity = () => {
			lastDwellActivityRef.current = Date.now();
		};
		const scrollEl = scrollContainerRef.current;
		scrollEl?.addEventListener("scroll", markActivity, { passive: true });
		window.addEventListener("pointerdown", markActivity, { passive: true });
		window.addEventListener("keydown", markActivity, { passive: true });

		const timer = window.setInterval(() => {
			if (document.visibilityState === "visible" && Date.now() - lastDwellActivityRef.current < 60_000) {
				activeDwellSecRef.current += 1;
			}
		}, 1000);

		const onVisibility = () => {
			if (document.visibilityState === "hidden" && activeDwellSecRef.current >= 1) {
				articleTelemetry.recordDwell(targetId, activeDwellSecRef.current);
			}
		};
		document.addEventListener("visibilitychange", onVisibility);

		return () => {
			window.clearInterval(timer);
			scrollEl?.removeEventListener("scroll", markActivity);
			window.removeEventListener("pointerdown", markActivity);
			window.removeEventListener("keydown", markActivity);
			document.removeEventListener("visibilitychange", onVisibility);
			const sec = activeDwellSecRef.current;
			if (sec >= 1) {
				articleTelemetry.recordDwell(targetId, sec);
				if (sec >= 3) {
					void articleTelemetry.flush(false);
				}
			}
		};
	}, [article?.id]);

	const preferredModeRef = useRef<ReadingMode>(readerPrefs.defaultTranslateMode ?? "original");
	const lastGalleryIndexRef = useRef<number>(0);

	// Guards against stale async responses (streaming translation / fulltext / refresh / AI summary) leaking across articles
	const activeArticleIdRef = useRef<string | null>(article?.id ?? null);
	activeArticleIdRef.current = article?.id ?? null;
	const translateReqSeqRef = useRef(0);
	const fulltextReqSeqRef = useRef(0);
	const refreshReqSeqRef = useRef(0);
	const summarizeReqSeqRef = useRef(0);

	// Streaming translation refs for O(1) incremental DOM patching
	const streamBlocksRef = useRef<Record<string, string>>({});
	const isTranslatingRef = useRef(false);

	// Scroll memory & mobile immersive chrome refs
	const restoringScrollRef = useRef(false);
	const lastScrollTopRef = useRef(0);

	// Lightbox zoom / pan / swipe / cache refs
	const loadedLightboxUrlsRef = useRef<Set<string>>(new Set());
	const panDragRef = useRef<{
		active: boolean;
		pointerId: number | null;
		startX: number;
		startY: number;
		originX: number;
		originY: number;
		moved: boolean;
	}>({
		active: false,
		pointerId: null,
		startX: 0,
		startY: 0,
		originX: 0,
		originY: 0,
		moved: false,
	});
	const touchSwipeRef = useRef<{ startX: number; startY: number; active: boolean }>({
		startX: 0,
		startY: 0,
		active: false,
	});

	const [mode, setMode] = useState<ReadingMode>("original");
	const currentModeRef = useRef<ReadingMode>(mode);
	currentModeRef.current = mode;

	const [isFetchingFulltext, setIsFetchingFulltext] = useState(false);
	const [isRefreshingArticle, setIsRefreshingArticle] = useState(false);
	const [isSummarizing, setIsSummarizing] = useState(false);
	const [summarizingMode, setSummarizingMode] = useState<ArticleSummarizeMode | null>(null);
	const [isTranslating, setIsTranslating] = useState(false);
	const [streamBlocks, setStreamBlocks] = useState<Record<string, string>>({});
	const [streamSegments, setStreamSegments] = useState<TranslationSegment[]>([]);
	const [translateProgress, setTranslateProgress] = useState<{ current: number; total: number } | null>(null);

	const [activeMenu, setActiveMenu] = useState<ActiveMenu>(null);
	const activeMenuRef = useRef<ActiveMenu>(activeMenu);
	activeMenuRef.current = activeMenu;

	const [aiCollapsed, setAiCollapsed] = useState<boolean>(() => !(readerPrefs.defaultAiExpanded ?? true));
	const [scoreBreakdownOpen, setScoreBreakdownOpen] = useState(false);
	const [clusterExpanded, setClusterExpanded] = useState(false);
	const [busyClusterAction, setBusyClusterAction] = useState<string | null>(null);
	const [preferOriginalTitle, setPreferOriginalTitle] = useState(false);
	const [feedIconFailed, setFeedIconFailed] = useState(false);

	// Scroll-driven header, mobile immersive chrome & TOC state
	const [isScrolled, setIsScrolled] = useState(false);
	const [showStickyTitle, setShowStickyTitle] = useState(false);
	const [mobileChromeHidden, setMobileChromeHidden] = useState(false);
	const [tocItems, setTocItems] = useState<TocItem[]>([]);
	const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);

	// Multi-image Lightbox state (zoom 1x-3x, pan, per-image light-bg/invert)
	const [galleryImages, setGalleryImages] = useState<GalleryImage[]>([]);
	const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
	const [lightboxZoom, setLightboxZoom] = useState(1);
	const [lightboxPan, setLightboxPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
	const [isLightboxDragging, setIsLightboxDragging] = useState(false);
	const [lightboxImgEffects, setLightboxImgEffects] = useState<Record<number, LightboxImageEffect>>({});
	const [lightboxStatus, setLightboxStatus] = useState<"loading" | "loaded" | "error">("loaded");
	const [lightboxFallbackTried, setLightboxFallbackTried] = useState(false);
	const [lightboxRetryCount, setLightboxRetryCount] = useState(0);
	const [lightboxRetryToken, setLightboxRetryToken] = useState<string | null>(null);

	// Delayed skeleton (120ms) to avoid flashing skeleton during fast j/k switching
	const [showDelayedSkeleton, setShowDelayedSkeleton] = useState(false);

	// Micro-interaction pop keys triggered only when toggling active state on the same article
	const [readPopKey, setReadPopKey] = useState(0);
	const [starPopKey, setStarPopKey] = useState(0);
	const [dislikePopKey, setDislikePopKey] = useState(0);
	const prevActionStateRef = useRef<{
		id: string | null;
		is_read: boolean;
		is_starred: boolean;
		is_disliked: boolean;
	}>({
		id: null,
		is_read: false,
		is_starred: false,
		is_disliked: false,
	});

	const typoPresence = usePresence(activeMenu === "typo", 150);
	const tocPresence = usePresence(activeMenu === "toc", 150);
	const fetchPresence = usePresence(activeMenu === "fetch", 150);
	const lightboxPresence = usePresence(lightboxIndex !== null, 180);

	// Keep defaultTranslateMode preference synchronized when user changes it in settings
	useEffect(() => {
		if (readerPrefs.defaultTranslateMode) {
			preferredModeRef.current = readerPrefs.defaultTranslateMode;
		}
	}, [readerPrefs.defaultTranslateMode]);

	// Keep AI collapsed state synced when user explicitly toggles defaultAiExpanded in settings
	const prevDefaultAiExpandedRef = useRef<boolean>(readerPrefs.defaultAiExpanded ?? true);
	useEffect(() => {
		const nextDefault = readerPrefs.defaultAiExpanded ?? true;
		if (prevDefaultAiExpandedRef.current !== nextDefault) {
			prevDefaultAiExpandedRef.current = nextDefault;
			setAiCollapsed(!nextDefault);
		}
	}, [readerPrefs.defaultAiExpanded]);

	const updateReaderPrefs = useCallback(
		(patch: Partial<ReaderPreferences>) => {
			const next = sanitizeReaderPreferences({ ...readerPrefs, ...patch });
			saveReaderPreferences(next);
			if (onReaderPrefsChange) {
				onReaderPrefsChange(next);
			} else {
				setLocalReaderPrefs(next);
			}
		},
		[readerPrefs, onReaderPrefsChange],
	);

	const updateReadingMode = useCallback((nextMode: ReadingMode) => {
		preferredModeRef.current = nextMode;
		setMode(nextMode);
	}, []);

	const toggleAiCollapsed = useCallback(() => {
		setAiCollapsed((prev) => !prev);
	}, []);

	// Sync global codeWrap preference onto all non-manually-overridden code blocks
	useEffect(() => {
		const container = proseRef.current;
		if (!container) return;
		const wrapEnabled = Boolean(readerPrefs.codeWrap);
		const wrappers = container.querySelectorAll<HTMLElement>(".cf-rss-code-block");
		for (const wrapper of Array.from(wrappers)) {
			if (wrapper.dataset.wrapManual === "1") continue;
			wrapper.classList.toggle("cf-code-wrap", wrapEnabled);
			const wrapBtn = wrapper.querySelector<HTMLButtonElement>(".cf-rss-code-btn[data-action='wrap']");
			if (wrapBtn) {
				wrapBtn.dataset.active = wrapEnabled ? "true" : "false";
				wrapBtn.setAttribute("aria-pressed", wrapEnabled ? "true" : "false");
			}
		}
	}, [readerPrefs.codeWrap]);

	// Delayed skeleton timer
	useEffect(() => {
		if (!isLoading) {
			setShowDelayedSkeleton(false);
			return;
		}
		const timer = window.setTimeout(() => setShowDelayedSkeleton(true), 120);
		return () => window.clearTimeout(timer);
	}, [isLoading]);

	// Track icon pop animations on read/star/dislike activation (works for both clicks and shortcuts)
	useEffect(() => {
		if (!article) {
			prevActionStateRef.current = { id: null, is_read: false, is_starred: false, is_disliked: false };
			setReadPopKey(0);
			setStarPopKey(0);
			setDislikePopKey(0);
			return;
		}
		const prev = prevActionStateRef.current;
		if (prev.id === article.id) {
			if (!prev.is_read && article.is_read) setReadPopKey((k) => k + 1);
			if (!prev.is_starred && article.is_starred) setStarPopKey((k) => k + 1);
			if (!prev.is_disliked && article.is_disliked) setDislikePopKey((k) => k + 1);
		} else {
			setReadPopKey(0);
			setStarPopKey(0);
			setDislikePopKey(0);
		}
		prevActionStateRef.current = {
			id: article.id,
			is_read: article.is_read,
			is_starred: article.is_starred,
			is_disliked: article.is_disliked,
		};
	}, [article?.id, article?.is_read, article?.is_starred, article?.is_disliked]);

	// Reset feed icon error state when icon URL changes
	useEffect(() => {
		setFeedIconFailed(false);
	}, [article?.id, article?.feed_icon_url]);

	// Reset per-article state on switch; carry over translation mode smoothly if new article already has cached translation
	const hasArticleCachedTranslation = Boolean(
		(article?.translation?.blocks && Object.keys(article.translation.blocks).length > 0) ||
			(article?.translation?.segments && article.translation.segments.length > 0),
	);

	useEffect(() => {
		// Invalidate any in-flight async operations started on the previous article
		translateReqSeqRef.current += 1;
		fulltextReqSeqRef.current += 1;
		refreshReqSeqRef.current += 1;
		summarizeReqSeqRef.current += 1;
		streamBlocksRef.current = {};
		isTranslatingRef.current = false;

		const shouldCarryMode = preferredModeRef.current !== "original" && hasArticleCachedTranslation;
		setMode(shouldCarryMode ? preferredModeRef.current : "original");
		setStreamBlocks({});
		setStreamSegments([]);
		setTranslateProgress(null);
		setIsTranslating(false);
		setIsFetchingFulltext(false);
		setIsRefreshingArticle(false);
		setIsSummarizing(false);
		setSummarizingMode(null);
		setAiCollapsed(!(readerPrefs.defaultAiExpanded ?? true));
		setScoreBreakdownOpen(false);
		setClusterExpanded(false);
		setBusyClusterAction(null);
		setPreferOriginalTitle(false);
		setLightboxIndex(null);
		setLightboxZoom(1);
		setLightboxPan({ x: 0, y: 0 });
		setLightboxImgEffects({});
		setLightboxStatus("loaded");
		setLightboxFallbackTried(false);
		setLightboxRetryCount(0);
		setLightboxRetryToken(null);
		setActiveMenu(null);
		setIsScrolled(false);
		setShowStickyTitle(false);
		setMobileChromeHidden(false);
		setActiveHeadingId(null);

		if (progressFillMobileRef.current) progressFillMobileRef.current.style.transform = "scaleX(0)";
		if (progressFillDesktopRef.current) progressFillDesktopRef.current.style.transform = "scaleX(0)";

		const savedTop = article?.id ? (ARTICLE_SCROLL_MEMORY.get(article.id) ?? 0) : 0;
		lastScrollTopRef.current = savedTop;
		if (savedTop > 0 && scrollContainerRef.current) {
			restoringScrollRef.current = true;
			const targetTop = savedTop;
			const frameId = window.requestAnimationFrame(() => {
				if (scrollContainerRef.current && activeArticleIdRef.current === article?.id) {
					scrollContainerRef.current.scrollTo({ top: targetTop });
					lastScrollTopRef.current = scrollContainerRef.current.scrollTop;
				}
				window.requestAnimationFrame(() => {
					restoringScrollRef.current = false;
				});
			});
			return () => {
				window.cancelAnimationFrame(frameId);
				restoringScrollRef.current = false;
			};
		} else {
			scrollContainerRef.current?.scrollTo({ top: 0 });
		}
	}, [article?.id]);

	// If translation cache finishes loading asynchronously for the same article and user prefers bilingual/translated, carry it over
	useEffect(() => {
		if (!article || isTranslating) return;
		if (preferredModeRef.current !== "original" && hasArticleCachedTranslation && mode === "original") {
			setMode(preferredModeRef.current);
		}
	}, [article?.id, hasArticleCachedTranslation]);

	// Lightbox open/close focus management & keyboard trap
	const closeLightbox = useCallback(() => {
		setLightboxIndex(null);
		setLightboxZoom(1);
		setLightboxPan({ x: 0, y: 0 });
		setIsLightboxDragging(false);
	}, []);

	const navigateLightbox = useCallback(
		(delta: number) => {
			if (galleryImages.length <= 1) return;
			setLightboxZoom(1);
			setLightboxPan({ x: 0, y: 0 });
			setIsLightboxDragging(false);
			setLightboxIndex((prev) => {
				if (prev === null) return null;
				const next = (prev + delta + galleryImages.length) % galleryImages.length;
				lastGalleryIndexRef.current = next;
				return next;
			});
		},
		[galleryImages.length],
	);

	const adjustLightboxZoom = useCallback((nextZoom: number) => {
		const clamped = Math.min(3, Math.max(1, Math.round(nextZoom * 100) / 100));
		setLightboxZoom(clamped);
		if (clamped <= 1) {
			setLightboxPan({ x: 0, y: 0 });
		}
	}, []);

	useEffect(() => {
		if (lightboxIndex !== null) {
			previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			const frameId = window.requestAnimationFrame(() => {
				const dialog = lightboxDialogRef.current;
				if (!dialog) return;
				const focusables = getFocusableElements(dialog);
				(focusables[0] ?? dialog).focus();
			});
			return () => window.cancelAnimationFrame(frameId);
		}
		if (previousFocusRef.current && previousFocusRef.current.isConnected) {
			previousFocusRef.current.focus();
			previousFocusRef.current = null;
		}
	}, [lightboxIndex !== null]);

	// Close popovers on outside click / Escape, and handle Lightbox keyboard navigation + focus trap
	useEffect(() => {
		if (!activeMenu && lightboxIndex === null) return;

		const onKeyDown = (e: KeyboardEvent) => {
			if (lightboxIndex !== null) {
				if (e.key === "Escape") {
					e.preventDefault();
					e.stopPropagation();
					closeLightbox();
					return;
				}
				if (e.key === "Tab" && lightboxDialogRef.current) {
					const focusables = getFocusableElements(lightboxDialogRef.current);
					if (focusables.length === 0) {
						e.preventDefault();
						return;
					}
					const first = focusables[0];
					const last = focusables[focusables.length - 1];
					const activeEl = document.activeElement;
					if (e.shiftKey) {
						if (activeEl === first || !lightboxDialogRef.current.contains(activeEl)) {
							e.preventDefault();
							last.focus();
						}
					} else if (activeEl === last || !lightboxDialogRef.current.contains(activeEl)) {
						e.preventDefault();
						first.focus();
					}
					return;
				}
				if (galleryImages.length > 1) {
					if (e.key === "ArrowLeft") {
						e.preventDefault();
						navigateLightbox(-1);
						return;
					}
					if (e.key === "ArrowRight") {
						e.preventDefault();
						navigateLightbox(1);
						return;
					}
				}
				if (e.key === "+" || e.key === "=") {
					e.preventDefault();
					setLightboxZoom((z) => Math.min(3, Math.round((z + 0.5) * 100) / 100));
					return;
				}
				if (e.key === "-") {
					e.preventDefault();
					setLightboxZoom((z) => {
						const next = Math.max(1, Math.round((z - 0.5) * 100) / 100);
						if (next <= 1) setLightboxPan({ x: 0, y: 0 });
						return next;
					});
					return;
				}
				if (e.key === "0") {
					e.preventDefault();
					setLightboxZoom(1);
					setLightboxPan({ x: 0, y: 0 });
					return;
				}
				return;
			}

			if (e.key === "Escape" && activeMenu) {
				e.preventDefault();
				e.stopPropagation();
				setActiveMenu(null);
			}
		};

		const onPointerDown = (e: MouseEvent) => {
			if (!activeMenu) return;
			const target = e.target as Node;
			const refs = [
				mobileTypoMenuRef,
				desktopTypoMenuRef,
				mobileTocMenuRef,
				desktopTocMenuRef,
				mobileFetchMenuRef,
				desktopFetchMenuRef,
			];
			const clickedInside = refs.some((r) => r.current?.contains(target));
			if (!clickedInside) {
				setActiveMenu(null);
			}
		};

		window.addEventListener("keydown", onKeyDown, true);
		document.addEventListener("mousedown", onPointerDown);
		return () => {
			window.removeEventListener("keydown", onKeyDown, true);
			document.removeEventListener("mousedown", onPointerDown);
		};
	}, [activeMenu, lightboxIndex, galleryImages.length, closeLightbox, navigateLightbox]);

	// Normalize article HTML and index deterministic data-t-id blocks (also repairs legacy R2 HTML)
	const baseNormalizedHtml = useMemo(() => {
		if (!article) return "";
		return buildNormalizedArticleHtml(article.content_html, article.title, article.url);
	}, [article?.id, article?.content_html, article?.title, article?.url]);

	const baseHtmlHash = useMemo(() => hashString(baseNormalizedHtml), [baseNormalizedHtml]);

	const localReadingStats = useMemo(() => estimateReadingStats(baseNormalizedHtml), [baseNormalizedHtml]);
	const readingStats = useMemo(() => {
		const wordCount =
			typeof article?.word_count === "number" && article.word_count > 0
				? article.word_count
				: localReadingStats.wordCount;
		const minutes =
			typeof article?.reading_time_min === "number" && article.reading_time_min > 0
				? article.reading_time_min
				: localReadingStats.minutes;
		return { wordCount, minutes, plainTail: localReadingStats.plainTail };
	}, [article?.word_count, article?.reading_time_min, localReadingStats]);

	// Determine effective block-level translations (v2 in-place DOM) vs legacy v1 segments
	const activeTranslationBlocks = useMemo<Record<string, string>>(() => {
		if (Object.keys(streamBlocks).length > 0) return streamBlocks;
		if (article?.translation?.blocks && Object.keys(article.translation.blocks).length > 0) {
			return article.translation.blocks;
		}
		return {};
	}, [streamBlocks, article?.translation?.blocks]);

	const hasInPlaceBlocks = Object.keys(activeTranslationBlocks).length > 0;
	const legacySegments = !hasInPlaceBlocks && !isTranslating ? article?.translation?.segments || [] : [];
	const isLegacyBilingualView = mode !== "original" && !isTranslating && !hasInPlaceBlocks && legacySegments.length > 0;
	const translatedBlockCount = isTranslating
		? Math.max(translateProgress?.current ?? 0, Object.keys(streamBlocksRef.current).length)
		: hasInPlaceBlocks
			? Object.keys(activeTranslationBlocks).length
			: streamSegments.length || article?.translation?.segments.length || 0;

	// Sync in-place DOM translations on initial load / post-stream commit / article switch.
	// During active streaming, individual chunks are applied directly in O(1) via applySingleBlockTranslation!
	useEffect(() => {
		const container = proseRef.current;
		if (!container || isLegacyBilingualView || isTranslating) return;
		syncInPlaceTranslations(container, activeTranslationBlocks, { animateNew: false });
	}, [baseNormalizedHtml, activeTranslationBlocks, isLegacyBilingualView, isTranslating]);

	// Extract dynamic top 2-3 TOC heading levels from h1..h4 (threshold >= 2 items)
	useEffect(() => {
		const container = proseRef.current;
		if (!container || isLegacyBilingualView || isTranslating) {
			if (!container || isLegacyBilingualView) setTocItems([]);
			return;
		}
		const cfHeadings = Array.from(
			container.querySelectorAll<HTMLElement>(
				'h1[id^="cf-h-"], h2[id^="cf-h-"], h3[id^="cf-h-"], h4[id^="cf-h-"], h1[id^="cf-anchor-"], h2[id^="cf-anchor-"], h3[id^="cf-anchor-"], h4[id^="cf-anchor-"]',
			),
		);
		const headings =
			cfHeadings.length > 0
				? cfHeadings
				: Array.from(container.querySelectorAll<HTMLElement>("h1[id], h2[id], h3[id], h4[id]"));

		const rawEntries: Array<{ id: string; text: string; tagLevel: 1 | 2 | 3 | 4 }> = [];
		const presentLevels = new Set<number>();

		for (const h of headings) {
			const id = h.getAttribute("id");
			if (!id) continue;
			const trText = mode !== "original" ? h.querySelector(":scope > .cf-rss-tr")?.textContent?.trim() : "";
			const origText = h.querySelector(":scope > .cf-rss-orig")?.textContent?.trim();
			const rawText = (trText || origText || h.textContent || "").replace(/\s+/g, " ").trim();
			if (!rawText) continue;
			const tagName = h.tagName.toLowerCase();
			const tagLevel = (tagName === "h1" ? 1 : tagName === "h2" ? 2 : tagName === "h3" ? 3 : 4) as 1 | 2 | 3 | 4;
			presentLevels.add(tagLevel);
			rawEntries.push({ id, text: rawText, tagLevel });
		}

		const sortedLevels = Array.from(presentLevels).sort((a, b) => a - b);
		const allowedLevels = new Set(sortedLevels.slice(0, 3));
		const minLevel = sortedLevels[0] ?? 2;

		const items: TocItem[] = [];
		for (const entry of rawEntries) {
			if (!allowedLevels.has(entry.tagLevel)) continue;
			const relLevel = Math.min(2, Math.max(0, entry.tagLevel - minLevel)) as 0 | 1 | 2;
			items.push({
				id: entry.id,
				text: entry.text,
				level: relLevel,
				tagLevel: entry.tagLevel,
			});
		}

		setTocItems(items);
		if (items.length > 0 && !items.some((i) => i.id === activeHeadingId)) {
			setActiveHeadingId(items[0].id);
		}
	}, [baseNormalizedHtml, mode, activeTranslationBlocks, isLegacyBilingualView, isTranslating]);

	// Scroll progress bar (rAF GPU scaleX), sticky title, mobile auto-hide chrome, session scroll memory, and active TOC heading
	useEffect(() => {
		const scroller = scrollContainerRef.current;
		if (!scroller || !article) return;

		let rafId: number | null = null;
		const updateScrollMetrics = () => {
			rafId = null;
			const scrollTop = scroller.scrollTop;
			const maxScroll = scroller.scrollHeight - scroller.clientHeight;
			const ratio = maxScroll > 4 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
			const scaleValue = `scaleX(${ratio.toFixed(4)})`;
			if (progressFillMobileRef.current) progressFillMobileRef.current.style.transform = scaleValue;
			if (progressFillDesktopRef.current) progressFillDesktopRef.current.style.transform = scaleValue;

			if (!restoringScrollRef.current) {
				saveArticleScrollTop(article.id, scrollTop);
			}

			const scrolled = scrollTop > 8;
			setIsScrolled((prev) => (prev === scrolled ? prev : scrolled));

			// Mobile immersive auto-hide on downward scroll past 64px, reveal immediately on upward scroll or near top/bottom
			const delta = scrollTop - lastScrollTopRef.current;
			lastScrollTopRef.current = scrollTop;
			if (activeMenuRef.current !== null || scrollTop <= 64 || (maxScroll > 0 && maxScroll - scrollTop < 48)) {
				setMobileChromeHidden((prev) => (prev ? false : prev));
			} else if (delta > 10 && scrollTop > 64) {
				setMobileChromeHidden((prev) => (prev ? prev : true));
			} else if (delta < -6) {
				setMobileChromeHidden((prev) => (prev ? false : prev));
			}

			let passedTitle = scrollTop > 120;
			if (titleRef.current) {
				const titleRect = titleRef.current.getBoundingClientRect();
				const scrollerRect = scroller.getBoundingClientRect();
				passedTitle = titleRect.bottom < scrollerRect.top + 8;
			}
			setShowStickyTitle((prev) => (prev === passedTitle ? prev : passedTitle));

			if (tocItems.length >= 2 && proseRef.current) {
				const scrollerTop = scroller.getBoundingClientRect().top;
				let currentId = tocItems[0]?.id ?? null;
				for (const item of tocItems) {
					const el = proseRef.current.querySelector<HTMLElement>(`#${CSS.escape(item.id)}`);
					if (!el) continue;
					if (el.getBoundingClientRect().top - scrollerTop <= 96) {
						currentId = item.id;
					} else {
						break;
					}
				}
				setActiveHeadingId((prev) => (prev === currentId ? prev : currentId));
			}
		};

		const onScroll = () => {
			if (rafId !== null) return;
			rafId = window.requestAnimationFrame(updateScrollMetrics);
		};

		scroller.addEventListener("scroll", onScroll, { passive: true });
		updateScrollMetrics();

		return () => {
			scroller.removeEventListener("scroll", onScroll);
			if (rafId !== null) window.cancelAnimationFrame(rafId);
		};
	}, [article?.id, baseNormalizedHtml, tocItems]);

	// Reveal mobile chrome immediately if a menu popover opens
	useEffect(() => {
		if (activeMenu !== null) {
			setMobileChromeHidden(false);
		}
	}, [activeMenu]);

	// Reset Lightbox loading/fallback state when switching images, avoiding opacity-0 flash if already cached
	useEffect(() => {
		if (lightboxIndex === null) return;
		const item = galleryImages[lightboxIndex];
		const alreadyCached = Boolean(
			item && (item.isAlreadyLoaded || loadedLightboxUrlsRef.current.has(item.src)),
		);
		setLightboxStatus(alreadyCached ? "loaded" : "loading");
		setLightboxFallbackTried(false);
		setLightboxRetryCount(0);
		setLightboxRetryToken(null);
		setLightboxZoom(1);
		setLightboxPan({ x: 0, y: 0 });
	}, [lightboxIndex]);

	// Progressive DOM polish:
	// 1. Two-stage image recovery, broken-image fallback card, gallery lightbox collection
	// 2. Code blocks: wrapper + header (language badge + wrap toggle + copy button) + long-code collapse (>35 lines) + lazy hljs highlighting
	// 3. In-page footnotes & `#cf-anchor-*` smooth jump without mutating location.hash
	useEffect(() => {
		const container = proseRef.current;
		if (!container || isLegacyBilingualView) {
			setGalleryImages([]);
			return;
		}

		let cancelled = false;
		const cleanups: Array<() => void> = [];
		const timers: number[] = [];
		const fallbackCards = new Map<HTMLImageElement, HTMLElement>();

		// 1. Images: eager above-the-fold loading, two-stage proxy->direct fallback, broken-image UX, and multi-image gallery
		const images = Array.from(container.querySelectorAll<HTMLImageElement>("img"));

		const removeFallbackCard = (img: HTMLImageElement) => {
			const existing = fallbackCards.get(img);
			if (existing) {
				existing.remove();
				fallbackCards.delete(img);
			}
		};

		const rebuildGallery = () => {
			const list: GalleryImage[] = [];
			for (const img of images) {
				if (img.dataset.inline === "true" || img.dataset.broken === "true") continue;
				if (img.closest(".article-embed-thumb")) continue;
				const src = img.currentSrc || img.getAttribute("src") || "";
				if (!src) continue;
				const initialSrc = img.dataset.initialSrc || src;
				const originalSrc = extractCleanOriginalImageUrl(initialSrc, img.getAttribute("data-original-src"));
				const figureCaption = img.closest("figure")?.querySelector("figcaption")?.textContent?.trim() || "";
				const alt = (img.alt || "").trim();
				const isAlreadyLoaded = Boolean(img.complete && img.naturalWidth > 0);
				if (isAlreadyLoaded) {
					loadedLightboxUrlsRef.current.add(src);
				}
				img.dataset.galleryIdx = String(list.length);
				list.push({
					src,
					originalSrc,
					alt,
					caption: figureCaption || alt,
					isAlreadyLoaded,
				});
			}
			setGalleryImages(list);
		};

		const attachBrokenFallback = (img: HTMLImageElement) => {
			img.dataset.broken = "true";
			delete img.dataset.galleryIdx;

			const initialSrc = img.dataset.initialSrc || img.getAttribute("src") || "";
			const cleanOriginalUrl = extractCleanOriginalImageUrl(initialSrc, img.getAttribute("data-original-src"));

			// Silently hide broken inline emojis, tiny icons/avatars (<=48px), or tracking pixels
			if (
				isLikelyTrackerOrTinyImage({
					src: initialSrc,
					originalSrc: cleanOriginalUrl,
					isInline: img.dataset.inline === "true",
					widthAttr: img.getAttribute("width"),
					heightAttr: img.getAttribute("height"),
				})
			) {
				removeFallbackCard(img);
				return;
			}

			if (fallbackCards.has(img)) return;

			const doc = container.ownerDocument;
			const fallback = doc.createElement("div");
			fallback.className = "cf-rss-img-fallback";

			const info = doc.createElement("div");
			info.className = "cf-rss-img-fallback-info";

			const iconWrap = doc.createElement("span");
			iconWrap.className = "cf-rss-img-fallback-icon";
			iconWrap.setAttribute("aria-hidden", "true");
			const svgNs = "http://www.w3.org/2000/svg";
			const svg = doc.createElementNS(svgNs, "svg");
			svg.setAttribute("viewBox", "0 0 24 24");
			svg.setAttribute("fill", "none");
			svg.setAttribute("stroke", "currentColor");
			svg.setAttribute("stroke-width", "1.8");
			svg.setAttribute("stroke-linecap", "round");
			svg.setAttribute("stroke-linejoin", "round");
			const line = doc.createElementNS(svgNs, "line");
			line.setAttribute("x1", "2");
			line.setAttribute("y1", "2");
			line.setAttribute("x2", "22");
			line.setAttribute("y2", "22");
			const path1 = doc.createElementNS(svgNs, "path");
			path1.setAttribute("d", "M10.41 10.41a2 2 0 1 1-2.83-2.83");
			const path2 = doc.createElementNS(svgNs, "path");
			path2.setAttribute("d", "M13.5 13.5 6 21");
			const path3 = doc.createElementNS(svgNs, "path");
			path3.setAttribute("d", "M18 12l3 3");
			const path4 = doc.createElementNS(svgNs, "path");
			path4.setAttribute("d", "M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59");
			const path5 = doc.createElementNS(svgNs, "path");
			path5.setAttribute("d", "M21 15V5a2 2 0 0 0-2-2H9");
			svg.append(line, path1, path2, path3, path4, path5);
			iconWrap.appendChild(svg);
			info.appendChild(iconWrap);

			const textWrap = doc.createElement("div");
			textWrap.className = "cf-rss-img-fallback-text";

			const titleEl = doc.createElement("span");
			titleEl.className = "cf-rss-img-fallback-title";
			const altText = (img.alt || "").trim();
			titleEl.textContent = altText ? `图片加载失败：${altText}` : "图片加载失败";
			textWrap.appendChild(titleEl);

			const host = extractImageHost(cleanOriginalUrl || initialSrc);
			if (host) {
				const hostEl = doc.createElement("span");
				hostEl.className = "cf-rss-img-fallback-host";
				hostEl.textContent = host;
				textWrap.appendChild(hostEl);
			}
			info.appendChild(textWrap);
			fallback.appendChild(info);

			const actions = doc.createElement("div");
			actions.className = "cf-rss-img-fallback-actions";

			const retryBtn = doc.createElement("button");
			retryBtn.type = "button";
			retryBtn.className = "cf-rss-img-retry";
			retryBtn.textContent = "重试";
			const onRetryClick = (e: MouseEvent) => {
				e.preventDefault();
				e.stopPropagation();
				const nextAttempt = Number(img.dataset.retryCount || "0") + 1;
				img.dataset.retryCount = String(nextAttempt);
				removeFallbackCard(img);
				delete img.dataset.broken;
				img.removeAttribute("srcset");
				img.referrerPolicy = "no-referrer";
				img.setAttribute("referrerpolicy", "no-referrer");
				img.loading = "eager";
				img.setAttribute("loading", "eager");

				if (isProxyImageUrl(initialSrc) && cleanOriginalUrl) {
					img.dataset.loadStage = "initial";
					img.removeAttribute("src");
					window.requestAnimationFrame(() => {
						if (!img.isConnected) return;
						img.src = initialSrc;
					});
				} else {
					const retryTarget = cleanOriginalUrl || initialSrc;
					img.dataset.loadStage = "fallback";
					if (retryTarget) {
						img.src = buildRetryImageUrl(retryTarget, nextAttempt);
					}
				}
			};
			retryBtn.addEventListener("click", onRetryClick);
			actions.appendChild(retryBtn);

			if (cleanOriginalUrl) {
				const link = doc.createElement("a");
				link.className = "cf-rss-img-open";
				link.href = cleanOriginalUrl;
				link.target = "_blank";
				link.rel = "noopener noreferrer";
				link.textContent = "查看原图 ↗";
				actions.appendChild(link);
			}

			fallback.appendChild(actions);

			// Insert after enclosing <a> if the image is wrapped in a link so we never create invalid nested <a> tags
			const enclosingAnchor = img.closest("a");
			const insertTarget = enclosingAnchor && container.contains(enclosingAnchor) ? enclosingAnchor : img;
			insertTarget.insertAdjacentElement("afterend", fallback);
			fallbackCards.set(img, fallback);
			cleanups.push(() => {
				retryBtn.removeEventListener("click", onRetryClick);
				removeFallbackCard(img);
			});
		};

		const handleImageError = (img: HTMLImageElement) => {
			const stage = img.dataset.loadStage || "initial";
			const currentSrc = img.getAttribute("src") || "";
			const initialSrc = img.dataset.initialSrc || currentSrc;
			const cleanOriginalUrl = extractCleanOriginalImageUrl(initialSrc, img.getAttribute("data-original-src"));

			// Stage 1 -> Stage 2: Proxy failed -> automatically fall back to direct external URL with no-referrer
			if (stage === "initial" && isProxyImageUrl(currentSrc) && cleanOriginalUrl && cleanOriginalUrl !== currentSrc) {
				img.dataset.loadStage = "fallback";
				delete img.dataset.broken;
				removeFallbackCard(img);
				img.removeAttribute("srcset");
				img.referrerPolicy = "no-referrer";
				img.setAttribute("referrerpolicy", "no-referrer");
				img.loading = "eager";
				img.setAttribute("loading", "eager");
				const retryAttempt = Number(img.dataset.retryCount || "0");
				img.src = retryAttempt > 0 ? buildRetryImageUrl(cleanOriginalUrl, retryAttempt) : cleanOriginalUrl;
				return;
			}

			img.dataset.loadStage = "failed";
			attachBrokenFallback(img);
			rebuildGallery();
		};

		let eagerAssigned = 0;
		for (const img of images) {
			if (!img.dataset.initialSrc) {
				img.dataset.initialSrc = img.getAttribute("src") || "";
			}
			if (!img.dataset.loadStage) {
				img.dataset.loadStage = "initial";
			}
			img.referrerPolicy = "no-referrer";
			img.setAttribute("referrerpolicy", "no-referrer");

			// Set loading="eager" on the first 2 non-inline block images for faster above-the-fold load
			if (
				eagerAssigned < 2 &&
				!img.closest(".article-embed-thumb") &&
				!isLikelyTrackerOrTinyImage({
					src: img.dataset.initialSrc,
					originalSrc: img.getAttribute("data-original-src"),
					isInline: img.dataset.inline === "true",
					widthAttr: img.getAttribute("width"),
					heightAttr: img.getAttribute("height"),
				})
			) {
				img.loading = "eager";
				img.setAttribute("loading", "eager");
				eagerAssigned++;
			}

			const checkInline = () => {
				if (img.naturalWidth > 0 && img.naturalWidth <= 64 && img.naturalHeight <= 64) {
					img.dataset.inline = "true";
				}
			};

			const onLoad = () => {
				delete img.dataset.broken;
				removeFallbackCard(img);
				checkInline();
				const loadedSrc = img.currentSrc || img.getAttribute("src") || "";
				if (loadedSrc) loadedLightboxUrlsRef.current.add(loadedSrc);
				rebuildGallery();
			};
			const onError = () => {
				handleImageError(img);
			};
			const onClick = (e: MouseEvent) => {
				if (img.dataset.inline === "true" || img.dataset.broken === "true") return;
				if (img.closest(".article-embed-thumb")) return;
				if (e.metaKey || e.ctrlKey || e.shiftKey) return;
				const parentLink = img.closest("a");
				if (parentLink) e.preventDefault();
				const idx = Number(img.dataset.galleryIdx);
				if (Number.isFinite(idx) && idx >= 0) {
					lastGalleryIndexRef.current = idx;
					setLightboxZoom(1);
					setLightboxPan({ x: 0, y: 0 });
					setLightboxIndex(idx);
				}
			};

			img.addEventListener("load", onLoad);
			img.addEventListener("error", onError);
			img.addEventListener("click", onClick);
			cleanups.push(() => {
				img.removeEventListener("load", onLoad);
				img.removeEventListener("error", onError);
				img.removeEventListener("click", onClick);
				delete img.dataset.galleryIdx;
			});

			if (img.complete) {
				if (img.naturalWidth === 0) {
					// Skip SVGs without intrinsic pixel dimensions unless a real error event fires
					const currentSrc = img.currentSrc || img.getAttribute("src") || "";
					const cleanOriginal = extractCleanOriginalImageUrl(currentSrc, img.getAttribute("data-original-src"));
					if (!isSvgImageUrl(currentSrc) && !isSvgImageUrl(cleanOriginal)) {
						handleImageError(img);
					}
				} else {
					checkInline();
				}
			}
		}

		rebuildGallery();

		// 2. Code blocks: wrap <pre> in .cf-rss-code-block with header (lang badge + wrap toggle + copy), collapse >35 lines, and lazy syntax highlighting
		const pres = Array.from(container.querySelectorAll<HTMLPreElement>("pre"));
		const codeHeaderEntries: Array<{ pre: HTMLPreElement; langSpan: HTMLSpanElement }> = [];

		for (const pre of pres) {
			if (pre.parentElement?.classList.contains("cf-rss-code-block")) continue;
			const parent = pre.parentNode;
			if (!parent) continue;

			const doc = container.ownerDocument;
			const wrapper = doc.createElement("div");
			wrapper.className = codeWrapRef.current ? "cf-rss-code-block cf-code-wrap" : "cf-rss-code-block";

			const header = doc.createElement("div");
			header.className = "cf-rss-code-header";

			const langSpan = doc.createElement("span");
			langSpan.className = "cf-rss-code-lang";
			langSpan.textContent = detectCodeLanguage(pre);
			codeHeaderEntries.push({ pre, langSpan });

			const actionsWrap = doc.createElement("div");
			actionsWrap.className = "cf-rss-code-actions";

			// Wrap toggle button
			const wrapBtn = doc.createElement("button");
			wrapBtn.type = "button";
			wrapBtn.className = "cf-rss-code-btn";
			wrapBtn.dataset.action = "wrap";
			wrapBtn.textContent = "换行";
			wrapBtn.setAttribute("aria-label", "切换代码自动换行");
			wrapBtn.dataset.active = codeWrapRef.current ? "true" : "false";
			wrapBtn.setAttribute("aria-pressed", codeWrapRef.current ? "true" : "false");

			const onToggleWrap = () => {
				wrapper.dataset.wrapManual = "1";
				const nextWrapped = wrapper.classList.toggle("cf-code-wrap");
				wrapBtn.dataset.active = nextWrapped ? "true" : "false";
				wrapBtn.setAttribute("aria-pressed", nextWrapped ? "true" : "false");
			};
			wrapBtn.addEventListener("click", onToggleWrap);

			// Copy button
			const copyBtn = doc.createElement("button");
			copyBtn.type = "button";
			copyBtn.className = "cf-rss-copy-btn";
			copyBtn.textContent = "复制";
			copyBtn.setAttribute("aria-label", "复制代码块");

			const onCopy = async () => {
				const codeEl = pre.querySelector("code");
				const text = (codeEl ? codeEl.textContent : pre.textContent) || "";
				try {
					await navigator.clipboard.writeText(text.trimEnd());
					copyBtn.textContent = "已复制";
					copyBtn.dataset.copied = "true";
					const t = window.setTimeout(() => {
						copyBtn.textContent = "复制";
						delete copyBtn.dataset.copied;
					}, 1600);
					timers.push(t);
				} catch {
					onNotify("复制失败，请手动选中复制", "error");
				}
			};
			copyBtn.addEventListener("click", onCopy);

			actionsWrap.appendChild(wrapBtn);
			actionsWrap.appendChild(copyBtn);
			header.appendChild(langSpan);
			header.appendChild(actionsWrap);

			parent.insertBefore(wrapper, pre);
			wrapper.appendChild(header);
			wrapper.appendChild(pre);

			// Collapse long code blocks (> 35 lines) with inline expand/collapse toggle
			const codeEl = pre.querySelector("code");
			const rawCodeText = ((codeEl ? codeEl.textContent : pre.textContent) || "").replace(/\r?\n$/, "");
			const lineCount = rawCodeText ? rawCodeText.split(/\r?\n/).length : 0;
			let expandBtn: HTMLButtonElement | null = null;
			let onToggleExpand: (() => void) | null = null;

			if (lineCount > CODE_COLLAPSE_LINE_THRESHOLD) {
				wrapper.classList.add("cf-code-collapsed");
				expandBtn = doc.createElement("button");
				expandBtn.type = "button";
				expandBtn.className = "cf-code-expand-btn";
				expandBtn.textContent = `展开全部 ${lineCount} 行`;
				expandBtn.setAttribute("aria-expanded", "false");
				onToggleExpand = () => {
					const isCollapsed = wrapper.classList.toggle("cf-code-collapsed");
					if (expandBtn) {
						expandBtn.textContent = isCollapsed ? `展开全部 ${lineCount} 行` : "收起代码";
						expandBtn.setAttribute("aria-expanded", isCollapsed ? "false" : "true");
					}
				};
				expandBtn.addEventListener("click", onToggleExpand);
				wrapper.appendChild(expandBtn);
			}

			cleanups.push(() => {
				wrapBtn.removeEventListener("click", onToggleWrap);
				copyBtn.removeEventListener("click", onCopy);
				if (expandBtn && onToggleExpand) {
					expandBtn.removeEventListener("click", onToggleExpand);
				}
				if (wrapper.parentNode) {
					wrapper.parentNode.insertBefore(pre, wrapper);
					wrapper.remove();
				}
			});
		}

		// Lazily apply highlight.js syntax highlighting to <pre><code> blocks
		if (pres.length > 0) {
			void highlightCodeBlocks(container).then(() => {
				if (cancelled) return;
				for (const { pre, langSpan } of codeHeaderEntries) {
					if (langSpan.textContent === "CODE") {
						const detected = pre.querySelector("code")?.dataset.hljsLang;
						if (detected && detected !== "plaintext") {
							langSpan.textContent = formatCodeLanguageLabel(detected);
						}
					}
				}
			});
		}

		// 3. Intercept in-page footnotes & `#cf-anchor-*` clicks for smooth scrolling inside scrollContainerRef
		const onProseAnchorClick = (e: MouseEvent) => {
			if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
			const targetNode = e.target as Element | null;
			const anchor = targetNode?.closest?.('a[href^="#"]') as HTMLAnchorElement | null;
			if (!anchor || !container.contains(anchor)) return;

			const rawHref = (anchor.getAttribute("href") || "").trim();
			if (!rawHref.startsWith("#")) return;
			// Always prevent mutating location.hash or opening a new tab
			e.preventDefault();

			const rawId = rawHref.slice(1).trim();
			if (!rawId) return;
			let decodedId = rawId;
			try {
				decodedId = decodeURIComponent(rawId);
			} catch {
				// keep rawId
			}

			const candidates = [rawId, decodedId, `cf-anchor-${rawId}`, `cf-anchor-${decodedId}`];
			let targetEl: HTMLElement | null = null;
			for (const cid of candidates) {
				if (!cid) continue;
				try {
					const found = container.querySelector<HTMLElement>(`#${CSS.escape(cid)}`);
					if (found) {
						targetEl = found;
						break;
					}
				} catch {
					// ignore invalid selector
				}
			}

			const scroller = scrollContainerRef.current;
			if (!targetEl || !scroller) return;

			const scrollerRect = scroller.getBoundingClientRect();
			const targetRect = targetEl.getBoundingClientRect();
			const offset = currentModeRef.current !== "original" || isTranslatingRef.current ? 80 : 28;
			const nextTop = Math.max(0, scroller.scrollTop + (targetRect.top - scrollerRect.top) - offset);
			scrollSmooth(scroller, { top: nextTop, behavior: "smooth" });

			targetEl.classList.remove("cf-anchor-highlight");
			void targetEl.offsetWidth;
			targetEl.classList.add("cf-anchor-highlight");
			const highlightTarget = targetEl;
			const t = window.setTimeout(() => {
				highlightTarget.classList.remove("cf-anchor-highlight");
			}, 1600);
			timers.push(t);
		};

		container.addEventListener("click", onProseAnchorClick);
		cleanups.push(() => {
			container.removeEventListener("click", onProseAnchorClick);
		});

		return () => {
			cancelled = true;
			for (const t of timers) window.clearTimeout(t);
			for (const fn of cleanups) fn();
		};
	}, [baseNormalizedHtml, isLegacyBilingualView, onNotify]);

	// Actions (declared before custom event listener effect so keyboard events can invoke latest handlers via ref)
	const handleFulltext = useCallback(
		async (preferBrowser = false) => {
			if (!article) return;
			const targetId = article.id;
			const reqSeq = ++fulltextReqSeqRef.current;
			const isStale = () => activeArticleIdRef.current !== targetId || fulltextReqSeqRef.current !== reqSeq;

			setActiveMenu(null);
			setIsFetchingFulltext(true);
			try {
				const { result } = await api.fetchFulltext(targetId, preferBrowser);
				if (isStale()) return;
				if (result.updated) {
					streamBlocksRef.current = {};
					setStreamBlocks({});
					setStreamSegments([]);
					updateReadingMode("original");
					onNotify(result.status === "browser" ? "已通过 Browser Run 抓取渲染全文" : "全文抓取成功");
					onArticleUpdated();
				} else {
					onNotify("未能提取到更完整的正文（可尝试 Browser Run 模式）", "error");
				}
			} catch (err) {
				if (isStale()) return;
				onNotify(err instanceof Error ? err.message : "全文抓取失败", "error");
			} finally {
				if (!isStale()) {
					setIsFetchingFulltext(false);
				}
			}
		},
		[article, onArticleUpdated, onNotify, updateReadingMode],
	);

	const handleRefreshArticle = useCallback(async () => {
		if (!article) return;
		const targetId = article.id;
		const reqSeq = ++refreshReqSeqRef.current;
		const isStale = () => activeArticleIdRef.current !== targetId || refreshReqSeqRef.current !== reqSeq;

		setActiveMenu(null);
		setIsRefreshingArticle(true);
		try {
			const { result } = await api.refreshArticle(targetId);
			if (isStale()) return;
			if (result.updated) {
				streamBlocksRef.current = {};
				setStreamBlocks({});
				setStreamSegments([]);
				updateReadingMode("original");
				const msg =
					result.source === "browser"
						? "当前文章已通过 Browser Run 刷新正文"
						: result.source === "fulltext"
							? "当前文章已刷新并重新抓取正文"
							: "当前文章已从 RSS 刷新";
				onNotify(msg);
				onArticleUpdated();
			} else {
				onNotify(result.message || "未能刷新当前文章", "error");
			}
		} catch (err) {
			if (isStale()) return;
			onNotify(err instanceof Error ? err.message : "刷新当前文章失败", "error");
		} finally {
			if (!isStale()) {
				setIsRefreshingArticle(false);
			}
		}
	}, [article, onArticleUpdated, onNotify, updateReadingMode]);

	const handleSummarize = useCallback(
		async (summarizeMode: ArticleSummarizeMode = "standard") => {
			if (!article) return;
			const targetId = article.id;
			const reqSeq = ++summarizeReqSeqRef.current;
			const isStale = () => activeArticleIdRef.current !== targetId || summarizeReqSeqRef.current !== reqSeq;

			setIsSummarizing(true);
			setSummarizingMode(summarizeMode);
			setAiCollapsed(false);
			try {
				if (onSummarize) {
					await onSummarize(summarizeMode);
				} else {
					await api.summarizeArticle(targetId, summarizeMode);
					if (isStale()) return;
					onNotify(summarizeMode === "deep" ? "深度拆解已生成" : "AI 摘要与评分已更新");
					onArticleUpdated();
				}
			} catch (err) {
				if (isStale()) return;
				onNotify(err instanceof Error ? err.message : "AI 摘要失败（请检查 Workers AI 或外部密钥）", "error");
			} finally {
				if (!isStale()) {
					setIsSummarizing(false);
					setSummarizingMode(null);
				}
			}
		},
		[article, onArticleUpdated, onNotify, onSummarize],
	);

	const handleTranslate = useCallback(
		async (force = false) => {
			if (!article) return;
			const hasCached = hasArticleCachedTranslation || hasInPlaceBlocks;

			if (!force && hasCached) {
				updateReadingMode(mode === "original" ? "bilingual" : "original");
				return;
			}

			const targetId = article.id;
			const reqSeq = ++translateReqSeqRef.current;
			const isStale = () => activeArticleIdRef.current !== targetId || translateReqSeqRef.current !== reqSeq;

			// Clear any previous translation DOM before streaming fresh chunks
			if (proseRef.current) {
				syncInPlaceTranslations(proseRef.current, {});
			}

			streamBlocksRef.current = {};
			isTranslatingRef.current = true;
			updateReadingMode("bilingual");
			setIsTranslating(true);
			setStreamBlocks({});
			setStreamSegments([]);
			setTranslateProgress({ current: 0, total: 1 });

			try {
				const result = await api.streamTranslateArticle(targetId, {
					force,
					onSegment: (segment, index, total) => {
						if (isStale()) return;
						if (segment.id) {
							streamBlocksRef.current[segment.id] = segment.translated;
							if (proseRef.current) {
								const activeMode = currentModeRef.current === "translated" ? "translated" : "bilingual";
								applySingleBlockTranslation(proseRef.current, segment.id, segment.translated, activeMode);
							}
						}
						setTranslateProgress({ current: index + 1, total });
					},
				});
				if (isStale()) return;
				const finalBlocks =
					result.blocks && Object.keys(result.blocks).length > 0 ? result.blocks : { ...streamBlocksRef.current };
				streamBlocksRef.current = finalBlocks;
				setStreamBlocks(finalBlocks);
				setStreamSegments(result.segments);
				if (result.segments.length === 0) {
					onNotify("该文章无需翻译或已是目标语言");
					updateReadingMode("original");
				} else {
					onNotify("原位双语翻译完成并已缓存至 R2");
					onArticleUpdated();
				}
			} catch (err) {
				if (isStale()) return;
				onNotify(err instanceof Error ? err.message : "双语翻译失败", "error");
				updateReadingMode("original");
			} finally {
				if (!isStale()) {
					isTranslatingRef.current = false;
					setIsTranslating(false);
					setTranslateProgress(null);
				}
			}
		},
		[article, hasArticleCachedTranslation, hasInPlaceBlocks, mode, onArticleUpdated, onNotify, updateReadingMode],
	);

	// Listen for window custom events dispatched by App.tsx keyboard reading shortcuts
	const readerActionHandlersRef = useRef({
		toggleTranslate: () => void handleTranslate(false),
		fetchFulltext: () => void handleFulltext(false),
		toggleAi: toggleAiCollapsed,
		canFetch: Boolean(article?.url) && !isFetchingFulltext && !isRefreshingArticle,
		canTranslate: Boolean(article) && !isTranslating,
	});
	readerActionHandlersRef.current = {
		toggleTranslate: () => void handleTranslate(false),
		fetchFulltext: () => void handleFulltext(false),
		toggleAi: toggleAiCollapsed,
		canFetch: Boolean(article?.url) && !isFetchingFulltext && !isRefreshingArticle,
		canTranslate: Boolean(article) && !isTranslating,
	};

	useEffect(() => {
		const onReaderScroll = (e: Event) => {
			const scroller = scrollContainerRef.current;
			if (!scroller) return;
			const detail = (e as CustomEvent<{ direction: "down" | "up"; page?: boolean }>).detail;
			if (!detail || (detail.direction !== "down" && detail.direction !== "up")) return;
			const factor = detail.page === false ? 0.35 : 0.82;
			const step = Math.max(120, Math.round(scroller.clientHeight * factor));
			const delta = detail.direction === "down" ? step : -step;
			const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
			const nextTop = Math.min(maxTop, Math.max(0, scroller.scrollTop + delta));
			scrollSmooth(scroller, { top: nextTop, behavior: "smooth" });
		};

		const onReaderAction = (e: Event) => {
			const detail = (e as CustomEvent<{ action: "toggle-translate" | "fetch-fulltext" | "toggle-ai" }>).detail;
			if (!detail?.action) return;
			const handlers = readerActionHandlersRef.current;
			if (detail.action === "toggle-translate" && handlers.canTranslate) {
				handlers.toggleTranslate();
			} else if (detail.action === "fetch-fulltext" && handlers.canFetch) {
				handlers.fetchFulltext();
			} else if (detail.action === "toggle-ai") {
				handlers.toggleAi();
			}
		};

		window.addEventListener("cf-rss-reader-scroll", onReaderScroll);
		window.addEventListener("cf-rss-reader-action", onReaderAction);
		return () => {
			window.removeEventListener("cf-rss-reader-scroll", onReaderScroll);
			window.removeEventListener("cf-rss-reader-action", onReaderAction);
		};
	}, []);

	const handleJumpToHeading = (id: string) => {
		const scroller = scrollContainerRef.current;
		const container = proseRef.current;
		if (!scroller || !container) return;
		const target = container.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
		if (!target) return;
		const scrollerRect = scroller.getBoundingClientRect();
		const targetRect = target.getBoundingClientRect();
		const offset = mode !== "original" || isTranslating ? 76 : 24;
		const nextTop = Math.max(0, scroller.scrollTop + (targetRect.top - scrollerRect.top) - offset);
		scrollSmooth(scroller, { top: nextTop, behavior: "smooth" });
		setActiveHeadingId(id);
		setActiveMenu(null);
	};

	const scrollToTop = () => {
		const scroller = scrollContainerRef.current;
		if (!scroller) return;
		scrollSmooth(scroller, { top: 0, behavior: "smooth" });
	};

	const paperTheme = readerPrefs.paperTheme || "auto";
	const surfaceClass = getReaderSurfaceClass(paperTheme);
	const articleWidthClass = `reader-width-${readerPrefs.width}`;
	const articleSizeClass = `reader-size-${readerPrefs.fontSize}`;

	if (isLoading) {
		return (
			<main className={`flex flex-1 flex-col ${surfaceClass}`}>
				<header className="safe-top reader-chrome-bar shrink-0 border-b backdrop-blur-md md:hidden">
					<div className="flex h-14 items-center gap-2 px-3">
						{onBack && (
							<button
								type="button"
								onClick={onBack}
								aria-label="返回文章列表"
								className="-ml-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--reader-muted)] transition active:scale-[0.97] active:bg-[var(--reader-surface)]"
							>
								<ArrowLeft className="h-5 w-5" />
							</button>
						)}
						<span className="truncate text-sm font-medium text-[var(--reader-muted)]">正在加载文章…</span>
					</div>
				</header>
				<div className="reader-chrome-bar hidden h-14 shrink-0 border-b md:block" />
				<div className="flex-1 overflow-y-auto px-5 py-7 sm:px-10 sm:py-10">
					{showDelayedSkeleton && (
						<div className={`mx-auto w-full ${articleWidthClass} anim-fade-enter animate-pulse space-y-5`}>
							<div className="h-3.5 w-1/3 rounded bg-[var(--reader-border)]" />
							<div className="h-8 w-4/5 rounded bg-[var(--reader-border)]" />
							<div className="h-28 w-full rounded-2xl bg-[var(--reader-surface)]" />
							<div className="space-y-3 pt-4">
								<div className="h-4 w-full rounded bg-[var(--reader-border)]" />
								<div className="h-4 w-11/12 rounded bg-[var(--reader-border)]" />
								<div className="h-4 w-4/5 rounded bg-[var(--reader-border)]" />
							</div>
						</div>
					)}
				</div>
			</main>
		);
	}

	if (!article && error) {
		return (
			<main className={`flex flex-1 flex-col ${surfaceClass}`}>
				<header className="safe-top reader-chrome-bar shrink-0 border-b backdrop-blur-md md:hidden">
					<div className="flex h-14 items-center gap-2 px-3">
						{onBack && (
							<button
								type="button"
								onClick={onBack}
								aria-label="返回文章列表"
								className="-ml-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--reader-muted)] transition active:scale-[0.97] active:bg-[var(--reader-surface)]"
							>
								<ArrowLeft className="h-5 w-5" />
							</button>
						)}
						<span className="truncate text-sm font-medium text-[var(--reader-text)]">返回文章列表</span>
					</div>
				</header>
				<div className="reader-chrome-bar hidden h-14 shrink-0 border-b md:block" />
				<div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
					<BookOpen className="mb-3.5 h-10 w-10 text-[var(--reader-muted)] opacity-45" />
					<p className="text-sm font-medium text-[var(--reader-text)]">{error}</p>
					{onBack && (
						<button
							type="button"
							onClick={onBack}
							className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--reader-accent)] px-4 text-xs font-semibold text-white transition hover:opacity-90 active:scale-[0.97]"
						>
							<ArrowLeft className="h-3.5 w-3.5" />
							<span>返回文章列表</span>
						</button>
					)}
				</div>
			</main>
		);
	}

	if (!article) {
		return (
			<main className={`hidden flex-1 flex-col md:flex ${surfaceClass}`}>
				<div className="reader-chrome-bar flex h-14 shrink-0 items-center justify-between border-b px-4">
					<div className="flex items-center gap-1">
						{onToggleSidebar && (
							<button
								type="button"
								onClick={onToggleSidebar}
								title={sidebarCollapsed ? "展开侧边栏 ([)" : "收起侧边栏 ([)"}
								aria-label={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
								className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--reader-muted)] transition hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)] active:scale-[0.97]"
							>
								{sidebarCollapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
							</button>
						)}
					</div>
					{onToggleFocusMode && (
						<button
							type="button"
							onClick={onToggleFocusMode}
							title={focusMode ? "退出专注模式 (z)" : "专注阅读模式 (z)"}
							aria-label={focusMode ? "退出专注模式" : "专注阅读模式"}
							className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--reader-muted)] transition hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)] active:scale-[0.97]"
						>
							{focusMode ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
						</button>
					)}
				</div>
				<div className="flex flex-1 flex-col items-center justify-center px-8 text-center text-[var(--reader-muted)]">
					<BookOpen className="mb-3.5 h-10 w-10 opacity-30" />
					<p className="text-sm font-medium text-[var(--reader-muted)]">选择一篇文章开始阅读</p>
					<div className="mt-5 flex flex-wrap justify-center gap-x-4 gap-y-2 text-[11px] text-[var(--reader-muted)]">
						{(
							[
								["j / k", "上下篇"],
								["Space", "翻页"],
								["m", "已读"],
								["s", "星标"],
								["t", "翻译"],
								["z", "专注模式"],
								["?", "全部快捷键"],
							] as const
						).map(([key, label]) => (
							<span key={key} className="inline-flex items-center gap-1.5">
								<kbd className="rounded-md border border-[var(--reader-border)] bg-[var(--reader-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--reader-muted)]">
									{key}
								</kbd>
								<span>{label}</span>
							</span>
						))}
					</div>
				</div>
			</main>
		);
	}

	const canRefreshOrFetch = article.feed_type === "rss" || Boolean(article.url);
	const isBusyFetching = isRefreshingArticle || isFetchingFulltext;
	const paperPalette = getPaperPalette(paperTheme);
	const fulltextBadge = formatFulltextBadge(article.fulltext_status, paperTheme);

	const hasTranslatedTitle = Boolean(article.title_zh && article.title_zh !== article.title);
	const showOriginalAsPrimary = hasTranslatedTitle && mode === "original" && preferOriginalTitle;
	const displayTitle = showOriginalAsPrimary ? article.title : article.title_zh || article.title;
	const secondaryTitle = hasTranslatedTitle ? (showOriginalAsPrimary ? article.title_zh : article.title) : null;

	const canonicalOrUrl = article.canonical_url || article.url;
	const displayDomain = extractDisplayHostname(canonicalOrUrl);
	const hasAudioEnclosure = isAudioEnclosure(article.enclosure_url, article.enclosure_type);

	const hasCachedTranslation = hasArticleCachedTranslation || hasInPlaceBlocks;
	const showAiCard = Boolean(
		article.ai_tldr || isSummarizing || article.ai_status === "processing" || article.ai_status === "failed",
	);
	const aiMeta = article.ai_meta ?? null;
	const aiSubscores = aiMeta?.subscores;
	const aiFlags = aiMeta?.flags ?? [];
	const aiEntities = (aiMeta?.entities ?? []).filter((e) => Boolean(e && e.trim()));
	const aiVerdict = aiMeta?.verdict?.trim() || "";
	const hasScoreBreakdown = Boolean(aiVerdict || aiSubscores || aiFlags.length > 0);
	const isDeepSummary = aiMeta?.mode === "deep";
	const contentTypeLabel = article.ai_content_type ? CONTENT_TYPE_LABELS[article.ai_content_type] : null;
	const isStaleSummary =
		(article.fulltext_status === "fetched" || article.fulltext_status === "browser") &&
		aiMeta?.summary_source === "rss";

	const showDigestContext = Boolean(digestContext && (digestContext.whyItMatters || digestContext.readingAngle));

	const showTruncatedRssCta =
		article.fulltext_status === "rss" &&
		Boolean(article.url) &&
		(readingStats.wordCount < 260 || TRUNCATED_TAIL_PATTERN.test(readingStats.plainTail));

	const showTranslationTruncatedNotice =
		mode !== "original" && !isTranslating && Boolean(article.translation?.truncated);

	const allClusterSiblings = article.cluster_siblings ?? [];
	const otherClusterSiblings = allClusterSiblings.filter((sib) => sib.id !== article.id);
	const clusterDiscussionSibling =
		otherClusterSiblings.find((sib) => Boolean(sib.comments_url)) ??
		(article.comments_url ? { feed_title: article.feed_title || "社区", comments_url: article.comments_url } : null);
	const clusterDiscussionUrl = article.dedup_comments_url || clusterDiscussionSibling?.comments_url || null;
	const clusterDiscussionLabel = clusterDiscussionSibling?.feed_title || "社区";

	const handleRunUnmerge = async (targetId: string) => {
		if (!onUnmergeArticle || isMutatingCluster || busyClusterAction) return;
		setBusyClusterAction(`unmerge:${targetId}`);
		try {
			await onUnmergeArticle(targetId);
		} finally {
			setBusyClusterAction(null);
		}
	};

	const handleRunPromote = async (targetId: string) => {
		if (!onPromoteArticle || isMutatingCluster || busyClusterAction) return;
		setBusyClusterAction(`promote:${targetId}`);
		try {
			await onPromoteArticle(targetId);
		} finally {
			setBusyClusterAction(null);
		}
	};

	// Title scales across all 5 font sizes and uses Latin-first serif stack matching index.css
	const titleSizeClass =
		readerPrefs.fontSize === "xs"
			? "text-[20px] sm:text-[24px]"
			: readerPrefs.fontSize === "sm"
				? "text-[22px] sm:text-[26px]"
				: readerPrefs.fontSize === "lg"
					? "text-[26px] sm:text-[34px]"
					: readerPrefs.fontSize === "xl"
						? "text-[28px] sm:text-[38px]"
						: "text-2xl sm:text-[30px]";

	const subtitleSizeClass =
		readerPrefs.fontSize === "xs"
			? "text-[13px]"
			: readerPrefs.fontSize === "sm"
				? "text-[14px]"
				: readerPrefs.fontSize === "lg"
					? "text-[16.5px]"
					: readerPrefs.fontSize === "xl"
						? "text-[18px]"
						: "text-[15px]";

	const headingFontStyle =
		readerPrefs.fontFamily === "serif"
			? {
					fontFamily:
						'Georgia, "Times New Roman", "Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", "STSong", serif',
				}
			: undefined;

	const headerElevationClass = isScrolled
		? "shadow-[0_1px_10px_-2px_rgba(28,25,23,0.08)] dark:shadow-[0_2px_12px_-2px_rgba(0,0,0,0.45)]"
		: "";

	const popoverBaseClass =
		"border border-[var(--reader-border)] bg-[var(--reader-bg)]/95 text-[var(--reader-text)] shadow-xl backdrop-blur-md";

	const currentFontSizeIdx = FONT_SIZE_ORDER.indexOf(readerPrefs.fontSize);

	// Popover 1: Expanded Typography, Paper Theme, Code Wrap & Dark Image Mode
	const typographyPopover = typoPresence.mounted && (
		<div
			className={`absolute top-full right-0 z-30 mt-2 w-80 max-w-[calc(100vw-1.5rem)] origin-top-right rounded-2xl p-4 ${popoverBaseClass} ${
				typoPresence.state === "exiting" ? "anim-popover-exit" : "anim-popover-enter"
			}`}
		>
			<div className="space-y-3.5 text-xs">
				<div>
					<div className="mb-1.5 font-medium text-[var(--reader-muted)]">纸张主题</div>
					<div className="grid grid-cols-5 gap-1.5">
						{PAPER_THEME_OPTIONS.map((opt) => {
							const active = paperTheme === opt.value;
							return (
								<button
									key={opt.value}
									type="button"
									onClick={() => updateReaderPrefs({ paperTheme: opt.value })}
									className={`flex flex-col items-center gap-1 rounded-xl py-1.5 transition active:scale-[0.96] ${
										active
											? "bg-[color-mix(in_srgb,var(--reader-accent)_14%,transparent)] text-[var(--reader-accent)] ring-1 ring-[var(--reader-accent)]/50"
											: "text-[var(--reader-muted)] hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)]"
									}`}
								>
									<span
										className={`h-5 w-5 rounded-full border border-[var(--reader-border)] shadow-2xs ${opt.swatchClass}`}
									/>
									<span className="text-[10px] font-medium">{opt.label}</span>
								</button>
							);
						})}
					</div>
				</div>

				<div>
					<div className="mb-1.5 flex items-center justify-between">
						<span className="font-medium text-[var(--reader-muted)]">字号</span>
						<div className="inline-flex items-center gap-1">
							<button
								type="button"
								disabled={currentFontSizeIdx <= 0}
								onClick={() => {
									if (currentFontSizeIdx > 0) {
										updateReaderPrefs({ fontSize: FONT_SIZE_ORDER[currentFontSizeIdx - 1] });
									}
								}}
								aria-label="减小字号"
								className="flex h-5 w-6 items-center justify-center rounded border border-[var(--reader-border)] bg-[var(--reader-surface)] text-[10px] font-semibold text-[var(--reader-heading)] transition hover:border-[var(--reader-accent)] disabled:opacity-35"
							>
								A-
							</button>
							<button
								type="button"
								disabled={currentFontSizeIdx >= FONT_SIZE_ORDER.length - 1}
								onClick={() => {
									if (currentFontSizeIdx < FONT_SIZE_ORDER.length - 1) {
										updateReaderPrefs({ fontSize: FONT_SIZE_ORDER[currentFontSizeIdx + 1] });
									}
								}}
								aria-label="增大字号"
								className="flex h-5 w-6 items-center justify-center rounded border border-[var(--reader-border)] bg-[var(--reader-surface)] text-[10px] font-semibold text-[var(--reader-heading)] transition hover:border-[var(--reader-accent)] disabled:opacity-35"
							>
								A+
							</button>
						</div>
					</div>
					<PaperSegmentedControl<ReaderFontSize>
						ariaLabel="正文和标题字号"
						value={readerPrefs.fontSize}
						onChange={(fontSize) => updateReaderPrefs({ fontSize })}
						options={[
							{ value: "xs", label: "极小" },
							{ value: "sm", label: "小" },
							{ value: "md", label: "中" },
							{ value: "lg", label: "大" },
							{ value: "xl", label: "极大" },
						]}
					/>
				</div>

				<div>
					<div className="mb-1.5 font-medium text-[var(--reader-muted)]">字体</div>
					<PaperSegmentedControl<ReaderFontFamily>
						ariaLabel="正文字体族"
						value={readerPrefs.fontFamily}
						onChange={(fontFamily) => updateReaderPrefs({ fontFamily })}
						options={[
							{ value: "sans", label: "无衬线" },
							{ value: "serif", label: "衬线体" },
						]}
					/>
				</div>

				<div>
					<div className="mb-1.5 font-medium text-[var(--reader-muted)]">行高</div>
					<PaperSegmentedControl<ReaderLineHeight>
						ariaLabel="正文行高"
						value={readerPrefs.lineHeight}
						onChange={(nextLh) => updateReaderPrefs({ lineHeight: nextLh })}
						options={[
							{ value: "compact", label: "紧凑" },
							{ value: "normal", label: "适中" },
							{ value: "relaxed", label: "宽松" },
						]}
					/>
				</div>

				<div className="hidden md:block">
					<div className="mb-1.5 font-medium text-[var(--reader-muted)]">阅读宽度</div>
					<PaperSegmentedControl<ReaderWidth>
						ariaLabel="正文阅读宽度"
						value={readerPrefs.width}
						onChange={(width) => updateReaderPrefs({ width })}
						options={[
							{ value: "narrow", label: "窄栏 600px" },
							{ value: "normal", label: "标准" },
							{ value: "wide", label: "宽栏" },
						]}
					/>
				</div>

				<div>
					<div className="mb-1.5 font-medium text-[var(--reader-muted)]">暗色图片适配</div>
					<PaperSegmentedControl<ReaderDarkImageMode>
						ariaLabel="暗色主题图片适配模式"
						value={readerPrefs.darkImageMode ?? "auto"}
						onChange={(darkImageMode) => updateReaderPrefs({ darkImageMode })}
						options={[
							{ value: "auto", label: "自动" },
							{ value: "soft", label: "柔和" },
							{ value: "light-bg", label: "浅底" },
							{ value: "invert", label: "反色" },
						]}
					/>
				</div>

				<div className="flex items-center justify-between border-t border-[var(--reader-border)] pt-3">
					<span className="font-medium text-[var(--reader-text)]">代码块自动换行</span>
					<button
						type="button"
						role="switch"
						aria-checked={Boolean(readerPrefs.codeWrap)}
						onClick={() => updateReaderPrefs({ codeWrap: !readerPrefs.codeWrap })}
						className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
							readerPrefs.codeWrap ? "bg-[var(--reader-accent)]" : "bg-[var(--reader-border)]"
						}`}
					>
						<span
							className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
								readerPrefs.codeWrap ? "translate-x-4.5" : "translate-x-1"
							}`}
						/>
					</button>
				</div>
			</div>
		</div>
	);

	const canShowSidebarToc = tocItems.length >= 2 && !isLegacyBilingualView;
	const sidebarTocOpen = readerPrefs.showSidebarToc ?? false;
	const hasSidebarToc = canShowSidebarToc && sidebarTocOpen;

	// Popover 2: Table of Contents (TOC, threshold >= 2 items)
	const tocPopover = tocPresence.mounted && tocItems.length >= 2 && (
		<div
			className={`absolute top-full right-0 z-30 mt-2 w-72 max-w-[calc(100vw-1.5rem)] origin-top-right rounded-2xl p-2 ${popoverBaseClass} ${
				tocPresence.state === "exiting" ? "anim-popover-exit" : "anim-popover-enter"
			}`}
		>
			<div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] font-semibold text-[var(--reader-muted)]">
				<div className="flex items-center gap-1.5">
					<span>文章目录</span>
					<span className="tabular-nums opacity-75">{tocItems.length} 节</span>
				</div>
				{canShowSidebarToc && (
					<button
						type="button"
						onClick={() => {
							updateReaderPrefs({ showSidebarToc: !sidebarTocOpen });
							setActiveMenu(null);
						}}
						title={sidebarTocOpen ? "收起右侧文章大纲" : "固定显示右侧文章大纲"}
						className={`${focusMode ? "hidden xl:inline-flex" : "hidden 2xl:inline-flex"} items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--reader-muted)] transition hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)]`}
					>
						{sidebarTocOpen ? (
							<>
								<PanelRightClose className="h-3 w-3" />
								<span>收起侧栏</span>
							</>
						) : (
							<>
								<PanelRightOpen className="h-3 w-3" />
								<span>展开侧栏</span>
							</>
						)}
					</button>
				)}
			</div>
			<nav aria-label="文章目录" className="max-h-72 space-y-0.5 overflow-y-auto px-1 pb-1">
				{tocItems.map((item) => {
					const active = activeHeadingId === item.id;
					return (
						<button
							key={item.id}
							type="button"
							onClick={() => handleJumpToHeading(item.id)}
							className={`flex w-full items-center rounded-lg px-2 py-1.5 text-left text-xs transition ${
								item.level === 1 ? "pl-4" : item.level === 2 ? "pl-6" : ""
							} ${
								active
									? "bg-[color-mix(in_srgb,var(--reader-accent)_14%,transparent)] font-semibold text-[var(--reader-accent)]"
									: "text-[var(--reader-muted)] hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)]"
							}`}
						>
							<span className="truncate">{item.text}</span>
						</button>
					);
				})}
			</nav>
		</div>
	);

	// Popover 3: Unified Refresh / Fulltext / Browser Run Menu
	const fetchPopover = fetchPresence.mounted && canRefreshOrFetch && (
		<div
			className={`absolute top-full right-0 z-30 mt-2 w-60 max-w-[calc(100vw-1.5rem)] origin-top-right rounded-2xl p-1.5 ${popoverBaseClass} ${
				fetchPresence.state === "exiting" ? "anim-popover-exit" : "anim-popover-enter"
			}`}
		>
			<button
				type="button"
				disabled={isBusyFetching}
				onClick={handleRefreshArticle}
				className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-[var(--reader-surface)] disabled:opacity-50"
			>
				<RefreshCw
					className={`mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--reader-muted)] ${
						isRefreshingArticle ? "animate-spin text-[var(--reader-accent)]" : ""
					}`}
				/>
				<div className="min-w-0">
					<div className="text-xs font-medium text-[var(--reader-heading)]">刷新当前文章</div>
					<div className="text-[11px] text-[var(--reader-muted)]">按订阅策略重新拉取本篇</div>
				</div>
			</button>

			{article.url && (
				<>
					<button
						type="button"
						disabled={isBusyFetching}
						onClick={() => handleFulltext(false)}
						className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-[var(--reader-surface)] disabled:opacity-50"
					>
						<FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--reader-muted)]" />
						<div className="min-w-0">
							<div className="text-xs font-medium text-[var(--reader-heading)]">轻量抓取全文</div>
							<div className="text-[11px] text-[var(--reader-muted)]">快速解析静态网页正文</div>
						</div>
					</button>
					<button
						type="button"
						disabled={isBusyFetching}
						onClick={() => handleFulltext(true)}
						className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-[var(--reader-surface)] disabled:opacity-50"
					>
						<Globe className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-500" />
						<div className="min-w-0">
							<div className="text-xs font-medium text-[var(--reader-heading)]">Browser Run 渲染抓取</div>
							<div className="text-[11px] text-[var(--reader-muted)]">适合 SPA / 动态加载网页</div>
						</div>
					</button>
				</>
			)}
		</div>
	);

	const proseClasses = ["article-prose", getReaderProseClasses(readerPrefs), `article-mode-${mode}`].join(" ");

	// Lightbox derived state & gesture handlers
	const activeLightboxIdx = lightboxIndex ?? lastGalleryIndexRef.current;
	const currentLightboxImg = galleryImages[activeLightboxIdx] ?? null;
	const currentLightboxEffect: LightboxImageEffect = lightboxImgEffects[activeLightboxIdx] ?? "none";

	const toggleLightboxEffect = (effect: Exclude<LightboxImageEffect, "none">) => {
		const nextEffect: LightboxImageEffect = currentLightboxEffect === effect ? "none" : effect;
		setLightboxImgEffects((prev) => ({ ...prev, [activeLightboxIdx]: nextEffect }));
		// Also sync per-image light-bg / invert class onto the corresponding image in the article prose
		const proseImg = proseRef.current?.querySelector<HTMLImageElement>(
			`img[data-gallery-idx="${activeLightboxIdx}"]`,
		);
		if (proseImg) {
			proseImg.classList.toggle("cf-img-light-bg", nextEffect === "light-bg");
			proseImg.classList.toggle("cf-img-invert", nextEffect === "invert");
		}
	};

	const lightboxOriginalUrl = currentLightboxImg
		? extractCleanOriginalImageUrl(currentLightboxImg.src, currentLightboxImg.originalSrc)
		: null;
	const effectiveLightboxSrc = !currentLightboxImg
		? ""
		: lightboxFallbackTried && lightboxOriginalUrl
			? lightboxRetryToken
				? buildRetryImageUrl(lightboxOriginalUrl, lightboxRetryCount, lightboxRetryToken)
				: lightboxOriginalUrl
			: lightboxRetryToken && !isProxyImageUrl(currentLightboxImg.src)
				? buildRetryImageUrl(currentLightboxImg.src, lightboxRetryCount, lightboxRetryToken)
				: currentLightboxImg.src;
	const lightboxHost = extractImageHost(lightboxOriginalUrl || currentLightboxImg?.src);

	const handleLightboxImageError = () => {
		if (
			!lightboxFallbackTried &&
			isProxyImageUrl(effectiveLightboxSrc) &&
			lightboxOriginalUrl &&
			lightboxOriginalUrl !== effectiveLightboxSrc
		) {
			setLightboxFallbackTried(true);
			setLightboxStatus("loading");
			return;
		}
		setLightboxStatus("error");
	};

	const handleLightboxRetry = () => {
		const nextCount = lightboxRetryCount + 1;
		setLightboxZoom(1);
		setLightboxPan({ x: 0, y: 0 });
		setLightboxFallbackTried(false);
		setLightboxRetryCount(nextCount);
		setLightboxRetryToken(`${nextCount}_${Date.now()}`);
		setLightboxStatus("loading");
	};

	const handleLightboxWheel = (e: React.WheelEvent<HTMLDivElement>) => {
		if (lightboxStatus === "error") return;
		e.preventDefault();
		const step = e.deltaY < 0 ? 0.25 : -0.25;
		adjustLightboxZoom(lightboxZoom + step);
	};

	const handleLightboxPointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
		if (lightboxZoom <= 1 || e.button !== 0) return;
		e.stopPropagation();
		e.currentTarget.setPointerCapture(e.pointerId);
		panDragRef.current = {
			active: true,
			pointerId: e.pointerId,
			startX: e.clientX,
			startY: e.clientY,
			originX: lightboxPan.x,
			originY: lightboxPan.y,
			moved: false,
		};
		setIsLightboxDragging(true);
	};

	const handleLightboxPointerMove = (e: React.PointerEvent<HTMLImageElement>) => {
		const drag = panDragRef.current;
		if (!drag.active || drag.pointerId !== e.pointerId) return;
		const dx = e.clientX - drag.startX;
		const dy = e.clientY - drag.startY;
		if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
			drag.moved = true;
		}
		setLightboxPan({ x: drag.originX + dx, y: drag.originY + dy });
	};

	const handleLightboxPointerEnd = (e: React.PointerEvent<HTMLImageElement>) => {
		const drag = panDragRef.current;
		if (!drag.active || drag.pointerId !== e.pointerId) return;
		if (e.currentTarget.hasPointerCapture(e.pointerId)) {
			e.currentTarget.releasePointerCapture(e.pointerId);
		}
		drag.active = false;
		drag.pointerId = null;
		setIsLightboxDragging(false);
	};

	const handleLightboxTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
		if (lightboxZoom > 1 || galleryImages.length <= 1 || e.touches.length !== 1) return;
		const touch = e.touches[0];
		touchSwipeRef.current = { startX: touch.clientX, startY: touch.clientY, active: true };
	};

	const handleLightboxTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
		const swipe = touchSwipeRef.current;
		if (!swipe.active || lightboxZoom > 1 || e.changedTouches.length !== 1) {
			touchSwipeRef.current.active = false;
			return;
		}
		touchSwipeRef.current.active = false;
		const touch = e.changedTouches[0];
		const dx = touch.clientX - swipe.startX;
		const dy = touch.clientY - swipe.startY;
		if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
			navigateLightbox(dx > 0 ? -1 : 1);
		}
	};

	const translatePercent =
		translateProgress && translateProgress.total > 0
			? Math.min(1, Math.max(0.06, translateProgress.current / translateProgress.total))
			: 0;

	const handleNextAction = () => {
		if (onMarkReadAndNext) {
			onMarkReadAndNext();
			return;
		}
		if (!article.is_read) {
			onToggleRead(article);
		}
		if (nextArticle && onSelectArticle) {
			onSelectArticle(nextArticle.id);
		} else {
			onNext?.();
		}
	};

	const handlePrevAction = () => {
		if (prevArticle && onSelectArticle) {
			onSelectArticle(prevArticle.id);
		} else {
			onPrev?.();
		}
	};

	const canGoPrev = Boolean(prevArticle || hasPrev);
	const canGoNext = Boolean(nextArticle || hasNext);
	const mobileHideActive = mobileChromeHidden && activeMenu === null;

	const iconBtnBase =
		"flex items-center justify-center rounded-lg text-[var(--reader-muted)] transition hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)] active:scale-[0.97]";
	const iconBtnActive = "bg-[var(--reader-surface)] text-[var(--reader-heading)]";

	return (
		<main className={`relative flex h-full flex-1 flex-col overflow-hidden ${surfaceClass}`}>
			{/* Mobile Compact Top Bar (immersive auto-hide on downward scroll, 36x36px touch targets) */}
			<header
				className={`safe-top reader-chrome-bar z-20 shrink-0 border-b backdrop-blur-md transition-[transform,box-shadow] duration-200 max-md:absolute max-md:inset-x-0 max-md:top-0 md:hidden ${headerElevationClass} ${
					mobileHideActive ? "pointer-events-none -translate-y-full" : "translate-y-0"
				}`}
			>
				<div className="flex h-14 items-center justify-between gap-2 px-2.5">
					<div className="flex min-w-0 flex-1 items-center gap-1.5">
						{onBack && (
							<button
								type="button"
								onClick={onBack}
								aria-label="返回文章列表"
								className="-ml-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--reader-text)] transition active:scale-[0.97] active:bg-[var(--reader-surface)]"
							>
								<ArrowLeft className="h-5 w-5" />
							</button>
						)}
						<button
							type="button"
							onClick={scrollToTop}
							title="点击返回顶部"
							className="min-w-0 flex-1 text-left"
						>
							<div className="truncate text-sm font-semibold text-[var(--reader-heading)] transition-opacity duration-200">
								{showStickyTitle ? displayTitle : article.feed_title}
							</div>
							{showStickyTitle && (
								<div className="truncate text-[10px] text-[var(--reader-muted)] tabular-nums">
									{article.feed_title} · 约 {readingStats.minutes} 分钟
								</div>
							)}
						</button>
					</div>
					<div className="flex shrink-0 items-center gap-1">
						<button
							type="button"
							onClick={handlePrevAction}
							disabled={!canGoPrev}
							aria-label="上一篇"
							className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--reader-text)] transition active:scale-[0.97] active:bg-[var(--reader-surface)] disabled:opacity-30"
						>
							<ChevronLeft className="h-5 w-5" />
						</button>
						<button
							type="button"
							onClick={() => (nextArticle && onSelectArticle ? onSelectArticle(nextArticle.id) : onNext?.())}
							disabled={!canGoNext}
							aria-label="下一篇"
							className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--reader-text)] transition active:scale-[0.97] active:bg-[var(--reader-surface)] disabled:opacity-30"
						>
							<ChevronRight className="h-5 w-5" />
						</button>
						{tocItems.length >= 2 && (
							<div className="relative" ref={mobileTocMenuRef}>
								<button
									type="button"
									onClick={() => setActiveMenu((m) => (m === "toc" ? null : "toc"))}
									aria-label="文章目录"
									className={`flex h-9 w-9 items-center justify-center rounded-lg transition active:scale-[0.97] ${
										activeMenu === "toc"
											? iconBtnActive
											: "text-[var(--reader-text)] active:bg-[var(--reader-surface)]"
									}`}
								>
									<List className="h-4.5 w-4.5" />
								</button>
								{tocPopover}
							</div>
						)}
						{canRefreshOrFetch && (
							<div className="relative" ref={mobileFetchMenuRef}>
								<button
									type="button"
									onClick={() => setActiveMenu((m) => (m === "fetch" ? null : "fetch"))}
									disabled={isBusyFetching}
									aria-label="刷新与抓取全文"
									className={`flex h-9 w-9 items-center justify-center rounded-lg transition active:scale-[0.97] disabled:opacity-40 ${
										activeMenu === "fetch"
											? iconBtnActive
											: "text-[var(--reader-text)] active:bg-[var(--reader-surface)]"
									}`}
								>
									{isBusyFetching ? (
										<Loader2 className="h-4.5 w-4.5 animate-spin text-[var(--reader-accent)]" />
									) : (
										<RefreshCw className="h-4.5 w-4.5" />
									)}
								</button>
								{fetchPopover}
							</div>
						)}
						<div className="relative" ref={mobileTypoMenuRef}>
							<button
								type="button"
								onClick={() => setActiveMenu((m) => (m === "typo" ? null : "typo"))}
								aria-label="排版与主题设置"
								className={`flex h-9 w-9 items-center justify-center rounded-lg transition active:scale-[0.97] ${
									activeMenu === "typo"
										? iconBtnActive
										: "text-[var(--reader-text)] active:bg-[var(--reader-surface)]"
								}`}
							>
								<Type className="h-4.5 w-4.5" />
							</button>
							{typographyPopover}
						</div>
						{article.url && (
							<a
								href={article.url}
								target="_blank"
								rel="noopener noreferrer"
								onClick={() => articleTelemetry.recordOutboundClick(article.id)}
								aria-label="打开原文"
								className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--reader-text)] transition active:scale-[0.97] active:bg-[var(--reader-surface)]"
							>
								<ExternalLink className="h-4.5 w-4.5" />
							</a>
						)}
					</div>
				</div>
				<div className="reader-progress-track">
					<div ref={progressFillMobileRef} className="reader-progress-fill" style={{ transform: "scaleX(0)" }} />
				</div>
			</header>

			{/* Desktop Unified Single-Row Action Bar (harmonized with paper theme via .reader-chrome-bar) */}
			<header
				className={`reader-chrome-bar relative z-20 hidden shrink-0 border-b backdrop-blur-md transition-shadow duration-200 md:block ${headerElevationClass}`}
			>
				<div className="flex h-14 items-center justify-between gap-3 px-4 lg:px-5">
					{/* Left Actions */}
					<div className="flex shrink-0 items-center gap-1">
						{onToggleSidebar && (
							<>
								<button
									type="button"
									onClick={onToggleSidebar}
									title={sidebarCollapsed ? "展开侧边栏 ([)" : "收起侧边栏 ([)"}
									aria-label={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
									className={`h-8 w-8 ${iconBtnBase}`}
								>
									{sidebarCollapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
								</button>
								<span className="mx-0.5 h-4 w-px bg-[var(--reader-border)]" />
							</>
						)}
						<button
							type="button"
							onClick={() => onToggleRead(article)}
							title={article.is_read ? "标为未读 (m)" : "标为已读 (m)"}
							className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-[var(--reader-text)] transition hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)] active:scale-[0.97]"
						>
							<span key={readPopKey} className={readPopKey > 0 ? "inline-flex anim-icon-pop" : "inline-flex"}>
								{article.is_read ? <CircleCheck className="h-4 w-4 text-emerald-500" /> : <Circle className="h-4 w-4" />}
							</span>
							<span className="hidden xl:inline">{article.is_read ? "已读" : "未读"}</span>
						</button>
						<button
							type="button"
							onClick={() => onToggleStar(article)}
							title="星标收藏 (s)"
							className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition active:scale-[0.97] ${
								article.is_starred
									? "bg-amber-500/15 text-amber-600 hover:bg-amber-500/22 dark:text-amber-300"
									: "text-[var(--reader-text)] hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)]"
							}`}
						>
							<span key={starPopKey} className={starPopKey > 0 ? "inline-flex anim-icon-pop" : "inline-flex"}>
								<Star className={`h-4 w-4 ${article.is_starred ? "fill-amber-400 text-amber-400" : ""}`} />
							</span>
							<span className="hidden xl:inline">{article.is_starred ? "已收藏" : "收藏"}</span>
						</button>
						<button
							type="button"
							onClick={() => onToggleDislike(article)}
							title={article.is_disliked ? "取消不感兴趣 (x)" : "不感兴趣，用于优化个人画像 (x)"}
							className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition active:scale-[0.97] ${
								article.is_disliked
									? "bg-rose-500/15 text-rose-600 hover:bg-rose-500/22 dark:text-rose-300"
									: "text-[var(--reader-text)] hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)]"
							}`}
						>
							<span key={dislikePopKey} className={dislikePopKey > 0 ? "inline-flex anim-icon-pop" : "inline-flex"}>
								<ThumbsDown className={`h-4 w-4 ${article.is_disliked ? "fill-rose-500 text-rose-500" : ""}`} />
							</span>
							<span className="hidden xl:inline">{article.is_disliked ? "已踩" : "无感"}</span>
						</button>
					</div>

					{/* Center Sticky Context Title (clickable smooth scroll to top) */}
					<button
						type="button"
						onClick={scrollToTop}
						title="点击返回顶部"
						tabIndex={showStickyTitle ? 0 : -1}
						className={`min-w-0 flex-1 rounded-lg px-2 py-1 text-center transition-all duration-200 hover:bg-[var(--reader-surface)]/70 ${
							showStickyTitle ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-1 opacity-0"
						}`}
					>
						<div className="truncate text-xs font-semibold text-[var(--reader-heading)]">{displayTitle}</div>
						<div className="truncate text-[10px] text-[var(--reader-muted)] tabular-nums">
							{article.feed_title} · 约 {readingStats.minutes} 分钟阅读
						</div>
					</button>

					{/* Right Actions */}
					<div className="flex shrink-0 items-center gap-1">
						{canRefreshOrFetch && (
							<div className="relative" ref={desktopFetchMenuRef}>
								<button
									type="button"
									onClick={() => setActiveMenu((m) => (m === "fetch" ? null : "fetch"))}
									disabled={isBusyFetching}
									title="刷新文章 / 抓取全文 / Browser 渲染"
									className={`flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs font-medium transition active:scale-[0.97] disabled:opacity-50 ${
										activeMenu === "fetch"
											? iconBtnActive
											: "text-[var(--reader-text)] hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)]"
									}`}
								>
									{isBusyFetching ? (
										<Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--reader-accent)]" />
									) : (
										<FileText className="h-3.5 w-3.5" />
									)}
									<span className="hidden lg:inline">全文</span>
									<ChevronDown className="h-3 w-3 opacity-60" />
								</button>
								{fetchPopover}
							</div>
						)}

						<button
							type="button"
							onClick={() => handleSummarize("standard")}
							disabled={isSummarizing}
							title="生成 / 刷新 AI 摘要与推荐评分"
							className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition active:scale-[0.97] disabled:opacity-50 ${
								isSummarizing
									? "bg-[color-mix(in_srgb,var(--reader-accent)_14%,transparent)] text-[var(--reader-accent)]"
									: "text-[var(--reader-text)] hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)]"
							}`}
						>
							{isSummarizing ? (
								<Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--reader-accent)]" />
							) : (
								<Sparkles className="h-3.5 w-3.5 text-[var(--reader-accent)]" />
							)}
							<span className="hidden lg:inline">AI 摘要</span>
						</button>

						<button
							type="button"
							onClick={() => handleTranslate(false)}
							disabled={isTranslating}
							title={
								hasCachedTranslation && mode === "original"
									? "已缓存双语译文，点击立即切换 (t)"
									: "原位保留排版流式双语翻译并缓存至 R2 (t)"
							}
							className={`relative flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition active:scale-[0.97] disabled:opacity-50 ${
								mode !== "original"
									? "bg-sky-500/14 text-sky-600 ring-1 ring-sky-500/30 ring-inset dark:text-sky-300"
									: "text-[var(--reader-text)] hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)]"
							}`}
						>
							{isTranslating ? (
								<Loader2 className="h-3.5 w-3.5 animate-spin text-sky-500" />
							) : (
								<Languages className={`h-3.5 w-3.5 ${mode !== "original" ? "" : "text-sky-500"}`} />
							)}
							<span className="hidden lg:inline">{mode !== "original" ? "译文中" : "双语翻译"}</span>
							{hasCachedTranslation && mode === "original" && !isTranslating && (
								<span
									aria-hidden="true"
									className="h-1.5 w-1.5 rounded-full bg-sky-500"
									title="已有缓存译文"
								/>
							)}
						</button>

						<span className="mx-0.5 h-4 w-px bg-[var(--reader-border)]" />

						{tocItems.length >= 2 && (
							<div className="relative" ref={desktopTocMenuRef}>
								<button
									type="button"
									onClick={() => setActiveMenu((m) => (m === "toc" ? null : "toc"))}
									title="文章目录导航"
									aria-label="文章目录导航"
									className={`h-8 w-8 ${iconBtnBase} ${activeMenu === "toc" ? iconBtnActive : ""}`}
								>
									<List className="h-4 w-4" />
								</button>
								{tocPopover}
							</div>
						)}

						{canShowSidebarToc && (
							<button
								type="button"
								onClick={() => updateReaderPrefs({ showSidebarToc: !sidebarTocOpen })}
								title={sidebarTocOpen ? "收起右侧文章大纲" : "展开右侧文章大纲"}
								aria-label={sidebarTocOpen ? "收起右侧文章大纲" : "展开右侧文章大纲"}
								aria-pressed={sidebarTocOpen}
								className={`${focusMode ? "hidden xl:flex" : "hidden 2xl:flex"} h-8 w-8 items-center justify-center rounded-lg transition active:scale-[0.97] ${
									sidebarTocOpen
										? "bg-[color-mix(in_srgb,var(--reader-accent)_14%,transparent)] text-[var(--reader-accent)]"
										: "text-[var(--reader-muted)] hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)]"
								}`}
							>
								{sidebarTocOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
							</button>
						)}

						<div className="relative" ref={desktopTypoMenuRef}>
							<button
								type="button"
								onClick={() => setActiveMenu((m) => (m === "typo" ? null : "typo"))}
								title="阅读排版与主题设置"
								aria-label="阅读排版与主题设置"
								className={`h-8 w-8 ${iconBtnBase} ${activeMenu === "typo" ? iconBtnActive : ""}`}
							>
								<Type className="h-4 w-4" />
							</button>
							{typographyPopover}
						</div>

						{onToggleFocusMode && (
							<button
								type="button"
								onClick={onToggleFocusMode}
								title={focusMode ? "退出专注模式 (z)" : "专注阅读模式 (z)"}
								aria-label={focusMode ? "退出专注模式" : "专注阅读模式"}
								aria-pressed={focusMode}
								className={`h-8 w-8 ${iconBtnBase} ${
									focusMode
										? "bg-[color-mix(in_srgb,var(--reader-accent)_14%,transparent)] text-[var(--reader-accent)]"
										: ""
								}`}
							>
								{focusMode ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
							</button>
						)}

						{article.url && (
							<a
								href={article.url}
								target="_blank"
								rel="noopener noreferrer"
								onClick={() => articleTelemetry.recordOutboundClick(article.id)}
								title="在新标签页打开原文 (o)"
								aria-label="在新标签页打开原文"
								className={`h-8 w-8 ${iconBtnBase}`}
							>
								<ExternalLink className="h-4 w-4" />
							</a>
						)}
					</div>
				</div>
				<div className="reader-progress-track">
					<div ref={progressFillDesktopRef} className="reader-progress-fill" style={{ transform: "scaleX(0)" }} />
				</div>
			</header>

			{/* Scrollable Editorial Article Content + Wide-Screen Sticky TOC Rail */}
			<div
				ref={scrollContainerRef}
				data-reader-scroll="true"
				className="flex-1 overflow-y-auto px-5 py-7 max-md:pt-[76px] max-md:pb-24 sm:px-10 sm:py-10"
			>
				<div
					className={`mx-auto flex w-full justify-center ${
						hasSidebarToc ? (focusMode ? "xl:gap-10" : "2xl:gap-10") : ""
					}`}
				>
					<article
						key={article.id}
						data-instant-switch={instantSwitch ? "true" : undefined}
						className={`anim-fade-enter w-full min-w-0 ${articleWidthClass} ${articleSizeClass} pb-16 transition-[max-width] duration-200`}
					>
						{/* Title & Meta */}
						<div className="mb-8">
							<div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-[var(--reader-muted)]">
								{article.feed_type === "newsletter" && (
									<span
										className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${paperPalette.newsletterBadge}`}
									>
										<Mail className="h-3 w-3" /> Newsletter
									</span>
								)}
								<span className="inline-flex items-center gap-1.5 font-semibold text-[var(--reader-fg)]">
									{article.feed_icon_url && !feedIconFailed && (
										<img
											src={article.feed_icon_url}
											alt=""
											loading="lazy"
											decoding="async"
											referrerPolicy="no-referrer"
											onError={() => setFeedIconFailed(true)}
											className="h-4 w-4 shrink-0 rounded-xs object-contain"
										/>
									)}
									<span>{article.feed_title}</span>
								</span>
								{displayDomain && canonicalOrUrl && (
									<a
										href={canonicalOrUrl}
										target="_blank"
										rel="noopener noreferrer"
										onClick={() => articleTelemetry.recordOutboundClick(article.id)}
										title={article.canonical_url ? `规范来源：${article.canonical_url}` : `原始链接：${canonicalOrUrl}`}
										className="inline-flex items-center gap-1 rounded-md border border-[var(--reader-border)] bg-[var(--reader-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--reader-muted)] transition hover:border-[var(--reader-accent)]/50 hover:text-[var(--reader-accent)]"
									>
										<Globe className="h-2.5 w-2.5 shrink-0 opacity-75" />
										<span>{displayDomain}</span>
									</a>
								)}
								{article.author && <span>· {article.author}</span>}
								<span
									className="tabular-nums"
									title={new Date(article.published_at * 1000).toLocaleString("zh-CN")}
								>
									· {formatPublishedDate(article.published_at)}
								</span>
								{readingStats.wordCount > 0 && (
									<span className="tabular-nums">
										· 约 {readingStats.wordCount.toLocaleString()} 字（{readingStats.minutes} 分钟）
									</span>
								)}
								{fulltextBadge &&
									(article.fulltext_status === "failed" && article.url ? (
										<button
											type="button"
											onClick={() => handleFulltext(true)}
											disabled={isBusyFetching}
											title="点击尝试使用 Browser Run 重新抓取全文"
											className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium transition ${fulltextBadge.tone}`}
										>
											{fulltextBadge.label} · 点此重试
										</button>
									) : (
										<span className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium ${fulltextBadge.tone}`}>
											{fulltextBadge.label}
										</span>
									))}
							</div>

							<h1
								ref={titleRef}
								style={headingFontStyle}
								className={`${titleSizeClass} leading-[1.3] font-bold tracking-tight text-balance text-[var(--reader-heading)]`}
							>
								{article.url ? (
									<a
										href={article.url}
										target="_blank"
										rel="noopener noreferrer"
										onClick={() => articleTelemetry.recordOutboundClick(article.id)}
										className="transition hover:text-[var(--reader-accent)]"
									>
										{displayTitle}
									</a>
								) : (
									displayTitle
								)}
							</h1>

							{secondaryTitle && (
								<div className="mt-2 flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
									<p
										style={headingFontStyle}
										className={`${subtitleSizeClass} leading-relaxed text-[var(--reader-muted)]`}
									>
										{secondaryTitle}
									</p>
									{mode === "original" && (
										<button
											type="button"
											onClick={() => setPreferOriginalTitle((v) => !v)}
											className="inline-flex shrink-0 items-center rounded-md border border-[var(--reader-border)] bg-[var(--reader-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--reader-muted)] transition hover:border-[var(--reader-accent)]/50 hover:text-[var(--reader-accent)]"
										>
											{showOriginalAsPrimary ? "切回中文标题" : "显示原标题"}
										</button>
									)}
								</div>
							)}
						</div>

						{/* Direct-Duplicate Banner when opening a folded sibling */}
						{article.canonical_article && (
							<div
								className={`mb-6 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border px-4 py-3 text-xs ${paperPalette.dedupBanner}`}
							>
								<div className="flex min-w-0 items-center gap-2">
									<Layers className="h-4 w-4 shrink-0 opacity-85" />
									<span className="leading-snug">
										本文已归并至「<strong>{article.canonical_article.feed_title}</strong>」的主文章
										{article.dedup_match_reason && (
											<span className="ml-1.5 opacity-80">
												（{DEDUP_MATCH_REASON_LABELS[article.dedup_match_reason] || article.dedup_match_reason}
												{typeof article.dedup_score === "number"
													? ` ${Math.round(article.dedup_score * 100)}%`
													: ""}
												）
											</span>
										)}
									</span>
								</div>
								<div className="flex shrink-0 items-center gap-1.5">
									{onSelectArticle && (
										<button
											type="button"
											onClick={() => onSelectArticle(article.canonical_article!.id)}
											className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-semibold transition active:scale-[0.97] ${paperPalette.dedupActionBtn}`}
										>
											<span>查看主文章</span>
											<ArrowUpRight className="h-3 w-3" />
										</button>
									)}
									{onPromoteArticle && (
										<button
											type="button"
											disabled={isMutatingCluster || Boolean(busyClusterAction)}
											onClick={() => void handleRunPromote(article.id)}
											className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-medium transition active:scale-[0.97] disabled:opacity-50 ${paperPalette.dedupActionBtn}`}
										>
											{busyClusterAction === `promote:${article.id}` && (
												<Loader2 className="h-3 w-3 animate-spin" />
											)}
											<span>设为主文</span>
										</button>
									)}
									{onUnmergeArticle && (
										<button
											type="button"
											disabled={isMutatingCluster || Boolean(busyClusterAction)}
											onClick={() => void handleRunUnmerge(article.id)}
											className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-medium transition active:scale-[0.97] disabled:opacity-50 ${paperPalette.dedupDangerBtn}`}
										>
											{busyClusterAction === `unmerge:${article.id}` ? (
												<Loader2 className="h-3 w-3 animate-spin" />
											) : (
												<Unlink className="h-3 w-3" />
											)}
											<span>拆分独立</span>
										</button>
									)}
								</div>
							</div>
						)}

						{/* Collapsible Multi-Source Merged Cluster Strip */}
						{otherClusterSiblings.length > 0 && (
							<section className={`mb-6 overflow-hidden rounded-2xl border ${paperPalette.dedupCard}`}>
								<div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
									<button
										type="button"
										onClick={() => setClusterExpanded((v) => !v)}
										aria-expanded={clusterExpanded}
										className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs font-medium transition hover:opacity-85"
									>
										<Layers className="h-3.5 w-3.5 shrink-0 text-orange-500" />
										<span className="truncate">
											已合并 <strong>{otherClusterSiblings.length}</strong> 篇重复报道（
											{Array.from(new Set(otherClusterSiblings.map((s) => s.feed_title)))
												.slice(0, 3)
												.join("、")}
											{new Set(otherClusterSiblings.map((s) => s.feed_title)).size > 3 ? " 等" : ""}）
										</span>
										<span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] opacity-75">
											<span>{clusterExpanded ? "收起" : "展开对比"}</span>
											<ChevronDown
												className={`h-3.5 w-3.5 transition-transform duration-150 ${
													clusterExpanded ? "rotate-180" : ""
												}`}
											/>
										</span>
									</button>

									{clusterDiscussionUrl && (
										<a
											href={clusterDiscussionUrl}
											target="_blank"
											rel="noopener noreferrer"
											className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition active:scale-[0.97] ${paperPalette.dedupActionBtn}`}
										>
											<MessageSquare className="h-3 w-3 text-orange-500" />
											<span>{clusterDiscussionLabel} 讨论</span>
											<ExternalLink className="h-2.5 w-2.5 opacity-60" />
										</a>
									)}
								</div>

								{clusterExpanded && (
									<div className={`divide-y border-t ${paperPalette.dedupDivider}`}>
										{otherClusterSiblings.map((sib) => {
											const sibTitle = sib.title_zh || sib.title;
											const reasonLabel = sib.dedup_match_reason
												? DEDUP_MATCH_REASON_LABELS[sib.dedup_match_reason] || sib.dedup_match_reason
												: null;
											const scorePct =
												typeof sib.dedup_score === "number" && Number.isFinite(sib.dedup_score)
													? Math.round(sib.dedup_score * 100)
													: null;
											const isPromoting = busyClusterAction === `promote:${sib.id}`;
											const isUnmerging = busyClusterAction === `unmerge:${sib.id}`;
											const actionDisabled = isMutatingCluster || Boolean(busyClusterAction);

											return (
												<div
													key={sib.id}
													className={`flex flex-col gap-2 px-4 py-3 text-xs sm:flex-row sm:items-center sm:justify-between ${paperPalette.dedupDivider}`}
												>
													<div className="min-w-0 flex-1 space-y-1">
														<div className="flex flex-wrap items-center gap-1.5 text-[11px]">
															{sib.feed_icon_url ? (
																<img
																	src={sib.feed_icon_url}
																	alt=""
																	loading="lazy"
																	decoding="async"
																	referrerPolicy="no-referrer"
																	className="h-3.5 w-3.5 shrink-0 rounded-xs"
																/>
															) : (
																<Rss className="h-3 w-3 shrink-0 opacity-60" />
															)}
															<span className="font-semibold text-[var(--reader-heading)]">{sib.feed_title}</span>
															{sib.is_canonical && (
																<span className="rounded bg-orange-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-orange-700 dark:text-orange-300">
																	主文
																</span>
															)}
															{sib.source_role === "aggregator" && (
																<span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${paperPalette.dedupBadge}`}>
																	聚合
																</span>
															)}
															<span className="tabular-nums opacity-65">{formatRelativeTime(sib.published_at)}</span>
															<span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${paperPalette.dedupBadge}`}>
																{SIBLING_FULLTEXT_LABELS[sib.fulltext_status] || sib.fulltext_status}
															</span>
															{reasonLabel && (
																<span
																	title={`匹配依据：${reasonLabel}${scorePct !== null ? ` (${scorePct}%)` : ""}`}
																	className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums ${paperPalette.dedupBadge}`}
																>
																	{reasonLabel}
																	{scorePct !== null ? ` ${scorePct}%` : ""}
																</span>
															)}
														</div>
														<p className="line-clamp-1 text-xs leading-snug text-[var(--reader-fg)] opacity-90">
															{sibTitle}
														</p>
													</div>

													<div className="flex shrink-0 flex-wrap items-center gap-1.5">
														{onSelectArticle && (
															<button
																type="button"
																onClick={() => onSelectArticle(sib.id)}
																className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition active:scale-[0.97] ${paperPalette.dedupActionBtn}`}
															>
																<span>切换阅读</span>
															</button>
														)}
														{!sib.is_canonical && onPromoteArticle && (
															<button
																type="button"
																disabled={actionDisabled}
																onClick={() => void handleRunPromote(sib.id)}
																title="将此版本提升为该合并组的主文章"
																className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition active:scale-[0.97] disabled:opacity-50 ${paperPalette.dedupActionBtn}`}
															>
																{isPromoting && <Loader2 className="h-3 w-3 animate-spin" />}
																<span>设为主文</span>
															</button>
														)}
														{!sib.is_canonical && onUnmergeArticle && (
															<button
																type="button"
																disabled={actionDisabled}
																onClick={() => void handleRunUnmerge(sib.id)}
																title="标记并非重复并拆分为独立文章（后续不再自动合并）"
																className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition active:scale-[0.97] disabled:opacity-50 ${paperPalette.dedupDangerBtn}`}
															>
																{isUnmerging ? (
																	<Loader2 className="h-3 w-3 animate-spin" />
																) : (
																	<Unlink className="h-3 w-3" />
																)}
																<span>并非重复</span>
															</button>
														)}
														{sib.comments_url && (
															<a
																href={sib.comments_url}
																target="_blank"
																rel="noopener noreferrer"
																title="打开讨论串"
																aria-label="打开讨论串"
																className={`inline-flex h-7 w-7 items-center justify-center rounded-lg border transition active:scale-[0.97] ${paperPalette.dedupActionBtn}`}
															>
																<MessageSquare className="h-3 w-3" />
															</a>
														)}
														{sib.url && (
															<a
																href={sib.url}
																target="_blank"
																rel="noopener noreferrer"
																title="新标签打开此源原文"
																aria-label="新标签打开此源原文"
																className={`inline-flex h-7 w-7 items-center justify-center rounded-lg border transition active:scale-[0.97] ${paperPalette.dedupActionBtn}`}
															>
																<ExternalLink className="h-3 w-3" />
															</a>
														)}
													</div>
												</div>
											);
										})}
									</div>
								)}
							</section>
						)}

						{/* Digest Context Banner ("来自简报推荐") */}
						{showDigestContext && digestContext && (
							<section className={`mb-6 rounded-2xl border px-4 py-3 ${paperPalette.digestCard}`}>
								<div className={`mb-1 flex items-center gap-1.5 text-[11px] font-semibold ${paperPalette.digestTitle}`}>
									<BookOpen className="h-3.5 w-3.5 shrink-0" />
									<span>来自简报推荐</span>
									{digestContext.digestDate && (
										<span className="font-normal opacity-75 tabular-nums">· {digestContext.digestDate}</span>
									)}
								</div>
								{digestContext.whyItMatters && (
									<p
										style={{ fontSize: "calc(var(--reader-font-size, 1.03125rem) * 0.88)" }}
										className={`leading-relaxed text-[var(--reader-heading)] [&_strong]:font-semibold [&_code]:rounded [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.88em] ${paperPalette.aiInlineCode}`}
										dangerouslySetInnerHTML={{ __html: renderInline(digestContext.whyItMatters) }}
									/>
								)}
								{digestContext.readingAngle && (
									<p className="mt-1.5 text-xs leading-relaxed text-[var(--reader-muted)]">
										<span className="font-semibold text-[var(--reader-heading)]">阅读视角：</span>
										<span
											className={`[&_strong]:font-semibold [&_code]:rounded [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.88em] ${paperPalette.aiInlineCode}`}
											dangerouslySetInnerHTML={{ __html: renderInline(digestContext.readingAngle) }}
										/>
									</p>
								)}
							</section>
						)}

						{/* AI Insight Card (scales with --reader-font-size, renderInline on ai_tldr, entity chips) */}
						{showAiCard && (
							<section className={`mb-8 rounded-2xl border p-4 sm:p-5 ${paperPalette.aiCard}`}>
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex flex-wrap items-center gap-1.5">
										<button
											type="button"
											onClick={toggleAiCollapsed}
											aria-expanded={!aiCollapsed}
											className={`flex items-center gap-1.5 text-xs font-semibold transition ${paperPalette.aiHeaderBtn}`}
										>
											{isSummarizing ? (
												<Loader2 className="h-4 w-4 shrink-0 animate-spin" />
											) : (
												<Sparkles className="h-4 w-4 shrink-0" />
											)}
											<span>
												{isSummarizing
													? summarizingMode === "deep"
														? "正在生成深度拆解…"
														: "正在生成 AI 核心解读…"
													: "AI 核心解读"}
											</span>
											<ChevronDown
												className={`h-3.5 w-3.5 opacity-70 transition-transform duration-200 ${
													aiCollapsed ? "-rotate-90" : "rotate-0"
												}`}
											/>
										</button>

										{contentTypeLabel && (
											<span
												className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] leading-none font-medium ${paperPalette.aiContentTypeBadge}`}
											>
												{contentTypeLabel}
											</span>
										)}

										{article.ai_reused_from_canonical && (
											<span
												title="此重复版本直接复用了主文章的 AI 摘要结果，零额外 Token 消耗"
												className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] leading-none font-medium ${paperPalette.aiContentTypeBadge}`}
											>
												复用主文章 AI 摘要
											</span>
										)}

										{isDeepSummary && (
											<span
												className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] leading-none font-semibold ${paperPalette.aiDeepBadge}`}
											>
												<Layers className="h-2.5 w-2.5" />
												<span>深度拆解</span>
											</span>
										)}

										{article.ai_score !== null &&
											(hasScoreBreakdown ? (
												<button
													type="button"
													onClick={() => {
														if (aiCollapsed) setAiCollapsed(false);
														setScoreBreakdownOpen((v) => !v);
													}}
													aria-expanded={scoreBreakdownOpen}
													title={aiVerdict ? `${aiVerdict}（点击展开评分解析）` : "点击展开评分解析"}
													className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums transition active:scale-[0.97] ${getScorePillClass(
														article.ai_score,
														paperTheme,
													)}`}
												>
													<span>{getScoreTierLabel(article.ai_score)}</span>
													{typeof article.ai_score_100 === "number" && (
														<span className="opacity-85">· {article.ai_score_100}/100</span>
													)}
													{aiFlags.length > 0 && (
														<span
															aria-hidden="true"
															className="h-1.5 w-1.5 rounded-full bg-amber-300 ring-1 ring-black/15"
														/>
													)}
													<ChevronDown
														className={`h-3 w-3 opacity-80 transition-transform duration-150 ${
															scoreBreakdownOpen ? "rotate-180" : ""
														}`}
													/>
												</button>
											) : (
												<span
													className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${getScorePillClass(
														article.ai_score,
														paperTheme,
													)}`}
												>
													<span>{getScoreTierLabel(article.ai_score)}</span>
													{typeof article.ai_score_100 === "number" && (
														<span className="opacity-85">· {article.ai_score_100}/100</span>
													)}
												</span>
											))}
									</div>

									<div className="flex flex-wrap items-center gap-1.5">
										<button
											type="button"
											onClick={() => handleSummarize("standard")}
											disabled={isSummarizing}
											title="重新生成标准 AI 摘要"
											className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition active:scale-[0.97] disabled:opacity-50 ${paperPalette.aiActionBtn}`}
										>
											<RefreshCw
												className={`h-3 w-3 ${isSummarizing && summarizingMode !== "deep" ? "animate-spin" : ""}`}
											/>
											<span>重算</span>
										</button>
										<button
											type="button"
											onClick={() => handleSummarize("deep")}
											disabled={isSummarizing}
											title="启用深度拆解与批判视角（含论证结构、隐藏假设与权衡局限）"
											className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-semibold transition active:scale-[0.97] disabled:opacity-50 ${paperPalette.aiDeepActionBtn}`}
										>
											{isSummarizing && summarizingMode === "deep" ? (
												<Loader2 className="h-3 w-3 animate-spin" />
											) : (
												<Layers className="h-3 w-3" />
											)}
											<span>深度拆解</span>
										</button>
									</div>
								</div>

								{!aiCollapsed && (
									<div className="mt-3">
										{/* Stale RSS Summary CTA after Fulltext Fetch */}
										{isStaleSummary && !isSummarizing && (
											<button
												type="button"
												onClick={() => handleSummarize("standard")}
												className={`mb-3 flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs font-medium transition active:scale-[0.99] ${paperPalette.aiStaleBanner}`}
											>
												<span className="flex items-center gap-1.5">
													<RefreshCw className="h-3.5 w-3.5 shrink-0" />
													<span>正文已抓取更新，点此基于全文重算摘要</span>
												</span>
												<span className="shrink-0 text-[11px] font-semibold underline underline-offset-2">
													立即重算
												</span>
											</button>
										)}

										{/* Expandable Score Breakdown Panel */}
										{scoreBreakdownOpen && hasScoreBreakdown && (
											<div className={`mb-3.5 space-y-2.5 rounded-xl border p-3 text-xs ${paperPalette.aiBreakdownBox}`}>
												{aiVerdict && (
													<p className="leading-relaxed font-medium text-[var(--reader-heading)]">{aiVerdict}</p>
												)}

												{aiSubscores && (
													<div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
														{[
															{ label: "深度", value: aiSubscores.depth, max: 3, barClass: "bg-orange-500" },
															{ label: "新颖", value: aiSubscores.novelty, max: 2, barClass: "bg-amber-500" },
															...(typeof aiSubscores.relevance === "number"
																? [
																		{
																			label: "相关",
																			value: aiSubscores.relevance,
																			max: 3,
																			barClass: "bg-emerald-500",
																		},
																	]
																: []),
														].map((axis) => {
															const clamped = Math.max(0, Math.min(axis.max, axis.value));
															const pct = Math.round((clamped / axis.max) * 100);
															return (
																<div key={axis.label} className="space-y-1">
																	<div className="flex items-center justify-between text-[11px] tabular-nums">
																		<span className="opacity-80">{axis.label}</span>
																		<span className="font-semibold">
																			{clamped}/{axis.max}
																		</span>
																	</div>
																	<div className={`h-1.5 w-full overflow-hidden rounded-full ${paperPalette.aiSubscoreTrack}`}>
																		<div
																			className={`h-full rounded-full transition-[width] duration-200 ${axis.barClass}`}
																			style={{ width: `${pct}%` }}
																		/>
																	</div>
																</div>
															);
														})}
													</div>
												)}

												{(aiFlags.length > 0 ||
													(typeof aiMeta?.novelty_penalty === "number" && aiMeta.novelty_penalty > 0)) && (
													<div className="flex flex-wrap items-center gap-1.5 pt-0.5">
														{aiFlags.map((flag) => (
															<span
																key={flag}
																className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${paperPalette.aiFlagBadge}`}
															>
																<AlertTriangle className="h-2.5 w-2.5 shrink-0" />
																<span>{SCORE_FLAG_LABELS[flag] || flag}</span>
															</span>
														))}
														{typeof aiMeta?.novelty_penalty === "number" && aiMeta.novelty_penalty > 0 && (
															<span
																className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium tabular-nums ${paperPalette.aiFlagBadge}`}
															>
																去重减分 -{aiMeta.novelty_penalty}
															</span>
														)}
													</div>
												)}
											</div>
										)}

										{isSummarizing && !article.ai_tldr ? (
											<div className="animate-pulse space-y-2.5 pt-1">
												<div className={`h-4 w-full rounded ${paperPalette.aiSkeletonBar}`} />
												<div className={`h-4 w-4/5 rounded ${paperPalette.aiSkeletonBar}`} />
												<div className={`mt-3 space-y-2 border-t pt-3 ${paperPalette.aiPointsBorder}`}>
													<div className={`h-3.5 w-11/12 rounded ${paperPalette.aiSkeletonBar}`} />
													<div className={`h-3.5 w-3/4 rounded ${paperPalette.aiSkeletonBar}`} />
												</div>
											</div>
										) : article.ai_tldr ? (
											<div className={isSummarizing ? "opacity-60 transition-opacity" : ""}>
												<p
													style={{ fontSize: "calc(var(--reader-font-size, 1.03125rem) * 0.94)" }}
													className={`leading-[1.7] font-medium text-[var(--reader-heading)] [&_strong]:font-semibold [&_code]:rounded [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.88em] ${paperPalette.aiInlineCode}`}
													dangerouslySetInnerHTML={{ __html: renderInline(article.ai_tldr) }}
												/>
												{article.ai_points.length > 0 && (
													<ul
														style={{ fontSize: "calc(var(--reader-font-size, 1.03125rem) * 0.86)" }}
														className={`mt-3.5 space-y-2 border-t pt-3.5 leading-[1.65] text-[var(--reader-fg)] ${paperPalette.aiPointsBorder}`}
													>
														{article.ai_points.map((pt, i) => (
															<li key={i} className="flex gap-2.5">
																<span className="mt-0.5 shrink-0 font-bold text-orange-500">•</span>
																<span
																	className={`min-w-0 flex-1 [&_strong]:font-semibold [&_strong]:text-[var(--reader-heading)] [&_code]:rounded [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.88em] ${paperPalette.aiInlineCode}`}
																	dangerouslySetInnerHTML={{ __html: renderInline(pt) }}
																/>
															</li>
														))}
													</ul>
												)}
												{(article.ai_tags.length > 0 || aiEntities.length > 0) && (
													<div className={`mt-3.5 space-y-2 border-t pt-3 ${paperPalette.aiPointsBorder}`}>
														{article.ai_tags.length > 0 && (
															<div className="flex flex-wrap items-center gap-1.5">
																{article.ai_tags.map((tag) =>
																	onSearchTag ? (
																		<button
																			key={tag}
																			type="button"
																			onClick={() => onSearchTag(tag)}
																			title={`搜索包含「${tag}」的文章`}
																			className={`rounded-md px-2 py-0.5 text-[11px] transition active:scale-[0.97] ${paperPalette.aiTagBtn}`}
																		>
																			#{tag}
																		</button>
																	) : (
																		<span key={tag} className={`rounded-md px-2 py-0.5 text-[11px] ${paperPalette.aiTagStatic}`}>
																			#{tag}
																		</span>
																	),
																)}
															</div>
														)}
														{aiEntities.length > 0 && (
															<div className="flex flex-wrap items-center gap-1.5">
																<span className="text-[10px] font-medium text-[var(--reader-muted)]">关键实体</span>
																{aiEntities.slice(0, 8).map((entity) =>
																	onSearchTag ? (
																		<button
																			key={entity}
																			type="button"
																			onClick={() => onSearchTag(entity)}
																			title={`搜索涉及「${entity}」的文章`}
																			className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium transition active:scale-[0.97] ${paperPalette.aiEntityChip}`}
																		>
																			{entity}
																		</button>
																	) : (
																		<span
																			key={entity}
																			className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${paperPalette.aiEntityChip}`}
																		>
																			{entity}
																		</span>
																	),
																)}
															</div>
														)}
													</div>
												)}
											</div>
										) : article.ai_status === "failed" ? (
											<div className={`flex flex-wrap items-center justify-between gap-2 text-xs ${paperPalette.aiErrorText}`}>
												<span>AI 摘要失败：{article.ai_error || "请检查模型配置后重试"}</span>
												<button
													type="button"
													onClick={() => handleSummarize("standard")}
													disabled={isSummarizing}
													className={`inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[11px] font-semibold transition active:scale-[0.97] disabled:opacity-50 ${paperPalette.aiRetryBtn}`}
												>
													<RotateCw className="h-3 w-3" />
													<span>重试</span>
												</button>
											</div>
										) : (
											<div className="animate-pulse space-y-2 pt-1">
												<div className={`h-3.5 w-5/6 rounded ${paperPalette.aiSkeletonBar}`} />
												<div className={`h-3.5 w-2/3 rounded ${paperPalette.aiSkeletonBar}`} />
											</div>
										)}
									</div>
								)}
							</section>
						)}

						{/* Podcast / Audio Inline Player */}
						{hasAudioEnclosure && article.enclosure_url && (
							<AudioEnclosurePlayer
								key={`${article.id}:${article.enclosure_url}`}
								src={article.enclosure_url}
								title={displayTitle}
								initialDuration={article.enclosure_duration}
							/>
						)}

						{/* Sticky Translation Control Bar (stays reachable while reading mid-article) */}
						{(mode !== "original" || isTranslating) && (
							<div
								className={`sticky top-2 z-10 mb-6 overflow-hidden rounded-xl border shadow-xs backdrop-blur-md ${paperPalette.trBar}`}
							>
								<div className={`flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2 text-xs ${paperPalette.trBarText}`}>
									<div className="flex min-w-0 items-center gap-2 tabular-nums">
										{isTranslating && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-500" />}
										<span className="truncate">
											{isTranslating && translateProgress
												? `正在原位流式翻译 (${translateProgress.current} / ${translateProgress.total})…`
												: isLegacyBilingualView
													? `旧版纯文本缓存（共 ${legacySegments.length} 段）`
													: `原位双语（${translatedBlockCount} 块${article.translation?.model ? ` · ${article.translation.model}` : ""}）`}
										</span>
									</div>

									<div className="flex shrink-0 items-center gap-2">
										{!isLegacyBilingualView && (
											<PaperSegmentedControl<ReadingMode>
												ariaLabel="译文显示模式"
												size="xs"
												className="w-44"
												value={mode}
												onChange={updateReadingMode}
												options={[
													{ value: "original", label: "原文" },
													{ value: "bilingual", label: "双语" },
													{ value: "translated", label: "仅译文" },
												]}
											/>
										)}

										{!isTranslating && (
											<button
												type="button"
												onClick={() => handleTranslate(true)}
												className={`shrink-0 font-medium underline underline-offset-2 transition ${paperPalette.trRetranslateBtn}`}
											>
												{isLegacyBilingualView ? "升级原位翻译" : "重译"}
											</button>
										)}
									</div>
								</div>

								{isTranslating && (
									<div className={`h-0.5 w-full ${paperPalette.trProgressTrack}`}>
										<div
											className="h-full origin-left bg-sky-500 transition-transform duration-200"
											style={{ transform: `scaleX(${translatePercent})` }}
										/>
									</div>
								)}
							</div>
						)}

						{/* Reading Body: In-Place Preserved DOM (Original / Bilingual / Translated) or Legacy V1 Fallback */}
						{isLegacyBilingualView ? (
							<div className="divide-y divide-[var(--reader-border)]">
								{legacySegments.map((seg, idx) => (
									<div key={idx} className="py-5 first:pt-1">
										<p className="text-[14.5px] leading-[1.75] text-[var(--reader-muted)]">{seg.original}</p>
										<p className="mt-3 border-l-2 border-[var(--reader-tr-border)] pl-3.5 text-[16px] leading-[1.85] text-[var(--reader-tr-fg)]">
											{seg.translated}
										</p>
									</div>
								))}
							</div>
						) : (
							<div
								key={`${article.id}:${article.fulltext_status}:${baseHtmlHash}`}
								ref={proseRef}
								className={proseClasses}
								dangerouslySetInnerHTML={{ __html: baseNormalizedHtml }}
							/>
						)}

						{/* Translation Truncation Notice */}
						{showTranslationTruncatedNotice && (
							<div className="mt-6 flex items-center justify-between gap-2 rounded-xl border border-[var(--reader-border)] bg-[var(--reader-surface)] px-3.5 py-2.5 text-xs text-[var(--reader-muted)] tabular-nums">
								<span>
									已翻译前 {translatedBlockCount} / {article.translation?.total_blocks ?? translatedBlockCount} 段
								</span>
								{article.url && (
									<a
										href={article.url}
										target="_blank"
										rel="noopener noreferrer"
										className="shrink-0 font-medium text-[var(--reader-accent)] hover:underline"
									>
										查看完整原文 ↗
									</a>
								)}
							</div>
						)}

						{/* Truncated RSS Content CTA */}
						{showTruncatedRssCta && (
							<div className="mt-8 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-dashed border-[var(--reader-border)] bg-[var(--reader-surface)] px-4 py-3.5">
								<div className="flex min-w-0 items-center gap-2.5 text-xs text-[var(--reader-muted)]">
									<FileText className="h-4 w-4 shrink-0 text-[var(--reader-accent)]" />
									<span>当前仅展示 RSS 源摘要片段，可一键拉取完整网页正文。</span>
								</div>
								<div className="flex shrink-0 items-center gap-2">
									<button
										type="button"
										disabled={isBusyFetching}
										onClick={() => void handleFulltext(false)}
										className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--reader-accent)] px-3 text-xs font-semibold text-white shadow-2xs transition hover:opacity-90 active:scale-[0.97] disabled:opacity-50"
									>
										{isFetchingFulltext ? (
											<Loader2 className="h-3.5 w-3.5 animate-spin" />
										) : (
											<FileText className="h-3.5 w-3.5" />
										)}
										<span>正文可能不完整，点击抓取全文</span>
									</button>
								</div>
							</div>
						)}

						{/* End-of-Article Continuation Footer */}
						<div className="mt-14 border-t border-[var(--reader-border)] pt-7">
							<div className="flex flex-wrap items-center justify-between gap-3">
								<div className="flex items-center gap-1.5">
									<button
										type="button"
										onClick={() => onToggleRead(article)}
										className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--reader-border)] px-3 text-xs font-medium text-[var(--reader-fg)] transition hover:bg-[var(--reader-surface)] active:scale-[0.97]"
									>
										{article.is_read ? (
											<CircleCheck className="h-3.5 w-3.5 text-emerald-500" />
										) : (
											<Circle className="h-3.5 w-3.5" />
										)}
										<span>{article.is_read ? "已读" : "标为已读"}</span>
									</button>
									<button
										type="button"
										onClick={() => onToggleStar(article)}
										className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition active:scale-[0.97] ${
											article.is_starred
												? paperPalette.starredEndBtn
												: "border-[var(--reader-border)] text-[var(--reader-fg)] hover:bg-[var(--reader-surface)]"
										}`}
									>
										<Star className={`h-3.5 w-3.5 ${article.is_starred ? "fill-amber-400 text-amber-400" : ""}`} />
										<span>{article.is_starred ? "已收藏" : "收藏"}</span>
									</button>
									{article.url && (
										<a
											href={article.url}
											target="_blank"
											rel="noopener noreferrer"
											className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--reader-border)] px-3 text-xs font-medium text-[var(--reader-fg)] transition hover:bg-[var(--reader-surface)] active:scale-[0.97]"
										>
											<ExternalLink className="h-3.5 w-3.5" />
											<span>查看原文</span>
										</a>
									)}
								</div>

								{canGoNext && (
									<button
										type="button"
										onClick={handleNextAction}
										className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-orange-500 px-4 text-xs font-semibold text-white shadow-xs transition hover:bg-orange-600 active:scale-[0.97]"
									>
										<Check className="h-3.5 w-3.5" />
										<span>{article.is_read ? "继续读下一篇" : "标为已读并读下一篇"}</span>
										<ArrowRight className="h-3.5 w-3.5" />
									</button>
								)}
							</div>

							{(canGoPrev || canGoNext) && (
								<div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
									{canGoPrev ? (
										<button
											type="button"
											onClick={handlePrevAction}
											className="group flex flex-col items-start rounded-xl border border-[var(--reader-border)] px-3.5 py-3 text-left transition hover:bg-[var(--reader-surface)] active:scale-[0.99]"
										>
											<span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--reader-muted)]">
												<ChevronLeft className="h-3.5 w-3.5" />
												上一篇
											</span>
											<span className="mt-1 line-clamp-1 text-xs font-semibold text-[var(--reader-heading)]">
												{prevArticle?.title || "阅读上一篇文章"}
											</span>
										</button>
									) : (
										<div className="hidden sm:block" />
									)}

									{canGoNext && (
										<button
											type="button"
											onClick={handleNextAction}
											className="group flex flex-col items-end rounded-xl border border-[var(--reader-border)] px-3.5 py-3 text-right transition hover:border-orange-400/60 hover:bg-[var(--reader-surface)] active:scale-[0.99]"
										>
											<span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--reader-accent)]">
												下一篇
												<ChevronRight className="h-3.5 w-3.5" />
											</span>
											<span className="mt-1 line-clamp-1 text-xs font-semibold text-[var(--reader-heading)] group-hover:text-[var(--reader-accent)]">
												{nextArticle?.title || "阅读下一篇文章"}
											</span>
											{nextArticle?.feed_title && (
												<span className="mt-0.5 truncate text-[10px] text-[var(--reader-muted)]">
													{nextArticle.feed_title}
												</span>
											)}
										</button>
									)}
								</div>
							)}
						</div>
					</article>

					{/* Wide-Screen Sticky Right-Hand Outline Sidebar */}
					{hasSidebarToc && (
						<aside
							aria-label="文章大纲"
							className={`${focusMode ? "hidden xl:block" : "hidden 2xl:block"} w-56 shrink-0`}
						>
							<div className="sticky top-6 max-h-[calc(100vh-8rem)] overflow-y-auto border-l border-[var(--reader-border)] pl-3.5">
								<div className="mb-2 flex items-center justify-between gap-2 text-[11px] font-semibold tracking-wide text-[var(--reader-muted)]">
									<div className="flex items-center gap-1.5">
										<span>文章大纲</span>
										<span className="tabular-nums opacity-75">{tocItems.length}</span>
									</div>
									<button
										type="button"
										onClick={() => updateReaderPrefs({ showSidebarToc: false })}
										title="收起文章大纲"
										aria-label="收起文章大纲"
										className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--reader-muted)] transition hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)] active:scale-[0.97]"
									>
										<PanelRightClose className="h-3.5 w-3.5" />
									</button>
								</div>
								<nav aria-label="文章大纲导航" className="space-y-0.5">
									{tocItems.map((item) => {
										const active = activeHeadingId === item.id;
										return (
											<button
												key={item.id}
												type="button"
												onClick={() => handleJumpToHeading(item.id)}
												title={item.text}
												className={`block w-full truncate rounded-md py-1 pr-2 text-left text-[12px] leading-snug transition ${
													item.level === 0 ? "pl-2" : item.level === 1 ? "pl-4" : "pl-6"
												} ${
													active
														? "bg-[color-mix(in_srgb,var(--reader-accent)_12%,transparent)] font-semibold text-[var(--reader-accent)]"
														: "text-[var(--reader-muted)] hover:bg-[var(--reader-surface)] hover:text-[var(--reader-heading)]"
												}`}
											>
												{item.text}
											</button>
										);
									})}
								</nav>
							</div>
						</aside>
					)}
				</div>
			</div>

			{/* Fullscreen Multi-Image Gallery Lightbox (zoom 1x-3x, drag pan, wheel zoom, swipe, light-bg/invert, focus trap) */}
			{lightboxPresence.mounted && currentLightboxImg && (
				<div
					ref={lightboxDialogRef}
					role="dialog"
					aria-modal="true"
					aria-label="放大查看图片"
					tabIndex={-1}
					onClick={() => {
						if (panDragRef.current.moved) {
							panDragRef.current.moved = false;
							return;
						}
						closeLightbox();
					}}
					onWheel={handleLightboxWheel}
					onTouchStart={handleLightboxTouchStart}
					onTouchEnd={handleLightboxTouchEnd}
					className={`fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/90 p-4 backdrop-blur-xs outline-none ${
						lightboxPresence.state === "exiting" ? "anim-backdrop-exit" : "anim-backdrop-enter"
					}`}
				>
					{/* Lightbox Top Bar */}
					<div
						onClick={(e) => e.stopPropagation()}
						className="safe-top absolute top-0 right-0 left-0 z-20 flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-white"
					>
						<div className="rounded-full bg-white/12 px-3 py-1 text-xs font-medium tabular-nums">
							{galleryImages.length > 1 ? `${activeLightboxIdx + 1} / ${galleryImages.length}` : "图片预览"}
						</div>
						<div className="flex flex-wrap items-center gap-1.5">
							{/* Per-image light-bg / invert diagram helpers */}
							<button
								type="button"
								onClick={() => toggleLightboxEffect("light-bg")}
								aria-pressed={currentLightboxEffect === "light-bg"}
								title="为透明图表添加浅色衬底"
								className={`inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium transition active:scale-[0.95] ${
									currentLightboxEffect === "light-bg"
										? "bg-orange-500 text-white"
										: "bg-white/12 text-white hover:bg-white/22"
								}`}
							>
								<Sun className="h-3.5 w-3.5" />
								<span>浅底</span>
							</button>
							<button
								type="button"
								onClick={() => toggleLightboxEffect("invert")}
								aria-pressed={currentLightboxEffect === "invert"}
								title="反色查看黑线白底图表"
								className={`inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium transition active:scale-[0.95] ${
									currentLightboxEffect === "invert"
										? "bg-orange-500 text-white"
										: "bg-white/12 text-white hover:bg-white/22"
								}`}
							>
								<Contrast className="h-3.5 w-3.5" />
								<span>反色</span>
							</button>

							{/* Zoom out / Reset / Zoom in controls */}
							<button
								type="button"
								disabled={lightboxZoom <= 1}
								onClick={() => adjustLightboxZoom(lightboxZoom - 0.5)}
								aria-label="缩小图片"
								title="缩小 (-)"
								className="flex h-8 w-8 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/25 active:scale-[0.95] disabled:opacity-35"
							>
								<ZoomOut className="h-4 w-4" />
							</button>
							<button
								type="button"
								onClick={() => adjustLightboxZoom(1)}
								aria-label="重置缩放比例"
								title="重置缩放 (0)"
								className="inline-flex h-8 min-w-[3rem] items-center justify-center gap-1 rounded-full bg-white/12 px-2 text-[11px] font-medium text-white tabular-nums transition hover:bg-white/25 active:scale-[0.95]"
							>
								{lightboxZoom > 1 && <RotateCcw className="h-3 w-3" />}
								<span>{Math.round(lightboxZoom * 100)}%</span>
							</button>
							<button
								type="button"
								disabled={lightboxZoom >= 3}
								onClick={() => adjustLightboxZoom(lightboxZoom + 0.5)}
								aria-label="放大图片"
								title="放大 (+)"
								className="flex h-8 w-8 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/25 active:scale-[0.95] disabled:opacity-35"
							>
								<ZoomIn className="h-4 w-4" />
							</button>

							{lightboxOriginalUrl && (
								<a
									href={lightboxOriginalUrl}
									target="_blank"
									rel="noopener noreferrer"
									aria-label="在新标签页打开原图"
									title="打开原图"
									className="flex h-8 w-8 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/25 active:scale-[0.95]"
								>
									<ExternalLink className="h-4 w-4" />
								</a>
							)}
							<button
								type="button"
								onClick={closeLightbox}
								aria-label="关闭大图预览"
								className="flex h-8 w-8 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/25 active:scale-[0.95]"
							>
								<X className="h-4.5 w-4.5" />
							</button>
						</div>
					</div>

					{/* Prev / Next Gallery Arrows */}
					{galleryImages.length > 1 && (
						<>
							<button
								type="button"
								onClick={(e) => {
									e.stopPropagation();
									navigateLightbox(-1);
								}}
								aria-label="上一张图片"
								className="absolute left-3 z-20 flex h-10 w-10 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/25 active:scale-[0.95] sm:left-5"
							>
								<ChevronLeft className="h-5 w-5" />
							</button>
							<button
								type="button"
								onClick={(e) => {
									e.stopPropagation();
									navigateLightbox(1);
								}}
								aria-label="下一张图片"
								className="absolute right-3 z-20 flex h-10 w-10 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/25 active:scale-[0.95] sm:right-5"
							>
								<ChevronRight className="h-5 w-5" />
							</button>
						</>
					)}

					{/* True Zoom/Pan Stage (overflow-hidden prevents clip scrollbars; translate3d + scale) */}
					<div
						onClick={(e) => e.stopPropagation()}
						className={`relative flex h-[82vh] w-[94vw] items-center justify-center overflow-hidden ${
							lightboxPresence.state === "exiting" ? "anim-modal-exit" : "anim-modal-enter"
						}`}
					>
						{lightboxStatus === "error" ? (
							<div className="flex w-full max-w-md flex-col items-center gap-3 rounded-2xl border border-white/15 bg-stone-900/90 px-6 py-7 text-center text-stone-200 shadow-2xl">
								<div className="flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-stone-300">
									<ImageOff className="h-5 w-5" />
								</div>
								<div className="space-y-1">
									<p className="text-sm font-semibold text-white">
										{currentLightboxImg.alt ? `图片加载失败：${currentLightboxImg.alt}` : "图片加载失败"}
									</p>
									{lightboxHost && <p className="text-xs text-stone-400">{lightboxHost}</p>}
								</div>
								<div className="mt-1 flex flex-wrap items-center justify-center gap-2">
									<button
										type="button"
										onClick={handleLightboxRetry}
										className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-white/15 px-3.5 text-xs font-medium text-white transition hover:bg-white/25 active:scale-[0.97]"
									>
										<RotateCw className="h-3.5 w-3.5" />
										<span>重试</span>
									</button>
									{lightboxOriginalUrl && (
										<a
											href={lightboxOriginalUrl}
											target="_blank"
											rel="noopener noreferrer"
											className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-orange-500 px-3.5 text-xs font-semibold text-white transition hover:bg-orange-600 active:scale-[0.97]"
										>
											<ExternalLink className="h-3.5 w-3.5" />
											<span>查看原图 ↗</span>
										</a>
									)}
								</div>
							</div>
						) : (
							<>
								{lightboxStatus === "loading" && (
									<div className="pointer-events-none absolute inset-0 flex items-center justify-center">
										<Loader2 className="h-7 w-7 animate-spin text-white/75" />
									</div>
								)}
								<img
									key={`${activeLightboxIdx}:${effectiveLightboxSrc}:${lightboxRetryCount}`}
									ref={(el) => {
										if (el && el.complete && el.naturalWidth > 0) {
											loadedLightboxUrlsRef.current.add(effectiveLightboxSrc);
											if (lightboxStatus === "loading") {
												setLightboxStatus("loaded");
											}
										}
									}}
									src={effectiveLightboxSrc}
									alt={currentLightboxImg.alt}
									draggable={false}
									referrerPolicy="no-referrer"
									onLoad={() => {
										loadedLightboxUrlsRef.current.add(effectiveLightboxSrc);
										setLightboxStatus("loaded");
									}}
									onError={handleLightboxImageError}
									onDoubleClick={() => adjustLightboxZoom(lightboxZoom > 1 ? 1 : 2)}
									onPointerDown={handleLightboxPointerDown}
									onPointerMove={handleLightboxPointerMove}
									onPointerUp={handleLightboxPointerEnd}
									onPointerCancel={handleLightboxPointerEnd}
									style={{
										transform: `translate3d(${lightboxPan.x}px, ${lightboxPan.y}px, 0) scale(${lightboxZoom})`,
										touchAction: lightboxZoom > 1 ? "none" : "pan-y",
									}}
									className={`max-h-[80vh] max-w-[90vw] rounded-xl object-contain shadow-2xl select-none ${
										isLightboxDragging ? "transition-none" : "transition-[transform,opacity] duration-180"
									} ${lightboxStatus === "loading" ? "opacity-0" : "opacity-100"} ${
										lightboxZoom > 1
											? isLightboxDragging
												? "cursor-grabbing"
												: "cursor-grab"
											: "cursor-zoom-in"
									} ${currentLightboxEffect === "light-bg" ? "cf-img-light-bg" : ""} ${
										currentLightboxEffect === "invert" ? "cf-img-invert" : ""
									}`}
								/>
							</>
						)}
					</div>

					{currentLightboxImg.caption && (
						<p
							onClick={(e) => e.stopPropagation()}
							className="mt-2 max-w-2xl text-center text-xs leading-relaxed text-stone-300"
						>
							{currentLightboxImg.caption}
						</p>
					)}
				</div>
			)}

			{/* Mobile Thumb-Friendly Bottom Action Bar (immersive auto-hide + paper-theme chrome) */}
			<footer
				className={`safe-bottom reader-chrome-bar z-20 shrink-0 border-t backdrop-blur-md transition-transform duration-200 max-md:absolute max-md:inset-x-0 max-md:bottom-0 md:hidden ${
					mobileHideActive ? "pointer-events-none translate-y-full" : "translate-y-0"
				}`}
			>
				<div className="grid grid-cols-6 gap-0.5 px-1.5 py-1.5">
					<button
						type="button"
						onClick={() => onToggleRead(article)}
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-[var(--reader-text)] transition active:scale-[0.95] active:bg-[var(--reader-surface)]"
					>
						<span key={readPopKey} className={readPopKey > 0 ? "inline-flex anim-icon-pop" : "inline-flex"}>
							{article.is_read ? <CircleCheck className="h-4 w-4 text-emerald-500" /> : <Circle className="h-4 w-4" />}
						</span>
						<span>{article.is_read ? "已读" : "未读"}</span>
					</button>
					<button
						type="button"
						onClick={() => onToggleStar(article)}
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-[var(--reader-text)] transition active:scale-[0.95] active:bg-[var(--reader-surface)]"
					>
						<span key={starPopKey} className={starPopKey > 0 ? "inline-flex anim-icon-pop" : "inline-flex"}>
							<Star className={`h-4 w-4 ${article.is_starred ? "fill-amber-400 text-amber-400" : ""}`} />
						</span>
						<span>收藏</span>
					</button>
					<button
						type="button"
						onClick={() => onToggleDislike(article)}
						className={`flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium transition active:scale-[0.95] active:bg-[var(--reader-surface)] ${
							article.is_disliked ? "text-rose-500" : "text-[var(--reader-text)]"
						}`}
					>
						<span key={dislikePopKey} className={dislikePopKey > 0 ? "inline-flex anim-icon-pop" : "inline-flex"}>
							<ThumbsDown className={`h-4 w-4 ${article.is_disliked ? "fill-rose-500 text-rose-500" : ""}`} />
						</span>
						<span>无感</span>
					</button>
					<button
						type="button"
						onClick={() => handleFulltext(false)}
						disabled={!article.url || isBusyFetching}
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-[var(--reader-text)] transition active:scale-[0.95] active:bg-[var(--reader-surface)] disabled:opacity-40"
					>
						{isFetchingFulltext ? (
							<Loader2 className="h-4 w-4 animate-spin text-[var(--reader-accent)]" />
						) : (
							<FileText className="h-4 w-4" />
						)}
						<span>抓全文</span>
					</button>
					<button
						type="button"
						onClick={() => handleSummarize("standard")}
						disabled={isSummarizing}
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-[var(--reader-accent)] transition active:scale-[0.95] active:bg-[var(--reader-surface)] disabled:opacity-40"
					>
						{isSummarizing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
						<span>AI 摘要</span>
					</button>
					<button
						type="button"
						onClick={() => handleTranslate(false)}
						disabled={isTranslating}
						className={`flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium transition active:scale-[0.95] active:bg-[var(--reader-surface)] disabled:opacity-40 ${
							mode !== "original" ? "text-sky-500" : "text-[var(--reader-text)]"
						}`}
					>
						{isTranslating ? <Loader2 className="h-4 w-4 animate-spin text-sky-500" /> : <Languages className="h-4 w-4" />}
						<span>{mode !== "original" ? "译文" : "翻译"}</span>
					</button>
				</div>
			</footer>
		</main>
	);
}
