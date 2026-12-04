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
	ExternalLink,
	FileText,
	Globe,
	ImageOff,
	Languages,
	Layers,
	List,
	Loader2,
	Mail,
	MessageSquare,
	PanelLeftClose,
	PanelLeftOpen,
	RefreshCw,
	RotateCw,
	Rss,
	Sparkles,
	Star,
	ThumbsDown,
	Type,
	Unlink,
	X,
	ZoomIn,
	ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	AiContentType,
	AiScoreFlag,
	ArticleDetail,
	ArticleSummarizeMode,
	DedupMatchReason,
	FulltextStatus,
	TranslationSegment,
} from "../../shared/types";
import { api, formatRelativeTime } from "../lib/api";
import { renderInline } from "../lib/markdown";
import { scrollSmooth, usePresence } from "../lib/motion";
import {
	buildNormalizedArticleHtml,
	buildRetryImageUrl,
	extractCleanOriginalImageUrl,
	extractImageHost,
	isLikelyTrackerOrTinyImage,
	isProxyImageUrl,
	isSvgImageUrl,
	loadReaderPreferences,
	type ReaderFontFamily,
	type ReaderFontSize,
	type ReaderLineHeight,
	type ReaderPaperTheme,
	type ReaderPreferences,
	type ReaderWidth,
	saveReaderPreferences,
	syncInPlaceTranslations,
} from "../lib/reader-dom";
import { SegmentedControl } from "./ui";

type ReadingMode = "original" | "bilingual" | "translated";
type ActiveMenu = "typo" | "toc" | "fetch" | null;

interface TocItem {
	id: string;
	text: string;
	level: 2 | 3;
}

interface GalleryImage {
	src: string;
	originalSrc: string | null;
	alt: string;
	caption: string;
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
}

const AI_COLLAPSED_STORAGE_KEY = "cf-rss-ai-card-collapsed";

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

const LANGUAGE_LABELS: Record<string, string> = {
	js: "JavaScript",
	jsx: "JSX",
	ts: "TypeScript",
	tsx: "TSX",
	py: "Python",
	python: "Python",
	rb: "Ruby",
	rs: "Rust",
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
	java: "Java",
	kt: "Kotlin",
	swift: "Swift",
	php: "PHP",
	dockerfile: "Dockerfile",
	docker: "Docker",
	toml: "TOML",
	diff: "Diff",
	graphql: "GraphQL",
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

const PAPER_SURFACE_CLASS: Record<ReaderPaperTheme, string> = {
	auto: "bg-white dark:bg-stone-950",
	light: "reader-paper-light",
	sepia: "reader-paper-sepia",
	dark: "reader-paper-dark",
	oled: "reader-paper-oled",
};

const HEADER_CHROME_CLASS =
	"border-stone-200/80 bg-white/85 dark:border-stone-800/80 dark:bg-stone-950/85";

function detectCodeLanguage(pre: HTMLPreElement): string {
	const code = pre.querySelector("code");
	const combined = `${code?.className || ""} ${pre.className || ""}`;
	const match = combined.match(/(?:language|lang)-([a-z0-9_+-]+)/i);
	if (!match) return "CODE";
	const raw = match[1].toLowerCase();
	return LANGUAGE_LABELS[raw] || raw.toUpperCase();
}

function estimateReadingStats(html: string): { wordCount: number; minutes: number } {
	if (!html) return { wordCount: 0, minutes: 1 };
	const plain = html
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/&[a-z#0-9]+;/gi, " ")
		.trim();
	if (!plain) return { wordCount: 0, minutes: 1 };
	const cjkCount = (plain.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
	const withoutCjk = plain.replace(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, " ");
	const latinCount = (withoutCjk.match(/[A-Za-z0-9]+(?:['’.-][A-Za-z0-9]+)*/g) || []).length;
	const wordCount = cjkCount + latinCount;
	const minutes = Math.max(1, Math.round(cjkCount / 360 + latinCount / 220));
	return { wordCount, minutes };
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
			aiDeepActionBtn:
				"border border-indigo-600/25 bg-indigo-600/10 text-indigo-900 hover:bg-indigo-600/18",
			aiBreakdownBox: "border-[#dfc9a4] bg-[#f7f0e2]/90 text-[#57493c]",
			aiSubscoreTrack: "bg-[#dfd0b5]",
			aiFlagBadge: "border border-amber-700/25 bg-amber-600/12 text-amber-900",
			aiStaleBanner:
				"border-[#d9be8e] bg-[#f8f2e4] text-amber-900 hover:border-orange-500/50 hover:bg-[#f4ebd6]",
			aiInlineCode: "[&_code]:bg-[#e2d2b5]/75 [&_code]:text-[#4a3929]",
			aiTagBtn:
				"border border-[#e0cda9] bg-[#f8f3e8] text-[#57493c] hover:bg-orange-600/15 hover:text-orange-900",
			aiTagStatic: "border border-[#e0cda9] bg-[#f8f3e8] text-[#57493c]",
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
			aiDeepActionBtn:
				"border border-indigo-200/90 bg-indigo-50/90 text-indigo-700 hover:bg-indigo-100/90",
			aiBreakdownBox: "border-orange-200/70 bg-white/85 text-stone-700",
			aiSubscoreTrack: "bg-stone-200/80",
			aiFlagBadge: "border border-amber-300/80 bg-amber-50 text-amber-800",
			aiStaleBanner:
				"border-amber-300/80 bg-amber-50/90 text-amber-900 hover:border-orange-400 hover:bg-amber-100/75",
			aiInlineCode: "[&_code]:bg-stone-200/70 [&_code]:text-stone-800",
			aiTagBtn: "border border-orange-200/60 bg-white/95 text-stone-700 hover:bg-orange-500/15 hover:text-orange-800",
			aiTagStatic: "border border-orange-200/60 bg-white/95 text-stone-700",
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
			aiDeepActionBtn:
				"border border-indigo-400/30 bg-indigo-500/15 text-indigo-300 hover:bg-indigo-500/25",
			aiBreakdownBox: "border-orange-500/20 bg-stone-900/65 text-stone-300",
			aiSubscoreTrack: "bg-stone-800",
			aiFlagBadge: "border border-amber-500/30 bg-amber-500/15 text-amber-300",
			aiStaleBanner:
				"border-amber-500/30 bg-amber-500/12 text-amber-200 hover:border-amber-400/50 hover:bg-amber-500/20",
			aiInlineCode: "[&_code]:bg-white/10 [&_code]:text-orange-200",
			aiTagBtn: "bg-stone-800/90 text-stone-200 hover:bg-orange-500/20 hover:text-orange-300",
			aiTagStatic: "bg-stone-800/90 text-stone-200",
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

function loadAiCollapsedPref(): boolean {
	if (typeof window === "undefined") return false;
	try {
		return localStorage.getItem(AI_COLLAPSED_STORAGE_KEY) === "1";
	} catch {
		return false;
	}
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
}: ArticleReaderProps) {
	const scrollContainerRef = useRef<HTMLDivElement | null>(null);
	const titleRef = useRef<HTMLHeadingElement | null>(null);
	const proseRef = useRef<HTMLDivElement | null>(null);
	const progressFillMobileRef = useRef<HTMLDivElement | null>(null);
	const progressFillDesktopRef = useRef<HTMLDivElement | null>(null);

	const mobileTypoMenuRef = useRef<HTMLDivElement | null>(null);
	const desktopTypoMenuRef = useRef<HTMLDivElement | null>(null);
	const mobileTocMenuRef = useRef<HTMLDivElement | null>(null);
	const desktopTocMenuRef = useRef<HTMLDivElement | null>(null);
	const mobileFetchMenuRef = useRef<HTMLDivElement | null>(null);
	const desktopFetchMenuRef = useRef<HTMLDivElement | null>(null);

	const preferredModeRef = useRef<ReadingMode>("original");
	const lastGalleryIndexRef = useRef<number>(0);

	// Guards against stale async responses (streaming translation / fulltext / refresh / AI summary) leaking across articles
	const activeArticleIdRef = useRef<string | null>(article?.id ?? null);
	activeArticleIdRef.current = article?.id ?? null;
	const translateReqSeqRef = useRef(0);
	const fulltextReqSeqRef = useRef(0);
	const refreshReqSeqRef = useRef(0);
	const summarizeReqSeqRef = useRef(0);

	const [mode, setMode] = useState<ReadingMode>("original");
	const [isFetchingFulltext, setIsFetchingFulltext] = useState(false);
	const [isRefreshingArticle, setIsRefreshingArticle] = useState(false);
	const [isSummarizing, setIsSummarizing] = useState(false);
	const [summarizingMode, setSummarizingMode] = useState<ArticleSummarizeMode | null>(null);
	const [isTranslating, setIsTranslating] = useState(false);
	const [streamBlocks, setStreamBlocks] = useState<Record<string, string>>({});
	const [streamSegments, setStreamSegments] = useState<TranslationSegment[]>([]);
	const [translateProgress, setTranslateProgress] = useState<{ current: number; total: number } | null>(null);

	const [readerPrefs, setReaderPrefs] = useState<ReaderPreferences>(() => loadReaderPreferences());
	const [activeMenu, setActiveMenu] = useState<ActiveMenu>(null);
	const [aiCollapsed, setAiCollapsed] = useState<boolean>(() => loadAiCollapsedPref());
	const [scoreBreakdownOpen, setScoreBreakdownOpen] = useState(false);
	const [clusterExpanded, setClusterExpanded] = useState(false);
	const [busyClusterAction, setBusyClusterAction] = useState<string | null>(null);

	// Scroll-driven header & TOC state
	const [isScrolled, setIsScrolled] = useState(false);
	const [showStickyTitle, setShowStickyTitle] = useState(false);
	const [tocItems, setTocItems] = useState<TocItem[]>([]);
	const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);

	// Multi-image Lightbox state
	const [galleryImages, setGalleryImages] = useState<GalleryImage[]>([]);
	const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
	const [lightboxZoomed, setLightboxZoomed] = useState(false);
	const [lightboxStatus, setLightboxStatus] = useState<"loading" | "loaded" | "error">("loading");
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

	const updateReaderPrefs = useCallback((patch: Partial<ReaderPreferences>) => {
		setReaderPrefs((prev) => {
			const next = { ...prev, ...patch };
			saveReaderPreferences(next);
			return next;
		});
	}, []);

	const updateReadingMode = useCallback((nextMode: ReadingMode) => {
		preferredModeRef.current = nextMode;
		setMode(nextMode);
	}, []);

	const toggleAiCollapsed = useCallback(() => {
		setAiCollapsed((prev) => {
			const next = !prev;
			try {
				localStorage.setItem(AI_COLLAPSED_STORAGE_KEY, next ? "1" : "0");
			} catch {
				// ignore storage quota errors
			}
			return next;
		});
	}, []);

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
		setScoreBreakdownOpen(false);
		setClusterExpanded(false);
		setBusyClusterAction(null);
		setLightboxIndex(null);
		setLightboxZoomed(false);
		setLightboxStatus("loading");
		setLightboxFallbackTried(false);
		setLightboxRetryCount(0);
		setLightboxRetryToken(null);
		setActiveMenu(null);
		setIsScrolled(false);
		setShowStickyTitle(false);
		setActiveHeadingId(null);

		if (progressFillMobileRef.current) progressFillMobileRef.current.style.transform = "scaleX(0)";
		if (progressFillDesktopRef.current) progressFillDesktopRef.current.style.transform = "scaleX(0)";
		scrollContainerRef.current?.scrollTo({ top: 0 });
	}, [article?.id]);

	// If translation cache finishes loading asynchronously for the same article and user prefers bilingual/translated, carry it over
	useEffect(() => {
		if (!article || isTranslating) return;
		if (preferredModeRef.current !== "original" && hasArticleCachedTranslation && mode === "original") {
			setMode(preferredModeRef.current);
		}
	}, [article?.id, hasArticleCachedTranslation]);

	// Close popovers on outside click / Escape, and handle Lightbox keyboard navigation
	useEffect(() => {
		if (!activeMenu && lightboxIndex === null) return;

		const onKeyDown = (e: KeyboardEvent) => {
			if (lightboxIndex !== null) {
				if (e.key === "Escape") {
					e.preventDefault();
					e.stopPropagation();
					setLightboxIndex(null);
					setLightboxZoomed(false);
					return;
				}
				if (galleryImages.length > 1) {
					if (e.key === "ArrowLeft") {
						e.preventDefault();
						setLightboxZoomed(false);
						setLightboxIndex((prev) => (prev === null ? null : (prev - 1 + galleryImages.length) % galleryImages.length));
					} else if (e.key === "ArrowRight") {
						e.preventDefault();
						setLightboxZoomed(false);
						setLightboxIndex((prev) => (prev === null ? null : (prev + 1) % galleryImages.length));
					}
				}
				if (e.key === "+" || e.key === "=" || e.key === "0") {
					e.preventDefault();
					setLightboxZoomed((z) => (e.key === "0" ? false : !z));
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
	}, [activeMenu, lightboxIndex, galleryImages.length]);

	// Normalize article HTML and index deterministic data-t-id blocks (also repairs legacy R2 HTML)
	const baseNormalizedHtml = useMemo(() => {
		if (!article) return "";
		return buildNormalizedArticleHtml(article.content_html, article.title, article.url);
	}, [article?.id, article?.content_html, article?.title, article?.url]);

	const readingStats = useMemo(() => estimateReadingStats(baseNormalizedHtml), [baseNormalizedHtml]);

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
	const translatedBlockCount = hasInPlaceBlocks
		? Object.keys(activeTranslationBlocks).length
		: streamSegments.length || article?.translation?.segments.length || 0;

	// Sync in-place DOM translations without replacing innerHTML or flickering loaded images.
	// Only newly streamed translation nodes get `.anim-tr-reveal`; switching modes never replays animations.
	useEffect(() => {
		const container = proseRef.current;
		if (!container || isLegacyBilingualView) return;
		syncInPlaceTranslations(container, activeTranslationBlocks, { animateNew: isTranslating });
	}, [baseNormalizedHtml, activeTranslationBlocks, isLegacyBilingualView, isTranslating]);

	// Extract TOC headings (h2 / h3 with deterministic id from article-dom.ts)
	useEffect(() => {
		const container = proseRef.current;
		if (!container || isLegacyBilingualView) {
			setTocItems([]);
			return;
		}
		const headings = Array.from(container.querySelectorAll<HTMLElement>("h2[id], h3[id]"));
		const items: TocItem[] = [];
		for (const h of headings) {
			const id = h.getAttribute("id");
			if (!id) continue;
			const trText = mode !== "original" ? h.querySelector(":scope > .cf-rss-tr")?.textContent?.trim() : "";
			const origText = h.querySelector(":scope > .cf-rss-orig")?.textContent?.trim();
			const rawText = (trText || origText || h.textContent || "").replace(/\s+/g, " ").trim();
			if (!rawText) continue;
			items.push({
				id,
				text: rawText,
				level: h.tagName.toLowerCase() === "h3" ? 3 : 2,
			});
		}
		setTocItems(items);
		if (items.length > 0 && !activeHeadingId) {
			setActiveHeadingId(items[0].id);
		}
	}, [baseNormalizedHtml, mode, activeTranslationBlocks, isLegacyBilingualView]);

	// Scroll progress bar (rAF GPU scaleX), sticky title visibility, header elevation shadow, and active TOC heading
	useEffect(() => {
		const scroller = scrollContainerRef.current;
		if (!scroller || !article) return;

		let rafId: number | null = null;
		const updateScrollMetrics = () => {
			rafId = null;
			const maxScroll = scroller.scrollHeight - scroller.clientHeight;
			const ratio = maxScroll > 4 ? Math.min(1, Math.max(0, scroller.scrollTop / maxScroll)) : 0;
			const scaleValue = `scaleX(${ratio.toFixed(4)})`;
			if (progressFillMobileRef.current) progressFillMobileRef.current.style.transform = scaleValue;
			if (progressFillDesktopRef.current) progressFillDesktopRef.current.style.transform = scaleValue;

			const scrolled = scroller.scrollTop > 8;
			setIsScrolled((prev) => (prev === scrolled ? prev : scrolled));

			let passedTitle = scroller.scrollTop > 120;
			if (titleRef.current) {
				const titleRect = titleRef.current.getBoundingClientRect();
				const scrollerRect = scroller.getBoundingClientRect();
				passedTitle = titleRect.bottom < scrollerRect.top + 8;
			}
			setShowStickyTitle((prev) => (prev === passedTitle ? prev : passedTitle));

			if (tocItems.length >= 3 && proseRef.current) {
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

	// Reset Lightbox loading/fallback state when switching images or opening
	useEffect(() => {
		if (lightboxIndex === null) return;
		setLightboxStatus("loading");
		setLightboxFallbackTried(false);
		setLightboxRetryCount(0);
		setLightboxRetryToken(null);
	}, [lightboxIndex]);

	// Progressive DOM polish: two-stage image recovery, broken-image fallback card, gallery lightbox collection, and code-block wrapper + sticky header
	useEffect(() => {
		const container = proseRef.current;
		if (!container || isLegacyBilingualView) {
			setGalleryImages([]);
			return;
		}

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
				const src = img.currentSrc || img.getAttribute("src") || "";
				if (!src) continue;
				const initialSrc = img.dataset.initialSrc || src;
				const originalSrc = extractCleanOriginalImageUrl(initialSrc, img.getAttribute("data-original-src"));
				const figureCaption = img.closest("figure")?.querySelector("figcaption")?.textContent?.trim() || "";
				const alt = (img.alt || "").trim();
				img.dataset.galleryIdx = String(list.length);
				list.push({
					src,
					originalSrc,
					alt,
					caption: figureCaption || alt,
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
				rebuildGallery();
			};
			const onError = () => {
				handleImageError(img);
			};
			const onClick = (e: MouseEvent) => {
				if (img.dataset.inline === "true" || img.dataset.broken === "true") return;
				if (e.metaKey || e.ctrlKey || e.shiftKey) return;
				const parentLink = img.closest("a");
				if (parentLink) e.preventDefault();
				const idx = Number(img.dataset.galleryIdx);
				if (Number.isFinite(idx) && idx >= 0) {
					lastGalleryIndexRef.current = idx;
					setLightboxZoomed(false);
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

		// 2. Code blocks: wrap <pre> in .cf-rss-code-block with fixed .cf-rss-code-header (language badge + copy button)
		const pres = Array.from(container.querySelectorAll<HTMLPreElement>("pre"));
		for (const pre of pres) {
			if (pre.parentElement?.classList.contains("cf-rss-code-block")) continue;
			const parent = pre.parentNode;
			if (!parent) continue;

			const doc = container.ownerDocument;
			const wrapper = doc.createElement("div");
			wrapper.className = "cf-rss-code-block";

			const header = doc.createElement("div");
			header.className = "cf-rss-code-header";

			const langSpan = doc.createElement("span");
			langSpan.className = "cf-rss-code-lang";
			langSpan.textContent = detectCodeLanguage(pre);

			const btn = doc.createElement("button");
			btn.type = "button";
			btn.className = "cf-rss-copy-btn";
			btn.textContent = "复制";
			btn.setAttribute("aria-label", "复制代码块");

			const onCopy = async () => {
				const codeEl = pre.querySelector("code");
				const text = (codeEl ? codeEl.textContent : pre.textContent) || "";
				try {
					await navigator.clipboard.writeText(text.trimEnd());
					btn.textContent = "已复制";
					btn.dataset.copied = "true";
					const t = window.setTimeout(() => {
						btn.textContent = "复制";
						delete btn.dataset.copied;
					}, 1600);
					timers.push(t);
				} catch {
					onNotify("复制失败，请手动选中复制", "error");
				}
			};

			btn.addEventListener("click", onCopy);
			header.appendChild(langSpan);
			header.appendChild(btn);

			parent.insertBefore(wrapper, pre);
			wrapper.appendChild(header);
			wrapper.appendChild(pre);

			cleanups.push(() => {
				btn.removeEventListener("click", onCopy);
				if (wrapper.parentNode) {
					wrapper.parentNode.insertBefore(pre, wrapper);
					wrapper.remove();
				}
			});
		}

		return () => {
			for (const t of timers) window.clearTimeout(t);
			for (const fn of cleanups) fn();
		};
	}, [baseNormalizedHtml, isLegacyBilingualView, onNotify]);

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

	const paperTheme = readerPrefs.paperTheme || "auto";
	const lineHeight = readerPrefs.lineHeight || "normal";
	const surfaceClass = PAPER_SURFACE_CLASS[paperTheme] || PAPER_SURFACE_CLASS.auto;
	const articleMaxWidthClass = readerPrefs.width === "wide" ? "max-w-[820px]" : "max-w-[680px]";

	if (isLoading) {
		return (
			<main className="flex flex-1 flex-col bg-white dark:bg-stone-950">
				<header className={`safe-top shrink-0 border-b backdrop-blur-md md:hidden ${HEADER_CHROME_CLASS}`}>
					<div className="flex h-14 items-center gap-2 px-3">
						{onBack && (
							<button
								type="button"
								onClick={onBack}
								aria-label="返回文章列表"
								className="-ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-600 transition active:scale-[0.97] active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
							>
								<ArrowLeft className="h-5 w-5" />
							</button>
						)}
						<span className="truncate text-sm font-medium text-stone-500 dark:text-stone-400">正在加载文章…</span>
					</div>
				</header>
				<div className={`hidden h-14 shrink-0 border-b md:block ${HEADER_CHROME_CLASS}`} />
				<div className={`flex-1 overflow-y-auto px-5 py-7 sm:px-10 sm:py-10 ${surfaceClass}`}>
					{showDelayedSkeleton && (
						<div className={`mx-auto w-full ${articleMaxWidthClass} anim-fade-enter animate-pulse space-y-5`}>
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
			<main className="flex flex-1 flex-col bg-white dark:bg-stone-950">
				<header className={`safe-top shrink-0 border-b backdrop-blur-md md:hidden ${HEADER_CHROME_CLASS}`}>
					<div className="flex h-14 items-center gap-2 px-3">
						{onBack && (
							<button
								type="button"
								onClick={onBack}
								aria-label="返回文章列表"
								className="-ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-600 transition active:scale-[0.97] active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
							>
								<ArrowLeft className="h-5 w-5" />
							</button>
						)}
						<span className="truncate text-sm font-medium text-stone-600 dark:text-stone-300">返回文章列表</span>
					</div>
				</header>
				<div className={`hidden h-14 shrink-0 border-b md:block ${HEADER_CHROME_CLASS}`} />
				<div className={`flex flex-1 flex-col items-center justify-center px-8 text-center ${surfaceClass}`}>
					<BookOpen className="mb-3.5 h-10 w-10 text-[var(--reader-muted)] opacity-45" />
					<p className="text-sm font-medium text-[var(--reader-fg)]">{error}</p>
					{onBack && (
						<button
							type="button"
							onClick={onBack}
							className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-xl bg-stone-900 px-4 text-xs font-semibold text-white transition hover:bg-stone-800 active:scale-[0.97] dark:bg-orange-500 dark:hover:bg-orange-600"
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
			<main className="hidden flex-1 flex-col bg-white md:flex dark:bg-stone-950">
				<div className={`flex h-14 shrink-0 items-center border-b px-4 ${HEADER_CHROME_CLASS}`}>
					{onToggleSidebar && (
						<button
							type="button"
							onClick={onToggleSidebar}
							title={sidebarCollapsed ? "展开侧边栏 ([)" : "收起侧边栏 ([)"}
							aria-label={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
							className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 active:scale-[0.97] dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100"
						>
							{sidebarCollapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
						</button>
					)}
				</div>
				<div className="flex flex-1 flex-col items-center justify-center px-8 text-center text-stone-400">
					<BookOpen className="mb-3.5 h-10 w-10 opacity-30" />
					<p className="text-sm font-medium text-stone-500 dark:text-stone-400">选择一篇文章开始阅读</p>
					<div className="mt-5 flex flex-wrap justify-center gap-x-4 gap-y-2 text-[11px] text-stone-400">
						{(
							[
								["j / k", "上下篇"],
								["m", "已读"],
								["s", "星标"],
								["x", "不感兴趣"],
								["o", "打开原文"],
								["?", "全部快捷键"],
							] as const
						).map(([key, label]) => (
							<span key={key} className="inline-flex items-center gap-1.5">
								<kbd className="rounded-md border border-stone-200 bg-stone-50 px-1.5 py-0.5 font-mono text-[10px] text-stone-500 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-400">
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

	const handleFulltext = async (preferBrowser = false) => {
		const targetId = article.id;
		const reqSeq = ++fulltextReqSeqRef.current;
		const isStale = () => activeArticleIdRef.current !== targetId || fulltextReqSeqRef.current !== reqSeq;

		setActiveMenu(null);
		setIsFetchingFulltext(true);
		try {
			const { result } = await api.fetchFulltext(targetId, preferBrowser);
			if (isStale()) return;
			if (result.updated) {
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
	};

	const handleRefreshArticle = async () => {
		const targetId = article.id;
		const reqSeq = ++refreshReqSeqRef.current;
		const isStale = () => activeArticleIdRef.current !== targetId || refreshReqSeqRef.current !== reqSeq;

		setActiveMenu(null);
		setIsRefreshingArticle(true);
		try {
			const { result } = await api.refreshArticle(targetId);
			if (isStale()) return;
			if (result.updated) {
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
	};

	const handleSummarize = async (summarizeMode: ArticleSummarizeMode = "standard") => {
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
	};

	const handleTranslate = async (force = false) => {
		const hasCached = hasArticleCachedTranslation || hasInPlaceBlocks;

		if (!force && hasCached) {
			updateReadingMode(mode === "original" ? "bilingual" : "original");
			return;
		}

		const targetId = article.id;
		const reqSeq = ++translateReqSeqRef.current;
		const isStale = () => activeArticleIdRef.current !== targetId || translateReqSeqRef.current !== reqSeq;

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
					setStreamSegments((prev) => [...prev, segment]);
					if (segment.id) {
						const segId = segment.id;
						setStreamBlocks((prev) => ({ ...prev, [segId]: segment.translated }));
					}
					setTranslateProgress({ current: index + 1, total });
				},
			});
			if (isStale()) return;
			if (result.blocks && Object.keys(result.blocks).length > 0) {
				setStreamBlocks(result.blocks);
			}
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
				setIsTranslating(false);
				setTranslateProgress(null);
			}
		}
	};

	const canRefreshOrFetch = article.feed_type === "rss" || Boolean(article.url);
	const isBusyFetching = isRefreshingArticle || isFetchingFulltext;
	const paperPalette = getPaperPalette(paperTheme);
	const fulltextBadge = formatFulltextBadge(article.fulltext_status, paperTheme);
	const displayTitle = article.title_zh || article.title;
	const hasCachedTranslation = hasArticleCachedTranslation || hasInPlaceBlocks;
	const showAiCard = Boolean(
		article.ai_tldr || isSummarizing || article.ai_status === "processing" || article.ai_status === "failed",
	);
	const aiMeta = article.ai_meta ?? null;
	const aiSubscores = aiMeta?.subscores;
	const aiFlags = aiMeta?.flags ?? [];
	const aiVerdict = aiMeta?.verdict?.trim() || "";
	const hasScoreBreakdown = Boolean(aiVerdict || aiSubscores || aiFlags.length > 0);
	const isDeepSummary = aiMeta?.mode === "deep";
	const contentTypeLabel = article.ai_content_type ? CONTENT_TYPE_LABELS[article.ai_content_type] : null;
	const isStaleSummary =
		(article.fulltext_status === "fetched" || article.fulltext_status === "browser") &&
		aiMeta?.summary_source === "rss";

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

	// Title scales and switches font family in harmony with readerPrefs
	const titleSizeClass =
		readerPrefs.fontSize === "sm"
			? "text-[22px] sm:text-[26px]"
			: readerPrefs.fontSize === "lg"
				? "text-[26px] sm:text-[34px]"
				: "text-2xl sm:text-[30px]";

	const subtitleSizeClass =
		readerPrefs.fontSize === "sm"
			? "text-[14px]"
			: readerPrefs.fontSize === "lg"
				? "text-[16.5px]"
				: "text-[15px]";

	const headingFontStyle =
		readerPrefs.fontFamily === "serif"
			? {
					fontFamily:
						'"Source Han Serif SC", "Noto Serif SC", "Songti SC", "STSong", Georgia, Cambria, "Times New Roman", Times, serif',
				}
			: undefined;

	const headerElevationClass = isScrolled
		? "shadow-[0_1px_10px_-2px_rgba(28,25,23,0.08)] dark:shadow-[0_2px_12px_-2px_rgba(0,0,0,0.5)]"
		: "";

	// Popover 1: Typography & Paper Theme
	const typographyPopover = typoPresence.mounted && (
		<div
			className={`absolute top-full right-0 z-30 mt-2 w-72 origin-top-right rounded-2xl border border-stone-200/90 bg-white/95 p-4 shadow-xl backdrop-blur-md dark:border-stone-800 dark:bg-stone-900/95 ${
				typoPresence.state === "exiting" ? "anim-popover-exit" : "anim-popover-enter"
			}`}
		>
			<div className="space-y-3.5 text-xs">
				<div>
					<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">纸张主题</div>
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
											? "bg-orange-500/12 text-orange-700 ring-1 ring-orange-500/50 dark:bg-orange-500/20 dark:text-orange-300"
											: "text-stone-600 hover:bg-stone-100 dark:text-stone-400 dark:hover:bg-stone-800"
									}`}
								>
									<span
										className={`h-5 w-5 rounded-full border border-stone-300/90 shadow-2xs dark:border-stone-600 ${opt.swatchClass}`}
									/>
									<span className="text-[10px] font-medium">{opt.label}</span>
								</button>
							);
						})}
					</div>
				</div>

				<div>
					<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">字号</div>
					<SegmentedControl<ReaderFontSize>
						ariaLabel="正文和标题字号"
						value={readerPrefs.fontSize}
						onChange={(fontSize) => updateReaderPrefs({ fontSize })}
						options={[
							{ value: "sm", label: "小" },
							{ value: "md", label: "中" },
							{ value: "lg", label: "大" },
						]}
					/>
				</div>

				<div>
					<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">字体</div>
					<SegmentedControl<ReaderFontFamily>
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
					<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">行高</div>
					<SegmentedControl<ReaderLineHeight>
						ariaLabel="正文行高"
						value={lineHeight}
						onChange={(nextLh) => updateReaderPrefs({ lineHeight: nextLh })}
						options={[
							{ value: "compact", label: "紧凑" },
							{ value: "normal", label: "适中" },
							{ value: "relaxed", label: "宽松" },
						]}
					/>
				</div>

				<div className="hidden md:block">
					<div className="mb-1.5 font-medium text-stone-500 dark:text-stone-400">阅读宽度</div>
					<SegmentedControl<ReaderWidth>
						ariaLabel="正文阅读宽度"
						value={readerPrefs.width}
						onChange={(width) => updateReaderPrefs({ width })}
						options={[
							{ value: "normal", label: "适中" },
							{ value: "wide", label: "宽屏" },
						]}
					/>
				</div>
			</div>
		</div>
	);

	// Popover 2: Table of Contents (TOC)
	const tocPopover = tocPresence.mounted && tocItems.length >= 3 && (
		<div
			className={`absolute top-full right-0 z-30 mt-2 w-72 origin-top-right rounded-2xl border border-stone-200/90 bg-white/95 p-2 shadow-xl backdrop-blur-md dark:border-stone-800 dark:bg-stone-900/95 ${
				tocPresence.state === "exiting" ? "anim-popover-exit" : "anim-popover-enter"
			}`}
		>
			<div className="flex items-center justify-between px-2.5 py-1.5 text-[11px] font-semibold text-stone-500 dark:text-stone-400">
				<span>文章目录</span>
				<span className="tabular-nums">{tocItems.length} 节</span>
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
								item.level === 3 ? "pl-5" : ""
							} ${
								active
									? "bg-orange-500/12 font-semibold text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
									: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800 dark:hover:text-stone-100"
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
			className={`absolute top-full right-0 z-30 mt-2 w-60 origin-top-right rounded-2xl border border-stone-200/90 bg-white/95 p-1.5 shadow-xl backdrop-blur-md dark:border-stone-800 dark:bg-stone-900/95 ${
				fetchPresence.state === "exiting" ? "anim-popover-exit" : "anim-popover-enter"
			}`}
		>
			<button
				type="button"
				disabled={isBusyFetching}
				onClick={handleRefreshArticle}
				className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-stone-100 disabled:opacity-50 dark:hover:bg-stone-800"
			>
				<RefreshCw
					className={`mt-0.5 h-3.5 w-3.5 shrink-0 text-stone-500 dark:text-stone-400 ${
						isRefreshingArticle ? "animate-spin text-orange-500" : ""
					}`}
				/>
				<div className="min-w-0">
					<div className="text-xs font-medium text-stone-800 dark:text-stone-100">刷新当前文章</div>
					<div className="text-[11px] text-stone-500 dark:text-stone-400">按订阅策略重新拉取本篇</div>
				</div>
			</button>

			{article.url && (
				<>
					<button
						type="button"
						disabled={isBusyFetching}
						onClick={() => handleFulltext(false)}
						className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-stone-100 disabled:opacity-50 dark:hover:bg-stone-800"
					>
						<FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-stone-500 dark:text-stone-400" />
						<div className="min-w-0">
							<div className="text-xs font-medium text-stone-800 dark:text-stone-100">轻量抓取全文</div>
							<div className="text-[11px] text-stone-500 dark:text-stone-400">快速解析静态网页正文</div>
						</div>
					</button>
					<button
						type="button"
						disabled={isBusyFetching}
						onClick={() => handleFulltext(true)}
						className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-stone-100 disabled:opacity-50 dark:hover:bg-stone-800"
					>
						<Globe className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-500" />
						<div className="min-w-0">
							<div className="text-xs font-medium text-stone-800 dark:text-stone-100">Browser Run 渲染抓取</div>
							<div className="text-[11px] text-stone-500 dark:text-stone-400">适合 SPA / 动态加载网页</div>
						</div>
					</button>
				</>
			)}
		</div>
	);

	const proseClasses = [
		"article-prose",
		`reader-size-${readerPrefs.fontSize}`,
		`prose-lh-${lineHeight}`,
		readerPrefs.fontFamily === "serif" ? "reader-font-serif" : "",
		`article-mode-${mode}`,
	]
		.filter(Boolean)
		.join(" ");

	const activeLightboxIdx = lightboxIndex ?? lastGalleryIndexRef.current;
	const currentLightboxImg = galleryImages[activeLightboxIdx] ?? null;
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
		setLightboxZoomed(false);
		setLightboxFallbackTried(false);
		setLightboxRetryCount(nextCount);
		setLightboxRetryToken(`${nextCount}_${Date.now()}`);
		setLightboxStatus("loading");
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

	return (
		<main className="flex h-full flex-1 flex-col overflow-hidden bg-white dark:bg-stone-950">
			{/* Mobile Compact Top Bar (fixed 56px datum height + progress track) */}
			<header
				className={`safe-top relative z-20 shrink-0 border-b backdrop-blur-md transition-shadow duration-200 md:hidden ${HEADER_CHROME_CLASS} ${headerElevationClass}`}
			>
				<div className="flex h-14 items-center justify-between gap-2 px-3">
					<div className="flex min-w-0 flex-1 items-center gap-1.5">
						{onBack && (
							<button
								type="button"
								onClick={onBack}
								aria-label="返回文章列表"
								className="-ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-stone-600 transition active:scale-[0.97] active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
							>
								<ArrowLeft className="h-5 w-5" />
							</button>
						)}
						<div className="min-w-0 flex-1">
							<div className="truncate text-sm font-semibold text-stone-800 transition-opacity duration-200 dark:text-stone-200">
								{showStickyTitle ? displayTitle : article.feed_title}
							</div>
							{showStickyTitle && (
								<div className="truncate text-[10px] text-stone-500 tabular-nums dark:text-stone-400">
									{article.feed_title} · 约 {readingStats.minutes} 分钟
								</div>
							)}
						</div>
					</div>
					<div className="flex shrink-0 items-center gap-0.5">
						<button
							type="button"
							onClick={handlePrevAction}
							disabled={!canGoPrev}
							aria-label="上一篇"
							className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-600 transition active:scale-[0.97] active:bg-stone-100 disabled:opacity-30 dark:text-stone-300 dark:active:bg-stone-800"
						>
							<ChevronLeft className="h-5 w-5" />
						</button>
						<button
							type="button"
							onClick={() => (nextArticle && onSelectArticle ? onSelectArticle(nextArticle.id) : onNext?.())}
							disabled={!canGoNext}
							aria-label="下一篇"
							className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-600 transition active:scale-[0.97] active:bg-stone-100 disabled:opacity-30 dark:text-stone-300 dark:active:bg-stone-800"
						>
							<ChevronRight className="h-5 w-5" />
						</button>
						{tocItems.length >= 3 && (
							<div className="relative" ref={mobileTocMenuRef}>
								<button
									type="button"
									onClick={() => setActiveMenu((m) => (m === "toc" ? null : "toc"))}
									aria-label="文章目录"
									className={`flex h-8 w-8 items-center justify-center rounded-lg transition active:scale-[0.97] ${
										activeMenu === "toc"
											? "bg-stone-100 text-stone-900 dark:bg-stone-800 dark:text-stone-100"
											: "text-stone-600 active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
									}`}
								>
									<List className="h-4 w-4" />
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
									className={`flex h-8 w-8 items-center justify-center rounded-lg transition active:scale-[0.97] disabled:opacity-40 ${
										activeMenu === "fetch"
											? "bg-stone-100 text-stone-900 dark:bg-stone-800 dark:text-stone-100"
											: "text-stone-600 active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
									}`}
								>
									{isBusyFetching ? (
										<Loader2 className="h-4 w-4 animate-spin text-orange-500" />
									) : (
										<RefreshCw className="h-4 w-4" />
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
								className={`flex h-8 w-8 items-center justify-center rounded-lg transition active:scale-[0.97] ${
									activeMenu === "typo"
										? "bg-stone-100 text-stone-900 dark:bg-stone-800 dark:text-stone-100"
										: "text-stone-600 active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
								}`}
							>
								<Type className="h-4 w-4" />
							</button>
							{typographyPopover}
						</div>
						{article.url && (
							<a
								href={article.url}
								target="_blank"
								rel="noopener noreferrer"
								aria-label="打开原文"
								className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-600 transition active:scale-[0.97] active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
							>
								<ExternalLink className="h-4 w-4" />
							</a>
						)}
					</div>
				</div>
				<div className="reader-progress-track">
					<div ref={progressFillMobileRef} className="reader-progress-fill" style={{ transform: "scaleX(0)" }} />
				</div>
			</header>

			{/* Desktop Unified Single-Row Action Bar (fixed 56px datum height + sticky title + progress track) */}
			<header
				className={`relative z-20 hidden shrink-0 border-b backdrop-blur-md transition-shadow duration-200 md:block ${HEADER_CHROME_CLASS} ${headerElevationClass}`}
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
									className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 active:scale-[0.97] dark:text-stone-400 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
								>
									{sidebarCollapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
								</button>
								<span className="mx-0.5 h-4 w-px bg-stone-200 dark:bg-stone-800" />
							</>
						)}
						<button
							type="button"
							onClick={() => onToggleRead(article)}
							title={article.is_read ? "标为未读 (m)" : "标为已读 (m)"}
							className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-stone-600 transition hover:bg-stone-100 hover:text-stone-900 active:scale-[0.97] dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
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
									? "bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 dark:bg-amber-500/15 dark:text-amber-300"
									: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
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
									? "bg-rose-500/12 text-rose-700 hover:bg-rose-500/20 dark:bg-rose-500/15 dark:text-rose-300"
									: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
							}`}
						>
							<span key={dislikePopKey} className={dislikePopKey > 0 ? "inline-flex anim-icon-pop" : "inline-flex"}>
								<ThumbsDown className={`h-4 w-4 ${article.is_disliked ? "fill-rose-500 text-rose-500" : ""}`} />
							</span>
							<span className="hidden xl:inline">{article.is_disliked ? "已踩" : "无感"}</span>
						</button>
					</div>

					{/* Center Sticky Context Title (fades in after scrolling past <h1>) */}
					<div
						className={`min-w-0 flex-1 px-2 text-center transition-all duration-200 ${
							showStickyTitle ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-1 opacity-0"
						}`}
					>
						<div className="truncate text-xs font-semibold text-stone-800 dark:text-stone-100">{displayTitle}</div>
						<div className="truncate text-[10px] text-stone-400 tabular-nums dark:text-stone-500">
							{article.feed_title} · 约 {readingStats.minutes} 分钟阅读
						</div>
					</div>

					{/* Right Actions (streamlined with grouped fetch menu) */}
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
											? "bg-stone-100 text-stone-900 dark:bg-stone-800 dark:text-stone-100"
											: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
									}`}
								>
									{isBusyFetching ? (
										<Loader2 className="h-3.5 w-3.5 animate-spin text-orange-500" />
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
									? "bg-orange-500/12 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
									: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
							}`}
						>
							{isSummarizing ? (
								<Loader2 className="h-3.5 w-3.5 animate-spin text-orange-500" />
							) : (
								<Sparkles className="h-3.5 w-3.5 text-orange-500" />
							)}
							<span className="hidden lg:inline">AI 摘要</span>
						</button>

						<button
							type="button"
							onClick={() => handleTranslate(false)}
							disabled={isTranslating}
							title={
								hasCachedTranslation && mode === "original"
									? "已缓存双语译文，点击立即切换"
									: "原位保留排版流式双语翻译并缓存至 R2"
							}
							className={`relative flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition active:scale-[0.97] disabled:opacity-50 ${
								mode !== "original"
									? "bg-sky-500/12 text-sky-700 ring-1 ring-sky-500/25 ring-inset dark:bg-sky-500/20 dark:text-sky-300 dark:ring-sky-400/30"
									: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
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

						<span className="mx-0.5 h-4 w-px bg-stone-200 dark:bg-stone-800" />

						{tocItems.length >= 3 && (
							<div className="relative" ref={desktopTocMenuRef}>
								<button
									type="button"
									onClick={() => setActiveMenu((m) => (m === "toc" ? null : "toc"))}
									title="文章目录导航"
									aria-label="文章目录导航"
									className={`flex h-8 w-8 items-center justify-center rounded-lg transition active:scale-[0.97] ${
										activeMenu === "toc"
											? "bg-stone-100 text-stone-900 dark:bg-stone-800 dark:text-stone-100"
											: "text-stone-500 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
									}`}
								>
									<List className="h-4 w-4" />
								</button>
								{tocPopover}
							</div>
						)}

						<div className="relative" ref={desktopTypoMenuRef}>
							<button
								type="button"
								onClick={() => setActiveMenu((m) => (m === "typo" ? null : "typo"))}
								title="阅读排版与主题设置"
								aria-label="阅读排版与主题设置"
								className={`flex h-8 w-8 items-center justify-center rounded-lg transition active:scale-[0.97] ${
									activeMenu === "typo"
										? "bg-stone-100 text-stone-900 dark:bg-stone-800 dark:text-stone-100"
										: "text-stone-500 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
								}`}
							>
								<Type className="h-4 w-4" />
							</button>
							{typographyPopover}
						</div>

						{article.url && (
							<a
								href={article.url}
								target="_blank"
								rel="noopener noreferrer"
								title="在新标签页打开原文 (o)"
								aria-label="在新标签页打开原文"
								className="flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 transition hover:bg-stone-100 hover:text-stone-900 active:scale-[0.97] dark:text-stone-400 dark:hover:bg-stone-800/80 dark:hover:text-stone-100"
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

			{/* Scrollable Editorial Article Content */}
			<div ref={scrollContainerRef} className={`flex-1 overflow-y-auto px-5 py-7 sm:px-10 sm:py-10 ${surfaceClass}`}>
				<article
					key={article.id}
					data-instant-switch={instantSwitch ? "true" : undefined}
					className={`anim-fade-enter mx-auto w-full ${articleMaxWidthClass} pb-16 transition-[max-width] duration-200`}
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
							<span className="font-semibold text-[var(--reader-fg)]">{article.feed_title}</span>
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
									className="transition hover:text-[var(--reader-accent)]"
								>
									{displayTitle}
								</a>
							) : (
								displayTitle
							)}
						</h1>

						{article.title_zh && article.title_zh !== article.title && (
							<p
								style={headingFontStyle}
								className={`mt-2 ${subtitleSizeClass} leading-relaxed text-[var(--reader-muted)]`}
							>
								{article.title}
							</p>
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

					{/* AI Insight Card (collapsible + skeleton loading + score breakdown + deep dive + stale CTA) */}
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
											<p className="text-[15px] leading-[1.7] font-medium text-[var(--reader-heading)]">
												{article.ai_tldr}
											</p>
											{article.ai_points.length > 0 && (
												<ul
													className={`mt-3.5 space-y-2 border-t pt-3.5 text-[13.5px] leading-[1.65] text-[var(--reader-fg)] ${paperPalette.aiPointsBorder}`}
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
											{article.ai_tags.length > 0 && (
												<div className={`mt-3.5 flex flex-wrap items-center gap-1.5 border-t pt-3 ${paperPalette.aiPointsBorder}`}>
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

					{/* Sticky Translation Control Bar (stays reachable while reading mid-article) */}
					{(mode !== "original" || isTranslating) && (
						<div className={`sticky top-2 z-10 mb-6 overflow-hidden rounded-xl border shadow-xs backdrop-blur-md ${paperPalette.trBar}`}>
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
										<SegmentedControl<ReadingMode>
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
							key={`${article.id}:${article.fulltext_status}:${baseNormalizedHtml.length}`}
							ref={proseRef}
							className={proseClasses}
							dangerouslySetInnerHTML={{ __html: baseNormalizedHtml }}
						/>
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
			</div>

			{/* Fullscreen Multi-Image Gallery Lightbox */}
			{lightboxPresence.mounted && currentLightboxImg && (
				<div
					role="dialog"
					aria-modal="true"
					aria-label="放大查看图片"
					onClick={() => {
						setLightboxIndex(null);
						setLightboxZoomed(false);
					}}
					className={`fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/88 p-4 backdrop-blur-xs ${
						lightboxPresence.state === "exiting" ? "anim-backdrop-exit" : "anim-backdrop-enter"
					}`}
				>
					{/* Lightbox Top Bar */}
					<div
						onClick={(e) => e.stopPropagation()}
						className="safe-top absolute top-0 right-0 left-0 flex items-center justify-between px-4 py-3 text-white"
					>
						<div className="rounded-full bg-white/12 px-3 py-1 text-xs font-medium tabular-nums">
							{galleryImages.length > 1 ? `${activeLightboxIdx + 1} / ${galleryImages.length}` : "图片预览"}
						</div>
						<div className="flex items-center gap-1.5">
							<button
								type="button"
								onClick={() => setLightboxZoomed((z) => !z)}
								aria-label={lightboxZoomed ? "还原图片大小" : "放大图片"}
								className="flex h-9 w-9 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/25 active:scale-[0.95]"
							>
								{lightboxZoomed ? <ZoomOut className="h-4.5 w-4.5" /> : <ZoomIn className="h-4.5 w-4.5" />}
							</button>
							{lightboxOriginalUrl && (
								<a
									href={lightboxOriginalUrl}
									target="_blank"
									rel="noopener noreferrer"
									aria-label="在新标签页打开原图"
									title="打开原图"
									className="flex h-9 w-9 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/25 active:scale-[0.95]"
								>
									<ExternalLink className="h-4.5 w-4.5" />
								</a>
							)}
							<button
								type="button"
								onClick={() => {
									setLightboxIndex(null);
									setLightboxZoomed(false);
								}}
								aria-label="关闭大图预览"
								className="flex h-9 w-9 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/25 active:scale-[0.95]"
							>
								<X className="h-5 w-5" />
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
									setLightboxZoomed(false);
									setLightboxIndex((prev) =>
										prev === null ? null : (prev - 1 + galleryImages.length) % galleryImages.length,
									);
								}}
								aria-label="上一张图片"
								className="absolute left-3 z-10 flex h-10 w-10 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/25 active:scale-[0.95] sm:left-5"
							>
								<ChevronLeft className="h-5 w-5" />
							</button>
							<button
								type="button"
								onClick={(e) => {
									e.stopPropagation();
									setLightboxZoomed(false);
									setLightboxIndex((prev) => (prev === null ? null : (prev + 1) % galleryImages.length));
								}}
								aria-label="下一张图片"
								className="absolute right-3 z-10 flex h-10 w-10 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/25 active:scale-[0.95] sm:right-5"
							>
								<ChevronRight className="h-5 w-5" />
							</button>
						</>
					)}

					<div
						onClick={(e) => e.stopPropagation()}
						className={`relative flex max-h-[82vh] max-w-[92vw] items-center justify-center overflow-auto ${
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
										if (el && el.complete && el.naturalWidth > 0 && lightboxStatus === "loading") {
											setLightboxStatus("loaded");
										}
									}}
									src={effectiveLightboxSrc}
									alt={currentLightboxImg.alt}
									referrerPolicy="no-referrer"
									onLoad={() => setLightboxStatus("loaded")}
									onError={handleLightboxImageError}
									onDoubleClick={() => setLightboxZoomed((z) => !z)}
									className={`rounded-xl object-contain shadow-2xl transition-all duration-200 ${
										lightboxStatus === "loading" ? "opacity-0" : "opacity-100"
									} ${
										lightboxZoomed ? "max-h-none max-w-none scale-150 cursor-zoom-out" : "max-h-[80vh] max-w-[90vw] cursor-zoom-in"
									}`}
								/>
							</>
						)}
					</div>

					{currentLightboxImg.caption && (
						<p
							onClick={(e) => e.stopPropagation()}
							className="mt-3 max-w-2xl text-center text-xs leading-relaxed text-stone-300"
						>
							{currentLightboxImg.caption}
						</p>
					)}
				</div>
			)}

			{/* Mobile Thumb-Friendly Bottom Action Bar */}
			<footer className={`safe-bottom shrink-0 border-t backdrop-blur-md md:hidden ${HEADER_CHROME_CLASS}`}>
				<div className="grid grid-cols-6 gap-0.5 px-1.5 py-1.5">
					<button
						type="button"
						onClick={() => onToggleRead(article)}
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-stone-600 transition active:scale-[0.95] active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
					>
						<span key={readPopKey} className={readPopKey > 0 ? "inline-flex anim-icon-pop" : "inline-flex"}>
							{article.is_read ? <CircleCheck className="h-4 w-4 text-emerald-500" /> : <Circle className="h-4 w-4" />}
						</span>
						<span>{article.is_read ? "已读" : "未读"}</span>
					</button>
					<button
						type="button"
						onClick={() => onToggleStar(article)}
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-stone-600 transition active:scale-[0.95] active:bg-stone-100 dark:text-stone-300 dark:active:bg-stone-800"
					>
						<span key={starPopKey} className={starPopKey > 0 ? "inline-flex anim-icon-pop" : "inline-flex"}>
							<Star className={`h-4 w-4 ${article.is_starred ? "fill-amber-400 text-amber-400" : ""}`} />
						</span>
						<span>收藏</span>
					</button>
					<button
						type="button"
						onClick={() => onToggleDislike(article)}
						className={`flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium transition active:scale-[0.95] active:bg-stone-100 dark:active:bg-stone-800 ${
							article.is_disliked ? "text-rose-600 dark:text-rose-400" : "text-stone-600 dark:text-stone-300"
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
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-stone-600 transition active:scale-[0.95] active:bg-stone-100 disabled:opacity-40 dark:text-stone-300 dark:active:bg-stone-800"
					>
						{isFetchingFulltext ? (
							<Loader2 className="h-4 w-4 animate-spin text-orange-500" />
						) : (
							<FileText className="h-4 w-4" />
						)}
						<span>抓全文</span>
					</button>
					<button
						type="button"
						onClick={() => handleSummarize("standard")}
						disabled={isSummarizing}
						className="flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium text-orange-600 transition active:scale-[0.95] active:bg-orange-50 disabled:opacity-40 dark:text-orange-400 dark:active:bg-stone-800"
					>
						{isSummarizing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
						<span>AI 摘要</span>
					</button>
					<button
						type="button"
						onClick={() => handleTranslate(false)}
						disabled={isTranslating}
						className={`flex flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-[10px] font-medium transition active:scale-[0.95] active:bg-sky-50 disabled:opacity-40 dark:active:bg-stone-800 ${
							mode !== "original" ? "text-sky-600 dark:text-sky-400" : "text-stone-600 dark:text-stone-300"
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
